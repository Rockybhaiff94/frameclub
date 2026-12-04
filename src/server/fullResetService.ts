import fs from 'node:fs/promises';
import path from 'node:path';
import { db } from '../db/index.ts';
import {
  auditLogs,
  chatMessages,
  discordAccounts,
  driveFiles,
  googleAccounts,
  hostTransfers,
  movieComments,
  movieLikes,
  movieReports,
  movies,
  movieViews,
  notifications,
  playbackStates,
  roomInvitations,
  roomParticipants,
  users,
  watchHistory,
  watchlists,
  watchRooms,
} from '../db/schema.ts';
import { fallbackStore, isDbConnectionError, isUsingFallbackStore, markDbFallbackActive } from './fallbackStore.ts';
import { presenceRegistry } from './presenceRegistry.ts';
import { isSupabaseUsersConfigured, sbRequest } from './supabaseUsers.ts';

/**
 * Foreign-key-safe deletion order for Drizzle PostgreSQL tables.
 * Child/leaf tables are deleted before parent tables (`watch_rooms`, `movies`, `users`).
 * Never drops schemas, tables, indexes, constraints, or migrations.
 */
export const DRIZZLE_TABLES_IN_DELETE_ORDER = [
  'audit_logs',
  'watch_history',
  'host_transfers',
  'movie_reports',
  'movie_comments',
  'notifications',
  'chat_messages',
  'playback_states',
  'room_invitations',
  'room_participants',
  'watch_rooms',
  'watchlists',
  'movie_views',
  'movie_likes',
  'movies',
  'drive_files',
  'google_accounts',
  'discord_accounts',
  'users',
] as const;

/**
 * Foreign-key-safe deletion order for Supabase REST `wp_*` tables.
 */
export const SUPABASE_TABLES_IN_DELETE_ORDER = [
  'wp_cleanup_logs',
  'wp_watch_history',
  'wp_watch_rooms',
  'wp_thumbnails',
  'wp_published_movies',
  'wp_google_accounts',
  'wp_discord_accounts',
  'wp_users',
] as const;

export interface ResetDryRunReport {
  generatedAt: string;
  postgresConfigured: boolean;
  supabaseConfigured: boolean;
  counts: {
    postgres: Record<string, number>;
    supabase: Record<string, number>;
    inMemory: {
      users: number;
      movies: number;
      rooms: number;
      googleAccounts: number;
      discordAccounts: number;
    };
  };
  totalPostgresRecords: number;
  totalSupabaseRecords: number;
  totalInMemoryRecords: number;
}

const SENSITIVE_FIELDS = new Set([
  'encrypted_access_token',
  'encrypted_refresh_token',
  'encryptedAccessToken',
  'encryptedRefreshToken',
  'password_hash',
  'passwordHash',
]);

function redactSecretsForBackup(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map((row) => {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) {
      clean[k] = SENSITIVE_FIELDS.has(k) && v ? '[REDACTED_CREDENTIAL]' : v;
    }
    return clean;
  });
}

async function countSupabaseTable(table: string): Promise<number> {
  const rows = await sbRequest<Record<string, unknown>[]>(`${table}?select=*&limit=5000`, {
    method: 'GET',
    suppressNotFoundLog: true,
  });
  return Array.isArray(rows) ? rows.length : 0;
}

export async function runFullResetDryRun(): Promise<ResetDryRunReport> {
  const pgCounts: Record<string, number> = {};
  const sbCounts: Record<string, number> = {};

  const postgresConfigured = !isUsingFallbackStore();
  if (postgresConfigured) {
    try {
      const tableRefs = [
        ['audit_logs', auditLogs],
        ['watch_history', watchHistory],
        ['host_transfers', hostTransfers],
        ['movie_reports', movieReports],
        ['movie_comments', movieComments],
        ['notifications', notifications],
        ['chat_messages', chatMessages],
        ['playback_states', playbackStates],
        ['room_invitations', roomInvitations],
        ['room_participants', roomParticipants],
        ['watch_rooms', watchRooms],
        ['watchlists', watchlists],
        ['movie_views', movieViews],
        ['movie_likes', movieLikes],
        ['movies', movies],
        ['drive_files', driveFiles],
        ['google_accounts', googleAccounts],
        ['discord_accounts', discordAccounts],
        ['users', users],
      ] as const;
      for (const [name, tbl] of tableRefs) {
        const rows = await db.select().from(tbl);
        pgCounts[name] = rows.length;
      }
    } catch (err) {
      if (isDbConnectionError(err)) {
        markDbFallbackActive();
      } else {
        throw err;
      }
    }
  }

  const supabaseConfigured = isSupabaseUsersConfigured();
  if (supabaseConfigured) {
    for (const table of SUPABASE_TABLES_IN_DELETE_ORDER) {
      sbCounts[table] = await countSupabaseTable(table);
    }
  }

  const inMemory = {
    users: fallbackStore.users.size,
    movies: fallbackStore.movies.size,
    rooms: fallbackStore.rooms.size,
    googleAccounts: fallbackStore.googleAccounts.size,
    discordAccounts: fallbackStore.discordAccounts.size,
  };

  return {
    generatedAt: new Date().toISOString(),
    postgresConfigured: !isUsingFallbackStore(),
    supabaseConfigured,
    counts: {
      postgres: pgCounts,
      supabase: sbCounts,
      inMemory,
    },
    totalPostgresRecords: Object.values(pgCounts).reduce((a, b) => a + b, 0),
    totalSupabaseRecords: Object.values(sbCounts).reduce((a, b) => a + b, 0),
    totalInMemoryRecords: Object.values(inMemory).reduce((a, b) => a + b, 0),
  };
}

export async function createAndVerifyBackup(backupFilePath: string): Promise<{
  ok: boolean;
  path: string;
  totalBackedUpRows: number;
}> {
  const resolved = path.resolve(backupFilePath);
  await fs.mkdir(path.dirname(resolved), { recursive: true });

  const supabaseTables: Record<string, Record<string, unknown>[]> = {};
  let totalBackedUpRows = 0;

  if (isSupabaseUsersConfigured()) {
    for (const table of SUPABASE_TABLES_IN_DELETE_ORDER) {
      const rows =
        (await sbRequest<Record<string, unknown>[]>(`${table}?select=*&limit=5000`, {
          method: 'GET',
          suppressNotFoundLog: true,
        })) ?? [];
      supabaseTables[table] = redactSecretsForBackup(rows);
      totalBackedUpRows += rows.length;
    }
  }

  const postgresTables: Record<string, Record<string, unknown>[]> = {};
  if (!isUsingFallbackStore()) {
    const tableRefs = [
      ['users', users],
      ['discord_accounts', discordAccounts],
      ['google_accounts', googleAccounts],
      ['drive_files', driveFiles],
      ['movies', movies],
      ['watch_rooms', watchRooms],
      ['room_participants', roomParticipants],
      ['watch_history', watchHistory],
    ] as const;
    for (const [name, tbl] of tableRefs) {
      const rows = (await db.select().from(tbl)) as unknown as Record<string, unknown>[];
      postgresTables[name] = redactSecretsForBackup(rows);
      totalBackedUpRows += rows.length;
    }
  }

  const payload = {
    createdAt: new Date().toISOString(),
    note: 'FRAME CLUB pre-reset backup (sensitive OAuth tokens and password hashes redacted).',
    supabaseTables,
    postgresTables,
  };

  await fs.writeFile(resolved, JSON.stringify(payload, null, 2), 'utf8');

  // Verify backup is readable and valid JSON before allowing destructive wipe
  const readBack = await fs.readFile(resolved, 'utf8');
  const parsed = JSON.parse(readBack) as { createdAt?: string };
  if (!parsed.createdAt) {
    throw new Error('Backup verification failed: missing createdAt.');
  }

  return { ok: true, path: resolved, totalBackedUpRows };
}

export async function executeFullReset(options: {
  confirmed: boolean;
  backupVerified: boolean;
}): Promise<{
  deletedSupabase: Record<string, number>;
  deletedPostgres: Record<string, number>;
  clearedInMemory: boolean;
}> {
  if (!options.confirmed) {
    throw new Error('Refusing destructive reset without explicit confirmation.');
  }
  if (!options.backupVerified) {
    throw new Error('Refusing destructive reset without verified backup.');
  }

  const deletedSupabase: Record<string, number> = {};
  const deletedPostgres: Record<string, number> = {};

  if (isSupabaseUsersConfigured()) {
    for (const table of SUPABASE_TABLES_IN_DELETE_ORDER) {
      const deleted = await sbRequest<Record<string, unknown>[]>(`${table}?id=gt.0`, {
        method: 'DELETE',
        prefer: 'return=representation',
        suppressNotFoundLog: true,
      });
      deletedSupabase[table] = Array.isArray(deleted) ? deleted.length : 0;
    }
  }

  if (!isUsingFallbackStore()) {
    await db.transaction(async (tx) => {
      const order = [
        ['audit_logs', auditLogs],
        ['watch_history', watchHistory],
        ['host_transfers', hostTransfers],
        ['movie_reports', movieReports],
        ['movie_comments', movieComments],
        ['notifications', notifications],
        ['chat_messages', chatMessages],
        ['playback_states', playbackStates],
        ['room_invitations', roomInvitations],
        ['room_participants', roomParticipants],
        ['watch_rooms', watchRooms],
        ['watchlists', watchlists],
        ['movie_views', movieViews],
        ['movie_likes', movieLikes],
        ['movies', movies],
        ['drive_files', driveFiles],
        ['google_accounts', googleAccounts],
        ['discord_accounts', discordAccounts],
        ['users', users],
      ] as const;
      for (const [name, tbl] of order) {
        const res = await tx.delete(tbl).returning();
        deletedPostgres[name] = res.length;
      }
    });
  }

  fallbackStore.users.clear();
  fallbackStore.usersByUid.clear();
  fallbackStore.discordAccounts.clear();
  fallbackStore.googleAccounts.clear();
  fallbackStore.googleAccountsById.clear();
  fallbackStore.driveFiles.clear();
  fallbackStore.movies.clear();
  fallbackStore.comments.clear();
  fallbackStore.reports.length = 0;
  fallbackStore.likes.clear();
  fallbackStore.watchlists.clear();
  fallbackStore.views.clear();
  fallbackStore.rooms.clear();
  fallbackStore.roomsById.clear();
  fallbackStore.participants.clear();
  fallbackStore.playback.clear();
  fallbackStore.chats.clear();
  fallbackStore.invites.clear();
  fallbackStore.hostTransfers.length = 0;
  fallbackStore.watchHistory.clear();
  fallbackStore.auditLogs.length = 0;
  fallbackStore.notifications.clear();
  fallbackStore.customStreamUrls.clear();
  fallbackStore.thumbnails.clear();
  presenceRegistry.clearAll();

  return {
    deletedSupabase,
    deletedPostgres,
    clearedInMemory: true,
  };
}
