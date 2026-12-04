import { lt, and, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { roomInvitations, watchHistory, watchRooms } from '../db/schema.ts';
import { fallbackStore, isDbConnectionError, isUsingFallbackStore, markDbFallbackActive } from './fallbackStore.ts';
import { isSupabaseUsersConfigured, sbRequest } from './supabaseUsers.ts';

export interface WeeklyCleanupResult {
  ok: boolean;
  ranAt: string;
  deletedHistoryCount: number;
  deletedRoomsCount: number;
  deletedInvitesCount: number;
  deletedInMemoryCount: number;
  deletedInactiveUsersCount: number;
  preservedNote: string;
  error?: string;
}

const RETENTION_DAYS = 7;

/**
 * Explicit weekly cleanup routine:
 * REMOVES ONLY temporary data older than 7 days (watch history, ended watch rooms,
 * expired invites/caches).
 * NEVER removes user accounts, login identities, published movie IDs/metadata,
 * thumbnails referenced by published movies, active watch rooms, or payment records.
 */
export async function runWeeklyCleanup(now = new Date()): Promise<WeeklyCleanupResult> {
  const cutoffDate = new Date(now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const cutoffIso = encodeURIComponent(cutoffDate.toISOString());
  let deletedHistoryCount = 0;
  let deletedRoomsCount = 0;
  let deletedInvitesCount = 0;
  let deletedInMemoryCount = 0;
  const deletedInactiveUsersCount = 0;

  try {
    // 1. Clean temporary in-memory history, expired invites, and old ended rooms (never active rooms or published movies)
    deletedInMemoryCount = fallbackStore.pruneTemporaryRecords(cutoffDate);

    // 2. Clean temporary records in Supabase REST (`wp_watch_history`, ended `wp_watch_rooms`)
    if (isSupabaseUsersConfigured()) {
      const deletedHist = await sbRequest<{ id: number }[]>(
        `wp_watch_history?watched_at=lt.${cutoffIso}`,
        { method: 'DELETE', prefer: 'return=representation', suppressNotFoundLog: true }
      );
      deletedHistoryCount += deletedHist?.length ?? 0;

      const deletedEndedRooms = await sbRequest<{ code: string }[]>(
        `wp_watch_rooms?status=eq.ended&updated_at=lt.${cutoffIso}`,
        { method: 'DELETE', prefer: 'return=representation', suppressNotFoundLog: true }
      );
      deletedRoomsCount += deletedEndedRooms?.length ?? 0;

      await sbRequest('wp_cleanup_logs', {
        method: 'POST',
        prefer: 'return=minimal',
        suppressNotFoundLog: true,
        body: JSON.stringify({
          ran_at: now.toISOString(),
          deleted_history_count: deletedHistoryCount,
          deleted_rooms_count: deletedRoomsCount,
          deleted_thumbnails_count: 0,
          deleted_inactive_users_count: deletedInactiveUsersCount,
          status: 'ok',
        }),
      });
    }

    // 3. Clean temporary PG rows when PostgreSQL/Drizzle is active
    if (!isUsingFallbackStore()) {
      try {
        const delHist = await db
          .delete(watchHistory)
          .where(lt(watchHistory.createdAt, cutoffDate))
          .returning({ id: watchHistory.id });
        deletedHistoryCount += delHist.length;

        const delInv = await db
          .delete(roomInvitations)
          .where(lt(roomInvitations.expiresAt, now))
          .returning({ id: roomInvitations.id });
        deletedInvitesCount += delInv.length;

        const delRooms = await db
          .delete(watchRooms)
          .where(and(eq(watchRooms.status, 'ended'), lt(watchRooms.endedAt, cutoffDate)))
          .returning({ id: watchRooms.id });
        deletedRoomsCount += delRooms.length;
      } catch (dbErr) {
        if (isDbConnectionError(dbErr)) {
          markDbFallbackActive();
        } else {
          throw dbErr;
        }
      }
    }

    return {
      ok: true,
      ranAt: now.toISOString(),
      deletedHistoryCount,
      deletedRoomsCount,
      deletedInvitesCount,
      deletedInMemoryCount,
      deletedInactiveUsersCount,
      preservedNote:
        'Preserved all user accounts, OAuth links, published movies, referenced thumbnails, active rooms, audit logs, and financial records.',
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Weekly cleanup error';
    console.error('Weekly cleanup failed:', err);
    if (isSupabaseUsersConfigured()) {
      await sbRequest('wp_cleanup_logs', {
        method: 'POST',
        prefer: 'return=minimal',
        suppressNotFoundLog: true,
        body: JSON.stringify({
          ran_at: now.toISOString(),
          deleted_history_count: deletedHistoryCount,
          deleted_rooms_count: deletedRoomsCount,
          deleted_thumbnails_count: 0,
          status: 'error',
          error_message: message.slice(0, 300),
        }),
      });
    }
    return {
      ok: false,
      ranAt: now.toISOString(),
      deletedHistoryCount,
      deletedRoomsCount,
      deletedInvitesCount,
      deletedInMemoryCount,
      deletedInactiveUsersCount,
      preservedNote: 'Aborted safely.',
      error: message,
    };
  }
}
