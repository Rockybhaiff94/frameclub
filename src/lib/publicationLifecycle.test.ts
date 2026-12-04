import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { encryptSecret } from './security.ts';
import { fallbackStore } from '../server/fallbackStore.ts';
import { validateDriveSourceAccess } from '../server/googleDriveOAuth.ts';
import { WatchPartyWsHub } from '../server/wsHub.ts';
import { unpublishMovieLifecycle } from '../server/sessionLifecycleManager.ts';

function createWsHub(): { hub: WatchPartyWsHub; close: () => Promise<void> } {
  const app = express();
  const server = http.createServer(app);
  const hub = new WatchPartyWsHub(server);
  return { hub, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test('Objective 1 & 2: Unpublish deletes publication while preserving private record; republish creates new publicationId; Drive disconnect hides from catalog & private requests work', async () => {
  const prevCid = process.env.GOOGLE_CLIENT_ID;
  const prevCsec = process.env.GOOGLE_CLIENT_SECRET;
  process.env.GOOGLE_CLIENT_ID = 'test-cid';
  process.env.GOOGLE_CLIENT_SECRET = 'test-csec';

  const { hub, close } = createWsHub();
  const origFetch = globalThis.fetch;

  try {
    const owner = fallbackStore.upsertUser({
      uid: 'google:pub-rework-owner',
      username: 'rework_owner',
      displayName: 'Rework Owner',
      email: 'rework@example.com',
      avatarUrl: null,
    });
    const viewer = fallbackStore.upsertUser({
      uid: 'discord:pub-rework-viewer',
      username: 'rework_viewer',
      displayName: 'Rework Viewer',
      email: null,
      avatarUrl: null,
    });

    fallbackStore.upsertGoogleAccount(
      owner.id,
      'rework@example.com',
      'sub-rework',
      encryptSecret('ya29.rework-valid'),
      'Primary Drive',
      { encryptedRefreshToken: encryptSecret('1//rework-refresh'), expiresInSec: 3600 }
    );

    const df = fallbackStore.upsertDriveFile({
      ownerUserId: owner.id,
      googleAccountId: null,
      driveFileId: 'driveReworkFile123',
      name: 'Resident Evil Test.mkv',
      mimeType: 'video/x-matroska',
      sizeBytes: '2000000',
      durationSec: 5630,
      thumbnailUrl: null,
      driveCreatedTime: null,
      canDownload: true,
      sharingAuthorized: true,
    });

    // 1. First publication
    const pub1 = fallbackStore.publishDriveMovie({
      slug: 're-pub-1',
      title: 'Resident Evil (2026)',
      description: 'Test movie',
      genre: 'Action',
      releaseYear: 2026,
      durationSec: 5630,
      posterUrl: '',
      backdropUrl: '',
      sourceType: 'drive',
      driveFileRecordId: df.id,
      publisherUserId: owner.id,
      publisherName: owner.displayName,
      visibility: 'public',
      sharingConsentConfirmed: true,
      mediaFormat: 'MKV',
      qualityLabel: '1080p',
      audioTracks: ['Hindi', 'English'],
      subtitleTracks: [],
    });
    assert.ok(pub1.publicationId);
    assert.ok(fallbackStore.privateMovies.has(df.id));

    // Coalesce duplicate simultaneous publish
    const dupPub = fallbackStore.publishDriveMovie({
      slug: 're-pub-dup',
      title: 'Resident Evil (2026)',
      description: 'Test movie',
      genre: 'Action',
      releaseYear: 2026,
      durationSec: 5630,
      posterUrl: '',
      backdropUrl: '',
      sourceType: 'drive',
      driveFileRecordId: df.id,
      publisherUserId: owner.id,
      publisherName: owner.displayName,
      visibility: 'public',
      sharingConsentConfirmed: true,
      mediaFormat: 'MKV',
      qualityLabel: '1080p',
      audioTracks: ['Hindi', 'English'],
      subtitleTracks: [],
    });
    assert.equal(dupPub.id, pub1.id);
    assert.equal(dupPub.publicationId, pub1.publicationId);

    // 2. Unpublish deletes publication record while preserving private movie record
    const unpub = await unpublishMovieLifecycle(pub1.id, owner.id, owner.uid, hub);
    assert.equal(unpub.ok, true);
    assert.equal(fallbackStore.movies.has(pub1.id), false, 'Public publication record must be deleted');
    assert.equal(fallbackStore.privateMovies.has(df.id), true, 'Private movie record must remain preserved');
    assert.equal(
      fallbackStore.getMovieCatalogForUser(viewer.id, hub).some((m) => m.id === pub1.id),
      false
    );

    // 3. Request-to-play works against preserved private movie even while unpublished
    const reqPlay = fallbackStore.createPlaybackRequest(df.id, viewer);
    assert.ok(reqPlay);
    assert.equal(reqPlay.privateMovieId, df.id);
    assert.equal(reqPlay.ownerUserId, owner.id);
    assert.equal(reqPlay.status, 'pending');
    const approved = fallbackStore.decidePlaybackRequest(reqPlay.id, owner.id, 'approved', 'WP-PRIV');
    assert.equal(approved?.status, 'approved');

    // 4. Republish creates a brand-new publicationId and new public movieId
    const pub2 = fallbackStore.publishDriveMovie({
      slug: 're-pub-2',
      title: 'Resident Evil (2026)',
      description: 'Test movie',
      genre: 'Action',
      releaseYear: 2026,
      durationSec: 5630,
      posterUrl: '',
      backdropUrl: '',
      sourceType: 'drive',
      driveFileRecordId: df.id,
      publisherUserId: owner.id,
      publisherName: owner.displayName,
      visibility: 'public',
      sharingConsentConfirmed: true,
      mediaFormat: 'MKV',
      qualityLabel: '1080p',
      audioTracks: ['Hindi', 'English'],
      subtitleTracks: [],
    });
    assert.notEqual(pub2.id, pub1.id, 'New publication must not reuse old movieId');
    assert.notEqual(pub2.publicationId, pub1.publicationId, 'New publication must have new publicationId');

    // 5. Disconnect Drive -> hidden from playable catalog, validation fails, private record kept
    fallbackStore.disconnectGoogleAccount(owner.id);
    assert.equal(
      fallbackStore.getMovieCatalogForUser(viewer.id, hub).some((m) => m.id === pub2.id),
      false,
      'Disconnected Drive movie must not appear in playable catalog'
    );
    const privList = fallbackStore.getPrivateMoviesForOwner(owner.id);
    assert.equal(privList.find((p) => p.id === df.id)?.mediaSourceStatus, 'disconnected');

    const failCheck = await validateDriveSourceAccess(owner.id, null, df.driveFileId);
    assert.equal(failCheck.ok, false);

    // 6. Reconnect Drive + real metadata check restores availability
    fallbackStore.upsertGoogleAccount(
      owner.id,
      'rework@example.com',
      'sub-rework',
      encryptSecret('ya29.rework-reconnected'),
      'Primary Drive',
      { encryptedRefreshToken: encryptSecret('1//rework-refresh'), expiresInSec: 3600 }
    );
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('googleapis.com/drive/v3/files/')) {
        return new Response(
          JSON.stringify({
            id: df.driveFileId,
            name: 'Resident Evil Test.mkv',
            mimeType: 'video/x-matroska',
            capabilities: { canDownload: true },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const okCheck = await validateDriveSourceAccess(owner.id, null, df.driveFileId);
    assert.equal(okCheck.ok, true);
    assert.equal(
      fallbackStore.getMovieCatalogForUser(viewer.id, hub).some((m) => m.id === pub2.id),
      true
    );
  } finally {
    globalThis.fetch = origFetch;
    if (prevCid === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevCid;
    if (prevCsec === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = prevCsec;
    await close();
  }
});
