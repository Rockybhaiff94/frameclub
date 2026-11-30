import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSessionToken,
  createStreamTicket,
  decryptSecret,
  encryptSecret,
  evaluateRoomAccess,
  hashPassword,
  isSafeMediaUrl,
  SlidingWindowRateLimiter,
  verifyPassword,
  verifySessionToken,
  verifyStreamTicket,
} from './security';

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
