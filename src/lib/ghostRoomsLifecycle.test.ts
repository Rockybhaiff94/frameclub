import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { encryptSecret } from './security.ts';
import { fallbackStore } from '../server/fallbackStore.ts';
import { presenceRegistry } from '../server/presenceRegistry.ts';
import { WatchPartyWsHub } from '../server/wsHub.ts';
import {
  EMPTY_ROOM_TIMEOUT_MS,
  permanentlyDeleteMovieCascade,
  reconcileRoomsOnStartup,
  sweepExpiredEmptyRooms,
  syncRoomEmptyState,
  unpublishMovieLifecycle,
} from '../server/sessionLifecycleManager.ts';

function createWsHubForTest(): { hub: WatchPartyWsHub; close: () => Promise<void> } {
  const app = express();
  const server = http.createServer(app);
  const hub = new WatchPartyWsHub(server);
  return {
    hub,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

test('Ghost rooms lifecycle: unpublish, permanent delete, drive disconnect/reconnect, 20m empty cleanup, and canonical dedup', async () => {
  const { hub, close } = createWsHubForTest();

  try {
    const owner = fallbackStore.upsertUser({
      uid: 'google:lifecycle-owner',
      username: 'life_owner',
      displayName: 'Lifecycle Owner',
      email: 'life-owner@example.com',
      avatarUrl: null,
    });
    const viewer = fallbackStore.upsertUser({
      uid: 'discord:lifecycle-viewer',
      username: 'life_viewer',
      displayName: 'Lifecycle Viewer',
      email: null,
      avatarUrl: null,
    });

    fallbackStore.upsertGoogleAccount(
      owner.id,
      'life-owner@example.com',
      'sub-life',
      encryptSecret('ya29.life-valid'),
      'Primary Drive',
      { encryptedRefreshToken: encryptSecret('1//life-refresh'), expiresInSec: 3600 }
    );

    const df = fallbackStore.upsertDriveFile({
      ownerUserId: owner.id,
      googleAccountId: null,
      driveFileId: 'driveFileLifecycle999',
      name: 'Lifecycle Movie.mkv',
      mimeType: 'video/x-matroska',
      sizeBytes: '1000000',
      durationSec: 3600,
      thumbnailUrl: null,
      driveCreatedTime: null,
      canDownload: true,
      sharingAuthorized: true,
    });

    const movie = fallbackStore.publishDriveMovie({
      slug: 'lifecycle-movie',
      title: 'Lifecycle Movie',
      description: 'Lifecycle test movie',
      genre: 'Sci-Fi',
      releaseYear: 2026,
      durationSec: 3600,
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
      audioTracks: ['English'],
      subtitleTracks: [],
    });

    // 1. Canonical room creation prevents duplicate active rooms for same movie + host
    const room1 = fallbackStore.createRoom({
      code: 'WP-LIFE1',
      name: 'Lifecycle Room',
      movieId: movie.id,
      host: owner,
      visibility: 'public',
      accessMode: 'open',
      password: '',
      allowMemberInvites: true,
      allowCallMembers: true,
      allowedCallMemberIds: [],
      discordInstanceId: null,
      discordChannelId: null,
    })!;
    assert.ok(room1);
    const canonical = fallbackStore.findCanonicalActiveRoom(movie.id, owner.id);
    assert.equal(canonical?.code, 'WP-LIFE1');

    // 2. Active viewer present -> room appears in live listings with 1 viewer
    const t0 = Date.now();
    presenceRegistry.heartbeatSession({
      sessionId: 'sess_life_1',
      userId: viewer.id,
      roomId: room1.id,
      roomCode: 'WP-LIFE1',
      platform: 'website',
      nowMs: t0,
    });
    assert.equal(fallbackStore.listPublicLiveRooms(hub).some((r) => r.code === 'WP-LIFE1'), true);

    // 3. Last viewer leaves -> room marked empty, disappears from public live rooms, 20m timer starts
    presenceRegistry.disconnectSession('sess_life_1');
    const stateEmpty = await syncRoomEmptyState('WP-LIFE1', hub, t0 + 1000);
    assert.equal(stateEmpty, 'empty');
    assert.equal(fallbackStore.listPublicLiveRooms(hub).some((r) => r.code === 'WP-LIFE1'), false);

    // 4. Viewer rejoins at +10m (before 20m) -> cleanup cancelled, room active again
    presenceRegistry.heartbeatSession({
      sessionId: 'sess_life_2',
      userId: viewer.id,
      roomId: room1.id,
      roomCode: 'WP-LIFE1',
      platform: 'website',
      nowMs: t0 + 10 * 60 * 1000,
    });
    const stateRejoined = await syncRoomEmptyState('WP-LIFE1', hub, t0 + 10 * 60 * 1000);
    assert.equal(stateRejoined, 'active');

    // 5. Viewer leaves again and nobody rejoins for 20 continuous minutes -> room automatically ends
    presenceRegistry.disconnectSession('sess_life_2');
    await syncRoomEmptyState('WP-LIFE1', hub, t0 + 11 * 60 * 1000);
    const sweptBefore = await sweepExpiredEmptyRooms(hub, t0 + 25 * 60 * 1000);
    assert.equal(sweptBefore.includes('WP-LIFE1'), false);
    const sweptAfter = await sweepExpiredEmptyRooms(hub, t0 + 11 * 60 * 1000 + EMPTY_ROOM_TIMEOUT_MS + 1000);
    assert.equal(sweptAfter.includes('WP-LIFE1'), true);
    assert.equal(fallbackStore.rooms.get('WP-LIFE1')?.status, 'ended');

    // 6. Drive disconnect keeps movie stored but marks mediaSourceStatus = 'disconnected'
    const room2 = fallbackStore.createRoom({
      code: 'WP-LIFE2',
      name: 'Lifecycle Room 2',
      movieId: movie.id,
      host: owner,
      visibility: 'public',
      accessMode: 'open',
      password: '',
      allowMemberInvites: true,
      allowCallMembers: true,
      allowedCallMemberIds: [],
      discordInstanceId: null,
      discordChannelId: null,
    })!;
    presenceRegistry.heartbeatSession({
      sessionId: 'sess_life_3',
      userId: owner.id,
      roomId: room2.id,
      roomCode: 'WP-LIFE2',
      platform: 'website',
      nowMs: Date.now(),
    });
    fallbackStore.disconnectGoogleAccount(owner.id);
    assert.equal(fallbackStore.getMovieMediaSourceStatus(movie), 'disconnected');
    assert.equal(fallbackStore.listPublicLiveRooms(hub).some((r) => r.code === 'WP-LIFE2'), false);
    assert.ok(fallbackStore.movies.has(movie.id), 'Disconnected drive must preserve movie record');

    // Reconnect drive restores mediaSourceStatus = 'connected'
    fallbackStore.upsertGoogleAccount(
      owner.id,
      'life-owner@example.com',
      'sub-life',
      encryptSecret('ya29.life-reconnected'),
      'Primary Drive',
      { encryptedRefreshToken: encryptSecret('1//life-refresh'), expiresInSec: 3600 }
    );
    assert.equal(fallbackStore.getMovieMediaSourceStatus(movie), 'connected');

    // 7. Unpublish movie ends active room & removes from public listings while preserving movie metadata
    const unpub = await unpublishMovieLifecycle(movie.id, owner.id, owner.uid, hub);
    assert.equal(unpub.ok, true);
    assert.equal(unpub.terminatedSessions, 1);
    assert.equal(fallbackStore.rooms.get('WP-LIFE2')?.status, 'ended');
    assert.equal(fallbackStore.movies.has(movie.id), false);
    assert.equal(fallbackStore.privateMovies.has(df.id), true);
    assert.equal(
      fallbackStore.getMovieCatalogForUser(viewer.id, hub).some((m) => m.id === movie.id),
      false
    );

    // 8. Startup reconciliation handles stale rooms
    await reconcileRoomsOnStartup(hub);

    // 9. Permanent delete cascades cleanly and is idempotent
    const del1 = await permanentlyDeleteMovieCascade(movie.id, owner.id, owner.uid, hub);
    assert.equal(del1.ok, true);
    assert.equal(fallbackStore.movies.has(movie.id), false);
    assert.equal(fallbackStore.rooms.has('WP-LIFE1'), false);
    assert.equal(fallbackStore.rooms.has('WP-LIFE2'), false);
    const del2 = await permanentlyDeleteMovieCascade(movie.id, owner.id, owner.uid, hub);
    assert.equal(del2.ok, true);
  } finally {
    await close();
  }
});
