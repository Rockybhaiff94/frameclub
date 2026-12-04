import crypto from 'node:crypto';
import {
  createMovieToken,
  createStreamTicket,
  decryptSecret,
  evaluateRoomAccess,
  hashPassword,
  verifyPassword,
  type MovieRestoreTokenPayload,
  type StreamTicketPayload,
} from '../lib/security.ts';
import {
  computeDeterministicMovieId,
  logPublishLifecycle,
  type SbPublishedMovieRow,
  type SbWatchRoomMovieSnapshot,
  type SbWatchRoomRow,
} from './supabaseState.ts';
import {
  isMovieCompleted,
  selectDeterministicReplacementHost,
  selectRandomEligibleReplacementHost,
} from '../lib/sessionLifecycle.ts';
import { computeExpectedPosition } from '../lib/syncEngine.ts';
import type {
  ChatMessageItem,
  GoogleDriveAccountSummary,
  MovieCommentItem,
  MovieDetailsResponse,
  MovieItem,
  PlaybackSnapshot,
  RoomParticipantInfo,
  UserProfile,
  WatchHistoryEntry,
  WatchRoomDetail,
  WatchRoomSummary,
} from '../types.ts';
import { SEED_MOVIES } from './seed.ts';
import type { WatchPartyWsHub } from './wsHub.ts';

interface MemUser {
  id: number;
  uid: string;
  username: string;
  displayName: string;
  email: string | null;
  avatarUrl: string | null;
  role: string;
  createdAt: Date;
  updatedAt: Date;
}

interface MemGoogleAccount {
  id: number;
  userId: number;
  googleSub: string;
  email: string;
  label: string;
  scope: string;
  encryptedAccessToken: string | null;
  encryptedRefreshToken?: string | null;
  tokenExpiresAt: Date | null;
  driveConnected: boolean;
  status: 'connected' | 'expired' | 'disconnected';
  updatedAt: Date;
}

interface MemDiscordAccount {
  userId: number;
  discordUserId: string;
  username: string;
  globalName: string | null;
  avatarHash: string | null;
  encryptedAccessToken: string | null;
  tokenExpiresAt: Date | null;
  dmAuthorized?: boolean;
  updatedAt: Date;
}

interface MemDriveFile {
  id: number;
  ownerUserId: number;
  googleAccountId: number | null;
  driveFileId: string;
  name: string;
  mimeType: string;
  sizeBytes: string;
  durationSec: number;
  thumbnailUrl: string | null;
  driveCreatedTime: string | null;
  canDownload: boolean;
  sharingAuthorized: boolean;
  updatedAt: Date;
}

interface MemMovie {
  id: number;
  slug: string;
  title: string;
  description: string;
  genre: string;
  releaseYear: number;
  durationSec: number;
  posterUrl: string;
  backdropUrl: string;
  sourceType: 'open_cinema' | 'drive';
  driveFileRecordId: number | null;
  publisherUserId: number;
  publisherName: string;
  visibility: 'public' | 'unlisted' | 'private';
  unlistedToken: string;
  sharingConsentConfirmed: boolean;
  mediaFormat: string;
  qualityLabel: string;
  audioTracks: string[];
  subtitleTracks: string[];
  revokedAt: Date | null;
  publicationStatus?: 'published' | 'unpublished' | 'deleted';
  publicationId?: string | null;
  privateMovieId?: number | null;
  viewsCount: number;
  likesCount: number;
  commentsCount: number;
  isFeatured: boolean;
  createdAt: Date;
}

interface MemPrivateMovie {
  id: number;
  ownerUserId: number;
  driveFileRecordId: number;
  driveFileId: string;
  title: string;
  description: string;
  genre: string;
  releaseYear: number;
  durationSec: number;
  posterUrl: string;
  backdropUrl: string;
  mediaFormat: string;
  qualityLabel: string;
  audioTracks: string[];
  subtitleTracks: string[];
  allowRequests: boolean;
  createdAt: Date;
  updatedAt: Date;
}

interface MemPlaybackRequest {
  id: number;
  privateMovieId: number;
  movieTitle: string;
  ownerUserId: number;
  requesterUserId: number;
  requesterName: string;
  status: 'pending' | 'approved' | 'rejected';
  roomCode: string | null;
  createdAt: Date;
}

interface MemMovieComment {
  id: number;
  movieId: number;
  userId: number;
  authorName: string;
  authorAvatar: string | null;
  content: string;
  editedAt: Date | null;
  deletedAt: Date | null;
  createdAt: Date;
}

interface MemMovieReport {
  id: number;
  movieId: number;
  commentId: number | null;
  reporterUserId: number;
  reason: string;
  details: string | null;
  status: string;
  createdAt: Date;
}

interface MemRoom {
  id: number;
  code: string;
  name: string;
  movieId: number;
  hostUserId: number;
  discordInstanceId: string | null;
  discordChannelId: string | null;
  visibility: 'public' | 'private';
  accessMode: 'open' | 'approval' | 'invite_only';
  passwordHash: string | null;
  allowCallMembers: boolean;
  allowedCallMemberIds: string[];
  status: 'active' | 'empty' | 'ending' | 'ended' | 'deleted';
  emptySince?: Date | null;
  closeReason: string | null;
  allowMemberInvites: boolean;
  selectedLanguage?: string | null;
  createdAt: Date;
  endedAt: Date | null;
}

interface MemParticipant {
  roomId: number;
  userId: number;
  displayName: string;
  avatarUrl: string | null;
  role: 'host' | 'participant';
  status: 'joined' | 'pending' | 'kicked' | 'left';
  joinedAt: Date;
  lastSeenAt: Date;
}

interface MemPlayback {
  roomId: number;
  movieId: number;
  isPlaying: boolean;
  positionSec: number;
  playbackRate: number;
  lastSyncAt: Date;
  updatedByUserId: number | null;
}

interface MemChat {
  id: number;
  roomId: number;
  userId: number;
  authorName: string;
  authorAvatar: string | null;
  content: string;
  messageType: 'text' | 'system' | 'reaction';
  deletedAt: Date | null;
  deletedByUserId: number | null;
  createdAt: Date;
}

interface MemInvite {
  id: number;
  roomId: number;
  createdByUserId: number;
  token: string;
  maxUses: number;
  usesCount: number;
  expiresAt: Date;
  createdAt: Date;
}

interface MemHostTransfer {
  id: number;
  roomId: number;
  fromUserId: number | null;
  toUserId: number | null;
  reason: string;
  playbackPositionSec: number;
  wasPlaying: boolean;
  createdAt: Date;
}

interface MemWatchHistory {
  id: number;
  userId: number;
  movieId: number;
  roomId: number | null;
  roomCode: string;
  hostName: string;
  joinedAt: Date;
  leftAt: Date | null;
  lastPositionSec: number;
  durationSec: number;
  completed: boolean;
  terminationReason: string;
  createdAt: Date;
}

interface MemAuditLog {
  id: number;
  actorUserId: number | null;
  action: string;
  resourceType: string;
  resourceId: string;
  metadataJson: string;
  createdAt: Date;
}

interface MemNotification {
  id: number;
  userId: number;
  type: string;
  title: string;
  body: string;
  roomCode: string | null;
  createdAt: Date;
}

// Circuit-breaker for transient Cloud SQL unavailability (no background probes or loops)
let fallbackActiveUntilMs = 0;

export function isUsingFallbackStore(): boolean {
  if (!process.env.SQL_HOST && !process.env.DATABASE_URL) {
    return true;
  }
  return Date.now() < fallbackActiveUntilMs;
}

export function isDbConnectionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: string; message?: string; cause?: unknown; severity?: string };
  const msg = String(err.message ?? '').toLowerCase();
  const code = String(err.code ?? '');
  const severity = String(err.severity ?? '').toLowerCase();
  if (
    code === 'ENOENT' ||
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET' ||
    code === '57P01' ||
    code === '08006' ||
    code === '08001' ||
    code === '42P01' ||
    code === '42703' ||
    msg.includes('connection terminated unexpectedly') ||
    msg.includes('enoent') ||
    msg.includes('econnrefused') ||
    msg.includes('timeout expired') ||
    msg.includes('permissiondenied') ||
    msg.includes('database query failed') ||
    msg.includes('unable to synchronize user account') ||
    msg.includes('failed to load') ||
    // Neon serverless: endpoint not found / branch deleted
    msg.includes('not_found') ||
    msg.includes('endpoint not found') ||
    msg.includes('project not found') ||
    msg.includes('does not exist') ||
    msg.includes('connection string') ||
    msg.includes('neon') ||
    severity === 'fatal'
  ) {
    return true;
  }
  if (err.cause && err.cause !== error) {
    return isDbConnectionError(err.cause);
  }
  return false;
}

export function markDbFallbackActive(): void {
  fallbackActiveUntilMs = Date.now() + 60_000;
}

class InMemoryFallbackStore {
  private nextUserId = 1;
  private nextGoogleAccountId = 1;
  private nextMovieId = 1;
  private nextCommentId = 1;
  private nextReportId = 1;
  private nextRoomId = 1;
  private nextChatId = 1;
  private nextInviteId = 1;
  private nextDriveFileId = 1;
  private nextTransferId = 1;
  private nextHistoryId = 1;
  private nextAuditId = 1;
  private nextNotifId = 1;

  public users = new Map<number, MemUser>();
  public usersByUid = new Map<string, MemUser>();
  public googleAccounts = new Map<number, MemGoogleAccount[]>(); // userId -> accounts[]
  public googleAccountsById = new Map<number, MemGoogleAccount>();
  public discordAccounts = new Map<number, MemDiscordAccount>();
  public driveFiles = new Map<number, MemDriveFile>();
  public privateMovies = new Map<number, MemPrivateMovie>();
  public playbackRequests = new Map<number, MemPlaybackRequest>();
  public movies = new Map<number, MemMovie>();
  public comments = new Map<number, MemMovieComment[]>(); // movieId -> comments[]
  public reports: MemMovieReport[] = [];
  public likes = new Set<string>(); // `${userId}:${movieId}`
  public watchlists = new Set<string>(); // `${userId}:${movieId}`
  public views = new Map<string, { lastPositionSec: number; watchedAt: Date }>();
  public rooms = new Map<string, MemRoom>(); // by code
  public roomsById = new Map<number, MemRoom>();
  public participants = new Map<number, Map<number, MemParticipant>>();
  public playback = new Map<number, MemPlayback>();
  public chats = new Map<number, MemChat[]>();
  public invites = new Map<number, MemInvite[]>();
  public hostTransfers: MemHostTransfer[] = [];
  public watchHistory = new Map<number, MemWatchHistory[]>(); // userId -> entries[]
  public auditLogs: MemAuditLog[] = [];
  public notifications = new Map<number, MemNotification[]>();
  public customStreamUrls = new Map<number, { url: string; mimeType: string }>();
  public thumbnails = new Map<string, { mimeType: string; buffer: Buffer; ownerUid: string }>();

  constructor() {
    this.seed();
  }

  private seed() {
    const curator = this.upsertUser({
      uid: 'system:open-cinema-curator',
      username: 'open_cinema',
      displayName: 'Open Cinema',
      email: null,
      avatarUrl: null,
    });
    curator.role = 'curator';

    const now = Date.now();
    SEED_MOVIES.forEach((item, idx) => {
      const m: MemMovie = {
        id: this.nextMovieId++,
        slug: item.slug,
        title: item.title,
        description: item.description,
        genre: item.genre,
        releaseYear: item.releaseYear,
        durationSec: item.durationSec,
        posterUrl: item.posterUrl,
        backdropUrl: item.backdropUrl,
        sourceType: 'open_cinema',
        driveFileRecordId: null,
        publisherUserId: curator.id,
        publisherName: item.publisherName,
        visibility: 'public',
        unlistedToken: crypto.randomBytes(10).toString('base64url'),
        sharingConsentConfirmed: true,
        mediaFormat: item.mimeType === 'video/quicktime' ? 'MOV (H.264)' : 'MP4 (H.264 / AAC)',
        qualityLabel: '720p HD',
        audioTracks: ['Original Stereo'],
        subtitleTracks: [],
        revokedAt: null,
        viewsCount: 0,
        likesCount: 0,
        commentsCount: 0,
        isFeatured: item.isFeatured,
        createdAt: new Date(now - idx * 3600_000),
      };
      this.movies.set(m.id, m);
    });
  }

  public addAuditLog(
    actorUserId: number | null,
    action: string,
    resourceType: string,
    resourceId: string,
    metadata: Record<string, unknown> = {}
  ) {
    this.auditLogs.push({
      id: this.nextAuditId++,
      actorUserId,
      action,
      resourceType,
      resourceId,
      metadataJson: JSON.stringify(metadata),
      createdAt: new Date(),
    });
    if (this.auditLogs.length > 500) {
      this.auditLogs.splice(0, this.auditLogs.length - 500);
    }
  }

  public upsertUser(input: {
    uid: string;
    canonicalId?: number;
    username: string;
    displayName: string;
    email?: string | null;
    avatarUrl?: string | null;
  }): MemUser {
    const existing = this.usersByUid.get(input.uid);
    if (existing) {
      if (
        typeof input.canonicalId === 'number' &&
        Number.isFinite(input.canonicalId) &&
        input.canonicalId > 0 &&
        existing.id !== input.canonicalId &&
        !this.users.has(input.canonicalId)
      ) {
        const oldId = existing.id;
        this.users.delete(oldId);
        existing.id = input.canonicalId;
        this.users.set(existing.id, existing);
        this.nextUserId = Math.max(this.nextUserId, existing.id + 1);
        const gList = this.googleAccounts.get(oldId);
        if (gList) {
          this.googleAccounts.delete(oldId);
          for (const g of gList) g.userId = existing.id;
          this.googleAccounts.set(existing.id, gList);
        }
        const dAcc = this.discordAccounts.get(oldId);
        if (dAcc) {
          this.discordAccounts.delete(oldId);
          dAcc.userId = existing.id;
          this.discordAccounts.set(existing.id, dAcc);
        }
        for (const m of this.movies.values()) {
          if (m.publisherUserId === oldId) m.publisherUserId = existing.id;
        }
        for (const df of this.driveFiles.values()) {
          if (df.ownerUserId === oldId) df.ownerUserId = existing.id;
        }
      }
      existing.displayName = input.displayName;
      if (input.email !== undefined) existing.email = input.email;
      if (input.avatarUrl !== undefined) existing.avatarUrl = input.avatarUrl;
      existing.updatedAt = new Date();
      return existing;
    }
    const desiredId =
      typeof input.canonicalId === 'number' &&
      Number.isFinite(input.canonicalId) &&
      input.canonicalId > 0 &&
      !this.users.has(input.canonicalId)
        ? input.canonicalId
        : this.nextUserId++;
    const created: MemUser = {
      id: desiredId,
      uid: input.uid,
      username: input.username,
      displayName: input.displayName,
      email: input.email ?? null,
      avatarUrl: input.avatarUrl ?? null,
      role: 'member',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    this.nextUserId = Math.max(this.nextUserId, created.id + 1);
    this.users.set(created.id, created);
    this.usersByUid.set(created.uid, created);
    return created;
  }

  public getUserById(userId: number): MemUser | null {
    return this.users.get(userId) ?? null;
  }

  public updateUserDisplayName(userId: number, displayName: string): void {
    const u = this.users.get(userId);
    if (u) {
      u.displayName = displayName;
      u.updatedAt = new Date();
    }
  }

  public upsertGoogleAccount(
    userId: number,
    email: string,
    googleSub: string,
    encryptedAccessToken: string,
    label?: string,
    options?: {
      encryptedRefreshToken?: string | null;
      expiresInSec?: number;
      scope?: string;
    }
  ): MemGoogleAccount {
    const list = this.googleAccounts.get(userId) ?? [];
    const existing = list.find((a) => a.email.toLowerCase() === email.toLowerCase());
    const expiresAt = new Date(Date.now() + (options?.expiresInSec ?? 55 * 60) * 1000);
    if (existing) {
      existing.googleSub = googleSub;
      existing.encryptedAccessToken = encryptedAccessToken;
      if (options?.encryptedRefreshToken) {
        existing.encryptedRefreshToken = options.encryptedRefreshToken;
      }
      if (options?.scope) {
        existing.scope = options.scope;
      }
      existing.tokenExpiresAt = expiresAt;
      existing.driveConnected = true;
      existing.status = 'connected';
      if (label) existing.label = label;
      existing.updatedAt = new Date();
      return existing;
    }
    const created: MemGoogleAccount = {
      id: this.nextGoogleAccountId++,
      userId,
      googleSub,
      email,
      label: label || (list.length === 0 ? 'Primary Drive' : `Drive #${list.length + 1}`),
      scope: options?.scope || 'https://www.googleapis.com/auth/drive.readonly',
      encryptedAccessToken,
      encryptedRefreshToken: options?.encryptedRefreshToken ?? null,
      tokenExpiresAt: expiresAt,
      driveConnected: true,
      status: 'connected',
      updatedAt: new Date(),
    };
    list.push(created);
    this.googleAccounts.set(userId, list);
    this.googleAccountsById.set(created.id, created);
    return created;
  }

  public listGoogleAccounts(userId: number): GoogleDriveAccountSummary[] {
    return (this.googleAccounts.get(userId) ?? []).map((a) => {
      const derivedStatus: 'connected' | 'expired' | 'disconnected' =
        a.status === 'expired'
          ? 'expired'
          : a.driveConnected && a.encryptedAccessToken
            ? 'connected'
            : 'disconnected';
      return {
        id: a.id,
        email: a.email,
        label: a.label,
        status: derivedStatus,
        scope: a.scope,
        driveConnected: derivedStatus === 'connected',
        updatedAt: a.updatedAt.toISOString(),
      };
    });
  }

  public markGoogleAccountExpired(userId: number, accountId?: number): void {
    const list = this.googleAccounts.get(userId) ?? [];
    for (const acc of list) {
      if (accountId !== undefined && acc.id !== accountId) continue;
      acc.driveConnected = false;
      acc.status = 'expired';
      acc.encryptedAccessToken = null;
      acc.encryptedRefreshToken = null;
      acc.updatedAt = new Date();
    }
  }

  public markGoogleAccountStatus(
    userId: number,
    email: string,
    googleSub: string,
    status: 'connected' | 'expired' | 'disconnected',
    label?: string
  ): void {
    const list = this.googleAccounts.get(userId) ?? [];
    const existing = list.find((a) => a.email.toLowerCase() === email.toLowerCase());
    if (existing) {
      existing.status = status;
      if (status !== 'connected') {
        existing.driveConnected = false;
        existing.encryptedAccessToken = null;
        existing.encryptedRefreshToken = null;
      }
      existing.updatedAt = new Date();
      return;
    }
    const created: MemGoogleAccount = {
      id: this.nextGoogleAccountId++,
      userId,
      googleSub,
      email,
      label: label || 'Primary Drive',
      scope: 'https://www.googleapis.com/auth/drive.readonly',
      encryptedAccessToken: null,
      encryptedRefreshToken: null,
      tokenExpiresAt: null,
      driveConnected: false,
      status,
      updatedAt: new Date(),
    };
    list.push(created);
    this.googleAccounts.set(userId, list);
    this.googleAccountsById.set(created.id, created);
  }

  public disconnectGoogleAccount(
    userId: number,
    accountId?: number
  ): { affectedMovieIds: number[]; revokedTokens: string[] } {
    const list = this.googleAccounts.get(userId) ?? [];
    const affectedMovieIds: number[] = [];
    const revokedTokens: string[] = [];
    for (const acc of list) {
      if (accountId !== undefined && acc.id !== accountId) continue;
      const plainRefresh = acc.encryptedRefreshToken ? decryptSecret(acc.encryptedRefreshToken) : null;
      const plainAccess = acc.encryptedAccessToken ? decryptSecret(acc.encryptedAccessToken) : null;
      if (plainRefresh) revokedTokens.push(plainRefresh);
      else if (plainAccess) revokedTokens.push(plainAccess);

      acc.driveConnected = false;
      acc.status = 'disconnected';
      acc.encryptedAccessToken = null;
      acc.encryptedRefreshToken = null;
      acc.updatedAt = new Date();

      for (const movie of this.movies.values()) {
        if (movie.publisherUserId !== userId || movie.sourceType !== 'drive') continue;
        const dFile = movie.driveFileRecordId ? this.driveFiles.get(movie.driveFileRecordId) : null;
        if (!accountId || !dFile?.googleAccountId || dFile.googleAccountId === acc.id) {
          affectedMovieIds.push(movie.id);
        }
      }
    }
    this.addAuditLog(userId, 'drive.disconnect', 'google_account', String(accountId ?? 'all'));
    return { affectedMovieIds, revokedTokens };
  }

  public upsertDiscordAccount(input: {
    userId: number;
    discordUserId: string;
    username: string;
    globalName: string | null;
    avatarHash: string | null;
    encryptedAccessToken: string | null;
    expiresInSec: number;
    dmAuthorized?: boolean;
  }) {
    const prev = this.discordAccounts.get(input.userId);
    this.discordAccounts.set(input.userId, {
      userId: input.userId,
      discordUserId: input.discordUserId,
      username: input.username,
      globalName: input.globalName,
      avatarHash: input.avatarHash,
      encryptedAccessToken: input.encryptedAccessToken,
      tokenExpiresAt: new Date(Date.now() + input.expiresInSec * 1000),
      dmAuthorized: input.dmAuthorized ?? prev?.dmAuthorized ?? false,
      updatedAt: new Date(),
    });
  }

  public setDiscordDmAuthorized(userId: number, authorized: boolean) {
    const acc = this.discordAccounts.get(userId);
    if (acc) {
      acc.dmAuthorized = authorized;
      acc.updatedAt = new Date();
    }
  }

  public buildUserProfile(
    userId: number,
    provider: 'guest' | 'discord' | 'google' | 'firebase' | 'supabase'
  ): UserProfile | null {
    const u = this.users.get(userId);
    if (!u) return null;
    const accounts = this.listGoogleAccounts(userId);
    const activeAcc = accounts.find((a) => a.driveConnected) ?? null;
    const expiredAcc = accounts.find((a) => a.status === 'expired') ?? null;
    const driveStatus: 'connected' | 'expired' | 'disconnected' = activeAcc
      ? 'connected'
      : expiredAcc
        ? 'expired'
        : 'disconnected';
    const dAcc = this.discordAccounts.get(userId);
    const safeAvatar =
      u.avatarUrl && u.avatarUrl.startsWith('https://')
        ? `/api/media/image?url=${encodeURIComponent(u.avatarUrl)}`
        : u.avatarUrl;
    return {
      id: u.id,
      uid: u.uid,
      username: u.username,
      displayName: u.displayName,
      email: u.email,
      avatarUrl: safeAvatar,
      provider,
      driveConnected: Boolean(activeAcc),
      driveStatus,
      driveEmail: activeAcc?.email ?? expiredAcc?.email ?? null,
      driveAccounts: accounts,
      discordConnected: Boolean(dAcc),
      discordUsername: dAcc?.globalName ?? dAcc?.username ?? null,
      discordUserId: dAcc?.discordUserId ?? null,
      dmAuthorized: Boolean(dAcc?.dmAuthorized),
    };
  }

  public formatMovieItem(
    m: MemMovie,
    userId: number | null,
    activeRoomByMovie?: Map<number, { code: string; viewers: number }>
  ): MovieItem {
    const key = userId ? `${userId}:${m.id}` : '';
    const v = userId ? this.views.get(key) : undefined;
    const active = activeRoomByMovie?.get(m.id);
    const owner = this.getUserById(m.publisherUserId);
    const dFile = m.driveFileRecordId ? this.driveFiles.get(m.driveFileRecordId) : undefined;
    const customStream = this.customStreamUrls.get(m.id);
    const movieToken = owner?.uid
      ? createMovieToken({
          id: m.id,
          slug: m.slug,
          title: m.title,
          description: m.description,
          genre: m.genre,
          releaseYear: m.releaseYear,
          durationSec: m.durationSec,
          posterUrl: m.posterUrl,
          backdropUrl: m.backdropUrl,
          sourceType: m.sourceType,
          publisherUid: owner.uid,
          publisherName: m.publisherName,
          visibility: m.visibility,
          unlistedToken: m.unlistedToken,
          mediaFormat: m.mediaFormat,
          qualityLabel: m.qualityLabel,
          driveFileId: dFile?.driveFileId,
          mimeType: dFile?.mimeType ?? customStream?.mimeType,
          driveName: dFile?.name,
          sizeBytes: dFile?.sizeBytes,
          customStreamUrl: customStream?.url,
        })
      : undefined;

    const driveConnectedAccounts = this.googleAccounts.get(m.publisherUserId) ?? [];
    const playbackAvailable =
      m.sourceType !== 'drive' ||
      driveConnectedAccounts.length === 0 ||
      driveConnectedAccounts.some((a) => a.driveConnected && a.status === 'connected');
    const publicationStatus: 'published' | 'unpublished' | 'deleted' =
      m.publicationStatus ?? (m.revokedAt ? 'unpublished' : 'published');
    const mediaSourceStatus: 'connected' | 'disconnected' = playbackAvailable
      ? 'connected'
      : 'disconnected';

    return {
      id: m.id,
      publicId: m.slug,
      slug: m.slug,
      title: m.title,
      description: m.description,
      genre: m.genre,
      releaseYear: m.releaseYear,
      durationSec: m.durationSec,
      posterUrl: m.posterUrl,
      backdropUrl: m.backdropUrl,
      sourceType: m.sourceType,
      publisherUserId: m.publisherUserId,
      publisherUid: owner?.uid,
      publisherName: m.publisherName,
      driveFileId: dFile?.driveFileId,
      visibility: m.visibility,
      viewsCount: m.viewsCount,
      likesCount: m.likesCount,
      commentsCount: m.commentsCount,
      mediaFormat: m.mediaFormat,
      qualityLabel: m.qualityLabel,
      unlistedToken: userId === m.publisherUserId ? m.unlistedToken : null,
      movieToken,
      audioTracks: m.audioTracks,
      publicationStatus,
      isPublished: !m.revokedAt,
      playbackAvailable,
      price: 0,
      currency: 'USD',
      isFeatured: m.isFeatured,
      createdAt: m.createdAt.toISOString(),
      isLiked: userId ? this.likes.has(key) : false,
      inWatchlist: userId ? this.watchlists.has(key) : false,
      lastPositionSec: v?.lastPositionSec ?? 0,
      watchedAt: v?.watchedAt ? v.watchedAt.toISOString() : null,
      activeRoomCode: active?.code ?? null,
      activeRoomViewers: active?.viewers ?? 0,
      privateMovieId: m.privateMovieId ?? m.driveFileRecordId ?? null,
      publicationId: m.publicationId ?? `pub_${m.id}`,
      mediaSourceStatus,
    };
  }

  public getMovieMediaSourceStatus(m: MemMovie): 'connected' | 'disconnected' {
    if (m.sourceType !== 'drive') return 'connected';
    const accounts = this.googleAccounts.get(m.publisherUserId) ?? [];
    if (accounts.length === 0) return 'connected';
    return accounts.some((a) => a.driveConnected && a.status === 'connected')
      ? 'connected'
      : 'disconnected';
  }

  public findCanonicalActiveRoom(movieId: number, hostUserId: number): MemRoom | null {
    for (const room of this.rooms.values()) {
      if (
        room.movieId === movieId &&
        room.hostUserId === hostUserId &&
        (room.status === 'active' || room.status === 'empty')
      ) {
        return room;
      }
    }
    return null;
  }

  private deduplicateMovieList(list: MemMovie[]): MemMovie[] {
    const seenOwnerFile = new Set<string>();
    const out: MemMovie[] = [];
    for (const m of list) {
      if (m.sourceType === 'drive' && m.driveFileRecordId) {
        const df = this.driveFiles.get(m.driveFileRecordId);
        const ownerUid = this.getUserById(m.publisherUserId)?.uid ?? String(m.publisherUserId);
        if (df?.driveFileId) {
          const dedupKey = `${ownerUid}::${df.driveFileId}`;
          if (seenOwnerFile.has(dedupKey)) {
            continue;
          }
          seenOwnerFile.add(dedupKey);
        }
      }
      out.push(m);
    }
    return out;
  }

  public getMovieCatalogForUser(userId: number | null, wsHub: WatchPartyWsHub): MovieItem[] {
    const visibleRaw = Array.from(this.movies.values())
      .filter(
        (m) =>
          !m.revokedAt &&
          m.publicationStatus !== 'unpublished' &&
          m.publicationStatus !== 'deleted' &&
          this.getMovieMediaSourceStatus(m) === 'connected' &&
          (m.visibility === 'public' || (userId !== null && m.publisherUserId === userId))
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const visible = this.deduplicateMovieList(visibleRaw);

    const activeRoomByMovie = new Map<number, { code: string; viewers: number }>();
    for (const room of this.rooms.values()) {
      if (room.status !== 'active' || room.visibility !== 'public') continue;
      const movie = this.movies.get(room.movieId);
      if (!movie || movie.revokedAt || movie.publicationStatus === 'unpublished' || movie.publicationStatus === 'deleted') {
        continue;
      }
      if (this.getMovieMediaSourceStatus(movie) !== 'connected') continue;
      const online = wsHub.getOnlineCount(room.code);
      if (online <= 0) continue;
      const prev = activeRoomByMovie.get(room.movieId);
      if (!prev || online > prev.viewers) {
        activeRoomByMovie.set(room.movieId, { code: room.code, viewers: online });
      }
    }

    return visible.map((m) => this.formatMovieItem(m, userId, activeRoomByMovie));
  }

  public getPublishedMoviesForOwner(
    userId: number,
    userUid: string,
    wsHub: WatchPartyWsHub
  ): MovieItem[] {
    const ownedRaw = Array.from(this.movies.values())
      .filter((m) => {
        if (m.revokedAt || m.sourceType !== 'drive') return false;
        if (m.publisherUserId === userId) return true;
        const owner = this.getUserById(m.publisherUserId);
        return Boolean(owner?.uid && owner.uid === userUid);
      })
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    const owned = this.deduplicateMovieList(ownedRaw);

    const activeRoomByMovie = new Map<number, { code: string; viewers: number }>();
    for (const room of this.rooms.values()) {
      if (room.status !== 'active' && room.status !== 'empty') continue;
      const online = wsHub.getOnlineCount(room.code);
      if (online <= 0) continue;
      const prev = activeRoomByMovie.get(room.movieId);
      if (!prev || online > prev.viewers) {
        activeRoomByMovie.set(room.movieId, { code: room.code, viewers: online });
      }
    }

    return owned.map((m) => this.formatMovieItem(m, userId, activeRoomByMovie));
  }

  public getMovieDetails(
    movieId: number,
    userId: number | null,
    wsHub: WatchPartyWsHub
  ): MovieDetailsResponse | null {
    const m = this.movies.get(movieId);
    if (!m || m.revokedAt) return null;

    const liveRooms = this.listPublicLiveRooms(wsHub).filter((r) => r.movieId === m.id);
    const activeRoomMap = new Map<number, { code: string; viewers: number }>();
    if (liveRooms[0]) {
      activeRoomMap.set(m.id, { code: liveRooms[0].code, viewers: liveRooms[0].viewerCount });
    }

    const commentList: MovieCommentItem[] = (this.comments.get(m.id) ?? [])
      .filter((c) => !c.deletedAt)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((c) => ({
        id: c.id,
        movieId: c.movieId,
        userId: c.userId,
        authorName: c.authorName,
        authorAvatar: c.authorAvatar,
        content: c.content,
        editedAt: c.editedAt ? c.editedAt.toISOString() : null,
        createdAt: c.createdAt.toISOString(),
      }));

    return {
      movie: this.formatMovieItem(m, userId, activeRoomMap),
      comments: commentList,
      activeRooms: liveRooms,
      audioTracks: m.audioTracks,
      subtitleTracks: m.subtitleTracks,
      canManage: userId !== null && userId === m.publisherUserId,
    };
  }

  public updateMovie(
    movieId: number,
    ownerUserId: number,
    patch: {
      title?: string;
      description?: string;
      genre?: string;
      visibility?: 'public' | 'unlisted' | 'private';
    }
  ): MemMovie | null {
    const m = this.movies.get(movieId);
    if (!m || m.publisherUserId !== ownerUserId || m.revokedAt) return null;
    if (patch.title) m.title = patch.title;
    if (patch.description) m.description = patch.description;
    if (patch.genre) m.genre = patch.genre;
    if (patch.visibility) {
      m.visibility = patch.visibility;
      if (patch.visibility === 'unlisted' && !m.unlistedToken) {
        m.unlistedToken = crypto.randomBytes(10).toString('base64url');
      }
      this.addAuditLog(ownerUserId, 'movie.visibility_changed', 'movie', String(movieId), {
        visibility: patch.visibility,
      });
    }
    return m;
  }

  public removeMovieFromLibrary(movieId: number, ownerUserId: number): boolean {
    const m = this.movies.get(movieId);
    if (!m || m.publisherUserId !== ownerUserId) return false;
    m.revokedAt = new Date();
    if (m.driveFileRecordId) {
      const df = this.driveFiles.get(m.driveFileRecordId);
      if (df) df.sharingAuthorized = false;
    }
    this.addAuditLog(ownerUserId, 'movie.removed_from_library', 'movie', String(movieId));
    return true;
  }

  public addMovieComment(input: {
    movieId: number;
    user: MemUser;
    content: string;
  }): MovieCommentItem | null {
    const m = this.movies.get(input.movieId);
    if (!m || m.revokedAt) return null;
    const created: MemMovieComment = {
      id: this.nextCommentId++,
      movieId: m.id,
      userId: input.user.id,
      authorName: input.user.displayName,
      authorAvatar: input.user.avatarUrl,
      content: input.content,
      editedAt: null,
      deletedAt: null,
      createdAt: new Date(),
    };
    const list = this.comments.get(m.id) ?? [];
    list.push(created);
    this.comments.set(m.id, list);
    m.commentsCount = list.filter((c) => !c.deletedAt).length;
    return {
      id: created.id,
      movieId: created.movieId,
      userId: created.userId,
      authorName: created.authorName,
      authorAvatar: created.authorAvatar,
      content: created.content,
      editedAt: null,
      createdAt: created.createdAt.toISOString(),
    };
  }

  public editMovieComment(
    movieId: number,
    commentId: number,
    userId: number,
    content: string
  ): MovieCommentItem | null {
    const list = this.comments.get(movieId) ?? [];
    const target = list.find((c) => c.id === commentId && !c.deletedAt);
    if (!target || target.userId !== userId) return null;
    target.content = content;
    target.editedAt = new Date();
    return {
      id: target.id,
      movieId: target.movieId,
      userId: target.userId,
      authorName: target.authorName,
      authorAvatar: target.authorAvatar,
      content: target.content,
      editedAt: target.editedAt.toISOString(),
      createdAt: target.createdAt.toISOString(),
    };
  }

  public deleteMovieComment(movieId: number, commentId: number, userId: number): boolean {
    const m = this.movies.get(movieId);
    const list = this.comments.get(movieId) ?? [];
    const target = list.find((c) => c.id === commentId && !c.deletedAt);
    if (!target) return false;
    if (target.userId !== userId && m?.publisherUserId !== userId) return false;
    target.deletedAt = new Date();
    if (m) m.commentsCount = list.filter((c) => !c.deletedAt).length;
    return true;
  }

  public addMovieReport(input: {
    movieId: number;
    commentId?: number | null;
    reporterUserId: number;
    reason: string;
    details?: string | null;
  }) {
    const report: MemMovieReport = {
      id: this.nextReportId++,
      movieId: input.movieId,
      commentId: input.commentId ?? null,
      reporterUserId: input.reporterUserId,
      reason: input.reason,
      details: input.details ?? null,
      status: 'open',
      createdAt: new Date(),
    };
    this.reports.push(report);
    this.addAuditLog(input.reporterUserId, 'moderation.report_created', 'movie', String(input.movieId), {
      reason: input.reason,
    });
    return report;
  }

  public listPublicLiveRooms(wsHub: WatchPartyWsHub): WatchRoomSummary[] {
    const activeRooms = Array.from(this.rooms.values())
      .filter((r) => r.status === 'active' && r.visibility === 'public')
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    const nowMs = Date.now();
    const summaries: WatchRoomSummary[] = [];

    for (const room of activeRooms) {
      const movie = this.movies.get(room.movieId);
      const host = this.users.get(room.hostUserId);
      if (
        !movie ||
        movie.revokedAt ||
        movie.publicationStatus === 'unpublished' ||
        movie.publicationStatus === 'deleted'
      ) {
        continue;
      }
      if (this.getMovieMediaSourceStatus(movie) !== 'connected') continue;

      const online = wsHub.getOnlineCount(room.code);
      if (online <= 0) continue;

      const livePb = wsHub.getLivePlaybackSnapshot(room.code);
      const memPb = this.playback.get(room.id);
      const state = livePb ?? {
        movieId: room.movieId,
        isPlaying: memPb?.isPlaying ?? false,
        positionSec: memPb?.positionSec ?? 0,
        playbackRate: memPb?.playbackRate ?? 1.0,
        lastSyncAtMs: memPb?.lastSyncAt ? memPb.lastSyncAt.getTime() : room.createdAt.getTime(),
        durationSec: movie.durationSec,
      };

      summaries.push({
        id: room.id,
        code: room.code,
        name: room.name,
        movieId: movie.id,
        movieTitle: movie.title,
        moviePosterUrl: movie.posterUrl,
        movieBackdropUrl: movie.backdropUrl,
        movieDurationSec: movie.durationSec,
        movieGenre: movie.genre,
        hostUserId: room.hostUserId,
        hostName: host?.displayName ?? 'Host',
        hostAvatarUrl: host?.avatarUrl ?? null,
        visibility: room.visibility,
        accessMode: room.accessMode,
        hasPassword: Boolean(room.passwordHash),
        allowCallMembers: room.allowCallMembers,
        allowedCallMemberIds: room.allowedCallMemberIds,
        status: room.status,
        viewerCount: online,
        isPlaying: state.isPlaying,
        positionSec: computeExpectedPosition(state, nowMs),
        playbackRate: state.playbackRate,
        lastSyncAtMs: nowMs,
        createdAt: room.createdAt.toISOString(),
      });
    }

    return summaries;
  }

  public toggleLike(movieId: number, userId: number): { isLiked: boolean; likesCount: number } {
    const movie = this.movies.get(movieId);
    const key = `${userId}:${movieId}`;
    let isLiked = false;
    if (this.likes.has(key)) {
      this.likes.delete(key);
      if (movie) movie.likesCount = Math.max(0, movie.likesCount - 1);
      isLiked = false;
    } else {
      this.likes.add(key);
      if (movie) movie.likesCount += 1;
      isLiked = true;
    }
    return { isLiked, likesCount: movie?.likesCount ?? 0 };
  }

  public toggleWatchlist(movieId: number, userId: number): { inWatchlist: boolean } {
    const key = `${userId}:${movieId}`;
    if (this.watchlists.has(key)) {
      this.watchlists.delete(key);
      return { inWatchlist: false };
    }
    this.watchlists.add(key);
    return { inWatchlist: true };
  }

  public recordView(movieId: number, userId: number, positionSec: number): { viewsCount: number } {
    const movie = this.movies.get(movieId);
    const key = `${userId}:${movieId}`;
    const existing = this.views.get(key);
    if (!existing && movie) {
      movie.viewsCount += 1;
    }
    this.views.set(key, { lastPositionSec: positionSec, watchedAt: new Date() });

    // Also update latest watch history entry for this movie if active
    const historyList = this.watchHistory.get(userId);
    if (historyList && movie) {
      const latest = historyList.find((h) => h.movieId === movieId && !h.leftAt);
      if (latest) {
        latest.lastPositionSec = positionSec;
        latest.completed = isMovieCompleted(positionSec, movie.durationSec);
      }
    }

    return { viewsCount: movie?.viewsCount ?? 0 };
  }

  public recordHistoryJoin(userId: number, room: MemRoom, movie: MemMovie, hostName: string) {
    const list = this.watchHistory.get(userId) ?? [];
    const existing = list.find((h) => h.roomCode === room.code);
    if (existing) {
      existing.leftAt = null;
      existing.terminationReason = 'active';
      return;
    }
    list.unshift({
      id: this.nextHistoryId++,
      userId,
      movieId: movie.id,
      roomId: room.id,
      roomCode: room.code,
      hostName,
      joinedAt: new Date(),
      leftAt: null,
      lastPositionSec: this.playback.get(room.id)?.positionSec ?? 0,
      durationSec: movie.durationSec,
      completed: false,
      terminationReason: 'active',
      createdAt: new Date(),
    });
    this.watchHistory.set(userId, list.slice(0, 50));
  }

  public recordHistoryLeave(
    userId: number,
    roomCode: string,
    positionSec: number,
    terminationReason: string
  ) {
    const list = this.watchHistory.get(userId);
    if (!list) return;
    const entry = list.find((h) => h.roomCode === roomCode);
    if (!entry) return;
    entry.leftAt = new Date();
    entry.lastPositionSec = positionSec;
    entry.completed = entry.completed || isMovieCompleted(positionSec, entry.durationSec);
    entry.terminationReason = terminationReason;
  }

  public listWatchHistory(userId: number): WatchHistoryEntry[] {
    const list = this.watchHistory.get(userId) ?? [];
    return list.map((h) => {
      const movie = this.movies.get(h.movieId);
      return {
        id: h.id,
        movieId: h.movieId,
        movieTitle: movie?.title ?? 'Removed Movie',
        moviePosterUrl: movie?.posterUrl ?? '',
        movieGenre: movie?.genre ?? 'Cinema',
        roomId: h.roomId,
        roomCode: h.roomCode,
        hostName: h.hostName,
        joinedAt: h.joinedAt.toISOString(),
        leftAt: h.leftAt ? h.leftAt.toISOString() : null,
        lastPositionSec: h.lastPositionSec,
        durationSec: h.durationSec,
        completed: h.completed,
        terminationReason: h.terminationReason,
      };
    });
  }

  public deleteWatchHistoryItem(userId: number, historyId: number): boolean {
    const list = this.watchHistory.get(userId);
    if (!list) return false;
    const next = list.filter((h) => h.id !== historyId);
    if (next.length === list.length) return false;
    this.watchHistory.set(userId, next);
    return true;
  }

  /**
   * Removes ONLY expired temporary history, ended rooms, and expired invites older than cutoffDate.
   * Never removes users, OAuth links, published movies, or active rooms.
   */
  public pruneTemporaryRecords(cutoffDate: Date): number {
    let removed = 0;
    const cutoffMs = cutoffDate.getTime();
    const nowMs = Date.now();

    for (const [uid, list] of this.watchHistory.entries()) {
      const kept = list.filter((h) => h.createdAt.getTime() >= cutoffMs);
      removed += list.length - kept.length;
      if (kept.length > 0) this.watchHistory.set(uid, kept);
      else this.watchHistory.delete(uid);
    }

    for (const [code, room] of Array.from(this.rooms.entries())) {
      if (room.status === 'ended' && (room.endedAt?.getTime() ?? room.createdAt.getTime()) < cutoffMs) {
        this.rooms.delete(code);
        this.roomsById.delete(room.id);
        this.participants.delete(room.id);
        this.playback.delete(room.id);
        this.chats.delete(room.id);
        this.invites.delete(room.id);
        removed += 1;
      }
    }

    for (const [roomId, invList] of this.invites.entries()) {
      const keptInv = invList.filter((inv) => inv.expiresAt.getTime() >= nowMs);
      removed += invList.length - keptInv.length;
      this.invites.set(roomId, keptInv);
    }

    return removed;
  }

  public createRoom(input: {
    code: string;
    name: string;
    movieId: number;
    host: MemUser;
    visibility: 'public' | 'private';
    accessMode: 'open' | 'approval' | 'invite_only';
    password: string;
    allowMemberInvites: boolean;
    allowCallMembers: boolean;
    allowedCallMemberIds: string[];
    discordInstanceId: string | null;
    discordChannelId: string | null;
  }): MemRoom | null {
    const movie = this.movies.get(input.movieId);
    if (!movie || movie.revokedAt) return null;

    const room: MemRoom = {
      id: this.nextRoomId++,
      code: input.code,
      name: input.name,
      movieId: movie.id,
      hostUserId: input.host.id,
      discordInstanceId: input.discordInstanceId,
      discordChannelId: input.discordChannelId,
      visibility: input.visibility,
      accessMode: input.accessMode,
      passwordHash: input.password ? hashPassword(input.password) : null,
      allowCallMembers: input.allowCallMembers,
      allowedCallMemberIds: input.allowedCallMemberIds,
      status: 'active',
      emptySince: null,
      closeReason: null,
      allowMemberInvites: input.allowMemberInvites,
      createdAt: new Date(),
      endedAt: null,
    };

    this.rooms.set(room.code, room);
    this.roomsById.set(room.id, room);

    const partMap = new Map<number, MemParticipant>();
    partMap.set(input.host.id, {
      roomId: room.id,
      userId: input.host.id,
      displayName: input.host.displayName,
      avatarUrl: input.host.avatarUrl,
      role: 'host',
      status: 'joined',
      joinedAt: new Date(),
      lastSeenAt: new Date(),
    });
    this.participants.set(room.id, partMap);

    this.playback.set(room.id, {
      roomId: room.id,
      movieId: movie.id,
      isPlaying: false,
      positionSec: 0,
      playbackRate: 1.0,
      lastSyncAt: new Date(),
      updatedByUserId: input.host.id,
    });

    this.invites.set(room.id, [
      {
        id: this.nextInviteId++,
        roomId: room.id,
        createdByUserId: input.host.id,
        token: crypto.randomBytes(12).toString('base64url'),
        maxUses: 50,
        usesCount: 0,
        expiresAt: new Date(Date.now() + 7 * 24 * 3600_000),
        createdAt: new Date(),
      },
    ]);

    this.chats.set(room.id, [
      {
        id: this.nextChatId++,
        roomId: room.id,
        userId: input.host.id,
        authorName: 'Watch Party',
        authorAvatar: null,
        content: `${input.host.displayName} opened the screening room for ${movie.title}.`,
        messageType: 'system',
        deletedAt: null,
        deletedByUserId: null,
        createdAt: new Date(),
      },
    ]);

    this.recordHistoryJoin(input.host.id, room, movie, input.host.displayName);
    return room;
  }

  public joinRoom(input: {
    code: string;
    user: MemUser;
    inviteToken: string;
    password: string;
    discordInstanceId?: string | null;
    discordUserId?: string | null;
  }):
    | { outcome: 'not_found' }
    | { outcome: 'pending'; reason: string; roomCode: string }
    | { outcome: 'denied'; reason: string; requiresPassword: boolean; visibility: 'public' | 'private' }
    | { outcome: 'joined'; room: MemRoom } {
    const room = this.rooms.get(input.code);
    if (!room || room.status !== 'active') return { outcome: 'not_found' };

    const movie = this.movies.get(room.movieId);
    if (!movie || movie.revokedAt) return { outcome: 'not_found' };

    const partMap = this.participants.get(room.id) ?? new Map<number, MemParticipant>();
    this.participants.set(room.id, partMap);
    const existingPart = partMap.get(input.user.id);

    const invites = this.invites.get(room.id) ?? [];
    const validInvite = input.inviteToken
      ? invites.find(
          (i) => i.token === input.inviteToken && i.expiresAt > new Date() && i.usesCount < i.maxUses
        )
      : undefined;

    const passwordValid = room.passwordHash
      ? Boolean(input.password && verifyPassword(input.password, room.passwordHash))
      : false;

    const isDirectCallMemberAuthorized = Boolean(
      room.allowCallMembers &&
        ((room.discordInstanceId &&
          input.discordInstanceId &&
          room.discordInstanceId === input.discordInstanceId) ||
          (input.discordUserId && room.allowedCallMemberIds.includes(input.discordUserId)))
    );

    const decision = evaluateRoomAccess({
      visibility: room.visibility,
      accessMode: room.accessMode,
      isHost: room.hostUserId === input.user.id,
      existingStatus: existingPart?.status,
      hasValidInvite: Boolean(validInvite),
      hasPassword: Boolean(room.passwordHash),
      passwordValid,
      isDirectCallMemberAuthorized,
    });

    if (!decision.allowed) {
      if (decision.nextStatus === 'pending') {
        partMap.set(input.user.id, {
          roomId: room.id,
          userId: input.user.id,
          displayName: input.user.displayName,
          avatarUrl: input.user.avatarUrl,
          role: 'participant',
          status: 'pending',
          joinedAt: existingPart?.joinedAt ?? new Date(),
          lastSeenAt: new Date(),
        });
        const hostNotifs = this.notifications.get(room.hostUserId) ?? [];
        hostNotifs.unshift({
          id: this.nextNotifId++,
          userId: room.hostUserId,
          type: 'join_request',
          title: 'Join Request',
          body: `${input.user.displayName} requested to join ${room.name}.`,
          roomCode: room.code,
          createdAt: new Date(),
        });
        this.notifications.set(room.hostUserId, hostNotifs.slice(0, 20));
        return {
          outcome: 'pending',
          reason: 'reason' in decision ? decision.reason : 'Join request pending host approval.',
          roomCode: room.code,
        };
      }
      return {
        outcome: 'denied',
        reason: 'reason' in decision ? decision.reason : 'Access denied.',
        requiresPassword: Boolean(room.passwordHash),
        visibility: room.visibility,
      };
    }

    if (validInvite) validInvite.usesCount += 1;

    partMap.set(input.user.id, {
      roomId: room.id,
      userId: input.user.id,
      displayName: input.user.displayName,
      avatarUrl: input.user.avatarUrl,
      role: room.hostUserId === input.user.id ? 'host' : 'participant',
      status: 'joined',
      joinedAt: existingPart?.joinedAt ?? new Date(),
      lastSeenAt: new Date(),
    });

    const host = this.users.get(room.hostUserId);
    this.recordHistoryJoin(input.user.id, room, movie, host?.displayName ?? 'Host');
    return { outcome: 'joined', room };
  }

  /**
   * Explicit Leave Session: removes the leaving user, preserves the room & playback state,
   * and atomically selects a deterministic replacement host if the host left.
   */
  public leaveRoom(
    code: string,
    userId: number,
    onlineUserIds: Set<number>,
    livePositionSec: number,
    wasPlaying: boolean,
    reason: 'host_left' | 'host_disconnected' = 'host_left',
    selectionMode: 'deterministic' | 'random' = 'deterministic'
  ): {
    left: boolean;
    wasHost: boolean;
    singleHostEnded: boolean;
    newHostUserId: number | null;
    newHostName: string | null;
    systemMessage?: ChatMessageItem;
  } {
    const room = this.rooms.get(code);
    if (!room || room.status !== 'active') {
      return {
        left: false,
        wasHost: false,
        singleHostEnded: false,
        newHostUserId: null,
        newHostName: null,
      };
    }

    const partMap = this.participants.get(room.id);
    const leavingPart = partMap?.get(userId);
    if (leavingPart) {
      leavingPart.status = 'left';
      leavingPart.role = 'participant';
      leavingPart.lastSeenAt = new Date();
    }

    this.recordHistoryLeave(userId, room.code, livePositionSec, 'left_session');

    if (room.hostUserId !== userId) {
      return {
        left: true,
        wasHost: false,
        singleHostEnded: false,
        newHostUserId: null,
        newHostName: null,
      };
    }

    // Host left explicitly or disconnected: pick deterministic replacement host
    const candidates = Array.from(partMap?.values() ?? []).map((p) => ({
      userId: p.userId,
      displayName: p.displayName,
      status: p.status,
      online: onlineUserIds.has(p.userId) || p.status === 'joined',
      joinedAtMs: p.joinedAt.getTime(),
    }));

    // Prefer actively online WebSocket participants first; fallback to any joined participant
    const strictlyOnline = candidates.map((c) => ({ ...c, online: onlineUserIds.has(c.userId) }));
    const pickHost =
      selectionMode === 'random'
        ? selectRandomEligibleReplacementHost
        : selectDeterministicReplacementHost;
    const replacement =
      pickHost(strictlyOnline, userId) ??
      pickHost(candidates, userId);

    if (!replacement) {
      // Single host left with no remaining participants: cleanly end the room so it does not stay stuck open.
      room.status = 'ended';
      room.closeReason = 'single_host_left';
      room.endedAt = new Date();
      const pb = this.playback.get(room.id);
      if (pb) {
        pb.isPlaying = false;
        pb.positionSec = livePositionSec;
        pb.lastSyncAt = new Date();
      }
      this.addAuditLog(userId, 'room.single_host_left', 'room', room.code, {
        positionSec: livePositionSec,
      });
      return {
        left: true,
        wasHost: true,
        singleHostEnded: true,
        newHostUserId: null,
        newHostName: null,
      };
    }

    room.hostUserId = replacement.userId;
    const nextPart = partMap?.get(replacement.userId);
    if (nextPart) {
      nextPart.role = 'host';
    }

    this.hostTransfers.push({
      id: this.nextTransferId++,
      roomId: room.id,
      fromUserId: userId,
      toUserId: replacement.userId,
      reason,
      playbackPositionSec: livePositionSec,
      wasPlaying,
      createdAt: new Date(),
    });

    const sysMsg = this.addChatMessage({
      roomId: room.id,
      userId: replacement.userId,
      authorName: 'Watch Party',
      authorAvatar: null,
      content:
        reason === 'host_disconnected'
          ? `Host disconnected. ${replacement.displayName} is now the session host — playback continues.`
          : `Host left the session. ${replacement.displayName} is now the session host — playback continues.`,
      messageType: 'system',
    });

    return {
      left: true,
      wasHost: true,
      singleHostEnded: false,
      newHostUserId: replacement.userId,
      newHostName: replacement.displayName,
      systemMessage: sysMsg,
    };
  }

  /**
   * Explicit Close Session: marks room ended, records termination in all participants'
   * watch history without deleting the movie or disconnecting Drive.
   */
  public closeRoom(
    code: string,
    hostUserId: number,
    livePositionSec: number,
    reason = 'closed_by_host'
  ): MemRoom | null {
    const room = this.rooms.get(code);
    if (!room || room.status !== 'active' || room.hostUserId !== hostUserId) {
      return null;
    }
    room.status = 'ended';
    room.closeReason = reason;
    room.endedAt = new Date();

    const partMap = this.participants.get(room.id);
    for (const p of partMap?.values() ?? []) {
      if (p.status === 'joined') {
        this.recordHistoryLeave(p.userId, room.code, livePositionSec, reason);
      }
    }

    this.addAuditLog(hostUserId, 'room.closed', 'watch_room', room.code, {
      reason,
      livePositionSec,
    });
    return room;
  }

  public buildRoomDetail(
    roomCode: string,
    userId: number,
    wsHub: WatchPartyWsHub
  ): WatchRoomDetail | null {
    const room = this.rooms.get(roomCode);
    if (!room || room.status !== 'active') return null;

    const partMap = this.participants.get(room.id);
    const membership = partMap?.get(userId);
    if (!membership || (membership.status !== 'joined' && membership.status !== 'pending')) {
      return null;
    }

    const movie = this.movies.get(room.movieId);
    if (!movie || movie.revokedAt) return null;
    const host = this.users.get(room.hostUserId);
    const memPb = this.playback.get(room.id);
    const nowMs = Date.now();

    const livePb = wsHub.getLivePlaybackSnapshot(room.code);
    const playback: PlaybackSnapshot = livePb ?? {
      movieId: movie.id,
      isPlaying: memPb?.isPlaying ?? false,
      positionSec: memPb?.positionSec ?? 0,
      playbackRate: memPb?.playbackRate ?? 1.0,
      lastSyncAtMs: memPb?.lastSyncAt ? memPb.lastSyncAt.getTime() : room.createdAt.getTime(),
      durationSec: movie.durationSec,
      serverNowMs: nowMs,
    };

    const onlineIds = wsHub.getOnlineUserIds(room.code);
    const participants: RoomParticipantInfo[] = Array.from(partMap?.values() ?? [])
      .filter((p) => p.status === 'joined' || p.status === 'pending')
      .sort((a, b) => (a.role === 'host' ? -1 : b.role === 'host' ? 1 : a.joinedAt.getTime() - b.joinedAt.getTime()))
      .map((p) => ({
        userId: p.userId,
        displayName: p.displayName,
        avatarUrl: p.avatarUrl,
        role: p.role,
        status: p.status,
        online: onlineIds.has(p.userId) || p.userId === room.hostUserId,
        joinedAt: p.joinedAt.toISOString(),
      }));

    const messages: ChatMessageItem[] = (this.chats.get(room.id) ?? []).slice(-80).map((m) => ({
      id: m.id,
      roomId: m.roomId,
      userId: m.userId,
      authorName: m.authorName,
      authorAvatar: m.authorAvatar,
      content: m.deletedAt ? 'Message removed by moderator' : m.content,
      messageType: m.messageType,
      deletedAt: m.deletedAt ? m.deletedAt.toISOString() : null,
      createdAt: m.createdAt.toISOString(),
    }));

    const streamTicket =
      membership.status === 'joined'
        ? createStreamTicket(this.buildStreamTicketPayload(movie, userId, room.id), 3600)
        : '';

    const joinedCount = participants.filter((p) => p.status === 'joined').length;
    const invites = this.invites.get(room.id) ?? [];
    const latestInvite = invites[invites.length - 1];

    return {
      id: room.id,
      code: room.code,
      name: room.name,
      movieId: movie.id,
      movieTitle: movie.title,
      moviePosterUrl: movie.posterUrl,
      movieBackdropUrl: movie.backdropUrl,
      movieDurationSec: movie.durationSec,
      movieGenre: movie.genre,
      hostUserId: room.hostUserId,
      hostName: host?.displayName ?? 'Host',
      hostAvatarUrl: host?.avatarUrl ?? null,
      visibility: room.visibility,
      accessMode: room.accessMode,
      hasPassword: Boolean(room.passwordHash),
      allowCallMembers: room.allowCallMembers,
      allowedCallMemberIds: room.allowedCallMemberIds,
      status: room.status,
      allowMemberInvites: room.allowMemberInvites,
      selectedLanguage: room.selectedLanguage ?? null,
      viewerCount: onlineIds.size,
      isPlaying: playback.isPlaying,
      positionSec: computeExpectedPosition(playback, nowMs),
      playbackRate: playback.playbackRate,
      lastSyncAtMs: playback.lastSyncAtMs,
      createdAt: room.createdAt.toISOString(),
      movie: this.formatMovieItem(movie, userId, new Map([[movie.id, { code: room.code, viewers: onlineIds.size }]])),
      playback,
      participants,
      messages,
      inviteToken:
        room.hostUserId === userId || room.allowMemberInvites
          ? (latestInvite?.token ?? null)
          : null,
      streamUrl: streamTicket
        ? `/api/movies/${movie.id}/stream?ticket=${encodeURIComponent(streamTicket)}`
        : '',
      myRole: room.hostUserId === userId ? 'host' : 'participant',
      myStatus: membership.status === 'pending' ? 'pending' : 'joined',
    };
  }

  public addChatMessage(input: {
    roomId: number;
    userId: number;
    authorName: string;
    authorAvatar: string | null;
    content: string;
    messageType: 'text' | 'system' | 'reaction';
  }): ChatMessageItem {
    const row: MemChat = {
      id: this.nextChatId++,
      roomId: input.roomId,
      userId: input.userId,
      authorName: input.authorName,
      authorAvatar: input.authorAvatar,
      content: input.content,
      messageType: input.messageType,
      deletedAt: null,
      deletedByUserId: null,
      createdAt: new Date(),
    };
    const list = this.chats.get(input.roomId) ?? [];
    list.push(row);
    this.chats.set(input.roomId, list.slice(-200));
    return {
      id: row.id,
      roomId: row.roomId,
      userId: row.userId,
      authorName: row.authorName,
      authorAvatar: row.authorAvatar,
      content: row.content,
      messageType: row.messageType,
      deletedAt: null,
      createdAt: row.createdAt.toISOString(),
    };
  }

  public deleteChatMessage(roomId: number, messageId: number, actorUserId: number, hostUserId: number): boolean {
    const list = this.chats.get(roomId) ?? [];
    const target = list.find((m) => m.id === messageId);
    if (!target) return false;
    if (actorUserId !== hostUserId && actorUserId !== target.userId) return false;
    target.deletedAt = new Date();
    target.deletedByUserId = actorUserId;
    return true;
  }

  public buildStreamTicketPayload(
    movie: MemMovie,
    userId: number,
    roomId?: number
  ): Omit<StreamTicketPayload, 'exp'> {
    if (movie.sourceType === 'drive' && movie.driveFileRecordId) {
      const dFile = this.driveFiles.get(movie.driveFileRecordId);
      const owner = this.getUserById(dFile?.ownerUserId ?? movie.publisherUserId);
      if (dFile && dFile.sharingAuthorized && dFile.canDownload && owner?.uid) {
        return {
          movieId: movie.id,
          userId,
          roomId,
          driveFileId: dFile.driveFileId,
          ownerUid: owner.uid,
          mimeType: dFile.mimeType,
        };
      }
    }
    return { movieId: movie.id, userId, roomId };
  }

  public upsertDriveFile(input: Omit<MemDriveFile, 'id' | 'updatedAt'>): MemDriveFile {
    for (const f of this.driveFiles.values()) {
      if (f.ownerUserId === input.ownerUserId && f.driveFileId === input.driveFileId) {
        Object.assign(f, input, {
          // Never clear sharing authorization when Drive file listings refresh cache metadata.
          sharingAuthorized: f.sharingAuthorized || input.sharingAuthorized,
          updatedAt: new Date(),
        });
        return f;
      }
    }
    const created: MemDriveFile = {
      ...input,
      id: this.nextDriveFileId++,
      updatedAt: new Date(),
    };
    this.driveFiles.set(created.id, created);
    return created;
  }

  public restoreMovieFromToken(payload: MovieRestoreTokenPayload): MemMovie {
    const existing = this.movies.get(payload.id);
    if (existing) {
      return existing;
    }

    const owner =
      this.usersByUid.get(payload.publisherUid) ??
      this.upsertUser({
        uid: payload.publisherUid,
        username: payload.publisherName.toLowerCase().replace(/[^a-z0-9_]/g, '') || 'publisher',
        displayName: payload.publisherName,
        email: null,
        avatarUrl: null,
      });

    let driveFileRecordId: number | null = null;
    if (payload.sourceType === 'drive' && payload.driveFileId) {
      const driveRecord = this.upsertDriveFile({
        ownerUserId: owner.id,
        googleAccountId: null,
        driveFileId: payload.driveFileId,
        name: payload.driveName || payload.title,
        mimeType: payload.mimeType || 'video/mp4',
        sizeBytes: payload.sizeBytes || '0',
        durationSec: payload.durationSec,
        thumbnailUrl: null,
        driveCreatedTime: null,
        canDownload: true,
        sharingAuthorized: true,
      });
      driveFileRecordId = driveRecord.id;
    }

    if (payload.customStreamUrl) {
      this.customStreamUrls.set(payload.id, {
        url: payload.customStreamUrl,
        mimeType: payload.mimeType || 'video/mp4',
      });
    }

    const restored: MemMovie = {
      id: payload.id,
      slug: payload.slug,
      title: payload.title,
      description: payload.description,
      genre: payload.genre,
      releaseYear: payload.releaseYear,
      durationSec: payload.durationSec,
      posterUrl: payload.posterUrl,
      backdropUrl: payload.backdropUrl,
      sourceType: payload.sourceType,
      driveFileRecordId,
      publisherUserId: owner.id,
      publisherName: payload.publisherName,
      visibility: payload.visibility,
      unlistedToken: payload.unlistedToken || crypto.randomBytes(10).toString('base64url'),
      sharingConsentConfirmed: true,
      mediaFormat: payload.mediaFormat,
      qualityLabel: payload.qualityLabel,
      audioTracks: ['Original Stereo'],
      subtitleTracks: [],
      revokedAt: null,
      viewsCount: 0,
      likesCount: 0,
      commentsCount: 0,
      isFeatured: false,
      createdAt: new Date(),
    };

    this.movies.set(restored.id, restored);
    this.nextMovieId = Math.max(this.nextMovieId, restored.id + 1);
    return restored;
  }

  public hydratePublishedMovieRow(row: SbPublishedMovieRow): MemMovie {
    const owner =
      this.usersByUid.get(row.publisher_uid) ??
      this.upsertUser({
        uid: row.publisher_uid,
        canonicalId: row.owner_user_id ?? undefined,
        username: row.publisher_name.toLowerCase().replace(/[^a-z0-9_]/g, '') || 'publisher',
        displayName: row.publisher_name,
        email: null,
        avatarUrl: null,
      });

    const driveRecord = this.upsertDriveFile({
      ownerUserId: owner.id,
      googleAccountId: row.google_account_id ?? null,
      driveFileId: row.drive_file_id,
      name: row.title,
      mimeType: row.mime_type || 'video/mp4',
      sizeBytes: row.size_bytes || '0',
      durationSec: row.duration_sec || 1800,
      thumbnailUrl: row.poster_url || null,
      driveCreatedTime: null,
      canDownload: true,
      sharingAuthorized: !row.revoked_at,
    });

    let audioTracks = ['Original Stereo'];
    try {
      const parsed = JSON.parse(row.audio_tracks_json);
      if (Array.isArray(parsed) && parsed.length > 0) {
        audioTracks = parsed.map(String);
      }
    } catch {
      // keep default
    }

    const existingBySlugOrFile = Array.from(this.movies.values()).find((m) => {
      if (m.slug === row.slug || m.id === row.movie_id) {
        return true;
      }
      if (m.sourceType === 'drive' && m.driveFileRecordId) {
        const df = this.driveFiles.get(m.driveFileRecordId);
        const mOwnerUid = this.getUserById(m.publisherUserId)?.uid;
        if (
          df?.driveFileId === row.drive_file_id &&
          (m.publisherUserId === owner.id || mOwnerUid === row.publisher_uid)
        ) {
          return true;
        }
      }
      return false;
    });

    const isRevoked =
      Boolean(row.revoked_at) ||
      row.is_published === false ||
      (Boolean(row.publication_status) && row.publication_status !== 'published');

    if (existingBySlugOrFile) {
      existingBySlugOrFile.slug = row.slug;
      existingBySlugOrFile.title = row.title;
      existingBySlugOrFile.description = row.description;
      existingBySlugOrFile.genre = row.genre;
      existingBySlugOrFile.posterUrl = row.poster_url;
      existingBySlugOrFile.backdropUrl = row.poster_url;
      existingBySlugOrFile.visibility = row.visibility;
      existingBySlugOrFile.publisherUserId = owner.id;
      existingBySlugOrFile.publisherName = row.publisher_name;
      existingBySlugOrFile.driveFileRecordId = driveRecord.id;
      existingBySlugOrFile.audioTracks = audioTracks;
      existingBySlugOrFile.revokedAt = row.revoked_at
        ? new Date(row.revoked_at)
        : isRevoked
          ? new Date()
          : null;
      return existingBySlugOrFile;
    }

    const assignedId = !this.movies.has(row.movie_id) ? row.movie_id : this.nextMovieId++;
    const hydrated: MemMovie = {
      id: assignedId,
      slug: row.slug,
      title: row.title,
      description: row.description,
      genre: row.genre,
      releaseYear: row.release_year || new Date().getFullYear(),
      durationSec: row.duration_sec || 1800,
      posterUrl: row.poster_url,
      backdropUrl: row.poster_url,
      sourceType: 'drive',
      driveFileRecordId: driveRecord.id,
      publisherUserId: owner.id,
      publisherName: row.publisher_name,
      visibility: row.visibility,
      unlistedToken: row.unlisted_token,
      sharingConsentConfirmed: true,
      mediaFormat: row.media_format || 'MP4',
      qualityLabel: row.quality_label || 'HD Stream',
      audioTracks,
      subtitleTracks: [],
      revokedAt: row.revoked_at ? new Date(row.revoked_at) : isRevoked ? new Date() : null,
      viewsCount: 0,
      likesCount: 0,
      commentsCount: 0,
      isFeatured: false,
      createdAt: new Date(row.created_at),
    };
    this.movies.set(hydrated.id, hydrated);
    this.nextMovieId = Math.max(this.nextMovieId, hydrated.id + 1);
    return hydrated;
  }

  public hydrateWatchRoomRow(row: SbWatchRoomRow, wsHub: WatchPartyWsHub): MemRoom | null {
    let snap: SbWatchRoomMovieSnapshot | null = null;
    try {
      snap = JSON.parse(row.movie_snapshot_json) as SbWatchRoomMovieSnapshot;
    } catch {
      snap = null;
    }

    let movie = this.movies.get(row.movie_id);
    if (!movie && snap) {
      movie = this.restoreMovieFromToken({
        id: snap.id,
        slug: snap.slug,
        title: snap.title,
        description: snap.description,
        genre: snap.genre,
        releaseYear: snap.releaseYear,
        durationSec: snap.durationSec,
        posterUrl: snap.posterUrl,
        backdropUrl: snap.backdropUrl,
        sourceType: snap.sourceType,
        publisherUid: snap.publisherUid,
        publisherName: snap.publisherName,
        visibility: snap.visibility,
        unlistedToken: snap.unlistedToken,
        mediaFormat: snap.mediaFormat,
        qualityLabel: snap.qualityLabel,
        driveFileId: snap.driveFileId,
        mimeType: snap.mimeType,
        driveName: snap.driveName,
        sizeBytes: snap.sizeBytes,
        customStreamUrl: snap.customStreamUrl,
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      if (snap.audioTracks?.length) movie.audioTracks = snap.audioTracks;
    }
    if (!movie) return null;

    const host =
      this.usersByUid.get(row.host_uid) ??
      this.upsertUser({
        uid: row.host_uid,
        username: row.host_name.toLowerCase().replace(/[^a-z0-9_]/g, '') || 'host',
        displayName: row.host_name,
        email: null,
        avatarUrl: null,
      });

    const existing = this.rooms.get(row.code);
    const room: MemRoom = existing ?? {
      id: this.nextRoomId++,
      code: row.code,
      name: row.name,
      movieId: movie.id,
      hostUserId: host.id,
      discordInstanceId: row.discord_instance_id,
      discordChannelId: row.discord_channel_id,
      visibility: row.visibility,
      accessMode: row.access_mode,
      passwordHash: row.password_hash,
      allowCallMembers: row.allow_call_members,
      allowedCallMemberIds: [],
      status: row.status,
      closeReason: row.close_reason,
      allowMemberInvites: row.allow_member_invites,
      selectedLanguage: row.selected_language,
      createdAt: new Date(),
      endedAt: row.ended_at ? new Date(row.ended_at) : null,
    };

    room.hostUserId = host.id;
    room.name = row.name;
    room.movieId = movie.id;
    room.visibility = row.visibility;
    room.accessMode = row.access_mode;
    room.passwordHash = row.password_hash;
    room.allowCallMembers = row.allow_call_members;
    room.allowMemberInvites = row.allow_member_invites;
    room.status = row.status;
    room.closeReason = row.close_reason;
    room.selectedLanguage = row.selected_language;
    room.endedAt = row.ended_at ? new Date(row.ended_at) : null;
    try {
      const allowedIds = JSON.parse(row.allowed_call_member_ids_json);
      if (Array.isArray(allowedIds)) room.allowedCallMemberIds = allowedIds.map(String);
    } catch {
      // ignore
    }

    this.rooms.set(room.code, room);
    this.roomsById.set(room.id, room);

    try {
      const pb = JSON.parse(row.playback_json) as {
        isPlaying?: boolean;
        positionSec?: number;
        playbackRate?: number;
        anchorTimestampMs?: number;
      };
      const lastSyncAt = new Date(pb.anchorTimestampMs || Date.now());
      this.playback.set(room.id, {
        roomId: room.id,
        movieId: movie.id,
        isPlaying: Boolean(pb.isPlaying),
        positionSec: Number(pb.positionSec ?? 0),
        playbackRate: Number(pb.playbackRate ?? 1),
        lastSyncAt,
        updatedByUserId: host.id,
      });
      wsHub.applyPlaybackSnapshot(room.code, {
        isPlaying: Boolean(pb.isPlaying),
        positionSec: Number(pb.positionSec ?? 0),
        playbackRate: Number(pb.playbackRate ?? 1),
        lastSyncAtMs: lastSyncAt.getTime(),
        durationSec: movie.durationSec,
      });
    } catch {
      // keep existing playback
    }

    try {
      const parsedParts = JSON.parse(row.participants_json) as Array<{
        uid: string;
        displayName: string;
        avatarUrl: string | null;
        role: 'host' | 'participant';
        status: 'joined' | 'pending' | 'kicked' | 'left';
        joinedAt: string;
      }>;
      if (Array.isArray(parsedParts)) {
        const partMap = new Map<number, MemParticipant>();
        for (const p of parsedParts) {
          const u =
            this.usersByUid.get(p.uid) ??
            this.upsertUser({
              uid: p.uid,
              username: p.displayName.toLowerCase().replace(/[^a-z0-9_]/g, '') || 'viewer',
              displayName: p.displayName,
              email: null,
              avatarUrl: p.avatarUrl,
            });
          partMap.set(u.id, {
            roomId: room.id,
            userId: u.id,
            displayName: p.displayName,
            avatarUrl: p.avatarUrl,
            role: p.role,
            status: p.status,
            joinedAt: new Date(p.joinedAt || Date.now()),
            lastSeenAt: new Date(),
          });
        }
        this.participants.set(room.id, partMap);
      }
    } catch {
      // ignore
    }

    try {
      const parsedMsgs = JSON.parse(row.messages_json) as Array<{
        id: number;
        authorUid: string;
        authorName: string;
        authorAvatar: string | null;
        content: string;
        messageType: 'text' | 'reaction' | 'system';
        deletedAt: string | null;
        createdAt: string;
      }>;
      if (Array.isArray(parsedMsgs)) {
        const msgs: MemChat[] = parsedMsgs.map((m) => {
          const u = this.usersByUid.get(m.authorUid);
          return {
            id: m.id,
            roomId: room.id,
            userId: u?.id ?? host.id,
            authorName: m.authorName,
            authorAvatar: m.authorAvatar,
            content: m.content,
            messageType: m.messageType,
            deletedAt: m.deletedAt ? new Date(m.deletedAt) : null,
            deletedByUserId: null,
            createdAt: new Date(m.createdAt || Date.now()),
          };
        });
        this.chats.set(room.id, msgs);
      }
    } catch {
      // ignore
    }

    return room;
  }

  public buildSupabaseRoomSyncPayload(code: string, wsHub: WatchPartyWsHub) {
    const room = this.rooms.get(code);
    if (!room) return null;
    const movie = this.movies.get(room.movieId);
    if (!movie) return null;
    const host = this.getUserById(room.hostUserId);
    const publisher = this.getUserById(movie.publisherUserId);
    const dFile = movie.driveFileRecordId ? this.driveFiles.get(movie.driveFileRecordId) : undefined;
    const customStream = this.customStreamUrls.get(movie.id);
    const memPb = this.playback.get(room.id);
    const livePb = wsHub.getLivePlaybackSnapshot(room.code);

    const participants = Array.from(this.participants.get(room.id)?.values() ?? []).map((p) => {
      const u = this.getUserById(p.userId);
      return {
        uid: u?.uid ?? `user:${p.userId}`,
        displayName: p.displayName,
        avatarUrl: p.avatarUrl,
        role: p.role,
        status: p.status,
        joinedAt: p.joinedAt.toISOString(),
      };
    });

    const messages = (this.chats.get(room.id) ?? []).slice(-80).map((m) => {
      const u = this.getUserById(m.userId);
      return {
        id: m.id,
        authorUid: u?.uid ?? `user:${m.userId}`,
        authorName: m.authorName,
        authorAvatar: m.authorAvatar,
        content: m.content,
        messageType: m.messageType,
        deletedAt: m.deletedAt ? m.deletedAt.toISOString() : null,
        createdAt: m.createdAt.toISOString(),
      };
    });

    const movieSnapshot: SbWatchRoomMovieSnapshot = {
      id: movie.id,
      slug: movie.slug,
      title: movie.title,
      description: movie.description,
      genre: movie.genre,
      releaseYear: movie.releaseYear,
      durationSec: movie.durationSec,
      posterUrl: movie.posterUrl,
      backdropUrl: movie.backdropUrl,
      sourceType: movie.sourceType,
      publisherUid: publisher?.uid ?? host?.uid ?? 'system:open-cinema-curator',
      publisherName: movie.publisherName,
      visibility: movie.visibility,
      unlistedToken: movie.unlistedToken,
      mediaFormat: movie.mediaFormat,
      qualityLabel: movie.qualityLabel,
      audioTracks: movie.audioTracks,
      driveFileId: dFile?.driveFileId,
      googleAccountId: dFile?.googleAccountId ?? null,
      mimeType: dFile?.mimeType ?? customStream?.mimeType,
      driveName: dFile?.name,
      sizeBytes: dFile?.sizeBytes,
      customStreamUrl: customStream?.url,
    };

    return {
      code: room.code,
      movieId: movie.id,
      movieSnapshot,
      hostUid: host?.uid ?? `user:${room.hostUserId}`,
      hostName: host?.displayName ?? 'Host',
      name: room.name,
      visibility: room.visibility,
      accessMode: room.accessMode,
      passwordHash: room.passwordHash,
      allowMemberInvites: room.allowMemberInvites,
      allowCallMembers: room.allowCallMembers,
      allowedCallMemberIds: room.allowedCallMemberIds,
      discordInstanceId: room.discordInstanceId,
      discordChannelId: room.discordChannelId,
      status: room.status,
      closeReason: room.closeReason,
      selectedLanguage: room.selectedLanguage ?? null,
      playback: {
        isPlaying: livePb?.isPlaying ?? memPb?.isPlaying ?? false,
        positionSec: livePb?.positionSec ?? memPb?.positionSec ?? 0,
        playbackRate: livePb?.playbackRate ?? memPb?.playbackRate ?? 1.0,
        anchorTimestampMs:
          livePb?.lastSyncAtMs ?? (memPb?.lastSyncAt ? memPb.lastSyncAt.getTime() : room.createdAt.getTime()),
      },
      participants,
      messages,
      endedAt: room.endedAt ? room.endedAt.toISOString() : null,
    };
  }

  public publishDriveMovie(
    input: Omit<
      MemMovie,
      'id' | 'createdAt' | 'viewsCount' | 'likesCount' | 'commentsCount' | 'isFeatured' | 'unlistedToken' | 'revokedAt'
    > & { canonicalId?: number; unlistedToken?: string }
  ): MemMovie {
    const incomingDriveFile = input.driveFileRecordId
      ? this.driveFiles.get(input.driveFileRecordId)
      : undefined;
    const owner = this.getUserById(input.publisherUserId);

    // Preserve original private movie record independently of public publication lifecycle
    let privateMovieId: number | null = incomingDriveFile ? incomingDriveFile.id : null;
    if (incomingDriveFile) {
      const existingPriv = this.privateMovies.get(incomingDriveFile.id);
      const privRecord: MemPrivateMovie = {
        id: incomingDriveFile.id,
        ownerUserId: input.publisherUserId,
        driveFileRecordId: incomingDriveFile.id,
        driveFileId: incomingDriveFile.driveFileId,
        title: input.title,
        description: input.description,
        genre: input.genre,
        releaseYear: input.releaseYear,
        durationSec: input.durationSec,
        posterUrl: input.posterUrl,
        backdropUrl: input.backdropUrl,
        mediaFormat: input.mediaFormat,
        qualityLabel: input.qualityLabel,
        audioTracks: input.audioTracks,
        subtitleTracks: input.subtitleTracks,
        allowRequests: existingPriv?.allowRequests ?? true,
        createdAt: existingPriv?.createdAt ?? new Date(),
        updatedAt: new Date(),
      };
      this.privateMovies.set(privRecord.id, privRecord);
      privateMovieId = privRecord.id;
    }

    // Idempotency: only coalesce if an active (non-unpublished) publication already exists
    if (incomingDriveFile?.driveFileId) {
      const existing = Array.from(this.movies.values()).find((m) => {
        if (m.sourceType !== 'drive' || !m.driveFileRecordId || m.revokedAt || m.publicationStatus === 'unpublished') {
          return false;
        }
        const mOwner = this.getUserById(m.publisherUserId);
        const sameOwner =
          m.publisherUserId === input.publisherUserId ||
          (owner?.uid && mOwner?.uid === owner.uid);
        if (!sameOwner) return false;
        const df = this.driveFiles.get(m.driveFileRecordId);
        return df?.driveFileId === incomingDriveFile.driveFileId;
      });
      if (existing) {
        logPublishLifecycle('duplicate_movie_prevented', {
          correlationId: 'mem-publish',
          userId: owner?.uid ?? input.publisherUserId,
          driveFileId: incomingDriveFile.driveFileId,
          movieId: existing.id,
        });
        return existing;
      }
    }

    const deterministicId =
      typeof input.canonicalId === 'number' && Number.isFinite(input.canonicalId) && !this.movies.has(input.canonicalId)
        ? input.canonicalId
        : owner?.uid && incomingDriveFile?.driveFileId && !this.retiredPublicationIds?.has(computeDeterministicMovieId(owner.uid, incomingDriveFile.driveFileId))
          ? computeDeterministicMovieId(owner.uid, incomingDriveFile.driveFileId)
          : this.nextMovieId++;
    const resolvedId = !this.movies.has(deterministicId) ? deterministicId : this.nextMovieId++;
    const publicationId = `pub_${crypto.randomUUID()}`;

    const { canonicalId: _ignored, unlistedToken: providedUnlistedToken, ...rest } = input;
    const created: MemMovie = {
      ...rest,
      id: resolvedId,
      publicationId,
      privateMovieId,
      publicationStatus: 'published',
      unlistedToken: providedUnlistedToken ?? crypto.randomBytes(10).toString('base64url'),
      revokedAt: null,
      viewsCount: 0,
      likesCount: 0,
      commentsCount: 0,
      isFeatured: false,
      createdAt: new Date(),
    };
    this.movies.set(created.id, created);
    this.nextMovieId = Math.max(this.nextMovieId, created.id + 1);
    this.addAuditLog(input.publisherUserId, 'movie.published', 'movie', String(created.id), {
      visibility: created.visibility,
      sourceType: created.sourceType,
      publicationId,
      privateMovieId,
    });
    return created;
  }

  public retiredPublicationIds = new Set<number>();
  private nextPlaybackRequestId = 1;

  public getPrivateMoviesForOwner(ownerUserId: number) {
    return Array.from(this.privateMovies.values())
      .filter((p) => p.ownerUserId === ownerUserId)
      .map((p) => {
        const accounts = this.googleAccounts.get(ownerUserId) ?? [];
        const mediaSourceStatus: 'connected' | 'disconnected' =
          accounts.length > 0 && !accounts.some((a) => a.driveConnected && a.status === 'connected')
            ? 'disconnected'
            : 'connected';
        return { ...p, mediaSourceStatus };
      });
  }

  public createPlaybackRequest(privateMovieId: number, requester: MemUser): MemPlaybackRequest | null {
    const priv = this.privateMovies.get(privateMovieId);
    if (!priv || !priv.allowRequests) return null;
    const req: MemPlaybackRequest = {
      id: this.nextPlaybackRequestId++,
      privateMovieId: priv.id,
      movieTitle: priv.title,
      ownerUserId: priv.ownerUserId,
      requesterUserId: requester.id,
      requesterName: requester.displayName,
      status: 'pending',
      roomCode: null,
      createdAt: new Date(),
    };
    this.playbackRequests.set(req.id, req);
    return req;
  }

  public decidePlaybackRequest(
    requestId: number,
    ownerUserId: number,
    decision: 'approved' | 'rejected',
    roomCode: string | null = null
  ): MemPlaybackRequest | null {
    const req = this.playbackRequests.get(requestId);
    if (!req || req.ownerUserId !== ownerUserId) return null;
    req.status = decision;
    if (roomCode) req.roomCode = roomCode;
    return req;
  }
}

export const fallbackStore = new InMemoryFallbackStore();
