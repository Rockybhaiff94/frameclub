import fs from 'node:fs';
import http from 'node:http';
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
  streamKey?: string;
  abort: () => void;
}

const activeStreams = new Map<string, ActiveStreamHandle>();

interface CachedRangeEntry {
  cacheKey: string;
  start: number;
  end: number;
  totalSize: number | null;
  contentType: string;
  data: Buffer;
  cachedAt: number;
}

const RANGE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_RANGE_CACHE_ENTRY_BYTES = 512 * 1024;
const MAX_TOTAL_RANGE_CACHE_BYTES = 12 * 1024 * 1024;
const rangeCache = new Map<string, CachedRangeEntry>();
let rangeCacheTotalBytes = 0;

function getRangeCacheSourceKey(source: Exclude<TranscodeSource, { type: 'local' }>): string {
  return source.type === 'drive' ? `drive:${source.driveFileId}` : `remote:${source.url}`;
}

function parseByteRange(rangeHeader: string | undefined): { start: number; end: number | null } | null {
  if (!rangeHeader) return null;
  const m = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : null;
  if (!Number.isFinite(start) || start < 0) return null;
  if (end !== null && (!Number.isFinite(end) || end < start)) return null;
  return { start, end };
}

function findCachedRangeSlice(
  sourceKey: string,
  reqStart: number,
  reqEnd: number | null
): { status: 206; headers: Record<string, string>; body: Buffer } | null {
  const now = Date.now();
  for (const [k, entry] of rangeCache.entries()) {
    if (now - entry.cachedAt > RANGE_CACHE_TTL_MS) {
      rangeCache.delete(k);
      rangeCacheTotalBytes = Math.max(0, rangeCacheTotalBytes - entry.data.length);
      continue;
    }
    if (entry.cacheKey !== sourceKey) continue;
    const effectiveEnd = reqEnd ?? Math.min(entry.end, reqStart + MAX_RANGE_CACHE_ENTRY_BYTES - 1);
    if (reqStart >= entry.start && effectiveEnd <= entry.end && effectiveEnd >= reqStart) {
      const slice = entry.data.subarray(reqStart - entry.start, effectiveEnd - entry.start + 1);
      const totalStr = entry.totalSize !== null ? String(entry.totalSize) : '*';
      // Refresh LRU order
      rangeCache.delete(k);
      rangeCache.set(k, entry);
      return {
        status: 206,
        headers: {
          'content-type': entry.contentType,
          'content-length': String(slice.length),
          'content-range': `bytes ${reqStart}-${effectiveEnd}/${totalStr}`,
          'accept-ranges': 'bytes',
        },
        body: slice,
      };
    }
  }
  return null;
}

function putCachedRangeEntry(
  sourceKey: string,
  start: number,
  end: number,
  totalSize: number | null,
  contentType: string,
  data: Buffer
): void {
  if (data.length === 0 || data.length > MAX_RANGE_CACHE_ENTRY_BYTES) return;
  const key = `${sourceKey}:${start}-${end}`;
  const existing = rangeCache.get(key);
  if (existing) {
    rangeCacheTotalBytes = Math.max(0, rangeCacheTotalBytes - existing.data.length);
    rangeCache.delete(key);
  }
  while (rangeCacheTotalBytes + data.length > MAX_TOTAL_RANGE_CACHE_BYTES && rangeCache.size > 0) {
    const oldestKey = rangeCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = rangeCache.get(oldestKey);
    rangeCache.delete(oldestKey);
    if (oldest) {
      rangeCacheTotalBytes = Math.max(0, rangeCacheTotalBytes - oldest.data.length);
    }
  }
  rangeCache.set(key, {
    cacheKey: sourceKey,
    start,
    end,
    totalSize,
    contentType,
    data,
    cachedAt: Date.now(),
  });
  rangeCacheTotalBytes += data.length;
}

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
  const onPreHeadersDisconnect = () => {
    if (!res.writableFinished) abortController.abort();
  };
  res.on('close', onPreHeadersDisconnect);
  const timeout = setTimeout(() => abortController.abort(), 45_000);

  let upstream: globalThis.Response | null = null;
  let activeToken = accessToken;
  let refreshedOnce = false;
  const maxAttempts = 3;
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        upstream = await fetchDriveUpstream(activeToken, abortController.signal);
        if (upstream.status === 401 && !refreshedOnce && context?.refreshAccessToken) {
          refreshedOnce = true;
          const freshToken = await context.refreshAccessToken();
          if (freshToken) {
            activeToken = freshToken;
            await upstream.body?.cancel().catch(() => undefined);
            upstream = await fetchDriveUpstream(activeToken, abortController.signal);
          }
        }
        const isTransientStatus = upstream.status === 429 || upstream.status >= 500;
        if (!isTransientStatus || attempt === maxAttempts || abortController.signal.aborted) {
          break;
        }
        await upstream.body?.cancel().catch(() => undefined);
      } catch (err) {
        if (attempt === maxAttempts || abortController.signal.aborted) {
          throw err;
        }
      }
      await new Promise<void>((resolve) => {
        const delayTimer = setTimeout(resolve, 250 * attempt);
        abortController.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(delayTimer);
            resolve();
          },
          { once: true }
        );
      });
      if (abortController.signal.aborted) {
        throw new Error('Aborted');
      }
    }
    if (!upstream) {
      throw new Error('Upstream Google Drive stream unavailable');
    }
  } catch {
    clearTimeout(timeout);
    res.removeListener('close', onPreHeadersDisconnect);
    if (!res.headersSent) {
      res.status(504).json({ error: 'Upstream Google Drive stream timed out.' });
    }
    return;
  }
  clearTimeout(timeout);
  res.removeListener('close', onPreHeadersDisconnect);

  if (!upstream.ok && upstream.status !== 206) {
    const errText = await upstream.text().catch(() => '');
    let errReason = '';
    try {
      const parsed = JSON.parse(errText) as { error?: { errors?: { reason?: string }[] } };
      errReason = parsed?.error?.errors?.[0]?.reason || '';
    } catch {
      // Non-JSON error body
    }
    console.warn(
      `Drive stream upstream error: movieId=${context?.movieId ?? 'unknown'} driveFileId=${driveFileId} status=${upstream.status} reason=${errReason || 'unknown'}`
    );

    if (upstream.status === 401) {
      res.status(401).json({
        error: 'Publisher Google Drive authorization expired. The publisher must reconnect Google Drive.',
      });
      return;
    }
    if (upstream.status === 403) {
      const isQuota = /quota|rateLimit/i.test(errReason);
      const isDownloadRestricted = /cannotDownload|insufficientFilePermissions|forbidden/i.test(errReason);
      if (isQuota) {
        res.status(429).json({
          error: 'Google Drive download quota or rate limit exceeded for this file. Please try again later.',
        });
        return;
      }
      if (isDownloadRestricted) {
        res.status(403).json({
          error: 'Google Drive file permissions or download restrictions prevent streaming this file.',
        });
        return;
      }
      res.status(403).json({
        error: 'Access to this Google Drive file was denied. Check file sharing permissions or download restrictions.',
      });
      return;
    }
    if (upstream.status === 429) {
      res.status(429).json({
        error: 'Google Drive bandwidth quota temporarily exceeded for this file. Please try again later.',
      });
      return;
    }
    if (upstream.status === 404) {
      res.status(404).json({
        error: 'Source video file was not found on Google Drive or sharing access was removed.',
      });
      return;
    }
    if (upstream.status === 416) {
      res.status(416).end();
      return;
    }
    if (upstream.status >= 500) {
      res.status(502).json({ error: 'Google Drive upstream service is temporarily unavailable. Please retry.' });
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

  const onDisconnect = () => {
    if (!res.writableFinished) cleanup();
  };
  res.on('close', onDisconnect);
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
    if (upstream.status === 404) {
      res.status(404).json({
        error: 'Source video file was not found or is no longer accessible.',
      });
      return true;
    }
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

  const onDisconnect = () => {
    if (!res.writableFinished) cleanup();
  };
  res.on('close', onDisconnect);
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
    const onDisconnect = () => {
      if (!res.writableFinished) cleanup();
    };
    res.on('close', onDisconnect);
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

const moduleRequire =
  typeof import.meta !== 'undefined' && typeof import.meta.url === 'string'
    ? createRequire(import.meta.url)
    : null;

export function resolveFfmpegBinary(): string | null {
  const envPath = process.env.FFMPEG_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;
  if (!moduleRequire) return null;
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
  | {
      type: 'drive';
      driveFileId: string;
      accessToken: string;
      refreshAccessToken?: () => Promise<string | null>;
    }
  | { type: 'remote'; url: string }
  | { type: 'local'; filePath: string };

export interface ProbedAudioTrackInfo {
  index: number;
  streamIndex: number;
  codec: string;
  sampleRate: number;
  channels: number;
  channelLayout: string;
  language: string | null;
  title: string | null;
  label: string;
  browserSupported: boolean;
}

export interface MediaProbeSummary {
  container: string;
  videoCodec: string | null;
  videoProfile: string | null;
  pixelFormat: string | null;
  bitDepth: number | null;
  fps: number | null;
  width: number | null;
  height: number | null;
  videoBrowserSupported: boolean;
  containerBrowserSupported: boolean;
  needsVideoTranscode: boolean;
  needsAudioTranscode: boolean;
  needsContainerRemux: boolean;
  compatibilityReasons: string[];
  audioTracks: ProbedAudioTrackInfo[];
  probedAt: number;
}

const BROWSER_NATIVE_AUDIO_CODECS = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);
const BROWSER_NATIVE_VIDEO_CODECS = new Set(['h264', 'vp8', 'vp9', 'av1']);
const BROWSER_NATIVE_PIXEL_FORMATS = new Set(['yuv420p', 'yuvj420p', 'nv12']);

export function classifyVideoCompatibility(input: {
  videoCodec: string | null;
  videoProfile: string | null;
  pixelFormat: string | null;
  bitDepth: number | null;
}): { videoBrowserSupported: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const codec = input.videoCodec?.toLowerCase() ?? null;
  const profile = input.videoProfile ?? '';
  const pixFmt = input.pixelFormat?.toLowerCase() ?? '';
  const bitDepth = input.bitDepth ?? 8;

  if (!codec) {
    return { videoBrowserSupported: true, reasons };
  }

  if (!BROWSER_NATIVE_VIDEO_CODECS.has(codec)) {
    reasons.push(`Video codec "${codec}" is not natively supported in browsers`);
  }

  const isHighBitDepth =
    bitDepth > 8 ||
    /(?:10|12)(?:le|be)|p010|p012/i.test(pixFmt) ||
    /\b(?:high\s*10|main\s*10|rext|high\s*4:2:2|high\s*4:4:4)\b/i.test(profile);
  if (isHighBitDepth) {
    reasons.push(
      `${bitDepth > 8 ? `${bitDepth}-bit` : 'High bit-depth'} video (${profile || pixFmt || codec}) requires 8-bit H.264 transcoding`
    );
  } else if (pixFmt && !BROWSER_NATIVE_PIXEL_FORMATS.has(pixFmt)) {
    reasons.push(`Pixel format "${pixFmt}" requires yuv420p transcoding`);
  }

  return {
    videoBrowserSupported: reasons.length === 0,
    reasons,
  };
}

const ISO639_LABELS: Record<string, string> = {
  hin: 'Hindi',
  hi: 'Hindi',
  eng: 'English',
  en: 'English',
  jpn: 'Japanese',
  ja: 'Japanese',
  spa: 'Spanish',
  es: 'Spanish',
  fra: 'French',
  fre: 'French',
  fr: 'French',
  kor: 'Korean',
  ko: 'Korean',
  tam: 'Tamil',
  ta: 'Tamil',
  tel: 'Telugu',
  te: 'Telugu',
};

export function formatProbedAudioLabel(
  audioIdx: number,
  codec: string,
  channels: number,
  language: string | null,
  title: string | null
): string {
  const langName = language ? ISO639_LABELS[language.toLowerCase()] || language.toUpperCase() : null;
  const cleanTitle = title?.trim() || null;
  const baseName =
    langName && cleanTitle && !cleanTitle.toLowerCase().startsWith(langName.toLowerCase())
      ? `${langName} — ${cleanTitle}`
      : cleanTitle || langName || `Audio Track ${audioIdx + 1}`;
  const chTag = channels >= 6 ? '5.1' : channels === 2 ? 'Stereo' : channels === 1 ? 'Mono' : `${channels}ch`;
  return `${baseName} (${codec.toUpperCase()} ${chTag})`;
}

/**
 * Parses FFmpeg stderr stream discovery output (`Input #0, ...`) into structured
 * video and multi-language audio metadata (including track indices and titles).
 */
export function parseFfmpegProbeOutput(output: string): MediaProbeSummary {
  const containerMatch = /Input #0,\s*([^,\r\n]+(?:,[^,\r\n]+)?)\s*,\s*from/i.exec(output);
  const container = containerMatch ? containerMatch[1].trim() : 'unknown';

  let videoCodec: string | null = null;
  let videoProfile: string | null = null;
  let pixelFormat: string | null = null;
  let bitDepth: number | null = null;
  let fps: number | null = null;
  let width: number | null = null;
  let height: number | null = null;
  const audioTracks: ProbedAudioTrackInfo[] = [];

  const lines = output.split(/\r?\n/);
  let currentAudio: ProbedAudioTrackInfo | null = null;
  let inAudioMetadata = false;

  for (const rawLine of lines) {
    const streamMatch = /^\s*Stream #0:(\d+)(?:\(([^)]+)\))?(?:\[[^\]]+\])?:\s*(Video|Audio):\s*(.+)$/i.exec(
      rawLine
    );
    if (streamMatch) {
      inAudioMetadata = false;
      currentAudio = null;
      const streamIndex = Number.parseInt(streamMatch[1], 10);
      const langRaw = streamMatch[2]?.trim() || null;
      const language = langRaw && langRaw.toLowerCase() !== 'und' ? langRaw.toLowerCase() : null;
      const kind = streamMatch[3].toLowerCase();
      const desc = streamMatch[4];

      if (kind === 'video' && !videoCodec) {
        const vCodecMatch = /^([a-zA-Z0-9_]+)/.exec(desc.trim());
        videoCodec = vCodecMatch ? vCodecMatch[1].toLowerCase() : null;
        // Extract profile like (High), (High 10), (Main 10), skipping FourCC tags like (avc1 / 0x...)
        const profileMatch = /^[a-zA-Z0-9_]+\s*\(([^)]+)\)/.exec(desc.trim());
        if (profileMatch && !/0x[0-9a-f]+/i.test(profileMatch[1])) {
          videoProfile = profileMatch[1].trim();
        }
        const pixMatch = /\b((?:yuv|yuvj|nv|p0|gbrp|rgb|bgr)[a-z0-9_]*)\b/i.exec(desc);
        if (pixMatch) {
          pixelFormat = pixMatch[1].toLowerCase();
        }
        if (/(?:12le|12be|p012)/i.test(pixelFormat || '')) {
          bitDepth = 12;
        } else if (
          /(?:10le|10be|p010)/i.test(pixelFormat || '') ||
          /\b(?:high\s*10|main\s*10)\b/i.test(videoProfile || '')
        ) {
          bitDepth = 10;
        } else if (pixelFormat || videoCodec) {
          bitDepth = 8;
        }
        const fpsMatch = /\b(\d+(?:\.\d+)?)\s*(?:fps|tbr)\b/i.exec(desc);
        if (fpsMatch) {
          const parsedFps = Number.parseFloat(fpsMatch[1]);
          if (Number.isFinite(parsedFps) && parsedFps > 0) fps = parsedFps;
        }
        const dimMatch = /\b(\d{3,5})x(\d{3,5})\b/.exec(desc);
        if (dimMatch) {
          width = Number.parseInt(dimMatch[1], 10);
          height = Number.parseInt(dimMatch[2], 10);
        }
      } else if (kind === 'audio') {
        const parts = desc.split(',').map((p) => p.trim());
        const codecMatch = /^([a-zA-Z0-9_]+)/.exec(parts[0] || '');
        const codec = codecMatch ? codecMatch[1].toLowerCase() : 'unknown';
        const srMatch = /(\d+)\s*Hz/i.exec(desc);
        const sampleRate = srMatch ? Number.parseInt(srMatch[1], 10) : 48000;
        const chPart = parts[2] || '';
        const channels = /\b(5\.1|6 channels)\b/i.test(chPart)
          ? 6
          : /\b7\.1\b/i.test(chPart)
            ? 8
            : /\bmono\b/i.test(chPart)
              ? 1
              : /\bstereo\b/i.test(chPart)
                ? 2
                : 2;
        const channelLayout = chPart || (channels === 6 ? '5.1' : channels === 1 ? 'mono' : 'stereo');
        const idx = audioTracks.length;
        const track: ProbedAudioTrackInfo = {
          index: idx,
          streamIndex,
          codec,
          sampleRate,
          channels,
          channelLayout,
          language,
          title: null,
          label: formatProbedAudioLabel(idx, codec, channels, language, null),
          browserSupported: BROWSER_NATIVE_AUDIO_CODECS.has(codec) && channels <= 2,
        };
        audioTracks.push(track);
        currentAudio = track;
      }
      continue;
    }

    if (currentAudio) {
      if (/^\s*Metadata:/i.test(rawLine)) {
        inAudioMetadata = true;
        continue;
      }
      if (inAudioMetadata) {
        const metaMatch = /^\s+([a-zA-Z0-9_-]+)\s*:\s*(.+)$/.exec(rawLine);
        if (metaMatch) {
          const key = metaMatch[1].toLowerCase();
          const val = metaMatch[2].trim();
          if (key === 'title' && val) {
            currentAudio.title = val;
            currentAudio.label = formatProbedAudioLabel(
              currentAudio.index,
              currentAudio.codec,
              currentAudio.channels,
              currentAudio.language,
              val
            );
          } else if (key === 'language' && val && val.toLowerCase() !== 'und' && !currentAudio.language) {
            currentAudio.language = val.toLowerCase();
            currentAudio.label = formatProbedAudioLabel(
              currentAudio.index,
              currentAudio.codec,
              currentAudio.channels,
              currentAudio.language,
              currentAudio.title
            );
          }
        } else {
          inAudioMetadata = false;
        }
      }
    }
  }

  const videoCompat = classifyVideoCompatibility({
    videoCodec,
    videoProfile,
    pixelFormat,
    bitDepth,
  });
  const containerBrowserSupported = !/avi|flv|mpegts|asf/i.test(container);
  const needsAudioTranscode = audioTracks.some((t) => !t.browserSupported);
  const needsContainerRemux = !containerBrowserSupported;
  const compatibilityReasons = [...videoCompat.reasons];
  if (needsAudioTranscode) {
    compatibilityReasons.push('Audio track requires AAC stereo transcoding');
  }
  if (needsContainerRemux) {
    compatibilityReasons.push(`Container "${container}" requires fragmented MP4 remuxing`);
  }

  return {
    container,
    videoCodec,
    videoProfile,
    pixelFormat,
    bitDepth,
    fps,
    width,
    height,
    videoBrowserSupported: videoCompat.videoBrowserSupported,
    containerBrowserSupported,
    needsVideoTranscode: !videoCompat.videoBrowserSupported,
    needsAudioTranscode,
    needsContainerRemux,
    compatibilityReasons,
    audioTracks,
    probedAt: Date.now(),
  };
}

const mediaProbeCache = new Map<string, MediaProbeSummary>();

export function getCachedMediaProbe(cacheKey: string): MediaProbeSummary | null {
  const cached = mediaProbeCache.get(cacheKey);
  if (!cached) return null;
  if (Date.now() - cached.probedAt > 15 * 60 * 1000) {
    mediaProbeCache.delete(cacheKey);
    return null;
  }
  return cached;
}

function buildSourceUrl(source: Exclude<TranscodeSource, { type: 'local' }>): string {
  return source.type === 'drive'
    ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(source.driveFileId)}?alt=media&supportsAllDrives=true`
    : source.url;
}

function redactAuthHeader(text: string): string {
  return text.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');
}

async function fetchSourceProbeBuffer(
  source: Exclude<TranscodeSource, { type: 'local' }>,
  maxBytes = 2 * 1024 * 1024
): Promise<Buffer | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const doFetch = async () => {
      const headers: Record<string, string> = {
        Range: `bytes=0-${maxBytes - 1}`,
      };
      if (source.type === 'drive') {
        headers.Authorization = `Bearer ${source.accessToken}`;
      }
      return fetch(buildSourceUrl(source), {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
    };

    let resp = await doFetch();
    if (resp.status === 401 && source.type === 'drive' && source.refreshAccessToken) {
      const fresh = await source.refreshAccessToken().catch(() => null);
      if (fresh) {
        source.accessToken = fresh;
        resp = await doFetch();
      }
    }
    if (!resp.ok && resp.status !== 206) {
      console.warn(`Media probe upstream HTTP ${resp.status} for ${source.type}`);
      return null;
    }
    const reader = resp.body?.getReader();
    if (!reader) {
      const ab = await resp.arrayBuffer();
      return Buffer.from(ab.slice(0, maxBytes));
    }
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const buf = Buffer.from(value);
      chunks.push(buf);
      total += buf.length;
    }
    void reader.cancel().catch(() => {});
    return Buffer.concat(chunks, Math.min(total, maxBytes));
  } catch (err) {
    console.warn(`Media probe upstream fetch error for ${source.type}:`, (err as Error)?.message || err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function probeMediaStreams(
  source: TranscodeSource,
  cacheKey: string
): Promise<MediaProbeSummary | null> {
  const existing = getCachedMediaProbe(cacheKey);
  if (existing) return existing;

  const ffmpegBin = resolveFfmpegBinary();
  if (!ffmpegBin) return null;

  let probeInputBuffer: Buffer | null = null;
  const args: string[] = ['-hide_banner'];
  if (source.type === 'local') {
    args.push('-i', source.filePath);
  } else {
    // Feed initial bytes via Node fetch -> pipe:0 so ffmpeg does not depend on static TLS/CA bundles.
    probeInputBuffer = await fetchSourceProbeBuffer(source);
    if (!probeInputBuffer || probeInputBuffer.length === 0) return null;
    args.push('-i', 'pipe:0');
  }

  const probeText = await new Promise<string>((resolve) => {
    const proc = spawn(ffmpegBin, args, {
      stdio: probeInputBuffer ? ['pipe', 'ignore', 'pipe'] : ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Ignore
      }
      resolve(stderr);
    }, 15_000);

    if (probeInputBuffer && proc.stdin) {
      proc.stdin.on('error', () => {
        // Ignore EPIPE when ffmpeg exits after reading container header
      });
      proc.stdin.end(probeInputBuffer);
    }

    proc.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.includes('At least one output file must be specified') || stderr.length > 32_768) {
        clearTimeout(timer);
        try {
          proc.kill('SIGKILL');
        } catch {
          // Ignore
        }
        resolve(stderr);
      }
    });
    proc.on('close', () => {
      clearTimeout(timer);
      resolve(stderr);
    });
    proc.on('error', () => {
      clearTimeout(timer);
      resolve(stderr);
    });
  });

  if (!probeText || !/Input #0,/i.test(probeText)) {
    if (probeText.trim()) {
      console.warn(`Media probe failed (${cacheKey}): ${redactAuthHeader(probeText.trim()).slice(-280)}`);
    }
    return null;
  }
  const summary = parseFfmpegProbeOutput(probeText);
  mediaProbeCache.set(cacheKey, summary);
  return summary;
}

/**
 * Remuxes video (`-c:v copy`) and converts incompatible audio (e.g. AC-3 / E-AC-3 / DTS / FLAC)
 * into browser-compatible stereo AAC inside fragmented MP4 (`video/mp4`) for Website & Discord Activity.
 * Preserves selectable multi-language audio tracks via `audioTrackIndex`.
 */
async function startLoopbackRangeProxy(
  source: Exclude<TranscodeSource, { type: 'local' }>,
  parentSignal: AbortSignal
): Promise<{ url: string; close: () => void }> {
  const tokenPath = `/src-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const sockets = new Set<import('node:net').Socket>();
  let refreshInFlight: Promise<string | null> | null = null;

  const refreshTokenOnce = async (): Promise<string | null> => {
    if (source.type !== 'drive' || !source.refreshAccessToken) return null;
    if (!refreshInFlight) {
      refreshInFlight = source
        .refreshAccessToken()
        .then((fresh) => {
          if (fresh) source.accessToken = fresh;
          return fresh;
        })
        .catch(() => null)
        .finally(() => {
          refreshInFlight = null;
        });
    }
    return refreshInFlight;
  };

  const server = http.createServer(async (proxyReq, proxyRes) => {
    if (proxyReq.url !== tokenPath) {
      proxyRes.writeHead(404);
      proxyRes.end();
      return;
    }

    const reqController = new AbortController();
    const onParentAbort = () => reqController.abort();
    if (parentSignal.aborted) {
      reqController.abort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
    proxyRes.on('close', () => {
      if (!proxyRes.writableFinished) reqController.abort();
    });

    try {
      const sourceKey = getRangeCacheSourceKey(source);
      const parsedReqRange =
        proxyReq.method !== 'HEAD' ? parseByteRange(proxyReq.headers.range) : null;
      if (parsedReqRange) {
        const cached = findCachedRangeSlice(sourceKey, parsedReqRange.start, parsedReqRange.end);
        if (cached) {
          proxyRes.writeHead(cached.status, cached.headers);
          proxyRes.end(cached.body);
          return;
        }
      }

      const doFetch = async () => {
        const headers: Record<string, string> = {};
        if (source.type === 'drive') {
          headers.Authorization = `Bearer ${source.accessToken}`;
        }
        if (typeof proxyReq.headers.range === 'string' && proxyReq.headers.range) {
          headers.Range = proxyReq.headers.range;
        }
        const attemptController = new AbortController();
        const headerTimeout = setTimeout(() => attemptController.abort(), 20_000);
        const onReqAbort = () => attemptController.abort();
        if (reqController.signal.aborted) {
          attemptController.abort();
        } else {
          reqController.signal.addEventListener('abort', onReqAbort, { once: true });
        }
        try {
          return await fetch(buildSourceUrl(source), {
            method: proxyReq.method === 'HEAD' ? 'HEAD' : 'GET',
            headers,
            signal: attemptController.signal,
          });
        } finally {
          clearTimeout(headerTimeout);
          reqController.signal.removeEventListener('abort', onReqAbort);
        }
      };

      const fetchWithRetry = async (): Promise<globalThis.Response> => {
        let lastResp: globalThis.Response | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (reqController.signal.aborted) {
            throw new Error('Range request aborted');
          }
          try {
            let resp = await doFetch();
            if (resp.status === 401 && source.type === 'drive' && source.refreshAccessToken) {
              const fresh = await refreshTokenOnce();
              if (fresh) {
                resp = await doFetch();
              }
            }
            if ((resp.status === 429 || resp.status >= 500) && attempt < 2 && !reqController.signal.aborted) {
              await resp.body?.cancel().catch(() => {});
              await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
              continue;
            }
            return resp;
          } catch (err) {
            if (reqController.signal.aborted || attempt >= 2) throw err;
            await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
          }
        }
        return lastResp!;
      };

      const upstream = await fetchWithRetry();

      const respHeaders: Record<string, string> = {};
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
        const val = upstream.headers.get(h);
        if (val) respHeaders[h] = val;
      }
      if (!respHeaders['accept-ranges']) {
        respHeaders['accept-ranges'] = 'bytes';
      }

      proxyRes.writeHead(upstream.status, respHeaders);
      if (proxyReq.method === 'HEAD' || !upstream.body) {
        proxyRes.end();
        return;
      }

      // Cache small Range responses (<= 512 KB, e.g. MKV EBML headers & Cues seek tables)
      const crMatch = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(respHeaders['content-range'] || '');
      const crStart = crMatch ? Number(crMatch[1]) : null;
      const crEnd = crMatch ? Number(crMatch[2]) : null;
      const crTotal = crMatch && crMatch[3] !== '*' ? Number(crMatch[3]) : null;
      const shouldCache =
        upstream.status === 206 &&
        crStart !== null &&
        crEnd !== null &&
        crEnd - crStart + 1 <= MAX_RANGE_CACHE_ENTRY_BYTES;
      const cacheChunks: Buffer[] | null = shouldCache ? [] : null;
      let cacheBytes = 0;

      const nodeReadable = Readable.fromWeb(upstream.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>);
      let readInactivityTimer: ReturnType<typeof setTimeout> | null = null;
      const resetReadInactivity = () => {
        if (readInactivityTimer) clearTimeout(readInactivityTimer);
        readInactivityTimer = setTimeout(() => {
          nodeReadable.destroy(new Error('Upstream range read inactivity timeout'));
        }, 25_000);
      };
      resetReadInactivity();
      nodeReadable.on('data', resetReadInactivity);
      const clearReadTimer = () => {
        if (readInactivityTimer) {
          clearTimeout(readInactivityTimer);
          readInactivityTimer = null;
        }
      };
      nodeReadable.once('end', clearReadTimer);
      nodeReadable.once('close', clearReadTimer);

      if (cacheChunks) {
        nodeReadable.on('data', (chunk: Buffer) => {
          if (cacheBytes + chunk.length <= MAX_RANGE_CACHE_ENTRY_BYTES) {
            cacheChunks.push(Buffer.from(chunk));
            cacheBytes += chunk.length;
          }
        });
        nodeReadable.on('end', () => {
          if (crStart !== null && crEnd !== null && cacheBytes === crEnd - crStart + 1) {
            putCachedRangeEntry(
              sourceKey,
              crStart,
              crEnd,
              crTotal,
              respHeaders['content-type'] || 'application/octet-stream',
              Buffer.concat(cacheChunks, cacheBytes)
            );
          }
        });
      }
      nodeReadable.on('error', () => {
        if (!proxyRes.writableEnded) proxyRes.destroy();
      });
      proxyRes.on('close', () => {
        nodeReadable.destroy();
      });
      nodeReadable.pipe(proxyRes);
    } catch {
      if (!proxyRes.headersSent) {
        proxyRes.writeHead(502);
      }
      if (!proxyRes.writableEnded) {
        proxyRes.end();
      }
    } finally {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}${tokenPath}`,
    close: () => {
      for (const s of sockets) {
        try {
          s.destroy();
        } catch {
          // Ignore
        }
      }
      try {
        server.close();
      } catch {
        // Ignore
      }
    },
  };
}

export function streamTranscodedAacStream(
  req: Request,
  res: Response,
  source: TranscodeSource,
  startSec = 0,
  context?: {
    movieId: number;
    roomId?: number;
    audioTrackIndex?: number;
    copyAudioIfCompatible?: boolean;
    transcodeVideo?: boolean;
  }
): boolean {
  const ffmpegBin = resolveFfmpegBinary();
  if (!ffmpegBin) return false;

  if (activeStreams.size >= MAX_CONCURRENT_STREAMS) {
    res.status(503).json({ error: 'Streaming capacity reached. Please retry in a moment.' });
    return true;
  }

  if (req.method === 'HEAD') {
    res.status(200);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('X-FrameClub-Preflight', 'ok');
    res.setHeader('X-FrameClub-Video-Mode', context?.transcodeVideo ? 'h264-8bit' : 'copy');
    res.end();
    return true;
  }

  const audioTrackIdx = Math.max(0, Math.floor(context?.audioTrackIndex ?? 0));
  const streamId = `ff-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const streamKey = context ? `compat:${context.movieId}:${context.roomId ?? 'anon'}` : undefined;
  const seekSeconds = Number.isFinite(startSec) && startSec > 0.5 ? Math.floor(startSec) : 0;

  // Preempt any superseded transcoded stream for the same room & movie (rapid seeking)
  if (streamKey) {
    for (const handle of Array.from(activeStreams.values())) {
      if (handle.streamKey === streamKey) {
        handle.abort();
        activeStreams.delete(handle.id);
      }
    }
  }

  let clientClosed = false;
  let activeCleanup: (() => void) | null = null;
  const onClientClose = () => {
    if (res.writableFinished) return;
    clientClosed = true;
    activeCleanup?.();
  };
  res.on('close', onClientClose);
  res.on('finish', () => {
    activeCleanup?.();
  });

  void (async () => {
    const proxyController = new AbortController();
    let localProxy: { url: string; close: () => void } | null = null;
    let cleanedUp = false;
    let proc: ReturnType<typeof spawn> | null = null;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      activeStreams.delete(streamId);
      proxyController.abort();
      if (proc && !proc.killed) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Ignore already-exited process
        }
      }
      localProxy?.close();
      localProxy = null;
    };
    activeCleanup = cleanup;

    if (context) {
      activeStreams.set(streamId, {
        id: streamId,
        movieId: context.movieId,
        roomId: context.roomId,
        streamKey,
        abort: () => {
          clientClosed = true;
          cleanup();
          if (!res.writableEnded) res.end();
        },
      });
    }

    try {
      let inputTarget: string;
      if (source.type === 'local') {
        inputTarget = source.filePath;
      } else {
        localProxy = await startLoopbackRangeProxy(source, proxyController.signal);
        inputTarget = localProxy.url;
      }

      if (clientClosed || res.writableEnded) {
        cleanup();
        return;
      }

      const args: string[] = [
        '-hide_banner',
        '-loglevel',
        'warning',
        '-probesize',
        '1000000',
        '-analyzeduration',
        '1000000',
        '-fflags',
        '+discardcorrupt',
      ];
      if (seekSeconds > 0) {
        args.push('-noaccurate_seek', '-ss', String(seekSeconds));
      }
      args.push(
        '-i',
        inputTarget,
        '-map',
        '0:v:0',
        '-map',
        `0:a:${audioTrackIdx}?`,
        ...(context?.transcodeVideo
          ? [
              '-threads',
              '2',
              '-vf',
              "scale='min(1280,iw)':-2",
              '-c:v',
              'libx264',
              '-preset',
              'ultrafast',
              '-tune',
              'zerolatency',
              '-crf',
              '23',
              '-maxrate',
              '2500k',
              '-bufsize',
              '5000k',
              '-pix_fmt',
              'yuv420p',
              '-profile:v',
              'high',
              '-level',
              '4.1',
              '-g',
              '48',
              '-keyint_min',
              '48',
              '-sc_threshold',
              '0',
            ]
          : ['-c:v', 'copy']),
        ...(context?.copyAudioIfCompatible
          ? ['-c:a', 'copy']
          : ['-c:a', 'aac', '-ac', '2', '-b:a', '192k']),
        '-avoid_negative_ts',
        'make_zero',
        '-movflags',
        'frag_keyframe+empty_moov+default_base_moof',
        '-flush_packets',
        '1',
        '-f',
        'mp4',
        'pipe:1'
      );

      proc = spawn(ffmpegBin, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(source.type !== 'local'
          ? {
              env: {
                ...process.env,
                http_proxy: '',
                HTTP_PROXY: '',
                https_proxy: '',
                HTTPS_PROXY: '',
                no_proxy: '127.0.0.1,localhost',
                NO_PROXY: '127.0.0.1,localhost',
              },
            }
          : {}),
      });

      let errSnippet = '';
      let emittedBytes = false;
      let totalOutputBytes = 0;
      let ffmpegTimedOut = false;
      const startedAtMs = Date.now();
      let inactivityTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
        ffmpegTimedOut = true;
        console.error(
          `FFmpeg startup/output timeout after 30s (movie=${context?.movieId ?? '?'} track=${audioTrackIdx} videoTranscode=${Boolean(context?.transcodeVideo)} bytes=${totalOutputBytes})`
        );
        cleanup();
        if (!res.headersSent) {
          res.status(504).json({
            code: 'FFMPEG_TRANSCODE_TIMEOUT',
            error: 'Media transcoding timed out before producing playable output.',
          });
        } else if (!res.writableEnded) {
          res.destroy();
        }
      }, 30_000);
      const resetOutputWatchdog = () => {
        if (inactivityTimer) clearTimeout(inactivityTimer);
        inactivityTimer = setTimeout(() => {
          ffmpegTimedOut = true;
          console.error(
            `FFmpeg output inactivity timeout (movie=${context?.movieId ?? '?'} track=${audioTrackIdx} bytes=${totalOutputBytes})`
          );
          cleanup();
          if (!res.writableEnded) res.destroy();
        }, 30_000);
      };
      const clearOutputWatchdog = () => {
        if (inactivityTimer) {
          clearTimeout(inactivityTimer);
          inactivityTimer = null;
        }
      };

      proc.stderr?.on('data', (chunk) => {
        if (errSnippet.length < 400) {
          errSnippet += chunk.toString();
        }
      });

      proc.stdout?.on('data', (chunk: Buffer) => {
        if (clientClosed || res.writableEnded || ffmpegTimedOut) return;
        resetOutputWatchdog();
        totalOutputBytes += chunk.length;
        if (!emittedBytes) {
          emittedBytes = true;
          if (!res.headersSent) {
            res.status(200);
            res.setHeader('Content-Type', 'video/mp4');
            res.setHeader('Cache-Control', 'private, no-store');
            res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
            res.setHeader('X-FrameClub-Video-Mode', context?.transcodeVideo ? 'h264-8bit' : 'copy');
          }
        }
        if (!res.write(chunk)) {
          // Pause inactivity watchdog while downstream browser TCP buffer is full (e.g. paused/buffered ahead)
          clearOutputWatchdog();
          proc?.stdout?.pause();
          res.once('drain', () => {
            if (!cleanedUp && !clientClosed) {
              resetOutputWatchdog();
              proc?.stdout?.resume();
            }
          });
        }
      });

      proc.on('close', (code) => {
        clearOutputWatchdog();
        cleanup();
        if (ffmpegTimedOut) return;
        const durationMs = Date.now() - startedAtMs;
        if (!emittedBytes && errSnippet.trim()) {
          console.error(
            `FFmpeg transcode failed before output (movie=${context?.movieId ?? '?'} track=${audioTrackIdx} code=${code} ms=${durationMs}): ${redactAuthHeader(errSnippet.trim()).slice(0, 280)}`
          );
        } else if (code && code !== 0 && !clientClosed) {
          console.error(
            `FFmpeg transcode exited abnormally (movie=${context?.movieId ?? '?'} track=${audioTrackIdx} code=${code} bytes=${totalOutputBytes} ms=${durationMs}): ${redactAuthHeader(errSnippet.trim()).slice(0, 280)}`
          );
        }

        if (!res.headersSent) {
          res.status(502).json({
            code: 'FFMPEG_TRANSCODE_FAILED',
            error: 'Media compatibility transcode failed to start.',
          });
        } else if (!res.writableEnded) {
          // If FFmpeg crashed mid-stream (non-zero exit), destroy socket rather than clean EOF
          if (code && code !== 0 && !clientClosed) {
            res.destroy();
          } else {
            res.end();
          }
        }
      });

      proc.on('error', () => {
        clearOutputWatchdog();
        cleanup();
        if (!res.headersSent) {
          res.status(502).json({
            code: 'FFMPEG_TRANSCODE_FAILED',
            error: 'Media compatibility transcode process failed.',
          });
        } else if (!res.writableEnded) {
          res.destroy();
        }
      });
    } catch (err) {
      cleanup();
      console.error(
        `FFmpeg transcode setup error (movie=${context?.movieId ?? '?'} track=${audioTrackIdx}):`,
        (err as Error)?.message || err
      );
      if (!res.headersSent) {
        res.status(502).json({ error: 'Audio compatibility transcode failed to initialize.' });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  })();
  return true;
}

interface PreviewFrameCacheEntry {
  jpeg: Buffer;
  expiresAt: number;
}

const PREVIEW_FRAME_TTL_MS = 10 * 60 * 1000;
const PREVIEW_FRAME_MAX_ENTRIES = 120;
const PREVIEW_FRAME_MAX_BYTES = 8 * 1024 * 1024;
const PREVIEW_QUANTIZE_SEC = 10;
const previewFrameCache = new Map<string, PreviewFrameCacheEntry>();
const inFlightPreviewFrames = new Map<string, Promise<Buffer | null>>();
let previewFrameCacheBytes = 0;
let activePreviewGenerations = 0;
const MAX_PREVIEW_CONCURRENCY = 1;

function quantizePreviewSecond(timeSec: number): number {
  const safe = Math.max(0, Number.isFinite(timeSec) ? timeSec : 0);
  return Math.floor(safe / PREVIEW_QUANTIZE_SEC) * PREVIEW_QUANTIZE_SEC;
}

function getCachedPreviewFrame(key: string): Buffer | null {
  const entry = previewFrameCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    previewFrameCacheBytes -= entry.jpeg.length;
    previewFrameCache.delete(key);
    return null;
  }
  // Refresh LRU order
  previewFrameCache.delete(key);
  previewFrameCache.set(key, entry);
  return entry.jpeg;
}

function setCachedPreviewFrame(key: string, jpeg: Buffer): void {
  const existing = previewFrameCache.get(key);
  if (existing) {
    previewFrameCacheBytes -= existing.jpeg.length;
    previewFrameCache.delete(key);
  }
  while (
    previewFrameCache.size > 0 &&
    (previewFrameCache.size >= PREVIEW_FRAME_MAX_ENTRIES ||
      previewFrameCacheBytes + jpeg.length > PREVIEW_FRAME_MAX_BYTES)
  ) {
    const oldestKey = previewFrameCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = previewFrameCache.get(oldestKey);
    if (oldest) previewFrameCacheBytes -= oldest.jpeg.length;
    previewFrameCache.delete(oldestKey);
  }
  previewFrameCache.set(key, {
    jpeg,
    expiresAt: Date.now() + PREVIEW_FRAME_TTL_MS,
  });
  previewFrameCacheBytes += jpeg.length;
}

/**
 * Extracts a single low-resolution JPEG thumbnail at a 10-second quantized timestamp
 * using FFmpeg and the shared loopback HTTP Range proxy (which caches MKV headers/Cues).
 * Bounded by an 8 MB LRU cache and MAX_PREVIEW_CONCURRENCY = 1 so playback is never starved.
 */
export async function generatePreviewFrame(
  source: TranscodeSource,
  timeSec: number,
  cachePrefix = 'movie'
): Promise<Buffer | null> {
  const qSec = quantizePreviewSecond(timeSec);
  const key = `${cachePrefix}:${qSec}`;
  const cached = getCachedPreviewFrame(key);
  if (cached) return cached;

  const existingFlight = inFlightPreviewFrames.get(key);
  if (existingFlight) return existingFlight;

  const ffmpegBin = resolveFfmpegBinary();
  if (!ffmpegBin) return null;

  // Wait briefly if another preview extraction is finishing (latest-wins bounded queue)
  if (activePreviewGenerations >= MAX_PREVIEW_CONCURRENCY) {
    const deadline = Date.now() + 4_000;
    while (activePreviewGenerations >= MAX_PREVIEW_CONCURRENCY && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      const hit = getCachedPreviewFrame(key);
      if (hit) return hit;
    }
    if (activePreviewGenerations >= MAX_PREVIEW_CONCURRENCY) {
      return null;
    }
  }

  const task = (async (): Promise<Buffer | null> => {
    activePreviewGenerations += 1;
    const ac = new AbortController();
    const timeout = setTimeout(() => ac.abort(), 20_000);
    let closeLoopback: (() => void) | null = null;
    try {
      let inputTarget: string;
      let isLoopback = false;
      if (source.type === 'local') {
        inputTarget = source.filePath;
      } else {
        const loopback = await startLoopbackRangeProxy(source, ac.signal);
        inputTarget = loopback.url;
        closeLoopback = loopback.close;
        isLoopback = true;
      }

      const args = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        String(qSec),
        '-i',
        inputTarget,
        '-frames:v',
        '1',
        '-threads',
        '1',
        '-vf',
        'scale=160:-2',
        '-q:v',
        '6',
        '-f',
        'mjpeg',
        'pipe:1',
      ];

      const jpeg = await new Promise<Buffer | null>((resolve) => {
        const proc = spawn(ffmpegBin, args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          ...(isLoopback
            ? {
                env: {
                  ...process.env,
                  HTTP_PROXY: '',
                  HTTPS_PROXY: '',
                  http_proxy: '',
                  https_proxy: '',
                  NO_PROXY: '127.0.0.1,localhost',
                },
              }
            : {}),
        });
        const chunks: Buffer[] = [];
        let errSnippet = '';
        let settled = false;
        const finish = (buf: Buffer | null) => {
          if (settled) return;
          settled = true;
          resolve(buf);
        };
        const isValidJpeg = (buf: Buffer) => buf.length > 2 && buf[0] === 0xff && buf[1] === 0xd8;
        const onAbort = () => {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
          const partial = Buffer.concat(chunks);
          finish(isValidJpeg(partial) ? partial : null);
        };
        ac.signal.addEventListener('abort', onAbort, { once: true });

        proc.stderr?.on('data', (chunk: Buffer) => {
          if (errSnippet.length < 400) errSnippet += chunk.toString();
        });
        proc.stdout?.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        proc.on('close', (code) => {
          ac.signal.removeEventListener('abort', onAbort);
          const out = Buffer.concat(chunks);
          if ((code === 0 && out.length > 0) || isValidJpeg(out)) {
            finish(out);
          } else {
            console.warn(
              `Preview frame ffmpeg failed (${key} code=${code} bytes=${out.length}): ${redactAuthHeader(errSnippet.trim()).slice(0, 240)}`
            );
            finish(null);
          }
        });
        proc.on('error', () => {
          ac.signal.removeEventListener('abort', onAbort);
          finish(null);
        });
      });

      if (jpeg && jpeg.length > 0) {
        setCachedPreviewFrame(key, jpeg);
        return jpeg;
      }
      return null;
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
      if (closeLoopback) closeLoopback();
      activePreviewGenerations = Math.max(0, activePreviewGenerations - 1);
      inFlightPreviewFrames.delete(key);
    }
  })();

  inFlightPreviewFrames.set(key, task);
  return task;
}

export const SEGMENT_DURATION_SEC = 5;
const SEGMENT_CACHE_MAX_ENTRIES = 120;
const SEGMENT_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const SEGMENT_CACHE_TTL_MS = 15 * 60 * 1000;

interface SegmentCacheEntry {
  mp4: Buffer;
  expiresAt: number;
}

const segmentCache = new Map<string, SegmentCacheEntry>();
const inFlightSegments = new Map<string, Promise<{ mp4: Buffer | null; cacheHit: boolean; ffmpegSpawned: boolean }>>();
let segmentCacheBytes = 0;

function getCachedSegment(key: string): Buffer | null {
  const entry = segmentCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    segmentCacheBytes -= entry.mp4.length;
    segmentCache.delete(key);
    return null;
  }
  segmentCache.delete(key);
  segmentCache.set(key, entry);
  return entry.mp4;
}

function setCachedSegment(key: string, mp4: Buffer): void {
  if (mp4.length > SEGMENT_CACHE_MAX_BYTES / 2) return;
  const existing = segmentCache.get(key);
  if (existing) {
    segmentCacheBytes -= existing.mp4.length;
    segmentCache.delete(key);
  }
  while (
    segmentCache.size > 0 &&
    (segmentCache.size >= SEGMENT_CACHE_MAX_ENTRIES ||
      segmentCacheBytes + mp4.length > SEGMENT_CACHE_MAX_BYTES)
  ) {
    const oldestKey = segmentCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = segmentCache.get(oldestKey);
    if (oldest) segmentCacheBytes -= oldest.mp4.length;
    segmentCache.delete(oldestKey);
  }
  segmentCache.set(key, {
    mp4,
    expiresAt: Date.now() + SEGMENT_CACHE_TTL_MS,
  });
  segmentCacheBytes += mp4.length;
}

/**
 * Generates (or serves from bounded 64 MB LRU cache) a self-contained, keyframe-aligned
 * 10-second fragmented MP4 segment (`ftyp+moov+moof+mdat`) with `-output_ts_offset` so
 * MediaSource (MSE) can seek to any timestamp with instant cached-segment reuse.
 */
export async function generateSegmentMp4(
  source: TranscodeSource,
  segmentIndex: number,
  options: {
    cachePrefix: string;
    audioTrackIndex?: number;
    copyAudioIfCompatible?: boolean;
    transcodeVideo?: boolean;
    signal?: AbortSignal;
  }
): Promise<{ mp4: Buffer | null; cacheHit: boolean; ffmpegSpawned: boolean }> {
  const segIdx = Math.max(0, Math.floor(segmentIndex));
  const audioTrackIdx = Math.max(0, Math.floor(options.audioTrackIndex ?? 0));
  const transcodeVideo = Boolean(options.transcodeVideo);
  const copyAudio = Boolean(options.copyAudioIfCompatible);
  const key = `${options.cachePrefix}:seg:${segIdx}:t${audioTrackIdx}:${transcodeVideo ? 'h264' : 'copy'}:${copyAudio ? 'acopy' : 'aac'}`;

  const cached = getCachedSegment(key);
  if (cached) {
    return { mp4: cached, cacheHit: true, ffmpegSpawned: false };
  }

  const existingFlight = inFlightSegments.get(key);
  if (existingFlight) {
    return existingFlight;
  }

  const ffmpegBin = resolveFfmpegBinary();
  if (!ffmpegBin) {
    return { mp4: null, cacheHit: false, ffmpegSpawned: false };
  }

  const startSec = segIdx * SEGMENT_DURATION_SEC;
  const task = (async (): Promise<{ mp4: Buffer | null; cacheHit: boolean; ffmpegSpawned: boolean }> => {
    const ac = new AbortController();
    const timeout = setTimeout(() => ac.abort(), 45_000);
    const onParentAbort = () => ac.abort();
    if (options.signal) {
      if (options.signal.aborted) ac.abort();
      else options.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    let closeLoopback: (() => void) | null = null;
    try {
      let inputTarget: string;
      let isLoopback = false;
      if (source.type === 'local') {
        inputTarget = source.filePath;
      } else {
        const loopback = await startLoopbackRangeProxy(source, ac.signal);
        inputTarget = loopback.url;
        closeLoopback = loopback.close;
        isLoopback = true;
      }

      if (ac.signal.aborted) {
        return { mp4: null, cacheHit: false, ffmpegSpawned: false };
      }

      const args: string[] = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-probesize',
        '1000000',
        '-analyzeduration',
        '1000000',
        '-fflags',
        '+discardcorrupt',
      ];
      if (startSec > 0) {
        args.push('-noaccurate_seek', '-ss', String(startSec));
      }
      args.push(
        '-t',
        String(SEGMENT_DURATION_SEC),
        '-i',
        inputTarget,
        '-map',
        '0:v:0',
        '-map',
        `0:a:${audioTrackIdx}?`,
        ...(transcodeVideo
          ? [
              '-threads',
              '2',
              '-vf',
              "scale='min(1280,iw)':-2",
              '-c:v',
              'libx264',
              '-preset',
              'ultrafast',
              '-tune',
              'zerolatency',
              '-crf',
              '23',
              '-maxrate',
              '2500k',
              '-bufsize',
              '5000k',
              '-pix_fmt',
              'yuv420p',
              '-profile:v',
              'high',
              '-level',
              '4.1',
              '-g',
              '48',
              '-keyint_min',
              '48',
              '-sc_threshold',
              '0',
            ]
          : ['-c:v', 'copy']),
        ...(copyAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-ac', '2', '-b:a', '192k']),
        '-avoid_negative_ts',
        'make_zero',
        '-movflags',
        'frag_keyframe+empty_moov+default_base_moof',
        '-f',
        'mp4',
        'pipe:1'
      );

      const mp4 = await new Promise<Buffer | null>((resolve) => {
        const proc = spawn(ffmpegBin, args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          ...(isLoopback
            ? {
                env: {
                  ...process.env,
                  HTTP_PROXY: '',
                  HTTPS_PROXY: '',
                  http_proxy: '',
                  https_proxy: '',
                  NO_PROXY: '127.0.0.1,localhost',
                },
              }
            : {}),
        });
        const chunks: Buffer[] = [];
        let settled = false;
        const finish = (buf: Buffer | null) => {
          if (settled) return;
          settled = true;
          resolve(buf);
        };
        const onAbort = () => {
          try {
            proc.kill('SIGKILL');
          } catch {
            // ignore
          }
          finish(null);
        };
        ac.signal.addEventListener('abort', onAbort, { once: true });
        proc.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
        proc.on('close', (code) => {
          ac.signal.removeEventListener('abort', onAbort);
          const out = Buffer.concat(chunks);
          if (code === 0 && out.length > 0 && out.includes('ftyp')) {
            finish(out);
          } else {
            finish(null);
          }
        });
        proc.on('error', () => {
          ac.signal.removeEventListener('abort', onAbort);
          finish(null);
        });
      });

      if (mp4 && mp4.length > 0) {
        setCachedSegment(key, mp4);
        return { mp4, cacheHit: false, ffmpegSpawned: true };
      }
      return { mp4: null, cacheHit: false, ffmpegSpawned: true };
    } finally {
      clearTimeout(timeout);
      if (options.signal) options.signal.removeEventListener('abort', onParentAbort);
      if (closeLoopback) closeLoopback();
      inFlightSegments.delete(key);
    }
  })();

  inFlightSegments.set(key, task);
  return task;
}
