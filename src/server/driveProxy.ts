import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Request, Response } from 'express';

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
export async function listGoogleDriveVideos(accessToken: string, query = ''): Promise<RawDriveFile[]> {
  const qParts = ["mimeType contains 'video/'", 'trashed = false'];
  const sanitized = query.trim().replace(/['\\]/g, '');
  if (sanitized) {
    qParts.push(`name contains '${sanitized}'`);
  }

  const params = new URLSearchParams({
    q: qParts.join(' and '),
    pageSize: '40',
    orderBy: 'modifiedTime desc',
    fields:
      'files(id,name,mimeType,size,thumbnailLink,createdTime,videoMediaMetadata,capabilities(canDownload))',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });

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

  const data = (await resp.json()) as { files?: RawDriveFile[] };
  return data.files ?? [];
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

/**
 * Proxies byte-range video streaming directly from Google Drive API (`alt=media`)
 * while preserving HTTP 206 Partial Content seeking and keeping OAuth credentials strictly server-side.
 */
export async function proxyGoogleDriveStream(
  req: Request,
  res: Response,
  accessToken: string,
  driveFileId: string,
  fallbackMimeType = 'video/mp4'
): Promise<void> {
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(driveFileId)) {
    res.status(400).json({ error: 'Invalid Drive file ID.' });
    return;
  }

  const upstreamHeaders: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
  };
  const rangeHeader = req.headers.range;
  if (typeof rangeHeader === 'string' && /^bytes=\d*-\d*$/.test(rangeHeader.trim())) {
    upstreamHeaders.Range = rangeHeader.trim();
  }

  const upstream = await fetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media&supportsAllDrives=true`,
    { headers: upstreamHeaders }
  );

  if (!upstream.ok && upstream.status !== 206) {
    if (upstream.status === 401 || upstream.status === 403) {
      res.status(403).json({
        error: 'Google Drive stream authorization expired. The publisher must reconnect Google Drive.',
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

  const contentType = upstream.headers.get('content-type') || fallbackMimeType;
  const contentLength = upstream.headers.get('content-length');
  const contentRange = upstream.headers.get('content-range');

  res.status(upstream.status);
  res.setHeader('Content-Type', contentType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, no-store');
  if (contentLength) res.setHeader('Content-Length', contentLength);
  if (contentRange) res.setHeader('Content-Range', contentRange);

  if (!upstream.body) {
    res.end();
    return;
  }

  const nodeStream = Readable.fromWeb(upstream.body as unknown as import('node:stream/web').ReadableStream);
  req.on('close', () => {
    nodeStream.destroy();
  });
  nodeStream.on('error', () => {
    if (!res.headersSent) {
      res.status(502).end();
    } else {
      res.end();
    }
  });
  nodeStream.pipe(res);
}

/**
 * Serves built-in Open Cinema MP4 files with full HTTP 206 Partial Content byte-range seeking.
 */
export function streamLocalMediaFile(req: Request, res: Response, absoluteFilePath: string): void {
  const mediaRoot = path.resolve(process.cwd(), 'public', 'media');
  const resolved = path.resolve(absoluteFilePath);
  if (!resolved.startsWith(mediaRoot + path.sep) || !fs.existsSync(resolved)) {
    res.status(404).json({ error: 'Media stream not found.' });
    return;
  }

  const stat = fs.statSync(resolved);
  const fileSize = stat.size;
  const range = req.headers.range;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Cache-Control', 'public, max-age=3600');

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!match) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    const start = match[1] ? Number.parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(Number.parseInt(match[2], 10), fileSize - 1) : Math.min(start + 1024 * 1024 - 1, fileSize - 1);

    if (Number.isNaN(start) || Number.isNaN(end) || start >= fileSize || start > end) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }

    const chunkSize = end - start + 1;
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
    res.setHeader('Content-Length', String(chunkSize));

    const stream = fs.createReadStream(resolved, { start, end });
    req.on('close', () => stream.destroy());
    stream.pipe(res);
    return;
  }

  res.status(200);
  res.setHeader('Content-Length', String(fileSize));
  const stream = fs.createReadStream(resolved);
  req.on('close', () => stream.destroy());
  stream.pipe(res);
}
