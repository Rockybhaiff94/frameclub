import crypto from 'node:crypto';

const EPHEMERAL_ENCRYPTION_KEY = crypto.randomBytes(32);
const EPHEMERAL_SIGNING_SECRET = crypto.randomBytes(32);

function getEncryptionKey(): Buffer {
  const raw = process.env.TOKEN_ENCRYPTION_KEY?.trim();
  if (raw && raw.length >= 32) {
    return crypto.createHash('sha256').update(raw).digest();
  }
  const seed =
    process.env.SESSION_SIGNING_SECRET?.trim() ||
    process.env.DISCORD_CLIENT_SECRET?.trim() ||
    process.env.SUPABASE_SECRET_KEY?.trim() ||
    process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (seed) {
    return crypto.createHash('sha256').update(`enc:${seed}`).digest();
  }
  if (process.env.VERCEL || process.env.RENDER || process.env.NODE_ENV === 'production') {
    return crypto.createHash('sha256').update('enc:watchparty-vercel-encryption-fallback').digest();
  }
  return EPHEMERAL_ENCRYPTION_KEY;
}

function getSigningSecret(): Buffer {
  const raw = process.env.SESSION_SIGNING_SECRET?.trim();
  if (raw && raw.length >= 16) {
    return crypto.createHash('sha256').update(raw).digest();
  }
  const seed =
    process.env.DISCORD_CLIENT_SECRET?.trim() ||
    process.env.SUPABASE_SECRET_KEY?.trim() ||
    process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (seed) {
    return crypto.createHash('sha256').update(`sig:${seed}`).digest();
  }
  if (process.env.VERCEL || process.env.RENDER || process.env.NODE_ENV === 'production') {
    return crypto.createHash('sha256').update('sig:watchparty-vercel-signing-fallback').digest();
  }
  return EPHEMERAL_SIGNING_SECRET;
}

/**
 * Encrypts sensitive tokens (e.g., Google Drive / Discord OAuth access tokens)
 * using AES-256-GCM before persisting in memory or PostgreSQL.
 */
export function encryptSecret(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptSecret(ciphertext: string): string | null {
  try {
    const parts = ciphertext.split('.');
    if (parts.length !== 3) return null;
    const [ivB64, tagB64, dataB64] = parts;
    const iv = Buffer.from(ivB64, 'base64url');
    const tag = Buffer.from(tagB64, 'base64url');
    const encrypted = Buffer.from(dataB64, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export interface StreamTicketPayload {
  movieId: number;
  userId: number;
  roomId?: number;
  driveFileId?: string;
  ownerUid?: string;
  mimeType?: string;
  exp: number;
}

/**
 * Issues a short-lived HMAC-SHA256 signed streaming ticket so `<video src>`
 * can request byte-ranges without exposing OAuth tokens or user bearer secrets.
 */
export function computeStreamTicketTtl(durationSec?: number | null): number {
  const safeDuration = typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0;
  return Math.min(21_600, Math.max(14_400, Math.ceil(safeDuration * 1.5)));
}

export function createStreamTicket(
  payload: Omit<StreamTicketPayload, 'exp'>,
  ttlSeconds = 14_400
): string {
  const fullPayload: StreamTicketPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

const revokedRoomStreams = new Map<number, number>();

/**
 * Revokes temporary stream tickets bound to a closed watch party room
 * without invalidating user sessions or OAuth links.
 */
export function revokeRoomStreamTickets(roomId: number, ttlSeconds = 600): void {
  if (!Number.isFinite(roomId)) return;
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [id, until] of revokedRoomStreams.entries()) {
    if (until < nowSec) revokedRoomStreams.delete(id);
  }
  revokedRoomStreams.set(roomId, nowSec + ttlSeconds);
}

export function diagnoseStreamTicketFailure(
  ticket: string,
  expectedMovieId: number,
  nowSec = Math.floor(Date.now() / 1000)
): 'malformed' | 'bad_signature' | 'movie_mismatch' | 'expired' | 'room_revoked' | 'valid' {
  const parts = ticket.split('.');
  if (parts.length !== 2) return 'malformed';
  const [encoded, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(encoded)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return 'bad_signature';
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as StreamTicketPayload;
    if (typeof parsed.movieId !== 'number' || typeof parsed.userId !== 'number') return 'malformed';
    if (parsed.movieId !== expectedMovieId) return 'movie_mismatch';
    if (typeof parsed.exp !== 'number' || parsed.exp < nowSec) return 'expired';
    if (typeof parsed.roomId === 'number') {
      const revokedUntil = revokedRoomStreams.get(parsed.roomId);
      if (revokedUntil && revokedUntil >= nowSec) return 'room_revoked';
    }
    return 'valid';
  } catch {
    return 'malformed';
  }
}

export function verifyStreamTicket(
  ticket: string,
  expectedMovieId: number,
  nowSec = Math.floor(Date.now() / 1000)
): StreamTicketPayload | null {
  const parts = ticket.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as StreamTicketPayload;
    if (typeof parsed.movieId !== 'number' || typeof parsed.userId !== 'number') return null;
    if (parsed.movieId !== expectedMovieId) return null;
    if (typeof parsed.exp !== 'number' || parsed.exp < nowSec) return null;
    if (typeof parsed.roomId === 'number') {
      const revokedUntil = revokedRoomStreams.get(parsed.roomId);
      if (revokedUntil && revokedUntil >= nowSec) return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export type SessionPlatform = 'discord_activity' | 'website';

export interface SessionTokenPayload {
  uid: string;
  userId: number;
  provider: 'guest' | 'discord' | 'google' | 'firebase' | 'supabase';
  platform?: SessionPlatform;
  username?: string;
  displayName?: string;
  avatarUrl?: string | null;
  exp: number;
}

export function createSessionToken(
  payload: Omit<SessionTokenPayload, 'exp'>,
  ttlSeconds = 60 * 60 * 24 * 7
): string {
  const full: SessionTokenPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(full)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(`sess.${encoded}`)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySessionToken(
  token: string,
  nowSec = Math.floor(Date.now() / 1000)
): SessionTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(`sess.${encoded}`)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionTokenPayload;
    if (!parsed.uid || typeof parsed.userId !== 'number' || parsed.exp < nowSec) return null;
    return parsed;
  } catch {
    return null;
  }
}

export interface MovieRestoreTokenPayload {
  id: number;
  slug: string;
  title: string;
  description: string;
  genre: string;
  releaseYear: number;
  durationSec: number;
  posterUrl: string;
  backdropUrl: string;
  sourceType: 'drive' | 'open_cinema';
  publisherUid: string;
  publisherName: string;
  visibility: 'public' | 'unlisted' | 'private';
  unlistedToken: string;
  mediaFormat: string;
  qualityLabel: string;
  driveFileId?: string;
  mimeType?: string;
  driveName?: string;
  sizeBytes?: string;
  customStreamUrl?: string;
  exp: number;
}

/**
 * Signs movie metadata so stateless serverless instances can re-hydrate published
 * Drive or custom-URL movies across cold starts and multi-lambda room creation.
 */
export function createMovieToken(
  payload: Omit<MovieRestoreTokenPayload, 'exp'>,
  ttlSeconds = 60 * 60 * 24 * 7
): string {
  const full: MovieRestoreTokenPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(full)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(`movie.${encoded}`)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyMovieToken(
  token: string,
  expectedMovieId?: number,
  nowSec = Math.floor(Date.now() / 1000)
): MovieRestoreTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(`movie.${encoded}`)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8')
    ) as MovieRestoreTokenPayload;
    if (
      typeof parsed.id !== 'number' ||
      !parsed.title ||
      !parsed.publisherUid ||
      (parsed.sourceType !== 'drive' && parsed.sourceType !== 'open_cinema') ||
      typeof parsed.exp !== 'number' ||
      parsed.exp < nowSec
    ) {
      return null;
    }
    if (expectedMovieId !== undefined && parsed.id !== expectedMovieId) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const stored = Buffer.from(keyHex, 'hex');
  if (derived.length !== stored.length) return false;
  return crypto.timingSafeEqual(derived, stored);
}

/**
 * Validates user-supplied image/thumbnail URLs to prevent XSS (`javascript:`, `data:`)
 * and SSRF against loopback/private network addresses.
 */
export function isSafeMediaUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  // Allow relative local asset paths (no protocol, no traversal)
  if (trimmed.startsWith('/src/assets/') || trimmed.startsWith('/api/')) {
    return !trimmed.includes('..');
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export interface RoomAccessCheckInput {
  visibility: 'public' | 'private';
  accessMode: 'open' | 'approval' | 'invite_only';
  isHost: boolean;
  existingStatus?: 'joined' | 'pending' | 'kicked' | 'left' | null;
  hasValidInvite: boolean;
  hasPassword: boolean;
  passwordValid: boolean;
  isDirectCallMemberAuthorized?: boolean;
}

export type RoomAccessDecision =
  | { allowed: true; nextStatus: 'joined' }
  | { allowed: false; nextStatus: 'pending' | 'denied'; reason: string };

export function evaluateRoomAccess(input: RoomAccessCheckInput): RoomAccessDecision {
  if (input.isHost) {
    return { allowed: true, nextStatus: 'joined' };
  }
  if (input.existingStatus === 'kicked') {
    return { allowed: false, nextStatus: 'denied', reason: 'You were removed from this room by the host.' };
  }
  if (input.existingStatus === 'joined') {
    return { allowed: true, nextStatus: 'joined' };
  }
  if (input.isDirectCallMemberAuthorized) {
    return { allowed: true, nextStatus: 'joined' };
  }

  if (input.visibility === 'private') {
    if (input.hasValidInvite) {
      if (input.hasPassword && !input.passwordValid) {
        return { allowed: false, nextStatus: 'denied', reason: 'Room passcode required.' };
      }
      return { allowed: true, nextStatus: 'joined' };
    }
    if (input.hasPassword && input.passwordValid) {
      return { allowed: true, nextStatus: 'joined' };
    }
    return {
      allowed: false,
      nextStatus: 'denied',
      reason: 'Private room requires an invitation link or valid passcode.',
    };
  }

  // Public room
  if (input.hasPassword && !input.passwordValid && !input.hasValidInvite) {
    return { allowed: false, nextStatus: 'denied', reason: 'Invalid room passcode.' };
  }
  if (input.accessMode === 'approval' && !input.hasValidInvite) {
    return {
      allowed: false,
      nextStatus: 'pending',
      reason: 'Join request sent. Waiting for host approval.',
    };
  }
  return { allowed: true, nextStatus: 'joined' };
}

export class SlidingWindowRateLimiter {
  private hits = new Map<string, number[]>();

  constructor(private readonly maxRequests: number, private readonly windowMs: number) {}

  allow(key: string, nowMs = Date.now()): boolean {
    const cutoff = nowMs - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (recent.length >= this.maxRequests) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(nowMs);
    this.hits.set(key, recent);
    return true;
  }
}

export interface DriveSetupTokenPayload {
  uid: string;
  userId?: number;
  discordUserId?: string | null;
  displayName?: string;
  source?: 'web_popup' | 'drive_setup';
  nonce?: string;
  exp: number;
}

export interface OAuthLoginStatePayload {
  purpose: 'google_login' | 'discord_login';
  nonce: string;
  linkToUid?: string | null;
  exp: number;
}

export function createOAuthLoginStateToken(
  payload: Omit<OAuthLoginStatePayload, 'exp' | 'nonce'>,
  ttlSeconds = 60 * 15
): string {
  const full: OAuthLoginStatePayload = {
    ...payload,
    nonce: crypto.randomBytes(12).toString('base64url'),
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(full)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(`oauth_login.${encoded}`)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyOAuthLoginStateToken(
  token: string,
  expectedPurpose?: OAuthLoginStatePayload['purpose'],
  nowSec = Math.floor(Date.now() / 1000)
): OAuthLoginStatePayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(`oauth_login.${encoded}`)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8')
    ) as OAuthLoginStatePayload;
    if (
      !parsed.nonce ||
      (parsed.purpose !== 'google_login' && parsed.purpose !== 'discord_login') ||
      typeof parsed.exp !== 'number' ||
      parsed.exp < nowSec
    ) {
      return null;
    }
    if (expectedPurpose && parsed.purpose !== expectedPurpose) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function createDriveSetupToken(
  payload: Omit<DriveSetupTokenPayload, 'exp'>,
  ttlSeconds = 60 * 30
): string {
  const full: DriveSetupTokenPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(full)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(`drive_setup.${encoded}`)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyDriveSetupToken(
  token: string,
  nowSec = Math.floor(Date.now() / 1000)
): DriveSetupTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getSigningSecret())
    .update(`drive_setup.${encoded}`)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as DriveSetupTokenPayload;
    if (!parsed.uid || typeof parsed.exp !== 'number' || parsed.exp < nowSec) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Verifies Discord's Ed25519 X-Signature-Ed25519 header over `timestamp + rawBody`.
 */
export function verifyDiscordSignature(
  rawBody: Buffer,
  signatureHex: string,
  timestamp: string,
  publicKeyHex: string
): boolean {
  if (!signatureHex || !timestamp || !publicKeyHex) return false;
  try {
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const pubKeyBytes = Buffer.from(publicKeyHex.trim(), 'hex');
    if (pubKeyBytes.length !== 32) return false;
    const keyObject = crypto.createPublicKey({
      key: Buffer.concat([spkiPrefix, pubKeyBytes]),
      format: 'der',
      type: 'spki',
    });
    const message = Buffer.concat([Buffer.from(timestamp, 'utf8'), rawBody]);
    const signature = Buffer.from(signatureHex.trim(), 'hex');
    return crypto.verify(null, message, keyObject, signature);
  } catch {
    return false;
  }
}

const DISCORD_CUSTOM_EMOJI_RE = /^<a?:[a-zA-Z0-9_]{1,64}:[0-9]{15,22}>$/;

/**
 * Validates live reaction payloads: supports standard Unicode emoji clusters
 * and Discord custom static/animated emoji markup (`<:name:id>` / `<a:name:id>`).
 */
export function isValidReactionEmoji(raw: string): boolean {
  const emoji = raw.trim();
  if (!emoji || emoji.length > 96) return false;
  if (DISCORD_CUSTOM_EMOJI_RE.test(emoji)) return true;
  if (emoji.includes('<') || emoji.includes('>') || emoji.length > 24) return false;
  return /\p{Extended_Pictographic}|\p{Emoji_Presentation}/u.test(emoji);
}
