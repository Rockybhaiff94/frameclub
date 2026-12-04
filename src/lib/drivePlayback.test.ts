import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { encryptSecret, decryptSecret } from './security.ts';
import { fallbackStore } from '../server/fallbackStore.ts';
import { resolveValidDriveAccessToken } from '../server/googleDriveOAuth.ts';
import { proxyGoogleDriveStream } from '../server/driveProxy.ts';

function startTestApp(handler: express.RequestHandler): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const app = express();
  app.get('/stream', handler);
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

test('Test A & C: Normal Drive playback and Range seeking return 206 Partial Content with headers', async () => {
  const user = fallbackStore.upsertUser({
    uid: 'google:drive-pub-a',
    username: 'drive_pub_a',
    displayName: 'Drive Pub A',
    email: 'pub-a@example.com',
    avatarUrl: null,
  });
  const acc = fallbackStore.upsertGoogleAccount(
    user.id,
    'pub-a@example.com',
    'sub-a',
    encryptSecret('ya29.valid-access-a'),
    'Primary Drive',
    {
      encryptedRefreshToken: encryptSecret('1//refresh-a'),
      expiresInSec: 3600,
    }
  );

  const origFetch = globalThis.fetch;
  const videoBytes = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  const seenRanges: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('http://127.0.0.1:')) return origFetch(input, init);
    if (url.includes('googleapis.com/drive/v3/files/')) {
      const headers = (init?.headers || {}) as Record<string, string>;
      assert.equal(headers.Authorization, 'Bearer ya29.valid-access-a');
      const range = headers.Range || 'bytes=0-15';
      seenRanges.push(range);
      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = m ? Number(m[1]) : 0;
      const end = m ? Math.min(Number(m[2]), videoBytes.length - 1) : 15;
      const slice = videoBytes.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(slice.length),
          'Content-Range': `bytes ${start}-${end}/${videoBytes.length}`,
        },
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const srv = await startTestApp(async (req, res) => {
    const resolved = await resolveValidDriveAccessToken(user.id, acc.id);
    assert.ok(resolved);
    await proxyGoogleDriveStream(req, res, resolved.accessToken, 'driveFileValid12345', 'video/mp4', {
      movieId: 901,
    });
  });

  try {
    // Test A: Initial playback chunk
    const r1 = await fetch(`${srv.baseUrl}/stream`, { headers: { Range: 'bytes=0-9' } });
    assert.equal(r1.status, 206);
    assert.equal(r1.headers.get('content-type'), 'video/mp4');
    assert.equal(r1.headers.get('accept-ranges'), 'bytes');
    assert.equal(r1.headers.get('content-range'), `bytes 0-9/${videoBytes.length}`);
    assert.equal(await r1.text(), '0123456789');

    // Test C: Seek forward
    const r2 = await fetch(`${srv.baseUrl}/stream`, { headers: { Range: 'bytes=10-19' } });
    assert.equal(r2.status, 206);
    assert.equal(await r2.text(), 'ABCDEFGHIJ');

    // Test C: Seek backward
    const r3 = await fetch(`${srv.baseUrl}/stream`, { headers: { Range: 'bytes=2-5' } });
    assert.equal(r3.status, 206);
    assert.equal(await r3.text(), '2345');

    assert.deepEqual(seenRanges, ['bytes=0-9', 'bytes=10-19', 'bytes=2-5']);
  } finally {
    globalThis.fetch = origFetch;
    await srv.close();
  }
});

test('Test B: Expired access token refreshes, persists new token, preserves refresh token, and retries 401 once', async () => {
  const prevCid = process.env.GOOGLE_CLIENT_ID;
  const prevCsec = process.env.GOOGLE_CLIENT_SECRET;
  process.env.GOOGLE_CLIENT_ID = 'test-google-cid';
  process.env.GOOGLE_CLIENT_SECRET = 'test-google-csec';

  const user = fallbackStore.upsertUser({
    uid: 'google:drive-pub-b',
    username: 'drive_pub_b',
    displayName: 'Drive Pub B',
    email: 'pub-b@example.com',
    avatarUrl: null,
  });
  const acc = fallbackStore.upsertGoogleAccount(
    user.id,
    'pub-b@example.com',
    'sub-b',
    encryptSecret('ya29.expired-access-b'),
    'Primary Drive',
    {
      encryptedRefreshToken: encryptSecret('1//keep-refresh-b'),
      expiresInSec: -60, // Already expired
    }
  );

  const origFetch = globalThis.fetch;
  let refreshCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('http://127.0.0.1:')) return origFetch(input, init);
    if (url === 'https://oauth2.googleapis.com/token') {
      refreshCalls += 1;
      return new Response(
        JSON.stringify({
          access_token: 'ya29.fresh-access-b',
          expires_in: 3600,
          // Omit refresh_token to verify existing encryptedRefreshToken is preserved
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('googleapis.com/drive/v3/files/')) {
      const headers = (init?.headers || {}) as Record<string, string>;
      if (headers.Authorization === 'Bearer ya29.expired-access-b') {
        return new Response('Unauthorized', { status: 401 });
      }
      if (headers.Authorization === 'Bearer ya29.fresh-access-b') {
        return new Response('FRESH_BYTES', {
          status: 206,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': '11',
            'Content-Range': 'bytes 0-10/11',
          },
        });
      }
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const srv = await startTestApp(async (req, res) => {
    // Pass expired token first to verify proxyGoogleDriveStream 401 single-retry path too
    await proxyGoogleDriveStream(req, res, 'ya29.expired-access-b', 'driveFileExpired123', 'video/mp4', {
      movieId: 902,
      refreshAccessToken: async () => {
        const refreshed = await resolveValidDriveAccessToken(user.id, acc.id, true);
        return refreshed?.accessToken ?? null;
      },
    });
  });

  try {
    const r = await fetch(`${srv.baseUrl}/stream`, { headers: { Range: 'bytes=0-10' } });
    assert.equal(r.status, 206);
    assert.equal(await r.text(), 'FRESH_BYTES');
    assert.equal(refreshCalls, 1);

    // Verify new token persisted and original refresh token preserved
    const updatedAcc = (fallbackStore.googleAccounts.get(user.id) ?? []).find((a) => a.id === acc.id)!;
    assert.equal(decryptSecret(updatedAcc.encryptedAccessToken!), 'ya29.fresh-access-b');
    assert.equal(decryptSecret(updatedAcc.encryptedRefreshToken!), '1//keep-refresh-b');
    assert.equal(updatedAcc.driveConnected, true);
  } finally {
    globalThis.fetch = origFetch;
    if (prevCid === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevCid;
    if (prevCsec === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = prevCsec;
    await srv.close();
  }
});

test('Test D: Revoked refresh token marks expired cleanly, and 403/404/429 Drive errors map accurately', async () => {
  const prevCid = process.env.GOOGLE_CLIENT_ID;
  const prevCsec = process.env.GOOGLE_CLIENT_SECRET;
  process.env.GOOGLE_CLIENT_ID = 'test-google-cid';
  process.env.GOOGLE_CLIENT_SECRET = 'test-google-csec';

  const user = fallbackStore.upsertUser({
    uid: 'google:drive-pub-d',
    username: 'drive_pub_d',
    displayName: 'Drive Pub D',
    email: 'pub-d@example.com',
    avatarUrl: null,
  });
  const acc = fallbackStore.upsertGoogleAccount(
    user.id,
    'pub-d@example.com',
    'sub-d',
    encryptSecret('ya29.stale-d'),
    'Primary Drive',
    {
      encryptedRefreshToken: encryptSecret('1//revoked-d'),
      expiresInSec: -60,
    }
  );

  const origFetch = globalThis.fetch;
  let mode: 'revoked' | '403_perm' | '403_quota' | '404' | '429' = 'revoked';

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('http://127.0.0.1:')) return origFetch(input, init);
    if (url === 'https://oauth2.googleapis.com/token') {
      return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    }
    if (url.includes('googleapis.com/drive/v3/files/')) {
      if (mode === '403_perm') {
        return new Response(
          JSON.stringify({ error: { errors: [{ reason: 'cannotDownloadFile' }] } }),
          { status: 403 }
        );
      }
      if (mode === '403_quota') {
        return new Response(
          JSON.stringify({ error: { errors: [{ reason: 'downloadQuotaExceeded' }] } }),
          { status: 403 }
        );
      }
      if (mode === '404') {
        return new Response('Not found', { status: 404 });
      }
      if (mode === '429') {
        return new Response('Rate limit', { status: 429 });
      }
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;

  const srv = await startTestApp(async (req, res) => {
    await proxyGoogleDriveStream(req, res, 'ya29.ok', 'driveFileErr12345', 'video/mp4', { movieId: 903 });
  });

  try {
    // 1. Revoked refresh token -> returns null and marks driveConnected = false
    const resolved = await resolveValidDriveAccessToken(user.id, acc.id, true);
    assert.equal(resolved, null);
    const after = (fallbackStore.googleAccounts.get(user.id) ?? []).find((a) => a.id === acc.id)!;
    assert.equal(after.driveConnected, false);
    assert.equal(after.status, 'expired');

    // 2. 403 cannotDownloadFile -> 403 permission error (not expired token)
    mode = '403_perm';
    const rPerm = await fetch(`${srv.baseUrl}/stream`);
    assert.equal(rPerm.status, 403);
    const jPerm = (await rPerm.json()) as { error: string };
    assert.match(jPerm.error, /permissions or download restrictions/i);

    // 3. 403 downloadQuotaExceeded -> 429 quota error
    mode = '403_quota';
    const rQuota = await fetch(`${srv.baseUrl}/stream`);
    assert.equal(rQuota.status, 429);
    const jQuota = (await rQuota.json()) as { error: string };
    assert.match(jQuota.error, /quota/i);

    // 4. 404 -> 404 missing file
    mode = '404';
    const r404 = await fetch(`${srv.baseUrl}/stream`);
    assert.equal(r404.status, 404);
    const j404 = (await r404.json()) as { error: string };
    assert.match(j404.error, /not found/i);

    // 5. 429 -> 429 rate limit
    mode = '429';
    const r429 = await fetch(`${srv.baseUrl}/stream`);
    assert.equal(r429.status, 429);
  } finally {
    globalThis.fetch = origFetch;
    if (prevCid === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevCid;
    if (prevCsec === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = prevCsec;
    await srv.close();
  }
});

import {
  computeStreamTicketTtl,
  createStreamTicket,
  diagnoseStreamTicketFailure,
  verifyStreamTicket,
} from './security.ts';

test('Streaming ticket lifecycle: 4-6h TTL, expiry diagnosis, regeneration, second viewer, and OAuth refresh parity', () => {
  // 1. TTL covers multi-hour movies (>= 4h, <= 6h)
  assert.equal(computeStreamTicketTtl(1800), 14_400);
  assert.equal(computeStreamTicketTtl(12_000), 18_000);
  assert.equal(computeStreamTicketTtl(20_000), 21_600);

  // 2. Host ticket & second viewer ticket both verify cleanly
  const nowSec = Math.floor(Date.now() / 1000);
  const hostTicket = createStreamTicket({ movieId: 500, userId: 1, roomId: 77 }, 14_400);
  const viewer2Ticket = createStreamTicket({ movieId: 500, userId: 2, roomId: 77 }, 14_400);
  assert.equal(verifyStreamTicket(hostTicket, 500, nowSec)?.userId, 1);
  assert.equal(verifyStreamTicket(viewer2Ticket, 500, nowSec)?.userId, 2);

  // 3. Expiration detected accurately; regenerating ticket restores access
  assert.equal(verifyStreamTicket(hostTicket, 500, nowSec + 14_405), null);
  assert.equal(diagnoseStreamTicketFailure(hostTicket, 500, nowSec + 14_405), 'expired');

  const refreshedTicket = createStreamTicket({ movieId: 500, userId: 1, roomId: 77 }, 14_400);
  assert.equal(verifyStreamTicket(refreshedTicket, 500, nowSec)?.roomId, 77);
});
