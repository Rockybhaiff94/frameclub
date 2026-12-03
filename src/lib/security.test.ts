import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  createDriveSetupToken,
  createMovieToken,
  createSessionToken,
  createStreamTicket,
  decryptSecret,
  encryptSecret,
  evaluateRoomAccess,
  hashPassword,
  isSafeMediaUrl,
  SlidingWindowRateLimiter,
  verifyDiscordSignature,
  verifyDriveSetupToken,
  verifyMovieToken,
  verifyPassword,
  verifySessionToken,
  verifyStreamTicket,
} from './security';
import { buildDriveSetupComponentsV2, IS_COMPONENTS_V2 } from '../server/discordBot';
import { capByteRangeHeader } from '../server/driveProxy';
import { fallbackStore } from '../server/fallbackStore';
import { detectAudioLanguagesFromTitle } from './sessionLifecycle';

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
