import { and, eq, inArray, lte } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  auditLogs,
  chatMessages,
  driveFiles,
  hostTransfers,
  movieComments,
  movieLikes,
  movieReports,
  movies,
  movieViews,
  playbackStates,
  roomInvitations,
  roomParticipants,
  watchHistory,
  watchlists,
  watchRooms,
} from '../db/schema.ts';
import { revokeRoomStreamTickets } from '../lib/security.ts';
import { cancelStreamsForMovie, cancelStreamsForRoom } from './driveProxy.ts';
import { fallbackStore, isDbConnectionError, isUsingFallbackStore, markDbFallbackActive } from './fallbackStore.ts';
import { presenceRegistry } from './presenceRegistry.ts';
import {
  sbDeletePublishedMovie,
  sbEndWatchRoomsForMovie,
  sbRevokePublishedMovie,
  sbUpdateWatchRoomState,
} from './supabaseState.ts';
import { isSupabaseUsersConfigured } from './supabaseUsers.ts';
import type { WatchPartyWsHub } from './wsHub.ts';

export const EMPTY_ROOM_TIMEOUT_MS = 20 * 60 * 1000;

const endingRoomsInFlight = new Set<string>();

/**
 * Transitions an active room to `empty` (recording `emptySince`) when its verified online
 * viewer count reaches 0, or cancels pending cleanup back to `active` if viewers returned.
 */
export async function syncRoomEmptyState(
  roomCode: string,
  wsHub: WatchPartyWsHub,
  nowMs = Date.now()
): Promise<'active' | 'empty' | 'ended' | null> {
  const code = roomCode.trim().toUpperCase();
  const online = wsHub.getOnlineCount(code);
  const nowDate = new Date(nowMs);

  const memRoom = fallbackStore.rooms.get(code);
  if (memRoom) {
    if (memRoom.status === 'ended' || memRoom.status === 'deleted' || memRoom.status === 'ending') {
      return memRoom.status === 'ending' ? 'ended' : memRoom.status === 'deleted' ? 'ended' : memRoom.status;
    }
    if (online === 0 && memRoom.status === 'active') {
      memRoom.status = 'empty';
      memRoom.emptySince = memRoom.emptySince ?? nowDate;
      console.info(`Room empty timer started: room=${code} emptySince=${memRoom.emptySince.toISOString()}`);
      if (isSupabaseUsersConfigured()) {
        void sbUpdateWatchRoomState(code, {
          status: 'empty',
          emptySince: memRoom.emptySince.toISOString(),
        }).catch(() => {});
      }
      return 'empty';
    }
    if (online > 0 && memRoom.status === 'empty') {
      memRoom.status = 'active';
      memRoom.emptySince = null;
      console.info(`Room empty cleanup cancelled (viewer rejoined): room=${code}`);
      if (isSupabaseUsersConfigured()) {
        void sbUpdateWatchRoomState(code, {
          status: 'active',
          emptySince: null,
        }).catch(() => {});
      }
      return 'active';
    }
    return memRoom.status;
  }

  if (!isUsingFallbackStore()) {
    try {
      const [dbRoom] = await db
        .select()
        .from(watchRooms)
        .where(eq(watchRooms.code, code))
        .limit(1);
      if (!dbRoom || dbRoom.status === 'ended' || dbRoom.status === 'deleted' || dbRoom.status === 'ending') {
        return dbRoom ? 'ended' : null;
      }
      if (online === 0 && dbRoom.status === 'active') {
        const emptySince = dbRoom.emptySince ?? nowDate;
        await db
          .update(watchRooms)
          .set({ status: 'empty', emptySince })
          .where(and(eq(watchRooms.id, dbRoom.id), eq(watchRooms.status, 'active')));
        console.info(`Room empty timer started (DB): room=${code} emptySince=${emptySince.toISOString()}`);
        return 'empty';
      }
      if (online > 0 && dbRoom.status === 'empty') {
        await db
          .update(watchRooms)
          .set({ status: 'active', emptySince: null })
          .where(and(eq(watchRooms.id, dbRoom.id), eq(watchRooms.status, 'empty')));
        console.info(`Room empty cleanup cancelled (DB, viewer rejoined): room=${code}`);
        return 'active';
      }
      return dbRoom.status === 'empty' ? 'empty' : 'active';
    } catch (err) {
      if (isDbConnectionError(err)) markDbFallbackActive();
    }
  }
  return null;
}

/**
 * Ends a single room atomically (idempotent, guarded by `endingRoomsInFlight`).
 */
export async function terminateRoomSession(
  roomCode: string,
  reason: string,
  message: string,
  wsHub: WatchPartyWsHub,
  nowMs = Date.now()
): Promise<boolean> {
  const code = roomCode.trim().toUpperCase();
  if (endingRoomsInFlight.has(code)) return false;
  endingRoomsInFlight.add(code);

  try {
    const nowDate = new Date(nowMs);
    let roomId: number | null = null;

    const memRoom = fallbackStore.rooms.get(code);
    if (memRoom && memRoom.status !== 'ended' && memRoom.status !== 'deleted') {
      memRoom.status = 'ending';
      memRoom.status = 'ended';
      memRoom.closeReason = reason;
      memRoom.endedAt = nowDate;
      memRoom.emptySince = memRoom.emptySince ?? null;
      roomId = memRoom.id;
    }

    if (!isUsingFallbackStore()) {
      try {
        const [updated] = await db
          .update(watchRooms)
          .set({ status: 'ended', closeReason: reason, endedAt: nowDate })
          .where(
            and(
              eq(watchRooms.code, code),
              inArray(watchRooms.status, ['active', 'empty'])
            )
          )
          .returning({ id: watchRooms.id });
        if (updated) roomId = updated.id;
      } catch (err) {
        if (isDbConnectionError(err)) markDbFallbackActive();
      }
    }

    if (isSupabaseUsersConfigured()) {
      await sbUpdateWatchRoomState(code, {
        status: 'ended',
        closeReason: reason,
        endedAt: nowDate.toISOString(),
      }).catch(() => {});
    }

    if (roomId !== null) {
      revokeRoomStreamTickets(roomId);
      cancelStreamsForRoom(roomId);
    }
    presenceRegistry.clearRoom(code);
    await wsHub.notifyRoomEnded(code, message).catch(() => {});
    wsHub.broadcastLobbyRefresh();
    console.info(`Room terminated: room=${code} reason=${reason}`);
    return roomId !== null;
  } finally {
    endingRoomsInFlight.delete(code);
  }
}

/**
 * 20-minute empty-room sweep: ends any room with 0 active viewers whose `emptySince`
 * has elapsed >= `EMPTY_ROOM_TIMEOUT_MS` (20 continuous minutes).
 */
export async function sweepExpiredEmptyRooms(
  wsHub: WatchPartyWsHub,
  nowMs = Date.now()
): Promise<string[]> {
  const endedCodes: string[] = [];
  const cutoffMs = nowMs - EMPTY_ROOM_TIMEOUT_MS;
  const cutoffDate = new Date(cutoffMs);

  // 1. Sweep in-memory rooms
  for (const room of Array.from(fallbackStore.rooms.values())) {
    if (room.status !== 'active' && room.status !== 'empty') continue;
    const online = wsHub.getOnlineCount(room.code);
    if (online > 0) {
      if (room.status === 'empty') {
        room.status = 'active';
        room.emptySince = null;
      }
      continue;
    }
    if (!room.emptySince) {
      room.status = 'empty';
      room.emptySince = new Date(nowMs);
      continue;
    }
    if (room.emptySince.getTime() <= cutoffMs) {
      const ok = await terminateRoomSession(
        room.code,
        'empty_timeout_20m',
        'This watch party ended automatically after 20 minutes with no active viewers.',
        wsHub,
        nowMs
      );
      if (ok) endedCodes.push(room.code);
    }
  }

  // 2. Sweep indexed PostgreSQL empty rooms
  if (!isUsingFallbackStore()) {
    try {
      const expiredRows = await db
        .select({ code: watchRooms.code })
        .from(watchRooms)
        .where(
          and(
            eq(watchRooms.status, 'empty'),
            lte(watchRooms.emptySince, cutoffDate)
          )
        );
      for (const row of expiredRows) {
        if (wsHub.getOnlineCount(row.code) > 0) {
          await syncRoomEmptyState(row.code, wsHub, nowMs);
          continue;
        }
        const ok = await terminateRoomSession(
          row.code,
          'empty_timeout_20m',
          'This watch party ended automatically after 20 minutes with no active viewers.',
          wsHub,
          nowMs
        );
        if (ok && !endedCodes.includes(row.code)) endedCodes.push(row.code);
      }
    } catch (err) {
      if (isDbConnectionError(err)) markDbFallbackActive();
    }
  }

  return endedCodes;
}

/**
 * Ends all active/empty sessions associated with a movie (used on unpublish or delete).
 */
export async function endSessionsForMovie(
  movieId: number,
  reason: string,
  message: string,
  wsHub: WatchPartyWsHub,
  nowMs = Date.now()
): Promise<number> {
  const codes = new Set<string>();
  for (const room of fallbackStore.rooms.values()) {
    if (room.movieId === movieId && (room.status === 'active' || room.status === 'empty')) {
      codes.add(room.code);
    }
  }

  if (!isUsingFallbackStore()) {
    try {
      const dbRooms = await db
        .select({ code: watchRooms.code })
        .from(watchRooms)
        .where(
          and(
            eq(watchRooms.movieId, movieId),
            inArray(watchRooms.status, ['active', 'empty'])
          )
        );
      for (const r of dbRooms) codes.add(r.code);
    } catch (err) {
      if (isDbConnectionError(err)) markDbFallbackActive();
    }
  }

  let terminated = 0;
  for (const code of codes) {
    const ok = await terminateRoomSession(code, reason, message, wsHub, nowMs);
    if (ok) terminated += 1;
  }

  if (isSupabaseUsersConfigured()) {
    await sbEndWatchRoomsForMovie(movieId, reason).catch(() => {});
  }
  cancelStreamsForMovie(movieId);
  return terminated;
}

/**
 * Unpublishes a movie: DELETES the public publication record while PRESERVING
 * the original private movie record (`privateMovies` / `driveFiles`), ends active
 * sessions, clears caches/tickets, and notifies connected clients. Idempotent.
 */
export async function unpublishMovieLifecycle(
  movieId: number,
  ownerUserId: number,
  ownerUid: string,
  wsHub: WatchPartyWsHub,
  nowMs = Date.now()
): Promise<{ ok: boolean; terminatedSessions: number; deletedPublicationId: string | null }> {
  const m = fallbackStore.movies.get(movieId);
  if (m && m.publisherUserId !== ownerUserId) {
    return { ok: false, terminatedSessions: 0, deletedPublicationId: null };
  }

  const deletedPublicationId = m?.publicationId ?? null;

  if (isSupabaseUsersConfigured()) {
    const sbOk = await sbDeletePublishedMovie(movieId, ownerUid);
    if (!sbOk) {
      throw new Error('Failed to delete publication record in Supabase.');
    }
  }

  // Delete public publication record while preserving privateMovies & driveFiles
  if (m) {
    fallbackStore.retiredPublicationIds.add(movieId);
    fallbackStore.movies.delete(movieId);
  }

  if (!isUsingFallbackStore()) {
    try {
      const [existing] = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);
      if (existing) {
        if (existing.publisherUserId !== ownerUserId) {
          return { ok: false, terminatedSessions: 0, deletedPublicationId: null };
        }
        await db.delete(movies).where(eq(movies.id, movieId));
        await db.insert(auditLogs).values({
          actorUserId: ownerUserId,
          action: 'movie.publication_deleted',
          resourceType: 'movie',
          resourceId: String(movieId),
        });
      }
    } catch (err) {
      if (isDbConnectionError(err)) markDbFallbackActive();
      else throw err;
    }
  }

  const terminatedSessions = await endSessionsForMovie(
    movieId,
    'movie_unpublished',
    'This movie was unpublished by its owner. The watch party session has ended.',
    wsHub,
    nowMs
  );
  await wsHub.notifyMovieRevoked(movieId);
  wsHub.broadcastLobbyRefresh();
  console.info(
    `Movie unpublished (publication deleted, private record preserved): movieId=${movieId} publicationId=${deletedPublicationId ?? 'none'} terminatedSessions=${terminatedSessions}`
  );
  return { ok: true, terminatedSessions, deletedPublicationId };
}

/**
 * Permanently deletes a movie and all movie-exclusive records (idempotent, FK-safe).
 * External Google Drive files and unrelated user accounts are never deleted.
 */
export async function permanentlyDeleteMovieCascade(
  movieId: number,
  ownerUserId: number,
  ownerUid: string,
  wsHub: WatchPartyWsHub,
  nowMs = Date.now()
): Promise<{ ok: boolean; deleted: boolean }> {
  const memMovie = fallbackStore.movies.get(movieId);
  if (memMovie && memMovie.publisherUserId !== ownerUserId) {
    return { ok: false, deleted: false };
  }

  if (!isUsingFallbackStore()) {
    try {
      const [existing] = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);
      if (existing && existing.publisherUserId !== ownerUserId) {
        return { ok: false, deleted: false };
      }
    } catch (err) {
      if (isDbConnectionError(err)) markDbFallbackActive();
      else throw err;
    }
  }

  // 1. Terminate active sessions and disconnect viewers first
  await endSessionsForMovie(
    movieId,
    'movie_deleted',
    'This movie was permanently deleted. The watch party session has ended.',
    wsHub,
    nowMs
  );
  await wsHub.notifyMovieRevoked(movieId);

  // 2. Delete from Supabase catalog
  if (isSupabaseUsersConfigured()) {
    const sbDeleted = await sbDeletePublishedMovie(movieId, ownerUid);
    if (!sbDeleted) {
      throw new Error('Failed to delete movie from Supabase.');
    }
  }

  // 3. Transactional cascade delete in PostgreSQL (if configured)
  if (!isUsingFallbackStore()) {
    try {
      await db.transaction(async (tx) => {
        const [dbMovie] = await tx.select().from(movies).where(eq(movies.id, movieId)).limit(1);
        const roomRows = await tx
          .select({ id: watchRooms.id })
          .from(watchRooms)
          .where(eq(watchRooms.movieId, movieId));
        const roomIds = roomRows.map((r) => r.id);

        if (roomIds.length > 0) {
          await tx.delete(hostTransfers).where(inArray(hostTransfers.roomId, roomIds));
          await tx.delete(chatMessages).where(inArray(chatMessages.roomId, roomIds));
          await tx.delete(playbackStates).where(inArray(playbackStates.roomId, roomIds));
          await tx.delete(roomInvitations).where(inArray(roomInvitations.roomId, roomIds));
          await tx.delete(roomParticipants).where(inArray(roomParticipants.roomId, roomIds));
          await tx.delete(watchHistory).where(inArray(watchHistory.roomId, roomIds));
          await tx.delete(watchRooms).where(inArray(watchRooms.id, roomIds));
        }

        await tx.delete(movieReports).where(eq(movieReports.movieId, movieId));
        await tx.delete(movieComments).where(eq(movieComments.movieId, movieId));
        await tx.delete(movieViews).where(eq(movieViews.movieId, movieId));
        await tx.delete(movieLikes).where(eq(movieLikes.movieId, movieId));
        await tx.delete(watchlists).where(eq(watchlists.movieId, movieId));
        await tx.delete(watchHistory).where(eq(watchHistory.movieId, movieId));
        await tx.delete(movies).where(eq(movies.id, movieId));

        if (dbMovie?.driveFileRecordId) {
          await tx.delete(driveFiles).where(eq(driveFiles.id, dbMovie.driveFileRecordId));
        }
      });
    } catch (err) {
      if (isDbConnectionError(err)) markDbFallbackActive();
      else throw err;
    }
  }

  // 4. Clean up all in-memory movie & room references
  for (const [code, room] of Array.from(fallbackStore.rooms.entries())) {
    if (room.movieId === movieId) {
      presenceRegistry.clearRoom(code);
      revokeRoomStreamTickets(room.id);
      fallbackStore.rooms.delete(code);
      fallbackStore.roomsById.delete(room.id);
      fallbackStore.participants.delete(room.id);
      fallbackStore.playback.delete(room.id);
      fallbackStore.chats.delete(room.id);
      fallbackStore.invites.delete(room.id);
    }
  }
  if (memMovie?.driveFileRecordId) {
    fallbackStore.driveFiles.delete(memMovie.driveFileRecordId);
  }
  fallbackStore.movies.delete(movieId);
  fallbackStore.comments.delete(movieId);
  fallbackStore.customStreamUrls.delete(movieId);
  for (let i = fallbackStore.reports.length - 1; i >= 0; i--) {
    if (fallbackStore.reports[i].movieId === movieId) {
      fallbackStore.reports.splice(i, 1);
    }
  }
  for (const key of Array.from(fallbackStore.likes)) {
    if (key.endsWith(`:${movieId}`)) fallbackStore.likes.delete(key);
  }
  for (const key of Array.from(fallbackStore.watchlists)) {
    if (key.endsWith(`:${movieId}`)) fallbackStore.watchlists.delete(key);
  }
  for (const key of Array.from(fallbackStore.views.keys())) {
    if (key.endsWith(`:${movieId}`)) fallbackStore.views.delete(key);
  }

  wsHub.broadcastLobbyRefresh();
  console.info(`Movie permanently deleted: movieId=${movieId}`);
  return { ok: true, deleted: true };
}

/**
 * Reconciles active/empty rooms on backend startup against actual online presence.
 */
export async function reconcileRoomsOnStartup(
  wsHub: WatchPartyWsHub,
  nowMs = Date.now()
): Promise<void> {
  for (const room of fallbackStore.rooms.values()) {
    if (room.status === 'active' || room.status === 'empty') {
      await syncRoomEmptyState(room.code, wsHub, nowMs);
    }
  }
  await sweepExpiredEmptyRooms(wsHub, nowMs);
}
