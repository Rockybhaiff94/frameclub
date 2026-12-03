import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import type { Request, Response } from 'express';

import { isSafeMediaUrl } from '../lib/security.ts';

export interface RawDriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  thumbnailLink?: string;
  createdTime?: string;
  videoMediaMetadata?: {
    durationMillis?: string;
    width?: number;
    height?: number;
  };
  capabilities?: {
    canDownload?: boolean;
  };
}

/**
 * Queries the authenticated user's Google Drive for eligible video files
 * using the user's OAuth token (never exposing tokens to third parties).
 */
export async function listGoogleDriveVideos(
  accessToken: string,
  query = '',
  pageToken = '',
  pageSize = 18
): Promise<{ files: RawDriveFile[]; nextPageToken: string | null }> {
  const qParts = ["mimeType contains 'video/'", 'trashed = false'];
  const sanitized = query.trim().replace(/['\\]/g, '');
  if (sanitized) {
    qParts.push(`name contains '${sanitized}'`);
  }

  const params = new URLSearchParams({
    q: qParts.join(' and '),
    pageSize: String(Math.min(50, Math.max(1, pageSize))),
    orderBy: 'modifiedTime desc',
    fields:
      'nextPageToken,files(id,name,mimeType,size,thumbnailLink,createdTime,videoMediaMetadata,capabilities(canDownload))',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  if (pageToken.trim()) {
    params.set('pageToken', pageToken.trim());
  }

  const resp = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    if (resp.status === 401 || resp.status === 403) {
      throw new Error('DRIVE_AUTH_EXPIRED');
    }
    throw new Error(`Google Drive API error (${resp.status}): ${errText.slice(0, 140)}`);
  }

  const data = (await resp.json()) as { files?: RawDriveFile[]; nextPageToken?: string };
  return {
    files: data.files ?? [],
    nextPageToken: data.nextPageToken ?? null,
  };
}

export async function fetchGoogleDriveFileMeta(
  accessToken: string,
  driveFileId: string
): Promise<RawDriveFile> {
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(driveFileId)) {
    throw new Error('Invalid Google Drive file identifier.');
  }

  const params = new URLSearchParams({
    fields:
      'id,name,mimeType,size,thumbnailLink,createdTime,videoMediaMetadata,capabilities(canDownload)',
    supportsAllDrives: 'true',
  });

  const resp = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?${params.toString()}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );

  if (!resp.ok) {
    if (resp.status === 401 || resp.status === 403) {
      throw new Error('DRIVE_AUTH_EXPIRED');
    }
    throw new Error('Unable to verify Google Drive file metadata.');
  }

  return (await resp.json()) as RawDriveFile;
}

const MAX_CONCURRENT_STREAMS = 48;
const MAX_PROXY_CHUNK_BYTES = 3_500_000;

/**
 * Clamps open-ended or oversized HTTP Range requests so serverless proxies
 * (e.g. Vercel's 4.5 MB function response limit) stream large 1080p/4K files reliably.
 */
export function capByteRangeHeader(
  rangeHeader: string | undefined,
  maxChunkBytes = MAX_PROXY_CHUNK_BYTES
): string {
  if (typeof rangeHeader === 'string') {
    const trimmed = rangeHeader.trim();
    const match = /^bytes=(\d*)-(\d*)$/.exec(trimmed);
    if (match) {
      const startStr = match[1];
      const endStr = match[2];
      if (startStr !== '' && endStr !== '') {
        const start = Number(startStr);
        const end = Number(endStr);
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
          const cappedEnd = Math.min(end, start + maxChunkBytes - 1);
          return `bytes=${start}-${cappedEnd}`;
        }
      } else if (startStr !== '' && endStr === '') {
        const start = Number(startStr);
        if (Number.isFinite(start)) {
          return `bytes=${start}-${start + maxChunkBytes - 1}`;
        }
      } else if (startStr === '' && endStr !== '') {
        const suffix = Number(endStr);
        if (Number.isFinite(suffix) && suffix > 0) {
          return `bytes=-${Math.min(suffix, maxChunkBytes)}`;
        }
      }
    }
  }
  return `bytes=0-${maxChunkBytes - 1}`;
}

interface ActiveStreamHandle {
  id: string;
  movieId: number;
  roomId?: number;
  abort: () => void;
}

const activeStreams = new Map<string, ActiveStreamHandle>();

export function getActiveStreamCount(): number {
  return activeStreams.size;
}

export function cancelStreamsForRoom(roomId: number): number {
  let cancelled = 0;
  for (const handle of Array.from(activeStreams.values())) {
    if (handle.roomId === roomId) {
      handle.abort();
      activeStreams.delete(handle.id);
      cancelled += 1;
    }
  }
  return cancelled;
}

export function cancelStreamsForMovie(movieId: number): number {
  let cancelled = 0;
  for (const handle of Array.from(activeStreams.values())) {
    if (handle.movieId === movieId) {
      handle.abort();
      activeStreams.delete(handle.id);
      cancelled += 1;
    }
  }
  return cancelled;
}

/**
 * Proxies byte-range video streaming directly from Google Drive API (`alt=media`)
 * while preserving HTTP 206 Partial Content seeking, enforcing connection limits,
 * supporting immediate stream cancellation on session close or owner revocation,
 * and keeping OAuth credentials strictly server-side.
 */
export async function proxyGoogleDriveStream(
  req: Request,
  res: Response,
  accessToken: string,
  driveFileId: string,
  fallbackMimeType = 'video/mp4',
  context?: {
    movieId: number;
    roomId?: number;
    refreshAccessToken?: () => Promise<string | null>;
  }
): Promise<void> {
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(driveFileId)) {
    res.status(400).json({ error: 'Invalid Drive file ID.' });
    return;
  }

  if (activeStreams.size >= MAX_CONCURRENT_STREAMS) {
    res.status(503).json({ error: 'Streaming capacity reached. Please retry in a moment.' });
    return;
  }

  const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
  const fetchDriveUpstream = async (token: string, signal: AbortSignal) => {
    const upstreamHeaders: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Range: capByteRangeHeader(rangeHeader),
    };
    return fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media&supportsAllDrives=true`,
      { headers: upstreamHeaders, signal }
    );
  };

  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), 45_000);

  let upstream: globalThis.Response;
  try {
    upstream = await fetchDriveUpstream(accessToken, abortController.signal);
    if (upstream.status === 401 && context?.refreshAccessToken) {
      const freshToken = await context.refreshAccessToken();
      if (freshToken) {
        await upstream.body?.cancel().catch(() => undefined);
        upstream = await fetchDriveUpstream(freshToken, abortController.signal);
      }
    }
  } catch {
    clearTimeout(timeout);
    if (!res.headersSent) {
      res.status(504).json({ error: 'Upstream Google Drive stream timed out.' });
    }
    return;
  }
  clearTimeout(timeout);

  if (!upstream.ok && upstream.status !== 206) {
    if (upstream.status === 401 || upstream.status === 403) {
      res.status(403).json({
        error: 'Google Drive stream authorization expired or quota restricted. The movie owner must reauthorize Google Drive.',
      });
      return;
    }
    if (upstream.status === 429) {
      res.status(429).json({
        error: 'Google Drive bandwidth quota temporarily exceeded for this file. Please try again later.',
      });
      return;
    }
    if (upstream.status === 416) {
      res.status(416).end();
      return;
    }
    res.status(502).json({ error: 'Upstream Google Drive stream unavailable.' });
    return;
  }

  const upstreamCt = upstream.headers.get('content-type');
  const contentType =
    upstreamCt && upstreamCt !== 'application/octet-stream' ? upstreamCt : fallbackMimeType;
  const contentLength = upstream.headers.get('content-length');
  const contentRange = upstream.headers.get('content-range');

  res.status(upstream.status);
  res.setHeader('Content-Type', contentType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, no-store');
  if (contentLength) res.setHeader('Content-Length', contentLength);
  if (contentRange) res.setHeader('Content-Range', contentRange);

  if (!upstream.body || req.method === 'HEAD') {
    await upstream.body?.cancel().catch(() => undefined);
    res.end();
    return;
  }

  const nodeStream = Readable.fromWeb(upstream.body as unknown as import('node:stream/web').ReadableStream);
  const streamId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const cleanup = () => {
    activeStreams.delete(streamId);
    if (!nodeStream.destroyed) nodeStream.destroy();
    abortController.abort();
  };

  if (context) {
    activeStreams.set(streamId, {
      id: streamId,
      movieId: context.movieId,
      roomId: context.roomId,
      abort: () => {
        cleanup();
        if (!res.writableEnded) res.end();
      },
    });
  }

  req.on('close', cleanup);
  res.on('finish', cleanup);
  nodeStream.on('error', () => {
    cleanup();
    if (!res.headersSent) {
      res.status(502).end();
    } else if (!res.writableEnded) {
      res.end();
    }
  });
  nodeStream.pipe(res);
}

/**
 * Proxies byte-range video streaming from a validated HTTPS open-cinema or user-supplied
 * direct video URL while preserving HTTP 206 Partial Content seeking inside Discord's iframe.
 */
export async function proxyRemoteVideoStream(
  req: Request,
  res: Response,
  remoteUrl: string,
  fallbackMimeType = 'video/mp4',
  context?: { movieId: number; roomId?: number }
): Promise<boolean> {
  if (!isSafeMediaUrl(remoteUrl) || !remoteUrl.startsWith('https://')) {
    return false;
  }

  if (activeStreams.size >= MAX_CONCURRENT_STREAMS) {
    res.status(503).json({ error: 'Streaming capacity reached. Please retry in a moment.' });
    return true;
  }

  const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
  const upstreamHeaders: Record<string, string> = {
    'User-Agent': 'WatchPartyActivity/1.0',
    Range: capByteRangeHeader(rangeHeader),
  };

  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), 30_000);

  let upstream: globalThis.Response;
  try {
    upstream = await fetch(remoteUrl, {
      headers: upstreamHeaders,
      redirect: 'follow',
      signal: abortController.signal,
    });
  } catch {
    clearTimeout(timeout);
    return false;
  }
  clearTimeout(timeout);

  if (!upstream.ok && upstream.status !== 206) {
    if (upstream.status === 416) {
      res.status(416).end();
      return true;
    }
    return false;
  }

  const contentType = upstream.headers.get('content-type') || fallbackMimeType;
  const contentLength = upstream.headers.get('content-length');
  const contentRange = upstream.headers.get('content-range');

  res.status(upstream.status);
  res.setHeader('Content-Type', contentType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  if (contentLength) res.setHeader('Content-Length', contentLength);
  if (contentRange) res.setHeader('Content-Range', contentRange);

  if (!upstream.body) {
    res.end();
    return true;
  }

  const nodeStream = Readable.fromWeb(upstream.body as unknown as import('node:stream/web').ReadableStream);
  const streamId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const cleanup = () => {
    activeStreams.delete(streamId);
    if (!nodeStream.destroyed) nodeStream.destroy();
    abortController.abort();
  };

  if (context) {
    activeStreams.set(streamId, {
      id: streamId,
      movieId: context.movieId,
      roomId: context.roomId,
      abort: () => {
        cleanup();
        if (!res.writableEnded) res.end();
      },
    });
  }

  req.on('close', cleanup);
  res.on('finish', cleanup);
  nodeStream.on('error', () => {
    cleanup();
    if (!res.headersSent) {
      res.status(502).end();
    } else if (!res.writableEnded) {
      res.end();
    }
  });
  nodeStream.pipe(res);
  return true;
}

/**
 * Proxies safe HTTPS poster/avatar images through our own origin so Discord's iframe CSP
 * does not block external poster or avatar domains.
 */
export async function proxyRemoteImage(res: Response, imageUrl: string): Promise<void> {
  if (!isSafeMediaUrl(imageUrl) || !imageUrl.startsWith('https://')) {
    res.status(400).json({ error: 'Invalid image URL.' });
    return;
  }
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), 12_000);
  try {
    const upstream = await fetch(imageUrl, {
      headers: { 'User-Agent': 'WatchPartyActivity/1.0' },
      redirect: 'follow',
      signal: abortController.signal,
    });
    clearTimeout(timeout);
    if (!upstream.ok) {
      res.status(404).end();
      return;
    }
    const ct = upstream.headers.get('content-type') || '';
    if (!ct.toLowerCase().startsWith('image/')) {
      res.status(415).end();
      return;
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.setHeader('Content-Type', ct);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.status(200).send(buf);
  } catch {
    clearTimeout(timeout);
    if (!res.headersSent) res.status(502).end();
  }
}

/**
 * Serves built-in Open Cinema MP4 files with full HTTP 206 Partial Content byte-range seeking
 * and active stream cancellation tracking.
 */
export function streamLocalMediaFile(
  req: Request,
  res: Response,
  absoluteFilePath: string,
  context?: { movieId: number; roomId?: number }
): void {
  const mediaRoot = path.resolve(process.cwd(), 'public', 'media');
  const resolved = path.resolve(absoluteFilePath);
  if (!resolved.startsWith(mediaRoot + path.sep) || !fs.existsSync(resolved)) {
    res.status(404).json({ error: 'Media stream not found.' });
    return;
  }

  if (activeStreams.size >= MAX_CONCURRENT_STREAMS) {
    res.status(503).json({ error: 'Streaming capacity reached. Please retry in a moment.' });
    return;
  }

  const stat = fs.statSync(resolved);
  const fileSize = stat.size;
  const range = req.headers.range;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Cache-Control', 'public, max-age=3600');

  const attachTracking = (stream: fs.ReadStream) => {
    const streamId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const cleanup = () => {
      activeStreams.delete(streamId);
      if (!stream.destroyed) stream.destroy();
    };
    if (context) {
      activeStreams.set(streamId, {
        id: streamId,
        movieId: context.movieId,
        roomId: context.roomId,
        abort: () => {
          cleanup();
          if (!res.writableEnded) res.end();
        },
      });
    }
    req.on('close', cleanup);
    res.on('finish', cleanup);
    stream.pipe(res);
  };

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!match) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    const start = match[1] ? Number.parseInt(match[1], 10) : 0;
    const end = match[2]
      ? Math.min(Number.parseInt(match[2], 10), fileSize - 1)
      : Math.min(start + 1024 * 1024 - 1, fileSize - 1);

    if (Number.isNaN(start) || Number.isNaN(end) || start >= fileSize || start > end) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }

    const chunkSize = end - start + 1;
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
    res.setHeader('Content-Length', String(chunkSize));

    const stream = fs.createReadStream(resolved, { start, end });
    attachTracking(stream);
    return;
  }

  res.status(200);
  res.setHeader('Content-Length', String(fileSize));
  const stream = fs.createReadStream(resolved);
  attachTracking(stream);
}

const moduleRequire = createRequire(import.meta.url);

export function resolveFfmpegBinary(): string | null {
  const envPath = process.env.FFMPEG_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;
  try {
    const staticPath = moduleRequire('ffmpeg-static') as string | null;
    if (typeof staticPath === 'string' && staticPath && fs.existsSync(staticPath)) {
      return staticPath;
    }
  } catch {
    // ffmpeg-static may be excluded in serverless bundles
  }
  return null;
}

export type TranscodeSource =
  | { type: 'drive'; driveFileId: string; accessToken: string }
  | { type: 'remote'; url: string }
  | { type: 'local'; filePath: string };

/**
 * Remuxes video (`-c:v copy`) and transcodes incompatible audio (e.g. AC-3 / E-AC-3 / DTS / FLAC)
 * into browser-compatible stereo AAC inside fragmented MP4 (`video/mp4`) for Website & Discord Activity.
 */
export function streamTranscodedAacStream(
  req: Request,
  res: Response,
  source: TranscodeSource,
  startSec = 0,
  context?: { movieId: number; roomId?: number }
): boolean {
  const ffmpegBin = resolveFfmpegBinary();
  if (!ffmpegBin) return false;

  if (activeStreams.size >= MAX_CONCURRENT_STREAMS) {
    res.status(503).json({ error: 'Streaming capacity reached. Please retry in a moment.' });
    return true;
  }

  const args: string[] = ['-hide_banner', '-loglevel', 'error'];
  if (source.type === 'drive') {
    args.push('-headers', `Authorization: Bearer ${source.accessToken}\r\n`);
  }
  if (Number.isFinite(startSec) && startSec > 0.5) {
    args.push('-ss', String(Math.floor(startSec)));
  }

  const inputTarget =
    source.type === 'drive'
      ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(source.driveFileId)}?alt=media&supportsAllDrives=true`
      : source.type === 'remote'
        ? source.url
        : source.filePath;

  args.push(
    '-i',
    inputTarget,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    '-ac',
    '2',
    '-b:a',
    '192k',
    '-movflags',
    'frag_keyframe+empty_moov+default_base_moof',
    '-f',
    'mp4',
    'pipe:1'
  );

  res.status(200);
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

  if (req.method === 'HEAD') {
    res.end();
    return true;
  }

  const proc = spawn(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const streamId = `ff-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const cleanup = () => {
    activeStreams.delete(streamId);
    if (!proc.killed) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Ignore already-exited process
      }
    }
  };

  if (context) {
    activeStreams.set(streamId, {
      id: streamId,
      movieId: context.movieId,
      roomId: context.roomId,
      abort: () => {
        cleanup();
        if (!res.writableEnded) res.end();
      },
    });
  }

  req.on('close', cleanup);
  res.on('finish', cleanup);
  proc.on('error', () => {
    cleanup();
    if (!res.headersSent) {
      res.status(502).end();
    } else if (!res.writableEnded) {
      res.end();
    }
  });
  proc.stdout.pipe(res);
  return true;
}
