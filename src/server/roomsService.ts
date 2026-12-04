import { and, desc, eq, inArray, or } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  chatMessages,
  movieLikes,
  movies,
  movieViews,
  playbackStates,
  roomInvitations,
  roomParticipants,
  users,
  watchlists,
  watchRooms,
} from '../db/schema.ts';
import { createStreamTicket } from '../lib/security.ts';
import { computeExpectedPosition } from '../lib/syncEngine.ts';
import type {
  ChatMessageItem,
  MovieItem,
  PlaybackSnapshot,
  RoomParticipantInfo,
  WatchRoomDetail,
  WatchRoomSummary,
} from '../types.ts';
import type { WatchPartyWsHub } from './wsHub.ts';
import {
  fallbackStore,
  isDbConnectionError,
  isUsingFallbackStore,
  markDbFallbackActive,
} from './fallbackStore.ts';
import {
  logPublishLifecycle,
  sbGetWatchRoom,
  sbListActivePublishedMoviesResult,
  sbListActiveWatchRooms,
  sbListPublishedMoviesForOwnerResult,
} from './supabaseState.ts';
import { isSupabaseUsersConfigured, sbListConnectedGoogleOwnerUids } from './supabaseUsers.ts';

export class CatalogFetchError extends Error {
  public readonly status: number;
  public readonly code: string;
  constructor(message: string, status = 503, code = 'CATALOG_FETCH_FAILED') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function syncFallbackMoviesFromSupabase(
  correlationId?: string,
  allowMissingTableForCatalog = false
): Promise<void> {
  const res = await sbListActivePublishedMoviesResult(correlationId);
  if (!res.ok) {
    if (allowMissingTableForCatalog && res.code === 'PGRST205') {
      return;
    }
    throw new CatalogFetchError(
      res.code === 'PGRST205'
        ? 'Database table public.wp_published_movies is missing (PGRST205). Run supabase/user_schema.sql in Supabase SQL Editor.'
        : 'Unable to load published movies from Supabase right now.',
      res.status >= 500 ? res.status : 503,
      res.code ?? 'CATALOG_FETCH_FAILED'
    );
  }
  const activeIds = new Set<number>();
  for (const row of res.rows) {
    activeIds.add(row.movie_id);
    fallbackStore.hydratePublishedMovieRow(row);
  }
  if (isSupabaseUsersConfigured()) {
    for (const [id, movie] of fallbackStore.movies.entries()) {
      if (movie.sourceType === 'drive' && !activeIds.has(id)) {
        fallbackStore.movies.delete(id);
      }
    }
  }
}

async function syncFallbackRoomsFromSupabase(wsHub: WatchPartyWsHub): Promise<void> {
  const rows = await sbListActiveWatchRooms();
  const activeCodes = new Set(rows.map((r) => r.code));
  for (const row of rows) {
    fallbackStore.hydrateWatchRoomRow(row, wsHub);
  }
  for (const room of fallbackStore.rooms.values()) {
    if (room.status === 'active' && !activeCodes.has(room.code)) {
      const remote = await sbGetWatchRoom(room.code);
      if (remote && remote.status === 'ended') {
        room.status = 'ended';
        room.closeReason = remote.close_reason;
        room.endedAt = remote.ended_at ? new Date(remote.ended_at) : new Date();
      }
    }
  }
}

export async function getPublishedMoviesForUser(
  userId: number,
  userUid: string,
  wsHub: WatchPartyWsHub,
  correlationId: string
): Promise<MovieItem[]> {
  logPublishLifecycle('published_movies_fetch_started', {
    correlationId,
    userId: userUid,
  });

  if (isUsingFallbackStore()) {
    if (isSupabaseUsersConfigured()) {
      const ownerRes = await sbListPublishedMoviesForOwnerResult(userUid, correlationId);
      if (!ownerRes.ok) {
        throw new CatalogFetchError(
          ownerRes.code === 'PGRST205'
            ? 'Database table public.wp_published_movies is missing (PGRST205). Run supabase/user_schema.sql in Supabase SQL Editor.'
            : 'Unable to reach database for your published movies.',
          ownerRes.status >= 500 ? ownerRes.status : 503,
          ownerRes.code ?? 'CATALOG_FETCH_FAILED'
        );
      }
      const ownerActiveIds = new Set<number>();
      for (const row of ownerRes.rows) {
        ownerActiveIds.add(row.movie_id);
        fallbackStore.hydratePublishedMovieRow(row);
      }
      for (const [id, movie] of fallbackStore.movies.entries()) {
        if (
          movie.sourceType === 'drive' &&
          (movie.publisherUserId === userId ||
            fallbackStore.getUserById(movie.publisherUserId)?.uid === userUid) &&
          !ownerActiveIds.has(id)
        ) {
          fallbackStore.movies.delete(id);
        }
      }
    }

    let list = fallbackStore.getPublishedMoviesForOwner(userId, userUid, wsHub);
    if (isSupabaseUsersConfigured()) {
      const connectedUids = await sbListConnectedGoogleOwnerUids();
      list = list.map((item) => ({
        ...item,
        playbackAvailable: item.sourceType !== 'drive' || connectedUids.has(item.publisherUid ?? userUid),
      }));
    }

    logPublishLifecycle('published_movies_fetch_succeeded', {
      correlationId,
      userId: userUid,
      queryCount: list.length,
    });
    logPublishLifecycle('published_movies_count_updated', {
      correlationId,
      userId: userUid,
      queryCount: list.length,
    });
    return list;
  }

  // PostgreSQL/Drizzle mode
  const allCatalog = await getMovieCatalogForUser(userId, wsHub);
  const owned = allCatalog.filter(
    (m) => m.sourceType === 'drive' && (m.publisherUserId === userId || m.publisherUid === userUid)
  );
  logPublishLifecycle('published_movies_fetch_succeeded', {
    correlationId,
    userId: userUid,
    queryCount: owned.length,
  });
  logPublishLifecycle('published_movies_count_updated', {
    correlationId,
    userId: userUid,
    queryCount: owned.length,
  });
  return owned;
}

export async function getMovieCatalogForUser(
  userId: number | null,
  wsHub: WatchPartyWsHub
): Promise<MovieItem[]> {
  if (isUsingFallbackStore()) {
    await syncFallbackMoviesFromSupabase(undefined, true);
    const list = fallbackStore.getMovieCatalogForUser(userId, wsHub);
    if (isSupabaseUsersConfigured()) {
      const connectedUids = await sbListConnectedGoogleOwnerUids();
      return list.map((item) => {
        if (item.sourceType !== 'drive') return item;
        const owner = fallbackStore.getUserById(item.publisherUserId);
        const ownerUid = item.publisherUid ?? owner?.uid;
        if (!ownerUid) return item;
        return {
          ...item,
          playbackAvailable: connectedUids.has(ownerUid),
        };
      });
    }
    return list;
  }
  try {
    const visibilityFilter = userId
      ? or(eq(movies.visibility, 'public'), eq(movies.publisherUserId, userId))
      : eq(movies.visibility, 'public');

    const movieRows = await db
      .select()
      .from(movies)
      .where(visibilityFilter)
      .orderBy(desc(movies.createdAt));

    const activeMovieRows = movieRows.filter((m) => !m.revokedAt);
    if (activeMovieRows.length === 0) return [];

    const movieIds = activeMovieRows.map((m) => m.id);

    const [likedRows, watchlistRows, viewRows, activeRoomRows] = await Promise.all([
      userId
        ? db
            .select({ movieId: movieLikes.movieId })
            .from(movieLikes)
            .where(and(eq(movieLikes.userId, userId), inArray(movieLikes.movieId, movieIds)))
        : Promise.resolve([]),
      userId
        ? db
            .select({ movieId: watchlists.movieId })
            .from(watchlists)
            .where(and(eq(watchlists.userId, userId), inArray(watchlists.movieId, movieIds)))
        : Promise.resolve([]),
      userId
        ? db
            .select()
            .from(movieViews)
            .where(and(eq(movieViews.userId, userId), inArray(movieViews.movieId, movieIds)))
        : Promise.resolve([]),
      db
        .select()
        .from(watchRooms)
        .where(
          and(
            eq(watchRooms.status, 'active'),
            eq(watchRooms.visibility, 'public'),
            inArray(watchRooms.movieId, movieIds)
          )
        ),
    ]);

    const likedSet = new Set(likedRows.map((r) => r.movieId));
    const watchlistSet = new Set(watchlistRows.map((r) => r.movieId));
    const viewMap = new Map(viewRows.map((r) => [r.movieId, r]));

    const activeRoomByMovie = new Map<number, { code: string; viewers: number }>();
    for (const room of activeRoomRows) {
      const online = wsHub.getOnlineCount(room.code);
      if (online <= 0) continue;
      const prev = activeRoomByMovie.get(room.movieId);
      if (!prev || online > prev.viewers) {
        activeRoomByMovie.set(room.movieId, { code: room.code, viewers: online });
      }
    }

    return activeMovieRows.map((m) => {
      const v = viewMap.get(m.id);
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
        sourceType: m.sourceType === 'drive' ? 'drive' : 'open_cinema',
        publisherUserId: m.publisherUserId,
        publisherName: m.publisherName,
        visibility: m.visibility as MovieItem['visibility'],
        viewsCount: m.viewsCount,
        likesCount: m.likesCount,
        commentsCount: m.commentsCount ?? 0,
        mediaFormat: m.mediaFormat ?? 'MP4 (H.264 / AAC)',
        qualityLabel: m.qualityLabel ?? '1080p HD',
        unlistedToken: userId === m.publisherUserId ? (m.unlistedToken ?? null) : null,
        isFeatured: m.isFeatured,
        createdAt: m.createdAt.toISOString(),
        isLiked: likedSet.has(m.id),
        inWatchlist: watchlistSet.has(m.id),
        lastPositionSec: v?.lastPositionSec ?? 0,
        watchedAt: v?.watchedAt ? v.watchedAt.toISOString() : null,
        activeRoomCode: active?.code ?? null,
        activeRoomViewers: active?.viewers ?? 0,
      };
    });
  } catch (error) {
    if (isDbConnectionError(error)) {
      markDbFallbackActive();
      return fallbackStore.getMovieCatalogForUser(userId, wsHub);
    }
    console.error('Database catalog fetch failed:', error);
    throw new Error('Failed to load movie catalog.', { cause: error });
  }
}

export async function listPublicLiveRooms(wsHub: WatchPartyWsHub): Promise<WatchRoomSummary[]> {
  if (isUsingFallbackStore()) {
    await syncFallbackRoomsFromSupabase(wsHub);
    return fallbackStore.listPublicLiveRooms(wsHub);
  }
  try {
    const rooms = await db
      .select()
      .from(watchRooms)
      .where(and(eq(watchRooms.status, 'active'), eq(watchRooms.visibility, 'public')))
      .orderBy(desc(watchRooms.createdAt));

    if (rooms.length === 0) return [];

    const roomIds = rooms.map((r) => r.id);
    const movieIds = Array.from(new Set(rooms.map((r) => r.movieId)));
    const hostIds = Array.from(new Set(rooms.map((r) => r.hostUserId)));

    const [movieRows, hostRows, playbackRows, participantRows] = await Promise.all([
      db.select().from(movies).where(inArray(movies.id, movieIds)),
      db.select().from(users).where(inArray(users.id, hostIds)),
      db.select().from(playbackStates).where(inArray(playbackStates.roomId, roomIds)),
      db
        .select()
        .from(roomParticipants)
        .where(
          and(inArray(roomParticipants.roomId, roomIds), eq(roomParticipants.status, 'joined'))
        ),
    ]);

    const movieMap = new Map(movieRows.map((m) => [m.id, m]));
    const hostMap = new Map(hostRows.map((u) => [u.id, u]));
    const pbMap = new Map(playbackRows.map((p) => [p.roomId, p]));
    const joinedCounts = new Map<number, number>();
    for (const p of participantRows) {
      joinedCounts.set(p.roomId, (joinedCounts.get(p.roomId) ?? 0) + 1);
    }

    const nowMs = Date.now();
    const summaries: WatchRoomSummary[] = [];

    for (const room of rooms) {
      const movie = movieMap.get(room.movieId);
      const host = hostMap.get(room.hostUserId);
      if (!movie || movie.revokedAt) continue;

      const livePb = wsHub.getLivePlaybackSnapshot(room.code);
      const dbPb = pbMap.get(room.id);

      const state = livePb ?? {
        movieId: room.movieId,
        isPlaying: dbPb?.isPlaying ?? false,
        positionSec: dbPb?.positionSec ?? 0,
        playbackRate: dbPb?.playbackRate ?? 1.0,
        lastSyncAtMs: dbPb?.lastSyncAt ? dbPb.lastSyncAt.getTime() : room.createdAt.getTime(),
        durationSec: movie.durationSec,
      };

      const projectedPos = computeExpectedPosition(state, nowMs);
      const online = wsHub.getOnlineCount(room.code);
      if (online <= 0) continue;

      let allowedCallMemberIds: string[] = [];
      try {
        const parsed = JSON.parse(room.allowedCallMemberIdsJson || '[]');
        if (Array.isArray(parsed)) allowedCallMemberIds = parsed.map(String);
      } catch {
        allowedCallMemberIds = [];
      }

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
        visibility: room.visibility as WatchRoomSummary['visibility'],
        accessMode: room.accessMode as WatchRoomSummary['accessMode'],
        hasPassword: Boolean(room.passwordHash),
        allowCallMembers: Boolean(room.allowCallMembers),
        allowedCallMemberIds,
        status: room.status as WatchRoomSummary['status'],
        viewerCount: online,
        isPlaying: state.isPlaying,
        positionSec: projectedPos,
        playbackRate: state.playbackRate,
        lastSyncAtMs: nowMs,
        createdAt: room.createdAt.toISOString(),
      });
    }

    return summaries;
  } catch (error) {
    if (isDbConnectionError(error)) {
      markDbFallbackActive();
      return fallbackStore.listPublicLiveRooms(wsHub);
    }
    console.error('Database live rooms fetch failed:', error);
    throw new Error('Failed to load live watch rooms.', { cause: error });
  }
}

export async function buildRoomDetail(
  roomCode: string,
  userId: number,
  wsHub: WatchPartyWsHub
): Promise<WatchRoomDetail | null> {
  if (isUsingFallbackStore()) {
    const sbRow = await sbGetWatchRoom(roomCode);
    if (sbRow) {
      if (sbRow.status === 'ended') {
        const localRoom = fallbackStore.rooms.get(roomCode);
        if (localRoom) {
          localRoom.status = 'ended';
          localRoom.closeReason = sbRow.close_reason;
          localRoom.endedAt = sbRow.ended_at ? new Date(sbRow.ended_at) : new Date();
        }
        return null;
      }
      fallbackStore.hydrateWatchRoomRow(sbRow, wsHub);
    }
    return fallbackStore.buildRoomDetail(roomCode, userId, wsHub);
  }
  try {
    const [room] = await db
      .select()
      .from(watchRooms)
      .where(and(eq(watchRooms.code, roomCode), eq(watchRooms.status, 'active')))
      .limit(1);

    if (!room) return null;

    const [membership] = await db
      .select()
      .from(roomParticipants)
      .where(and(eq(roomParticipants.roomId, room.id), eq(roomParticipants.userId, userId)))
      .limit(1);

    if (!membership || (membership.status !== 'joined' && membership.status !== 'pending')) {
      return null;
    }

    const [movieRows, hostRows, pbRows, participantRows, messageRows, inviteRows] =
      await Promise.all([
        db.select().from(movies).where(eq(movies.id, room.movieId)).limit(1),
        db.select().from(users).where(eq(users.id, room.hostUserId)).limit(1),
        db.select().from(playbackStates).where(eq(playbackStates.roomId, room.id)).limit(1),
        db
          .select()
          .from(roomParticipants)
          .where(eq(roomParticipants.roomId, room.id))
          .orderBy(desc(roomParticipants.role), roomParticipants.joinedAt),
        db
          .select()
          .from(chatMessages)
          .where(eq(chatMessages.roomId, room.id))
          .orderBy(chatMessages.createdAt)
          .limit(80),
        db
          .select()
          .from(roomInvitations)
          .where(eq(roomInvitations.roomId, room.id))
          .orderBy(desc(roomInvitations.createdAt))
          .limit(1),
      ]);

    const movie = movieRows[0];
    if (!movie || movie.revokedAt) return null;
    const host = hostRows[0];
    const dbPb = pbRows[0];
    const nowMs = Date.now();

    const livePb = wsHub.getLivePlaybackSnapshot(room.code);
    const playback: PlaybackSnapshot = livePb ?? {
      movieId: movie.id,
      isPlaying: dbPb?.isPlaying ?? false,
      positionSec: dbPb?.positionSec ?? 0,
      playbackRate: dbPb?.playbackRate ?? 1.0,
      lastSyncAtMs: dbPb?.lastSyncAt ? dbPb.lastSyncAt.getTime() : room.createdAt.getTime(),
      durationSec: movie.durationSec,
      serverNowMs: nowMs,
    };

    const onlineIds = wsHub.getOnlineUserIds(room.code);
    const participants: RoomParticipantInfo[] = participantRows
      .filter((p) => p.status === 'joined' || p.status === 'pending')
      .map((p) => ({
        userId: p.userId,
        displayName: p.displayName,
        avatarUrl: p.avatarUrl,
        role: p.role === 'host' ? 'host' : 'participant',
        status: p.status as RoomParticipantInfo['status'],
        online: onlineIds.has(p.userId),
        joinedAt: p.joinedAt.toISOString(),
      }));

    const messages: ChatMessageItem[] = messageRows.map((m) => ({
      id: m.id,
      roomId: m.roomId,
      userId: m.userId,
      authorName: m.authorName,
      authorAvatar: m.authorAvatar,
      content: m.deletedAt ? 'Message removed by moderator' : m.content,
      messageType: m.messageType as ChatMessageItem['messageType'],
      deletedAt: m.deletedAt ? m.deletedAt.toISOString() : null,
      createdAt: m.createdAt.toISOString(),
    }));

    const [likedRow, watchlistRow, viewRow] = await Promise.all([
      db
        .select()
        .from(movieLikes)
        .where(and(eq(movieLikes.movieId, movie.id), eq(movieLikes.userId, userId)))
        .limit(1),
      db
        .select()
        .from(watchlists)
        .where(and(eq(watchlists.movieId, movie.id), eq(watchlists.userId, userId)))
        .limit(1),
      db
        .select()
        .from(movieViews)
        .where(and(eq(movieViews.movieId, movie.id), eq(movieViews.userId, userId)))
        .limit(1),
    ]);

    const streamTicket =
      membership.status === 'joined'
        ? createStreamTicket({ movieId: movie.id, userId, roomId: room.id }, 3600)
        : '';

    const joinedCount = participants.filter((p) => p.status === 'joined').length;
    let allowedCallMemberIds: string[] = [];
    try {
      const parsed = JSON.parse(room.allowedCallMemberIdsJson || '[]');
      if (Array.isArray(parsed)) allowedCallMemberIds = parsed.map(String);
    } catch {
      allowedCallMemberIds = [];
    }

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
      visibility: room.visibility as WatchRoomDetail['visibility'],
      accessMode: room.accessMode as WatchRoomDetail['accessMode'],
      hasPassword: Boolean(room.passwordHash),
      allowCallMembers: Boolean(room.allowCallMembers),
      allowedCallMemberIds,
      status: room.status as WatchRoomDetail['status'],
      allowMemberInvites: room.allowMemberInvites,
      viewerCount: onlineIds.size,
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
        sourceType: movie.sourceType === 'drive' ? 'drive' : 'open_cinema',
        publisherUserId: movie.publisherUserId,
        publisherName: movie.publisherName,
        visibility: movie.visibility as MovieItem['visibility'],
        viewsCount: movie.viewsCount,
        likesCount: movie.likesCount,
        commentsCount: movie.commentsCount ?? 0,
        mediaFormat: movie.mediaFormat ?? 'MP4 (H.264 / AAC)',
        qualityLabel: movie.qualityLabel ?? '1080p HD',
        unlistedToken: userId === movie.publisherUserId ? (movie.unlistedToken ?? null) : null,
        isFeatured: movie.isFeatured,
        createdAt: movie.createdAt.toISOString(),
        isLiked: likedRow.length > 0,
        inWatchlist: watchlistRow.length > 0,
        lastPositionSec: viewRow[0]?.lastPositionSec ?? 0,
        watchedAt: viewRow[0]?.watchedAt ? viewRow[0].watchedAt.toISOString() : null,
        activeRoomCode: room.code,
        activeRoomViewers: onlineIds.size,
      },
      playback,
      participants,
      messages,
      inviteToken:
        room.hostUserId === userId || room.allowMemberInvites
          ? (inviteRows[0]?.token ?? null)
          : null,
      streamUrl: streamTicket
        ? `/api/movies/${movie.id}/stream?ticket=${encodeURIComponent(streamTicket)}`
        : '',
      myRole: room.hostUserId === userId ? 'host' : 'participant',
      myStatus: membership.status === 'pending' ? 'pending' : 'joined',
    };
  } catch (error) {
    if (isDbConnectionError(error)) {
      markDbFallbackActive();
      return fallbackStore.buildRoomDetail(roomCode, userId, wsHub);
    }
    console.error('Database room detail fetch failed:', error);
    throw new Error('Failed to load watch room details.', { cause: error });
  }
}
