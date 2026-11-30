import crypto from 'node:crypto';
import { createStreamTicket, evaluateRoomAccess, hashPassword, verifyPassword } from '../lib/security.ts';
import { computeExpectedPosition } from '../lib/syncEngine.ts';
import type {
  ChatMessageItem,
  MovieItem,
  PlaybackSnapshot,
  RoomParticipantInfo,
  UserProfile,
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
  userId: number;
  googleSub: string;
  email: string;
  scope: string;
  encryptedAccessToken: string | null;
  tokenExpiresAt: Date | null;
  driveConnected: boolean;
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
  updatedAt: Date;
}

interface MemDriveFile {
  id: number;
  ownerUserId: number;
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
  sharingConsentConfirmed: boolean;
  viewsCount: number;
  likesCount: number;
  isFeatured: boolean;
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
  status: 'active' | 'ended';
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
  return Date.now() < fallbackActiveUntilMs;
}

export function isDbConnectionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: string; message?: string; cause?: unknown };
  const msg = String(err.message ?? '').toLowerCase();
  const code = String(err.code ?? '');
  if (
    code === 'ENOENT' ||
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET' ||
    code === '57P01' ||
    code === '08006' ||
    code === '08001' ||
    msg.includes('connection terminated unexpectedly') ||
    msg.includes('enoent') ||
    msg.includes('econnrefused') ||
    msg.includes('timeout expired') ||
    msg.includes('permissiondenied') ||
    msg.includes('database query failed') ||
    msg.includes('unable to synchronize user account') ||
    msg.includes('failed to load')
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
  private nextMovieId = 1;
  private nextRoomId = 1;
  private nextChatId = 1;
  private nextInviteId = 1;
  private nextDriveFileId = 1;
  private nextNotifId = 1;

  public users = new Map<number, MemUser>();
  public usersByUid = new Map<string, MemUser>();
  public googleAccounts = new Map<number, MemGoogleAccount>();
  public discordAccounts = new Map<number, MemDiscordAccount>();
  public driveFiles = new Map<number, MemDriveFile>();
  public movies = new Map<number, MemMovie>();
  public likes = new Set<string>(); // `${userId}:${movieId}`
  public watchlists = new Set<string>(); // `${userId}:${movieId}`
  public views = new Map<string, { lastPositionSec: number; watchedAt: Date }>();
  public rooms = new Map<string, MemRoom>(); // by code
  public roomsById = new Map<number, MemRoom>();
  public participants = new Map<number, Map<number, MemParticipant>>(); // roomId -> (userId -> part)
  public playback = new Map<number, MemPlayback>();
  public chats = new Map<number, MemChat[]>();
  public invites = new Map<number, MemInvite[]>();
  public notifications = new Map<number, MemNotification[]>();

  constructor() {
    this.seed();
  }

  private seed() {
    const curator = this.upsertUser({
      uid: 'system:open-cinema-curator',
      username: 'watchparty_curator',
      displayName: 'Cinema Host',
      email: 'curator@watchparty.local',
      avatarUrl: null,
    });
    curator.role = 'curator';

    // Additional community viewers so live watch parties reflect active screenings
    const viewerSeeds = [
      { uid: 'system:viewer:mika', username: 'mika_ink', displayName: 'Mika' },
      { uid: 'system:viewer:devon', username: 'devon_reel', displayName: 'Devon' },
      { uid: 'system:viewer:sora', username: 'sora_night', displayName: 'Sora' },
      { uid: 'system:viewer:leo', username: 'leo_frames', displayName: 'Leo' },
      { uid: 'system:viewer:hana', username: 'hana_35mm', displayName: 'Hana' },
      { uid: 'system:viewer:tomas', username: 'tomas_jazz', displayName: 'Tomas' },
    ];
    const viewers = viewerSeeds.map((v) => this.upsertUser(v));

    const now = Date.now();
    const seededMovies: MemMovie[] = [];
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
        sharingConsentConfirmed: true,
        viewsCount: item.viewsCount,
        likesCount: item.likesCount,
        isFeatured: item.isFeatured,
        createdAt: new Date(now - idx * 3600_000),
      };
      this.movies.set(m.id, m);
      seededMovies.push(m);
    });

    const addSeedRoom = (
      code: string,
      name: string,
      movie: MemMovie,
      isPlaying: boolean,
      positionSec: number,
      welcomeMsg: string,
      extraViewers: MemUser[]
    ) => {
      const room: MemRoom = {
        id: this.nextRoomId++,
        code,
        name,
        movieId: movie.id,
        hostUserId: curator.id,
        discordInstanceId: null,
        discordChannelId: null,
        visibility: 'public',
        accessMode: 'open',
        passwordHash: null,
        status: 'active',
        allowMemberInvites: true,
        createdAt: new Date(now - 900_000),
        endedAt: null,
      };
      this.rooms.set(code, room);
      this.roomsById.set(room.id, room);

      const partMap = new Map<number, MemParticipant>();
      partMap.set(curator.id, {
        roomId: room.id,
        userId: curator.id,
        displayName: curator.displayName,
        avatarUrl: curator.avatarUrl,
        role: 'host',
        status: 'joined',
        joinedAt: new Date(now - 900_000),
        lastSeenAt: new Date(now),
      });
      for (const v of extraViewers) {
        partMap.set(v.id, {
          roomId: room.id,
          userId: v.id,
          displayName: v.displayName,
          avatarUrl: v.avatarUrl,
          role: 'participant',
          status: 'joined',
          joinedAt: new Date(now - 600_000),
          lastSeenAt: new Date(now),
        });
      }
      this.participants.set(room.id, partMap);

      this.playback.set(room.id, {
        roomId: room.id,
        movieId: movie.id,
        isPlaying,
        positionSec,
        playbackRate: 1.0,
        lastSyncAt: new Date(now),
        updatedByUserId: curator.id,
      });

      this.chats.set(room.id, [
        {
          id: this.nextChatId++,
          roomId: room.id,
          userId: curator.id,
          authorName: curator.displayName,
          authorAvatar: null,
          content: welcomeMsg,
          messageType: 'system',
          deletedAt: null,
          deletedByUserId: null,
          createdAt: new Date(now - 600_000),
        },
      ]);

      this.invites.set(room.id, [
        {
          id: this.nextInviteId++,
          roomId: room.id,
          createdByUserId: curator.id,
          token: crypto.randomBytes(12).toString('base64url'),
          maxUses: 50,
          usesCount: 0,
          expiresAt: new Date(now + 7 * 24 * 3600_000),
          createdAt: new Date(now - 900_000),
        },
      ]);
    };

    if (seededMovies[0]) {
      addSeedRoom(
        'WP-HARBOR',
        'Late Night Harbor Screening',
        seededMovies[0],
        true,
        16.5,
        'Welcome to the Harbor After Rain screening — jump in anytime, playback syncs automatically.',
        viewers.slice(0, 5)
      );
    }
    if (seededMovies[1]) {
      addSeedRoom(
        'WP-ORBIT',
        'Orbital Drift 70mm Watch Party',
        seededMovies[1],
        true,
        22.0,
        'Orbital Drift is rolling — grab a seat and react live in chat.',
        viewers.slice(1, 5)
      );
    }
    if (seededMovies[3]) {
      addSeedRoom(
        'WP-VELVET',
        'Midnight Jazz Cellar Live',
        seededMovies[3],
        true,
        11.0,
        'Velvet Echo live session is open for everyone in Discord.',
        viewers.slice(3, 6)
      );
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

  public upsertGoogleAccount(userId: number, email: string, googleSub: string, encryptedAccessToken: string) {
    this.googleAccounts.set(userId, {
      userId,
      googleSub,
      email,
      scope: 'https://www.googleapis.com/auth/drive.readonly',
      encryptedAccessToken,
      tokenExpiresAt: new Date(Date.now() + 55 * 60_000),
      driveConnected: true,
      updatedAt: new Date(),
    });
  }

  public disconnectGoogleAccount(userId: number) {
    const acc = this.googleAccounts.get(userId);
    if (acc) {
      acc.driveConnected = false;
      acc.encryptedAccessToken = null;
      acc.updatedAt = new Date();
    }
  }

  public upsertDiscordAccount(input: {
    userId: number;
    discordUserId: string;
    username: string;
    globalName: string | null;
    avatarHash: string | null;
    encryptedAccessToken: string;
    expiresInSec: number;
  }) {
    this.discordAccounts.set(input.userId, {
      userId: input.userId,
      discordUserId: input.discordUserId,
      username: input.username,
      globalName: input.globalName,
      avatarHash: input.avatarHash,
      encryptedAccessToken: input.encryptedAccessToken,
      tokenExpiresAt: new Date(Date.now() + input.expiresInSec * 1000),
      updatedAt: new Date(),
    });
  }

  public buildUserProfile(
    userId: number,
    provider: 'guest' | 'discord' | 'firebase'
  ): UserProfile | null {
    const u = this.users.get(userId);
    if (!u) return null;
    const gAcc = this.googleAccounts.get(userId);
    const dAcc = this.discordAccounts.get(userId);
    return {
      id: u.id,
      uid: u.uid,
      username: u.username,
      displayName: u.displayName,
      email: u.email,
      avatarUrl: u.avatarUrl,
      provider,
      driveConnected: Boolean(gAcc?.driveConnected && gAcc.encryptedAccessToken),
      driveEmail: gAcc?.email ?? null,
      discordConnected: Boolean(dAcc),
      discordUsername: dAcc?.globalName ?? dAcc?.username ?? null,
    };
  }

  public getMovieCatalogForUser(userId: number | null, wsHub: WatchPartyWsHub): MovieItem[] {
    const visible = Array.from(this.movies.values())
      .filter((m) => m.visibility === 'public' || (userId !== null && m.publisherUserId === userId))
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

    return visible.map((m) => {
      const key = userId ? `${userId}:${m.id}` : '';
      const v = userId ? this.views.get(key) : undefined;
      const active = activeRoomByMovie.get(m.id);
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
        isFeatured: m.isFeatured,
        createdAt: m.createdAt.toISOString(),
        isLiked: userId ? this.likes.has(key) : false,
        inWatchlist: userId ? this.watchlists.has(key) : false,
        lastPositionSec: v?.lastPositionSec ?? 0,
        watchedAt: v?.watchedAt ? v.watchedAt.toISOString() : null,
        activeRoomCode: active?.code ?? null,
        activeRoomViewers: active?.viewers ?? 0,
      };
    });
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
      if (!movie) continue;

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
    return { viewsCount: movie?.viewsCount ?? 0 };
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
    discordInstanceId: string | null;
    discordChannelId: string | null;
  }): MemRoom | null {
    const movie = this.movies.get(input.movieId);
    if (!movie) return null;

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
      status: 'active',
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

    return room;
  }

  public joinRoom(input: {
    code: string;
    user: MemUser;
    inviteToken: string;
    password: string;
  }):
    | { outcome: 'not_found' }
    | { outcome: 'pending'; reason: string; roomCode: string }
    | { outcome: 'denied'; reason: string; requiresPassword: boolean; visibility: 'public' | 'private' }
    | { outcome: 'joined'; room: MemRoom } {
    const room = this.rooms.get(input.code);
    if (!room || room.status !== 'active') return { outcome: 'not_found' };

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

    const decision = evaluateRoomAccess({
      visibility: room.visibility,
      accessMode: room.accessMode,
      isHost: room.hostUserId === input.user.id,
      existingStatus: existingPart?.status,
      hasValidInvite: Boolean(validInvite),
      hasPassword: Boolean(room.passwordHash),
      passwordValid,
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
        return { outcome: 'pending', reason: decision.reason, roomCode: room.code };
      }
      return {
        outcome: 'denied',
        reason: decision.reason,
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

    return { outcome: 'joined', room };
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
    if (!movie) return null;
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

    const key = `${userId}:${movie.id}`;
    const view = this.views.get(key);
    const streamTicket =
      membership.status === 'joined'
        ? createStreamTicket({ movieId: movie.id, userId, roomId: room.id }, 600)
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
      status: room.status,
      allowMemberInvites: room.allowMemberInvites,
      viewerCount: Math.max(onlineIds.size, joinedCount),
      isPlaying: playback.isPlaying,
      positionSec: computeExpectedPosition(playback, nowMs),
      playbackRate: playback.playbackRate,
      lastSyncAtMs: playback.lastSyncAtMs,
      createdAt: room.createdAt.toISOString(),
      movie: {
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
        publisherUserId: movie.publisherUserId,
        publisherName: movie.publisherName,
        visibility: movie.visibility,
        viewsCount: movie.viewsCount,
        likesCount: movie.likesCount,
        isFeatured: movie.isFeatured,
        createdAt: movie.createdAt.toISOString(),
        isLiked: this.likes.has(key),
        inWatchlist: this.watchlists.has(key),
        lastPositionSec: view?.lastPositionSec ?? 0,
        watchedAt: view?.watchedAt ? view.watchedAt.toISOString() : null,
        activeRoomCode: room.code,
        activeRoomViewers: Math.max(onlineIds.size, joinedCount),
      },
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

  public upsertDriveFile(input: Omit<MemDriveFile, 'id' | 'updatedAt'>): MemDriveFile {
    for (const f of this.driveFiles.values()) {
      if (f.ownerUserId === input.ownerUserId && f.driveFileId === input.driveFileId) {
        Object.assign(f, input, { updatedAt: new Date() });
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

  public publishDriveMovie(input: Omit<MemMovie, 'id' | 'createdAt' | 'viewsCount' | 'likesCount' | 'isFeatured'>): MemMovie {
    const created: MemMovie = {
      ...input,
      id: this.nextMovieId++,
      viewsCount: 0,
      likesCount: 0,
      isFeatured: false,
      createdAt: new Date(),
    };
    this.movies.set(created.id, created);
    return created;
  }
}

export const fallbackStore = new InMemoryFallbackStore();
