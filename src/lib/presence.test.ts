import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionToken, verifySessionToken } from './security.ts';
import { PresenceRegistry } from '../server/presenceRegistry.ts';

test('PresenceRegistry deduplicates multiple sessions per user and drops viewer count to 0 when all disconnect', () => {
  const reg = new PresenceRegistry();
  const t0 = 1_700_000_000_000;

  reg.heartbeatSession({
    sessionId: 'tab_1',
    userId: 10,
    roomId: 1,
    roomCode: 'wp-test',
    platform: 'website',
    nowMs: t0,
  });
  reg.heartbeatSession({
    sessionId: 'tab_2',
    userId: 10,
    roomId: 1,
    roomCode: 'WP-TEST',
    platform: 'discord_activity',
    nowMs: t0 + 1000,
  });
  reg.heartbeatSession({
    sessionId: 'tab_3',
    userId: 20,
    roomId: 1,
    roomCode: 'WP-TEST',
    platform: 'website',
    nowMs: t0 + 2000,
  });

  // 3 active sessions across 2 unique users -> viewerCount = 2
  assert.equal(reg.getActiveSessions('WP-TEST', t0 + 3000).length, 3);
  assert.equal(reg.getActiveViewerCount('WP-TEST', t0 + 3000), 2);

  // Closing 1 tab for user 10 keeps user 10 online via tab_2
  reg.disconnectSession('tab_1');
  assert.equal(reg.getActiveViewerCount('WP-TEST', t0 + 4000), 2);

  // Closing tab_2 drops user 10 -> viewerCount = 1
  reg.disconnectSession('tab_2');
  assert.equal(reg.getActiveViewerCount('WP-TEST', t0 + 5000), 1);

  // Closing last user drops viewerCount to 0 (no ghost 1-viewer floor)
  reg.disconnectSession('tab_3');
  assert.equal(reg.getActiveViewerCount('WP-TEST', t0 + 6000), 0);
});

test('PresenceRegistry expires stale heartbeats after TTL (crashed browser / network drop)', () => {
  const reg = new PresenceRegistry();
  const t0 = 1_700_000_000_000;

  reg.heartbeatSession({
    sessionId: 'ws_crashed',
    userId: 42,
    roomCode: 'WP-TTL',
    platform: 'discord_activity',
    nowMs: t0,
  });

  assert.equal(reg.getActiveViewerCount('WP-TTL', t0 + 15_000, 30_000), 1);
  assert.equal(reg.getActiveViewerCount('WP-TTL', t0 + 31_000, 30_000), 0);
});

test('Session tokens preserve per-session platform (discord_activity vs website) and reject tampering', () => {
  const discordTok = createSessionToken({
    uid: 'discord:12345',
    userId: 7,
    provider: 'discord',
    platform: 'discord_activity',
  });
  const webTok = createSessionToken({
    uid: 'discord:12345',
    userId: 7,
    provider: 'discord',
    platform: 'website',
  });

  const dVerified = verifySessionToken(discordTok);
  const wVerified = verifySessionToken(webTok);

  assert.equal(dVerified?.platform, 'discord_activity');
  assert.equal(wVerified?.platform, 'website');
  assert.equal(verifySessionToken(`${discordTok}x`), null);
});
