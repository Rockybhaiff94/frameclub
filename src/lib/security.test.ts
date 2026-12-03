import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { clampVolume, getVolumeIconTier } from './audioPrefs';
import {
  createDriveSetupToken,
  createMovieToken,
  createOAuthLoginStateToken,
  createSessionToken,
  createStreamTicket,
  decryptSecret,
  encryptSecret,
  evaluateRoomAccess,
  hashPassword,
  isSafeMediaUrl,
  isValidReactionEmoji,
  revokeRoomStreamTickets,
  SlidingWindowRateLimiter,
  verifyDiscordSignature,
  verifyDriveSetupToken,
  verifyMovieToken,
  verifyOAuthLoginStateToken,
  verifyPassword,
  verifySessionToken,
  verifyStreamTicket,
} from './security';
import { buildDriveSetupComponentsV2, IS_COMPONENTS_V2 } from '../server/discordBot';
import { capByteRangeHeader, parseFfmpegProbeOutput } from '../server/driveProxy';
import { fallbackStore } from '../server/fallbackStore';
import { runWeeklyCleanup } from '../server/cleanupJob';
import {
  computeDeterministicMovieId,
  deduplicatePublishedRows,
  sbListPublishedMoviesForOwnerResult,
  sbPublishMovieIdempotent,
  type SbPublishedMovieRow,
} from '../server/supabaseState';
import { CatalogFetchError, getPublishedMoviesForUser } from '../server/roomsService';
import type { WatchPartyWsHub } from '../server/wsHub';
import { detectAudioLanguagesFromTitle } from './sessionLifecycle';
import {
  buildPersonalizedReactionBar,
  recordEmojiUsage,
  removeEmojiShortcut,
  toggleFavoriteEmoji,
  type UserEmojiPrefs,
} from './emojiPrefs';

test('AES-256-GCM encrypts and decrypts OAuth tokens cleanly and rejects tampering', () => {
  const token = 'ya29.a0AfB_test_google_drive_access_token';
  const encrypted = encryptSecret(token);
  assert.notEqual(encrypted, token);
  assert.equal(decryptSecret(encrypted), token);
  assert.equal(decryptSecret(`${encrypted}tampered`), null);
});

test('signed stream tickets bind movieId and reject tampering or expiry', () => {
  const ticket = createStreamTicket({ movieId: 42, userId: 7, roomId: 9 }, 60);
  const valid = verifyStreamTicket(ticket, 42);
  assert.ok(valid);
  assert.equal(valid.userId, 7);
  assert.equal(valid.roomId, 9);

  // Wrong movieId must be rejected
  assert.equal(verifyStreamTicket(ticket, 99), null);
  // Tampered signature must be rejected
  assert.equal(verifyStreamTicket(`${ticket}x`, 42), null);
  // Expired ticket must be rejected
  assert.equal(verifyStreamTicket(ticket, 42, Math.floor(Date.now() / 1000) + 120), null);
});

test('session tokens round-trip and reject invalid signatures', () => {
  const token = createSessionToken({ uid: 'discord:123', userId: 5, provider: 'discord' });
  const parsed = verifySessionToken(token);
  assert.ok(parsed);
  assert.equal(parsed.uid, 'discord:123');
  assert.equal(verifySessionToken(`${token}bad`), null);
});

test('room password hashing uses scrypt and validates accurately', () => {
  const hash = hashPassword('cinema-night-42');
  assert.equal(verifyPassword('cinema-night-42', hash), true);
  assert.equal(verifyPassword('wrong-pass', hash), false);
});

test('URL validation blocks XSS schemes and private/SSRF hosts while allowing HTTPS and local assets', () => {
  assert.equal(isSafeMediaUrl('/src/assets/images/poster.jpg'), true);
  assert.equal(isSafeMediaUrl('https://lh3.googleusercontent.com/thumb.jpg'), true);
  assert.equal(isSafeMediaUrl('javascript:alert(1)'), false);
  assert.equal(isSafeMediaUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeMediaUrl('https://169.254.169.254/latest/meta-data'), false);
  assert.equal(isSafeMediaUrl('https://127.0.0.1/secret'), false);
  assert.equal(isSafeMediaUrl('https://10.0.0.5/internal'), false);
});

test('room access control enforces private rooms, kicks, approval queues, and host override', () => {
  // Kicked participant cannot rejoin
  const kicked = evaluateRoomAccess({
    visibility: 'public',
    accessMode: 'open',
    isHost: false,
    existingStatus: 'kicked',
    hasValidInvite: true,
    hasPassword: false,
    passwordValid: false,
  });
  assert.equal(kicked.allowed, false);

  // Private room without invite or passcode denied
  const privDenied = evaluateRoomAccess({
    visibility: 'private',
    accessMode: 'invite_only',
    isHost: false,
    hasValidInvite: false,
    hasPassword: false,
    passwordValid: false,
  });
  assert.equal(privDenied.allowed, false);

  // Private room with invite succeeds
  const privInvited = evaluateRoomAccess({
    visibility: 'private',
    accessMode: 'invite_only',
    isHost: false,
    hasValidInvite: true,
    hasPassword: false,
    passwordValid: false,
  });
  assert.equal(privInvited.allowed, true);

  // Public approval room puts newcomer into pending state
  const approvalPending = evaluateRoomAccess({
    visibility: 'public',
    accessMode: 'approval',
    isHost: false,
    hasValidInvite: false,
    hasPassword: false,
    passwordValid: false,
  });
  assert.equal(approvalPending.allowed, false);
  assert.equal(approvalPending.nextStatus, 'pending');
});

test('rate limiter enforces max requests per sliding window', () => {
  const limiter = new SlidingWindowRateLimiter(2, 1000);
  assert.equal(limiter.allow('user:1', 1000), true);
  assert.equal(limiter.allow('user:1', 1100), true);
  assert.equal(limiter.allow('user:1', 1200), false);
  assert.equal(limiter.allow('user:1', 2100), true);
});

test('drive setup tokens round-trip and reject expiry or tampering', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const tok = createDriveSetupToken(
    { uid: 'discord:123456', userId: 4, discordUserId: '123456', displayName: 'Ashish' },
    120
  );
  const decoded = verifyDriveSetupToken(tok, nowSec + 10);
  assert.equal(decoded?.uid, 'discord:123456');
  assert.equal(decoded?.discordUserId, '123456');
  assert.equal(verifyDriveSetupToken(`${tok}x`, nowSec + 10), null);
  assert.equal(verifyDriveSetupToken(tok, nowSec + 200), null);
});

test('Ed25519 Discord interaction signature verification validates authentic requests', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPubHex = Buffer.from(spki.subarray(spki.length - 32)).toString('hex');
  const timestamp = '1796258120';
  const rawBody = Buffer.from('{"type":1}', 'utf8');
  const sigHex = crypto
    .sign(null, Buffer.concat([Buffer.from(timestamp, 'utf8'), rawBody]), privateKey)
    .toString('hex');

  assert.equal(verifyDiscordSignature(rawBody, sigHex, timestamp, rawPubHex), true);
  assert.equal(verifyDiscordSignature(Buffer.from('{"type":2}'), sigHex, timestamp, rawPubHex), false);
});

test('Components V2 DM builder produces valid IS_COMPONENTS_V2 container layout', () => {
  const payload = buildDriveSetupComponentsV2({
    displayName: 'Ashish',
    discordUserId: '123456',
    setupUrl: 'https://frameclub-ten.vercel.app/drive-setup?token=abc',
    authorizeBotUrl: 'https://discord.com/oauth2/authorize?client_id=1576972673534402732',
    appOrigin: 'https://frameclub-ten.vercel.app',
    connectedEmails: ['ashish@example.com'],
    dmAuthorized: true,
  });

  assert.equal(payload.flags, IS_COMPONENTS_V2);
  assert.equal(payload.components.length, 1);
  assert.equal(payload.components[0].type, 17);
  const inner = payload.components[0].components as Array<{ type: number; components?: Array<{ type: number; style?: number }> }>;
  assert.ok(inner.some((c) => c.type === 10));
  assert.ok(inner.some((c) => c.type === 14));
  const actionRows = inner.filter((c) => c.type === 1);
  assert.equal(actionRows.length, 2);
  assert.ok(actionRows.some((r) => (r.components ?? []).some((b) => b.type === 2 && b.style === 5)));
});

test('upsertDriveFile preserves sharingAuthorized across file list refreshes and stream tickets carry Drive metadata', () => {
  const user = fallbackStore.upsertUser({
    uid: 'discord:9988776655',
    username: 'drivehost',
    displayName: 'Drive Host',
    email: null,
    avatarUrl: null,
  });

  const publishedDrive = fallbackStore.upsertDriveFile({
    ownerUserId: user.id,
    googleAccountId: null,
    driveFileId: 'driveFile_abc123xyz',
    name: 'ResidentEvil.mkv',
    mimeType: 'video/x-matroska',
    sizeBytes: '123456',
    durationSec: 1800,
    thumbnailUrl: null,
    driveCreatedTime: null,
    canDownload: true,
    sharingAuthorized: true,
  });
  assert.equal(publishedDrive.sharingAuthorized, true);

  // Subsequent /api/drive/files listing passes sharingAuthorized: false
  const refreshedDrive = fallbackStore.upsertDriveFile({
    ownerUserId: user.id,
    googleAccountId: null,
    driveFileId: 'driveFile_abc123xyz',
    name: 'ResidentEvil.mkv',
    mimeType: 'video/x-matroska',
    sizeBytes: '123456',
    durationSec: 1800,
    thumbnailUrl: null,
    driveCreatedTime: null,
    canDownload: true,
    sharingAuthorized: false,
  });
  assert.equal(refreshedDrive.id, publishedDrive.id);
  assert.equal(refreshedDrive.sharingAuthorized, true);

  const movie = fallbackStore.publishDriveMovie({
    slug: 'resident-evil-test',
    title: 'Resident Evil Test',
    description: 'Drive test',
    genre: 'Action',
    releaseYear: 2026,
    durationSec: 1800,
    posterUrl: '',
    backdropUrl: '',
    sourceType: 'drive',
    driveFileRecordId: refreshedDrive.id,
    publisherUserId: user.id,
    publisherName: user.displayName,
    visibility: 'public',
    sharingConsentConfirmed: true,
    mediaFormat: 'MATROSKA',
    qualityLabel: '1080p HD',
    audioTracks: ['Original Stereo'],
    subtitleTracks: [],
  });

  const ticket = createStreamTicket(
    fallbackStore.buildStreamTicketPayload(movie, user.id, 42),
    300
  );
  const decoded = verifyStreamTicket(ticket, movie.id);
  assert.equal(decoded?.driveFileId, 'driveFile_abc123xyz');
  assert.equal(decoded?.ownerUid, 'discord:9988776655');
  assert.equal(decoded?.mimeType, 'video/x-matroska');
});

test('capByteRangeHeader clamps unbounded or oversized ranges for serverless streaming', () => {
  assert.equal(capByteRangeHeader(undefined, 3_500_000), 'bytes=0-3499999');
  assert.equal(capByteRangeHeader('bytes=0-', 3_500_000), 'bytes=0-3499999');
  assert.equal(capByteRangeHeader('bytes=1000-2000', 3_500_000), 'bytes=1000-2000');
  assert.equal(capByteRangeHeader('bytes=1000-99999999', 3_500_000), 'bytes=1000-3500999');
  assert.equal(capByteRangeHeader('bytes=-512', 3_500_000), 'bytes=-512');
});

test('createMovieToken round-trips and restoreMovieFromToken restores Drive movie for room hosting', () => {
  const token = createMovieToken({
    id: 42,
    slug: 'resident-evil-restore-test',
    title: 'Resident Evil (2026)',
    description: 'Drive test restore',
    genre: 'Sci-Fi',
    releaseYear: 2026,
    durationSec: 5400,
    posterUrl: '',
    backdropUrl: '',
    sourceType: 'drive',
    publisherUid: 'discord:704548873145942076',
    publisherName: 'Ashish',
    visibility: 'private',
    unlistedToken: 'abc123',
    mediaFormat: 'MATROSKA',
    qualityLabel: '1080p HD',
    driveFileId: 'driveFile_restore_987654',
    mimeType: 'video/x-matroska',
    driveName: 'ResidentEvil.mkv',
    sizeBytes: '987654321',
  });

  assert.equal(verifyMovieToken(`${token}tampered`, 42), null);
  assert.equal(verifyMovieToken(token, 99), null);
  const verified = verifyMovieToken(token, 42);
  assert.ok(verified);

  const restored = fallbackStore.restoreMovieFromToken(verified);
  assert.equal(restored.id, 42);
  assert.equal(restored.sourceType, 'drive');
  assert.ok(restored.driveFileRecordId);

  const dFile = fallbackStore.driveFiles.get(restored.driveFileRecordId!);
  assert.equal(dFile?.driveFileId, 'driveFile_restore_987654');
  assert.equal(dFile?.sharingAuthorized, true);
  assert.equal(dFile?.canDownload, true);

  const hostUser = fallbackStore.usersByUid.get('discord:704548873145942076');
  assert.ok(hostUser);
  const room = fallbackStore.createRoom({
    code: 'RESTOR',
    name: 'Restored Room',
    movieId: restored.id,
    host: hostUser,
    visibility: 'private',
    accessMode: 'invite_only',
    password: '',
    allowMemberInvites: true,
    allowCallMembers: true,
    allowedCallMemberIds: [],
    discordInstanceId: null,
    discordChannelId: null,
  });
  assert.ok(room);
  assert.equal(room?.movieId, 42);
});

test('detectAudioLanguagesFromTitle extracts dual-audio languages cleanly', () => {
  assert.deepEqual(
    detectAudioLanguagesFromTitle('Resident Evil (2026) 1080p Hindi + English.mkv'),
    ['Hindi', 'English']
  );
  assert.deepEqual(detectAudioLanguagesFromTitle('MyHomeClip.mp4'), ['Original Stereo']);
});

test('single-host leaveRoom cleanly ends the session without leaving an orphaned active room', () => {
  const host = fallbackStore.upsertUser({
    uid: 'discord:555444333',
    username: 'solohost',
    displayName: 'Solo Host',
    email: null,
    avatarUrl: null,
  });
  const room = fallbackStore.createRoom({
    code: 'SOLO99',
    name: 'Solo Room',
    movieId: 1,
    host,
    visibility: 'public',
    accessMode: 'open',
    password: '',
    allowMemberInvites: true,
    allowCallMembers: true,
    allowedCallMemberIds: [],
    discordInstanceId: null,
    discordChannelId: null,
  });
  assert.ok(room);
  const outcome = fallbackStore.leaveRoom('SOLO99', host.id, new Set([host.id]), 120, true);
  assert.equal(outcome.left, true);
  assert.equal(outcome.wasHost, true);
  assert.equal(outcome.singleHostEnded, true);
  assert.equal(fallbackStore.rooms.get('SOLO99')?.status, 'ended');
});

test('OAuth login state tokens separate google_login and discord_login and reject tampering', () => {
  const googleState = createOAuthLoginStateToken({ purpose: 'google_login' });
  const parsedGoogle = verifyOAuthLoginStateToken(googleState, 'google_login');
  assert.ok(parsedGoogle);
  assert.equal(parsedGoogle.purpose, 'google_login');
  assert.ok(parsedGoogle.nonce);

  // Cross-purpose or tampered tokens must be rejected
  assert.equal(verifyOAuthLoginStateToken(googleState, 'discord_login'), null);
  assert.equal(verifyOAuthLoginStateToken(`${googleState}x`, 'google_login'), null);

  const discordState = createOAuthLoginStateToken({ purpose: 'discord_login' });
  const parsedDiscord = verifyOAuthLoginStateToken(discordState, 'discord_login');
  assert.ok(parsedDiscord);
  assert.equal(parsedDiscord.purpose, 'discord_login');
  assert.equal(verifyOAuthLoginStateToken(discordState, 'google_login'), null);
});

test('Drive expiry and disconnect keep Frame Club session active and preserve published movie records', () => {
  const user = fallbackStore.upsertUser({
    uid: 'google:1122334455',
    username: 'drive_owner_sep',
    displayName: 'Drive Owner',
    email: 'owner-sep@example.com',
    avatarUrl: null,
  });

  const acc = fallbackStore.upsertGoogleAccount(
    user.id,
    'owner-sep@example.com',
    'google-sub-sep-1',
    encryptSecret('ya29.access-1'),
    'Primary Drive',
    {
      encryptedRefreshToken: encryptSecret('1//refresh-1'),
      expiresInSec: 3600,
      scope: 'https://www.googleapis.com/auth/drive.readonly',
    }
  );

  // Upserting without a new refresh token must preserve the existing valid refresh token
  fallbackStore.upsertGoogleAccount(
    user.id,
    'owner-sep@example.com',
    'google-sub-sep-1',
    encryptSecret('ya29.access-2'),
    'Primary Drive',
    { expiresInSec: 3600 }
  );
  assert.ok(acc.encryptedRefreshToken);

  const df = fallbackStore.upsertDriveFile({
    ownerUserId: user.id,
    googleAccountId: acc.id,
    driveFileId: 'drive-file-sep-99',
    name: 'Independent Auth Cinema.mp4',
    mimeType: 'video/mp4',
    sizeBytes: '1048576',
    durationSec: 5400,
    thumbnailUrl: 'https://example.com/poster.jpg',
    driveCreatedTime: new Date().toISOString(),
    canDownload: true,
    sharingAuthorized: true,
  });

  const published = fallbackStore.publishDriveMovie({
    slug: 'independent-auth-cinema',
    sourceType: 'drive',
    driveFileRecordId: df.id,
    publisherUserId: user.id,
    publisherName: user.displayName,
    title: 'Independent Auth Cinema',
    description: 'Stays cataloged when Drive disconnects.',
    genre: 'Sci-Fi',
    releaseYear: 2026,
    durationSec: 5400,
    posterUrl: 'https://example.com/poster.jpg',
    backdropUrl: '',
    visibility: 'public',
    sharingConsentConfirmed: true,
    mediaFormat: 'mp4',
    qualityLabel: '1080p',
    audioTracks: ['English'],
    subtitleTracks: [],
  });

  let profile = fallbackStore.buildUserProfile(user.id, 'google');
  assert.ok(profile);
  assert.equal(profile.provider, 'google');
  assert.equal(profile.driveConnected, true);
  assert.equal(profile.driveStatus, 'connected');
  assert.equal(fallbackStore.formatMovieItem(published, user.id, new Map()).playbackAvailable, true);

  // Token expiry marks Drive expired without altering website login provider
  fallbackStore.markGoogleAccountExpired(user.id, acc.id);
  profile = fallbackStore.buildUserProfile(user.id, 'google');
  assert.ok(profile);
  assert.equal(profile.provider, 'google');
  assert.equal(profile.driveConnected, false);
  assert.equal(profile.driveStatus, 'expired');

  // Disconnecting Drive removes Drive access while website login & movie metadata remain intact
  const disconnected = fallbackStore.disconnectGoogleAccount(user.id, acc.id);
  assert.ok(disconnected.affectedMovieIds.includes(published.id));
  profile = fallbackStore.buildUserProfile(user.id, 'google');
  assert.ok(profile);
  assert.equal(profile.id, user.id);
  assert.equal(profile.provider, 'google');
  assert.equal(profile.driveConnected, false);
  assert.equal(profile.driveStatus, 'disconnected');

  const movieView = fallbackStore.formatMovieItem(published, user.id, new Map());
  assert.equal(movieView.id, published.id);
  assert.equal(movieView.publicationStatus, 'published');
  assert.equal(movieView.playbackAvailable, false);
});

test('Weekly cleanup removes temporary history & old ended rooms while preserving users, active rooms, and published movies', async () => {
  const user = fallbackStore.upsertUser({
    uid: 'discord:998877665',
    username: 'cleanup_tester',
    displayName: 'Cleanup Tester',
    email: null,
    avatarUrl: null,
  });

  const dfKeep = fallbackStore.upsertDriveFile({
    ownerUserId: user.id,
    googleAccountId: null,
    driveFileId: 'drive-file-cleanup-keep',
    name: 'Permanent Movie Record.mp4',
    mimeType: 'video/mp4',
    sizeBytes: '2048000',
    durationSec: 4200,
    thumbnailUrl: 'https://example.com/keep.jpg',
    driveCreatedTime: new Date().toISOString(),
    canDownload: true,
    sharingAuthorized: true,
  });

  const published = fallbackStore.publishDriveMovie({
    slug: 'permanent-movie-record',
    sourceType: 'drive',
    driveFileRecordId: dfKeep.id,
    publisherUserId: user.id,
    publisherName: user.displayName,
    title: 'Permanent Movie Record',
    description: 'Must survive weekly cleanup.',
    genre: 'Drama',
    releaseYear: 2026,
    durationSec: 4200,
    posterUrl: 'https://example.com/keep.jpg',
    backdropUrl: '',
    visibility: 'public',
    sharingConsentConfirmed: true,
    mediaFormat: 'mp4',
    qualityLabel: '1080p',
    audioTracks: ['English'],
    subtitleTracks: [],
  });

  const activeRoom = fallbackStore.createRoom({
    code: 'ACTV77',
    name: 'Active Room',
    movieId: published.id,
    host: user,
    visibility: 'public',
    accessMode: 'open',
    password: '',
    allowMemberInvites: true,
    allowCallMembers: true,
    allowedCallMemberIds: [],
    discordInstanceId: null,
    discordChannelId: null,
  });
  const oldEndedRoom = fallbackStore.createRoom({
    code: 'OLD777',
    name: 'Old Ended Room',
    movieId: published.id,
    host: user,
    visibility: 'private',
    accessMode: 'open',
    password: '',
    allowMemberInvites: true,
    allowCallMembers: true,
    allowedCallMemberIds: [],
    discordInstanceId: null,
    discordChannelId: null,
  });
  assert.ok(activeRoom);
  assert.ok(oldEndedRoom);

  const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  oldEndedRoom.status = 'ended';
  oldEndedRoom.endedAt = tenDaysAgo;

  fallbackStore.recordHistoryJoin(user.id, activeRoom, published, user.displayName);
  fallbackStore.recordHistoryJoin(user.id, oldEndedRoom, published, user.displayName);
  const histRaw = fallbackStore.watchHistory.get(user.id) ?? [];
  const oldHist = histRaw.find((h) => h.roomCode === 'OLD777');
  const recentHist = histRaw.find((h) => h.roomCode === 'ACTV77');
  assert.ok(oldHist);
  assert.ok(recentHist);
  oldHist.createdAt = tenDaysAgo;

  const result = await runWeeklyCleanup(new Date());
  assert.equal(result.ok, true);
  assert.ok(result.deletedInMemoryCount >= 2);

  // Old ended room and 10-day-old history are pruned
  assert.equal(fallbackStore.rooms.has('OLD777'), false);
  const remainingHist = fallbackStore.listWatchHistory(user.id);
  assert.equal(remainingHist.some((h) => h.roomCode === 'OLD777'), false);
  assert.equal(remainingHist.some((h) => h.roomCode === 'ACTV77'), true);

  // User, active room, and published movie are preserved
  assert.equal(fallbackStore.users.has(user.id), true);
  assert.equal(fallbackStore.rooms.has('ACTV77'), true);
  assert.equal(fallbackStore.movies.has(published.id), true);

  // Manual history deletion works cleanly
  assert.equal(fallbackStore.deleteWatchHistoryItem(user.id, recentHist.id), true);
  assert.equal(fallbackStore.listWatchHistory(user.id).length, 0);
});

test('Publishing deduplicates by (owner, driveFileId), preserves canonical ID across hydrations, and isolates private movies', () => {
  const mockWsHub = { getOnlineCount: () => 0 } as unknown as WatchPartyWsHub;
  const userA = fallbackStore.upsertUser({
    uid: 'google:dup-owner-a',
    canonicalId: 901,
    username: 'owner_a',
    displayName: 'Owner A',
  });
  const userB = fallbackStore.upsertUser({
    uid: 'discord:dup-owner-b',
    canonicalId: 902,
    username: 'owner_b',
    displayName: 'Owner B',
  });
  assert.equal(userA.id, 901);
  assert.equal(userB.id, 902);

  const dfA = fallbackStore.upsertDriveFile({
    ownerUserId: userA.id,
    googleAccountId: null,
    driveFileId: 'drive-unique-A1',
    name: 'Shared Title.mp4',
    mimeType: 'video/mp4',
    sizeBytes: '4096',
    durationSec: 3600,
    thumbnailUrl: null,
    driveCreatedTime: null,
    canDownload: true,
    sharingAuthorized: true,
  });

  const first = fallbackStore.publishDriveMovie({
    slug: 'shared-title-a1',
    sourceType: 'drive',
    driveFileRecordId: dfA.id,
    publisherUserId: userA.id,
    publisherName: userA.displayName,
    title: 'Shared Title',
    description: 'First canonical publish record.',
    genre: 'Sci-Fi',
    releaseYear: 2026,
    durationSec: 3600,
    posterUrl: '',
    backdropUrl: '',
    visibility: 'private',
    sharingConsentConfirmed: true,
    mediaFormat: 'MP4',
    qualityLabel: '1080p HD',
    audioTracks: ['English'],
    subtitleTracks: [],
  });

  // Publishing the same (owner, driveFileId) again must return exact same canonical movie (no duplicate)
  const second = fallbackStore.publishDriveMovie({
    slug: 'shared-title-a1-retry',
    sourceType: 'drive',
    driveFileRecordId: dfA.id,
    publisherUserId: userA.id,
    publisherName: userA.displayName,
    title: 'Shared Title Retry',
    description: 'Retry should return existing active record.',
    genre: 'Sci-Fi',
    releaseYear: 2026,
    durationSec: 3600,
    posterUrl: '',
    backdropUrl: '',
    visibility: 'private',
    sharingConsentConfirmed: true,
    mediaFormat: 'MP4',
    qualityLabel: '1080p HD',
    audioTracks: ['English'],
    subtitleTracks: [],
  });
  assert.equal(second.id, first.id);

  // Another user publishing a DIFFERENT Drive file with the SAME title is allowed and stays isolated
  const dfB = fallbackStore.upsertDriveFile({
    ownerUserId: userB.id,
    googleAccountId: null,
    driveFileId: 'drive-unique-B1',
    name: 'Shared Title.mp4',
    mimeType: 'video/mp4',
    sizeBytes: '4096',
    durationSec: 3600,
    thumbnailUrl: null,
    driveCreatedTime: null,
    canDownload: true,
    sharingAuthorized: true,
  });
  const movieB = fallbackStore.publishDriveMovie({
    slug: 'shared-title-b1',
    sourceType: 'drive',
    driveFileRecordId: dfB.id,
    publisherUserId: userB.id,
    publisherName: userB.displayName,
    title: 'Shared Title',
    description: 'User B independent file with same title.',
    genre: 'Drama',
    releaseYear: 2026,
    durationSec: 3600,
    posterUrl: '',
    backdropUrl: '',
    visibility: 'public',
    sharingConsentConfirmed: true,
    mediaFormat: 'MP4',
    qualityLabel: '1080p HD',
    audioTracks: ['English'],
    subtitleTracks: [],
  });
  assert.notEqual(movieB.id, first.id);

  // Simulate repeated refresh hydrations & verify User A always sees exactly 1 published movie and User B cannot see A's private movie
  for (let i = 0; i < 3; i += 1) {
    fallbackStore.hydratePublishedMovieRow({
      id: 500 + i,
      movie_id: first.id,
      public_id: first.slug,
      slug: first.slug,
      owner_user_id: userA.id,
      publisher_uid: userA.uid,
      publisher_name: userA.displayName,
      drive_file_id: 'drive-unique-A1',
      google_account_id: null,
      mime_type: 'video/mp4',
      size_bytes: '4096',
      title: 'Shared Title',
      description: 'Canonical hydrated movie.',
      genre: 'Sci-Fi',
      release_year: 2026,
      duration_sec: 3600,
      poster_url: '',
      visibility: 'private',
      unlisted_token: first.unlistedToken,
      media_format: 'MP4',
      quality_label: '1080p HD',
      audio_tracks_json: '["English"]',
      publication_status: 'published',
      is_published: true,
      expires_at: null,
      revoked_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
  }

  const ownedByA = fallbackStore.getPublishedMoviesForOwner(userA.id, userA.uid, mockWsHub);
  assert.equal(ownedByA.filter((m) => m.driveFileId === 'drive-unique-A1').length, 1);
  assert.equal(ownedByA[0].publisherUid, userA.uid);

  const catalogForB = fallbackStore.getMovieCatalogForUser(userB.id, mockWsHub);
  assert.equal(catalogForB.some((m) => m.id === first.id), false);
  assert.equal(catalogForB.some((m) => m.id === movieB.id), true);
});

test('deduplicatePublishedRows consolidates historical duplicates deterministically', () => {
  const baseRow: SbPublishedMovieRow = {
    id: 10,
    movie_id: computeDeterministicMovieId('google:u1', 'file-1'),
    public_id: 'film-canonical',
    slug: 'film-canonical',
    publisher_uid: 'google:u1',
    publisher_name: 'User One',
    drive_file_id: 'file-1',
    google_account_id: null,
    mime_type: 'video/mp4',
    size_bytes: '100',
    title: 'Canonical Film',
    description: 'Canonical film description.',
    genre: 'Indie',
    release_year: 2026,
    duration_sec: 1200,
    poster_url: '',
    visibility: 'public',
    publication_status: 'published',
    is_published: true,
    unlisted_token: 'tok',
    media_format: 'MP4',
    quality_label: '1080p',
    audio_tracks_json: '["English"]',
    expires_at: null,
    revoked_at: null,
    created_at: '2026-12-01T10:00:00.000Z',
    updated_at: '2026-12-01T10:00:00.000Z',
  };
  const dupLater = {
    ...baseRow,
    id: 15,
    movie_id: baseRow.movie_id + 1,
    slug: 'film-dup-2',
    created_at: '2026-12-02T10:00:00.000Z',
  };
  const { deduped, duplicates } = deduplicatePublishedRows([dupLater, baseRow]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].id, 10);
  assert.equal(duplicates.length, 1);
  assert.deepEqual(duplicates[0].extraIds, [15]);
});

test('Supabase publish coalesces concurrent writes and query failure throws CatalogFetchError instead of returning empty list', async () => {
  const prevUrl = process.env.SUPABASE_URL;
  const prevKey = process.env.SUPABASE_SECRET_KEY;
  const prevFetch = globalThis.fetch;
  const mockWsHub = { getOnlineCount: () => 0 } as unknown as WatchPartyWsHub;

  process.env.SUPABASE_URL = 'https://mock.supabase.local';
  process.env.SUPABASE_SECRET_KEY = 'mock-secret-key';

  let postCount = 0;
  const committedRow: SbPublishedMovieRow = {
    id: 77,
    movie_id: computeDeterministicMovieId('google:conc-1', 'drive-conc-1'),
    public_id: 'concurrent-film',
    slug: 'concurrent-film',
    publisher_uid: 'google:conc-1',
    publisher_name: 'Concurrent Tester',
    drive_file_id: 'drive-conc-1',
    google_account_id: 1,
    mime_type: 'video/mp4',
    size_bytes: '999',
    title: 'Concurrent Film',
    description: 'Concurrent test film.',
    genre: 'Sci-Fi',
    release_year: 2026,
    duration_sec: 1500,
    poster_url: '',
    visibility: 'public',
    publication_status: 'published',
    is_published: true,
    unlisted_token: 'tok-conc',
    media_format: 'MP4',
    quality_label: '1080p HD',
    audio_tracks_json: '["English"]',
    expires_at: null,
    revoked_at: null,
    created_at: '2026-12-03T12:00:00.000Z',
    updated_at: '2026-12-03T12:00:00.000Z',
  };

  try {
    let failDb = false;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      if (failDb) {
        return new Response(JSON.stringify({ code: '57P01', message: 'temporary outage' }), {
          status: 503,
        });
      }
      if ((init?.method || 'GET').toUpperCase() === 'POST') {
        postCount += 1;
        await new Promise((r) => setTimeout(r, 20));
        return new Response(JSON.stringify([committedRow]), { status: 201 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;

    const payload = {
      correlationId: 'corr-conc-test',
      slug: 'concurrent-film',
      publisherUid: 'google:conc-1',
      publisherName: 'Concurrent Tester',
      driveFileId: 'drive-conc-1',
      mimeType: 'video/mp4',
      sizeBytes: '999',
      title: 'Concurrent Film',
      description: 'Concurrent test film.',
      genre: 'Sci-Fi',
      releaseYear: 2026,
      durationSec: 1500,
      posterUrl: '',
      visibility: 'public' as const,
      unlistedToken: 'tok-conc',
      mediaFormat: 'MP4',
      qualityLabel: '1080p HD',
      audioTracks: ['English'],
    };

    const [r1, r2] = await Promise.all([
      sbPublishMovieIdempotent(payload),
      sbPublishMovieIdempotent(payload),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(postCount, 1);

    // Simulate temporary Supabase query failure — MUST NOT return ok:true empty []
    failDb = true;
    const failedList = await sbListPublishedMoviesForOwnerResult('google:conc-1', 'corr-fail');
    assert.equal(failedList.ok, false);

    await assert.rejects(
      () => getPublishedMoviesForUser(9999, 'google:conc-1', mockWsHub, 'corr-fail-2'),
      (err: unknown) => err instanceof CatalogFetchError && err.status === 503
    );
  } finally {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.SUPABASE_SECRET_KEY;
    else process.env.SUPABASE_SECRET_KEY = prevKey;
  }
});

test('isValidReactionEmoji supports standard Unicode and Discord static/animated custom emojis while rejecting XSS', () => {
  assert.equal(isValidReactionEmoji('🔥'), true);
  assert.equal(isValidReactionEmoji('🥳'), true);
  assert.equal(isValidReactionEmoji('<:party_pop:123456789012345678>'), true);
  assert.equal(isValidReactionEmoji('<a:hyper_dance:123456789012345678>'), true);

  assert.equal(isValidReactionEmoji(''), false);
  assert.equal(isValidReactionEmoji('<script>alert(1)</script>'), false);
  assert.equal(isValidReactionEmoji('plain text'), false);
});

test('Personalized emoji prefs prioritize favorites and most-used emojis and allow shortcut removal', () => {
  let prefs: UserEmojiPrefs = { usageCounts: {}, favorites: [], hiddenShortcuts: [] };
  const customAnim = '<a:cinema_hype:123456789012345678>';

  prefs = recordEmojiUsage(prefs, '🥳');
  prefs = recordEmojiUsage(prefs, '🥳');
  prefs = recordEmojiUsage(prefs, customAnim);
  prefs = toggleFavoriteEmoji(prefs, customAnim);
  prefs = removeEmojiShortcut(prefs, '🍿');

  const bar = buildPersonalizedReactionBar(prefs, [
    {
      id: '123456789012345678',
      name: 'cinema_hype',
      animated: true,
      markup: customAnim,
      url: '/api/media/image?url=https%3A%2F%2Fcdn.discordapp.com%2Femojis%2F123456789012345678.gif',
    },
  ]);

  assert.equal(bar[0].emoji, customAnim);
  assert.equal(bar[0].isFavorite, true);
  assert.equal(bar[1].emoji, '🥳');
  assert.equal(bar.some((b) => b.emoji === '🍿'), false);
});

test('revokeRoomStreamTickets invalidates only temporary stream tickets for the ended room', () => {
  const roomATicket = createStreamTicket({ movieId: 55, userId: 1, roomId: 9001 });
  const roomBTicket = createStreamTicket({ movieId: 55, userId: 1, roomId: 9002 });

  assert.ok(verifyStreamTicket(roomATicket, 55));
  assert.ok(verifyStreamTicket(roomBTicket, 55));

  revokeRoomStreamTickets(9001);

  assert.equal(verifyStreamTicket(roomATicket, 55), null);
  assert.ok(verifyStreamTicket(roomBTicket, 55));
});

test('audioPrefs clampVolume and getVolumeIconTier cover 0%, low, medium, and high tiers', () => {
  assert.equal(clampVolume(1.5), 1);
  assert.equal(clampVolume(-0.2), 0);
  assert.equal(clampVolume(0.5), 0.5);
  assert.equal(getVolumeIconTier(0, false), 'muted');
  assert.equal(getVolumeIconTier(0.8, true), 'muted');
  assert.equal(getVolumeIconTier(0.25, false), 'low');
  assert.equal(getVolumeIconTier(0.5, false), 'medium');
  assert.equal(getVolumeIconTier(1, false), 'high');
});

test('parseFfmpegProbeOutput extracts MKV HIN EAC-3 5.1 and ENG AAC Stereo streams cleanly', () => {
  const sampleStderr = `
Input #0, matroska,webm, from 'https://www.googleapis.com/drive/v3/files/1hV39?alt=media':
  Duration: 01:57:57.46, start: 0.000000, bitrate: 3713 kb/s
  Stream #0:0: Video: h264 (High), yuv420p(progressive), 1920x808, 24 fps
  Stream #0:1(hin): Audio: eac3, 48000 Hz, 5.1(side), fltp, 224 kb/s (default)
    Metadata:
      title           : Hindi [DDP 5.1 224Kbps]
  Stream #0:2(eng): Audio: aac (LC), 48000 Hz, stereo, fltp
    Metadata:
      title           : English [AAC 2.0]
`;
  const parsed = parseFfmpegProbeOutput(sampleStderr);
  assert.equal(parsed.container, 'matroska,webm');
  assert.equal(parsed.videoCodec, 'h264');
  assert.equal(parsed.width, 1920);
  assert.equal(parsed.height, 808);
  assert.equal(parsed.audioTracks.length, 2);
  assert.equal(parsed.audioTracks[0].language, 'hin');
  assert.equal(parsed.audioTracks[0].codec, 'eac3');
  assert.equal(parsed.audioTracks[0].channels, 6);
  assert.equal(parsed.audioTracks[0].browserSupported, false);
  assert.match(parsed.audioTracks[0].label, /Hindi/i);
  assert.equal(parsed.audioTracks[1].language, 'eng');
  assert.equal(parsed.audioTracks[1].codec, 'aac');
  assert.equal(parsed.audioTracks[1].channels, 2);
  assert.equal(parsed.audioTracks[1].browserSupported, true);
  assert.match(parsed.audioTracks[1].label, /English/i);
});
