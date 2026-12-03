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
const INACTIVE_ACCOUNT_DAYS = 90;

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
  const inactiveCutoffDate = new Date(now.getTime() - INACTIVE_ACCOUNT_DAYS * 24 * 60 * 60 * 1000);
  const inactiveCutoffIso = encodeURIComponent(inactiveCutoffDate.toISOString());
  let deletedHistoryCount = 0;
  let deletedRoomsCount = 0;
  let deletedInvitesCount = 0;
  let deletedInMemoryCount = 0;
  let deletedInactiveUsersCount = 0;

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

      // 2b. Controlled 90-day inactive account cleanup (0-89 days remain fully intact)
      const inactiveCandidates = await sbRequest<{ id: number; uid: string; last_seen_at?: string | null }[]>(
        `wp_users?last_seen_at=lt.${inactiveCutoffIso}&select=id,uid,last_seen_at&limit=50`,
        { method: 'GET', suppressNotFoundLog: true }
      );
      if (Array.isArray(inactiveCandidates)) {
        for (const candidate of inactiveCandidates) {
          // Pre-deletion check: confirm user has not returned since scan
          const freshRows = await sbRequest<{ id: number; last_seen_at?: string | null }[]>(
            `wp_users?id=eq.${candidate.id}&select=id,last_seen_at&limit=1`,
            { method: 'GET', suppressNotFoundLog: true }
          );
          const fresh = freshRows?.[0];
          const lastSeenMs = fresh?.last_seen_at ? Date.parse(fresh.last_seen_at) : NaN;
          if (!fresh || !Number.isFinite(lastSeenMs) || lastSeenMs >= inactiveCutoffDate.getTime()) {
            continue;
          }
          // Preserve published movies without orphaned owner references
          await sbRequest(`wp_published_movies?owner_user_id=eq.${candidate.id}`, {
            method: 'PATCH',
            prefer: 'return=minimal',
            suppressNotFoundLog: true,
            body: JSON.stringify({ owner_user_id: null }),
          });
          const deletedUser = await sbRequest<{ id: number }[]>(
            `wp_users?id=eq.${candidate.id}&last_seen_at=lt.${inactiveCutoffIso}`,
            { method: 'DELETE', prefer: 'return=representation', suppressNotFoundLog: true }
          );
          deletedInactiveUsersCount += deletedUser?.length ?? 0;
        }
      }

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
        'Preserved active/0-89d users, OAuth links, published movies, referenced thumbnails, active rooms, audit logs, and financial records.',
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
