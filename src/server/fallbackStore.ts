import crypto from 'node:crypto';
import {
  createMovieToken,
  createStreamTicket,
  evaluateRoomAccess,
  hashPassword,
  verifyPassword,
  type MovieRestoreTokenPayload,
  type StreamTicketPayload,
} from '../lib/security.ts';
import {
  isMovieCompleted,
  selectDeterministicReplacementHost,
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
  viewsCount: number;
  likesCount: number;
  commentsCount: number;
  isFeatured: boolean;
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
  status: 'active' | 'ended';
  closeReason: string | null;
  allowMemberInvites: boolean;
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
    username: string;
    displayName: string;
    email?: string | null;
    avatarUrl?: string | null;
  }): MemUser {
    const existing = this.usersByUid.get(input.uid);
    if (existing) {
      existing.displayName = input.displayName;
      if (input.email !== undefined) existing.email = input.email;
      if (input.avatarUrl !== undefined) existing.avatarUrl = input.avatarUrl;
      existing.updatedAt = new Date();
      return existing;
    }
    const created: MemUser = {
      id: this.nextUserId++,
      uid: input.uid,
      username: input.username,
      displayName: input.displayName,
      email: input.email ?? null,
      avatarUrl: input.avatarUrl ?? null,
      role: 'member',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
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
    return (this.googleAccounts.get(userId) ?? []).map((a) => ({
      id: a.id,
      email: a.email,
      label: a.label,
      status: a.driveConnected && a.encryptedAccessToken ? a.status : 'disconnected',
      scope: a.scope,
      driveConnected: Boolean(a.driveConnected && a.encryptedAccessToken),
      updatedAt: a.updatedAt.toISOString(),
    }));
  }

  public disconnectGoogleAccount(userId: number, accountId?: number): number[] {
    const list = this.googleAccounts.get(userId) ?? [];
    const affectedMovieIds: number[] = [];
    for (const acc of list) {
      if (accountId !== undefined && acc.id !== accountId) continue;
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
    return affectedMovieIds;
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
    provider: 'guest' | 'discord' | 'firebase' | 'supabase'
  ): UserProfile | null {
    const u = this.users.get(userId);
    if (!u) return null;
    const accounts = this.listGoogleAccounts(userId);
    const activeAcc = accounts.find((a) => a.driveConnected) ?? null;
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
      driveEmail: activeAcc?.email ?? null,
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

    return {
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
      publisherUserId: m.publisherUserId,
      publisherName: m.publisherName,
      visibility: m.visibility,
      viewsCount: m.viewsCount,
      likesCount: m.likesCount,
      commentsCount: m.commentsCount,
      mediaFormat: m.mediaFormat,
      qualityLabel: m.qualityLabel,
      unlistedToken: userId === m.publisherUserId ? m.unlistedToken : null,
      movieToken,
      isFeatured: m.isFeatured,
      createdAt: m.createdAt.toISOString(),
      isLiked: userId ? this.likes.has(key) : false,
      inWatchlist: userId ? this.watchlists.has(key) : false,
      lastPositionSec: v?.lastPositionSec ?? 0,
      watchedAt: v?.watchedAt ? v.watchedAt.toISOString() : null,
      activeRoomCode: active?.code ?? null,
      activeRoomViewers: active?.viewers ?? 0,
    };
  }

  public getMovieCatalogForUser(userId: number | null, wsHub: WatchPartyWsHub): MovieItem[] {
    const visible = Array.from(this.movies.values())
      .filter(
        (m) =>
          !m.revokedAt &&
          (m.visibility === 'public' || (userId !== null && m.publisherUserId === userId))
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    const activeRoomByMovie = new Map<number, { code: string; viewers: number }>();
    for (const room of this.rooms.values()) {
      if (room.status !== 'active' || room.visibility !== 'public') continue;
      const online = wsHub.getOnlineCount(room.code);
      const joined = Array.from(this.participants.get(room.id)?.values() ?? []).filter(
        (p) => p.status === 'joined'
      ).length;
      const viewers = Math.max(1, online, joined);
      const prev = activeRoomByMovie.get(room.movieId);
      if (!prev || viewers > prev.viewers) {
        activeRoomByMovie.set(room.movieId, { code: room.code, viewers });
      }
    }

    return visible.map((m) => this.formatMovieItem(m, userId, activeRoomByMovie));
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
      if (!movie || movie.revokedAt) continue;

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

      const online = wsHub.getOnlineCount(room.code);
      const joined = Array.from(this.participants.get(room.id)?.values() ?? []).filter(
        (p) => p.status === 'joined'
      ).length;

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
        viewerCount: Math.max(online, joined, 1),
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
    reason: 'host_left' | 'host_disconnected' = 'host_left'
  ): {
    left: boolean;
    wasHost: boolean;
    newHostUserId: number | null;
    newHostName: string | null;
    systemMessage?: ChatMessageItem;
  } {
    const room = this.rooms.get(code);
    if (!room || room.status !== 'active') {
      return { left: false, wasHost: false, newHostUserId: null, newHostName: null };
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
      return { left: true, wasHost: false, newHostUserId: null, newHostName: null };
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
    const replacement =
      selectDeterministicReplacementHost(strictlyOnline, userId) ??
      selectDeterministicReplacementHost(candidates, userId);

    if (!replacement) {
      return { left: true, wasHost: true, newHostUserId: null, newHostName: null };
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
        ? createStreamTicket(this.buildStreamTicketPayload(movie, userId, room.id), 600)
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
      viewerCount: Math.max(onlineIds.size, joinedCount),
      isPlaying: playback.isPlaying,
      positionSec: computeExpectedPosition(playback, nowMs),
      playbackRate: playback.playbackRate,
      lastSyncAtMs: playback.lastSyncAtMs,
      createdAt: room.createdAt.toISOString(),
      movie: this.formatMovieItem(movie, userId, new Map([[movie.id, { code: room.code, viewers: Math.max(onlineIds.size, joinedCount) }]])),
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

  public publishDriveMovie(
    input: Omit<
      MemMovie,
      'id' | 'createdAt' | 'viewsCount' | 'likesCount' | 'commentsCount' | 'isFeatured' | 'unlistedToken' | 'revokedAt'
    >
  ): MemMovie {
    const created: MemMovie = {
      ...input,
      id: this.nextMovieId++,
      unlistedToken: crypto.randomBytes(10).toString('base64url'),
      revokedAt: null,
      viewsCount: 0,
      likesCount: 0,
      commentsCount: 0,
      isFeatured: false,
      createdAt: new Date(),
    };
    this.movies.set(created.id, created);
    this.addAuditLog(input.publisherUserId, 'movie.published', 'movie', String(created.id), {
      visibility: created.visibility,
      sourceType: created.sourceType,
    });
    return created;
  }
}

export const fallbackStore = new InMemoryFallbackStore();
