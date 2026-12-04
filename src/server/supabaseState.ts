import crypto from 'node:crypto';
import { isSupabaseUsersConfigured, sbRequest, sbRequestDetailed } from './supabaseUsers.ts';

export type PublishLifecycleEvent =
  | 'movie_publish_requested'
  | 'movie_publish_validated'
  | 'movie_publish_database_committed'
  | 'movie_publish_already_exists'
  | 'movie_publish_failed'
  | 'published_movies_fetch_started'
  | 'published_movies_fetch_succeeded'
  | 'published_movies_fetch_failed'
  | 'published_movies_count_updated'
  | 'duplicate_movie_detected'
  | 'duplicate_movie_prevented'
  | 'movie_publication_status_changed';

export function logPublishLifecycle(
  event: PublishLifecycleEvent,
  details: {
    correlationId: string;
    userId?: string | number | null;
    driveFileId?: string | null;
    movieId?: number | string | null;
    queryCount?: number | null;
    publicationStatus?: string | null;
    errorCode?: string | null;
    extra?: Record<string, string | number | boolean | null>;
  }
): void {
  const payload = {
    event,
    correlationId: details.correlationId,
    userId: details.userId ?? null,
    driveFileId: details.driveFileId ?? null,
    movieId: details.movieId ?? null,
    queryCount: details.queryCount ?? null,
    publicationStatus: details.publicationStatus ?? null,
    errorCode: details.errorCode ?? null,
    timestamp: new Date().toISOString(),
    ...(details.extra ?? {}),
  };
  if (event === 'movie_publish_failed' || event === 'published_movies_fetch_failed' || event === 'duplicate_movie_detected') {
    console.warn(JSON.stringify(payload));
  } else {
    console.info(JSON.stringify(payload));
  }
}

export function computeDeterministicMovieId(publisherUid: string, driveFileId: string): number {
  const hex = crypto
    .createHash('sha256')
    .update(`${publisherUid}:${driveFileId}`)
    .digest('hex')
    .slice(0, 8);
  const raw = Number.parseInt(hex, 16);
  // Bounded in [1_000_000, 2_000_999_999] so it fits both PostgreSQL signed 32-bit int and 64-bit bigint safely
  return 1_000_000 + (raw % 2_000_000_000);
}

/**
 * Persistent & temporary Supabase state sync for:
 * 1) Published Google Drive movie reference IDs (`wp_published_movies`) — persistent until owner unpublishes
 * 2) Uploaded thumbnails (`wp_thumbnails`)
 * 3) Cross-instance / Web <-> Discord synced active watch rooms (`wp_watch_rooms`)
 */

export interface SbPublishedMovieRow {
  id: number;
  movie_id: number;
  public_id?: string | null;
  slug: string;
  owner_user_id?: number | null;
  publisher_uid: string;
  publisher_name: string;
  drive_file_id: string;
  google_account_id: number | null;
  drive_connection_ref?: string | null;
  mime_type: string;
  size_bytes: string;
  title: string;
  description: string;
  genre: string;
  release_year: number;
  duration_sec: number;
  poster_url: string;
  visibility: 'public' | 'unlisted' | 'private';
  price?: number;
  currency?: string;
  publication_status?: string;
  is_published?: boolean;
  unlisted_token: string;
  media_format: string;
  quality_label: string;
  audio_tracks_json: string;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SbThumbnailRow {
  id: string;
  owner_uid: string;
  mime_type: string;
  data_base64: string;
  expires_at: string;
  created_at: string;
}

export interface SbWatchRoomMovieSnapshot {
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
  audioTracks: string[];
  driveFileId?: string;
  googleAccountId?: number | null;
  mimeType?: string;
  driveName?: string;
  sizeBytes?: string;
  customStreamUrl?: string;
}

export interface SbWatchRoomRow {
  code: string;
  movie_id: number;
  movie_snapshot_json: string;
  host_uid: string;
  host_name: string;
  name: string;
  visibility: 'public' | 'private';
  access_mode: 'open' | 'approval' | 'invite_only';
  password_hash: string | null;
  allow_member_invites: boolean;
  allow_call_members: boolean;
  allowed_call_member_ids_json: string;
  discord_instance_id: string | null;
  discord_channel_id: string | null;
  status: 'active' | 'empty' | 'ending' | 'ended' | 'deleted';
  close_reason: string | null;
  selected_language: string | null;
  playback_json: string;
  participants_json: string;
  messages_json: string;
  updated_at: string;
  ended_at: string | null;
}

function isRowPublishedActive(row: SbPublishedMovieRow): boolean {
  if (row.revoked_at) return false;
  if (row.is_published === false) return false;
  if (row.publication_status && row.publication_status !== 'published') return false;
  return true;
}

export function deduplicatePublishedRows(rows: SbPublishedMovieRow[]): {
  deduped: SbPublishedMovieRow[];
  duplicates: Array<{ key: string; keptId: number; extraIds: number[] }>;
} {
  const byOwnerFile = new Map<string, SbPublishedMovieRow[]>();
  for (const row of rows) {
    const key = `${row.publisher_uid}::${row.drive_file_id}`;
    const list = byOwnerFile.get(key) ?? [];
    list.push(row);
    byOwnerFile.set(key, list);
  }

  const deduped: SbPublishedMovieRow[] = [];
  const duplicates: Array<{ key: string; keptId: number; extraIds: number[] }> = [];

  for (const [key, group] of byOwnerFile.entries()) {
    group.sort((a, b) => {
      const aActive = isRowPublishedActive(a) ? 1 : 0;
      const bActive = isRowPublishedActive(b) ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      const aTime = Date.parse(a.created_at) || 0;
      const bTime = Date.parse(b.created_at) || 0;
      if (aTime !== bTime) return aTime - bTime;
      return (a.id ?? 0) - (b.id ?? 0);
    });
    const canonical = group[0];
    deduped.push(canonical);
    if (group.length > 1) {
      duplicates.push({
        key,
        keptId: canonical.id,
        extraIds: group.slice(1).map((r) => r.id),
      });
    }
  }

  deduped.sort((a, b) => (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0));
  return { deduped, duplicates };
}

const inFlightPublishOps = new Map<string, Promise<SbPublishMovieOutcome>>();

export type SbPublishMovieOutcome =
  | { ok: true; row: SbPublishedMovieRow; action: 'created' | 'already_exists' | 'republished' }
  | { ok: false; status: number; code?: string; message: string };

async function consolidateSupabaseDuplicateRows(
  rows: SbPublishedMovieRow[],
  correlationId: string
): Promise<SbPublishedMovieRow> {
  const sorted = [...rows].sort((a, b) => {
    const aActive = isRowPublishedActive(a) ? 1 : 0;
    const bActive = isRowPublishedActive(b) ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    const aTime = Date.parse(a.created_at) || 0;
    const bTime = Date.parse(b.created_at) || 0;
    if (aTime !== bTime) return aTime - bTime;
    return (a.id ?? 0) - (b.id ?? 0);
  });
  const canonical = sorted[0];
  const extras = sorted.slice(1);
  if (extras.length === 0) return canonical;

  logPublishLifecycle('duplicate_movie_detected', {
    correlationId,
    userId: canonical.publisher_uid,
    driveFileId: canonical.drive_file_id,
    movieId: canonical.movie_id,
    extra: { duplicateRowCount: extras.length },
  });

  for (const extra of extras) {
    // Migrate watch room & history references before removing redundant row
    if (extra.movie_id && extra.movie_id !== canonical.movie_id) {
      await sbRequest(`wp_watch_rooms?movie_id=eq.${extra.movie_id}`, {
        method: 'PATCH',
        prefer: 'return=minimal',
        suppressNotFoundLog: true,
        body: JSON.stringify({ movie_id: canonical.movie_id }),
      });
      await sbRequest(`wp_watch_history?movie_id=eq.${extra.movie_id}`, {
        method: 'PATCH',
        prefer: 'return=minimal',
        suppressNotFoundLog: true,
        body: JSON.stringify({ movie_id: canonical.movie_id }),
      });
    }
    await sbRequest(`wp_published_movies?id=eq.${extra.id}`, {
      method: 'DELETE',
      prefer: 'return=minimal',
      suppressNotFoundLog: true,
    });
  }

  return canonical;
}

export async function sbPublishMovieIdempotent(input: {
  correlationId: string;
  ownerUserId?: number | null;
  movieId?: number;
  publicId?: string;
  slug: string;
  publisherUid: string;
  publisherName: string;
  driveFileId: string;
  googleAccountId?: number | null;
  driveConnectionRef?: string | null;
  mimeType: string;
  sizeBytes: string;
  title: string;
  description: string;
  genre: string;
  releaseYear: number;
  durationSec: number;
  posterUrl: string;
  visibility: 'public' | 'unlisted' | 'private';
  price?: number;
  currency?: string;
  unlistedToken: string;
  mediaFormat: string;
  qualityLabel: string;
  audioTracks: string[];
}): Promise<SbPublishMovieOutcome> {
  if (!isSupabaseUsersConfigured()) {
    return {
      ok: false,
      status: 503,
      code: 'SUPABASE_NOT_CONFIGURED',
      message: 'Supabase persistence is not configured.',
    };
  }

  const lockKey = `${input.publisherUid}::${input.driveFileId}`;
  const existingLock = inFlightPublishOps.get(lockKey);
  if (existingLock) {
    logPublishLifecycle('duplicate_movie_prevented', {
      correlationId: input.correlationId,
      userId: input.publisherUid,
      driveFileId: input.driveFileId,
      extra: { reason: 'concurrent_request_coalesced' },
    });
    return existingLock;
  }

  const run = (async (): Promise<SbPublishMovieOutcome> => {
    const existingLookup = await sbRequestDetailed<SbPublishedMovieRow[]>(
      `wp_published_movies?publisher_uid=eq.${encodeURIComponent(input.publisherUid)}&drive_file_id=eq.${encodeURIComponent(input.driveFileId)}&order=created_at.asc`,
      { method: 'GET' }
    );

    if (!existingLookup.ok) {
      logPublishLifecycle('movie_publish_failed', {
        correlationId: input.correlationId,
        userId: input.publisherUid,
        driveFileId: input.driveFileId,
        errorCode: existingLookup.code ?? String(existingLookup.status),
      });
      return existingLookup;
    }

    const existingRows = existingLookup.data ?? [];
    if (existingRows.length > 0) {
      const canonical =
        existingRows.length > 1
          ? await consolidateSupabaseDuplicateRows(existingRows, input.correlationId)
          : existingRows[0];

      if (isRowPublishedActive(canonical)) {
        logPublishLifecycle('movie_publish_already_exists', {
          correlationId: input.correlationId,
          userId: input.publisherUid,
          driveFileId: input.driveFileId,
          movieId: canonical.movie_id,
          publicationStatus: canonical.publication_status ?? 'published',
        });
        logPublishLifecycle('duplicate_movie_prevented', {
          correlationId: input.correlationId,
          userId: input.publisherUid,
          driveFileId: input.driveFileId,
          movieId: canonical.movie_id,
        });
        return { ok: true, row: canonical, action: 'already_exists' };
      }

      // Existing record was unpublished/revoked — republish atomically preserving movie_id, public_id, slug, created_at
      const patchRes = await sbRequestDetailed<SbPublishedMovieRow[]>(
        `wp_published_movies?id=eq.${canonical.id}`,
        {
          method: 'PATCH',
          prefer: 'return=representation',
          body: JSON.stringify({
            title: input.title,
            description: input.description,
            genre: input.genre,
            poster_url: input.posterUrl,
            visibility: input.visibility,
            price: input.price ?? canonical.price ?? 0,
            currency: input.currency ?? canonical.currency ?? 'USD',
            google_account_id: input.googleAccountId ?? canonical.google_account_id ?? null,
            drive_connection_ref: input.driveConnectionRef ?? canonical.drive_connection_ref ?? null,
            audio_tracks_json: JSON.stringify(input.audioTracks),
            publication_status: 'published',
            is_published: true,
            revoked_at: null,
            expires_at: null,
            updated_at: new Date().toISOString(),
          }),
        }
      );

      if (!patchRes.ok || !patchRes.data?.[0]) {
        const errCode = patchRes.ok ? 'EMPTY_REPUBLISH_RESULT' : patchRes.code ?? String(patchRes.status);
        logPublishLifecycle('movie_publish_failed', {
          correlationId: input.correlationId,
          userId: input.publisherUid,
          driveFileId: input.driveFileId,
          movieId: canonical.movie_id,
          errorCode: errCode,
        });
        return patchRes.ok
          ? { ok: false, status: 500, code: 'EMPTY_REPUBLISH_RESULT', message: 'Republish did not return updated record.' }
          : patchRes;
      }

      const republished = patchRes.data[0];
      logPublishLifecycle('movie_publication_status_changed', {
        correlationId: input.correlationId,
        userId: input.publisherUid,
        driveFileId: input.driveFileId,
        movieId: republished.movie_id,
        publicationStatus: 'published',
      });
      logPublishLifecycle('movie_publish_database_committed', {
        correlationId: input.correlationId,
        userId: input.publisherUid,
        driveFileId: input.driveFileId,
        movieId: republished.movie_id,
        publicationStatus: 'published',
      });
      return { ok: true, row: republished, action: 'republished' };
    }

    // Create canonical record with deterministic non-colliding movie_id
    const canonicalMovieId =
      input.movieId ?? computeDeterministicMovieId(input.publisherUid, input.driveFileId);
    const nowIso = new Date().toISOString();
    const baseBody: Record<string, unknown> = {
      movie_id: canonicalMovieId,
      public_id: input.publicId ?? input.slug,
      slug: input.slug,
      publisher_uid: input.publisherUid,
      publisher_name: input.publisherName,
      drive_file_id: input.driveFileId,
      google_account_id: input.googleAccountId ?? null,
      drive_connection_ref: input.driveConnectionRef ?? null,
      mime_type: input.mimeType,
      size_bytes: input.sizeBytes,
      title: input.title,
      description: input.description,
      genre: input.genre,
      release_year: input.releaseYear,
      duration_sec: input.durationSec,
      poster_url: input.posterUrl,
      visibility: input.visibility,
      price: input.price ?? 0,
      currency: input.currency ?? 'USD',
      publication_status: 'published',
      is_published: true,
      unlisted_token: input.unlistedToken,
      media_format: input.mediaFormat,
      quality_label: input.qualityLabel,
      audio_tracks_json: JSON.stringify(input.audioTracks),
      expires_at: null,
      revoked_at: null,
      updated_at: nowIso,
    };
    if (input.ownerUserId !== undefined && input.ownerUserId !== null) {
      baseBody.owner_user_id = input.ownerUserId;
    }

    let insertRes = await sbRequestDetailed<SbPublishedMovieRow[]>(
      'wp_published_movies?on_conflict=publisher_uid,drive_file_id',
      {
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=representation',
        body: JSON.stringify(baseBody),
      }
    );

    // Handle pre-migration schema gracefully (missing unique constraint for on_conflict or optional columns)
    if (!insertRes.ok && (insertRes.code === '42P10' || insertRes.code === 'PGRST204' || insertRes.status === 400)) {
      const legacyBody = { ...baseBody };
      if (insertRes.message.includes('is_published')) delete legacyBody.is_published;
      if (insertRes.message.includes('owner_user_id')) delete legacyBody.owner_user_id;
      insertRes = await sbRequestDetailed<SbPublishedMovieRow[]>('wp_published_movies', {
        method: 'POST',
        prefer: 'return=representation',
        body: JSON.stringify(legacyBody),
      });
    }

    if (!insertRes.ok || !insertRes.data?.[0]) {
      // If a concurrent writer inserted between our SELECT and INSERT, re-read canonical row
      const raceRetry = await sbRequestDetailed<SbPublishedMovieRow[]>(
        `wp_published_movies?publisher_uid=eq.${encodeURIComponent(input.publisherUid)}&drive_file_id=eq.${encodeURIComponent(input.driveFileId)}&order=created_at.asc`,
        { method: 'GET' }
      );
      if (raceRetry.ok && raceRetry.data?.[0]) {
        logPublishLifecycle('duplicate_movie_prevented', {
          correlationId: input.correlationId,
          userId: input.publisherUid,
          driveFileId: input.driveFileId,
          movieId: raceRetry.data[0].movie_id,
          extra: { reason: 'post_insert_conflict_resolved' },
        });
        return { ok: true, row: raceRetry.data[0], action: 'already_exists' };
      }
      logPublishLifecycle('movie_publish_failed', {
        correlationId: input.correlationId,
        userId: input.publisherUid,
        driveFileId: input.driveFileId,
        movieId: canonicalMovieId,
        errorCode: insertRes.ok ? 'EMPTY_INSERT_RESULT' : insertRes.code ?? String(insertRes.status),
      });
      return insertRes.ok
        ? { ok: false, status: 500, code: 'EMPTY_INSERT_RESULT', message: 'Database did not return persisted movie record.' }
        : insertRes;
    }

    const committed = insertRes.data[0];
    logPublishLifecycle('movie_publish_database_committed', {
      correlationId: input.correlationId,
      userId: input.publisherUid,
      driveFileId: input.driveFileId,
      movieId: committed.movie_id,
      publicationStatus: committed.publication_status ?? 'published',
    });
    return { ok: true, row: committed, action: 'created' };
  })();

  inFlightPublishOps.set(lockKey, run);
  try {
    return await run;
  } finally {
    inFlightPublishOps.delete(lockKey);
  }
}

export async function sbUpsertPublishedMovie(input: {
  movieId: number;
  publicId?: string;
  slug: string;
  ownerUserId?: number | null;
  publisherUid: string;
  publisherName: string;
  driveFileId: string;
  googleAccountId?: number | null;
  driveConnectionRef?: string | null;
  mimeType: string;
  sizeBytes: string;
  title: string;
  description: string;
  genre: string;
  releaseYear: number;
  durationSec: number;
  posterUrl: string;
  visibility: 'public' | 'unlisted' | 'private';
  price?: number;
  currency?: string;
  unlistedToken: string;
  mediaFormat: string;
  qualityLabel: string;
  audioTracks: string[];
}): Promise<SbPublishedMovieRow | null> {
  const res = await sbPublishMovieIdempotent({
    ...input,
    correlationId: crypto.randomUUID(),
  });
  return res.ok ? res.row : null;
}

export type SbMovieListResult =
  | { ok: true; rows: SbPublishedMovieRow[] }
  | { ok: false; status: number; code?: string; message: string };

export async function sbListPublishedMoviesForOwnerResult(
  publisherUid: string,
  correlationId?: string
): Promise<SbMovieListResult> {
  if (!isSupabaseUsersConfigured()) {
    return { ok: true, rows: [] };
  }
  const cid = correlationId || crypto.randomUUID();
  const res = await sbRequestDetailed<SbPublishedMovieRow[]>(
    `wp_published_movies?publisher_uid=eq.${encodeURIComponent(publisherUid)}&revoked_at=is.null&order=created_at.desc&limit=500`,
    { method: 'GET' }
  );
  if (!res.ok) {
    logPublishLifecycle('published_movies_fetch_failed', {
      correlationId: cid,
      userId: publisherUid,
      errorCode: res.code ?? String(res.status),
    });
    return res;
  }
  const active = (res.data ?? []).filter(isRowPublishedActive);
  const { deduped, duplicates } = deduplicatePublishedRows(active);
  if (duplicates.length > 0) {
    logPublishLifecycle('duplicate_movie_detected', {
      correlationId: cid,
      userId: publisherUid,
      queryCount: deduped.length,
      extra: { duplicateGroups: duplicates.length },
    });
  }
  return { ok: true, rows: deduped };
}

export async function sbListActivePublishedMoviesResult(
  correlationId?: string
): Promise<SbMovieListResult> {
  if (!isSupabaseUsersConfigured()) {
    return { ok: true, rows: [] };
  }
  const cid = correlationId || crypto.randomUUID();
  const res = await sbRequestDetailed<SbPublishedMovieRow[]>(
    'wp_published_movies?revoked_at=is.null&order=created_at.desc&limit=500',
    { method: 'GET' }
  );
  if (!res.ok) {
    logPublishLifecycle('published_movies_fetch_failed', {
      correlationId: cid,
      errorCode: res.code ?? String(res.status),
    });
    return res;
  }
  const active = (res.data ?? []).filter(isRowPublishedActive);
  const { deduped } = deduplicatePublishedRows(active);
  return { ok: true, rows: deduped };
}

export async function sbListActivePublishedMovies(): Promise<SbPublishedMovieRow[]> {
  const res = await sbListActivePublishedMoviesResult();
  return res.ok ? res.rows : [];
}

export async function sbRevokePublishedMovie(
  movieId: number,
  publisherUid: string,
  correlationId?: string
): Promise<boolean> {
  if (!isSupabaseUsersConfigured()) return true;
  const cid = correlationId || crypto.randomUUID();
  const nowIso = new Date().toISOString();
  let res = await sbRequestDetailed(
    `wp_published_movies?movie_id=eq.${movieId}&publisher_uid=eq.${encodeURIComponent(publisherUid)}`,
    {
      method: 'PATCH',
      prefer: 'return=minimal',
      body: JSON.stringify({
        revoked_at: nowIso,
        publication_status: 'unpublished',
        is_published: false,
        updated_at: nowIso,
      }),
    }
  );
  if (!res.ok && res.message.includes('is_published')) {
    res = await sbRequestDetailed(
      `wp_published_movies?movie_id=eq.${movieId}&publisher_uid=eq.${encodeURIComponent(publisherUid)}`,
      {
        method: 'PATCH',
        prefer: 'return=minimal',
        body: JSON.stringify({
          revoked_at: nowIso,
          publication_status: 'unpublished',
          updated_at: nowIso,
        }),
      }
    );
  }
  if (res.ok) {
    logPublishLifecycle('movie_publication_status_changed', {
      correlationId: cid,
      userId: publisherUid,
      movieId,
      publicationStatus: 'unpublished',
    });
  }
  return res.ok;
}

export async function sbSaveThumbnail(input: {
  id: string;
  ownerUid: string;
  mimeType: string;
  dataBase64: string;
  temporary?: boolean;
}): Promise<boolean> {
  if (!isSupabaseUsersConfigured()) return false;
  const rows = await sbRequest<SbThumbnailRow[]>('wp_thumbnails?on_conflict=id', {
    method: 'POST',
    prefer: 'resolution=merge-duplicates,return=representation',
    suppressNotFoundLog: true,
    body: JSON.stringify({
      id: input.id,
      owner_uid: input.ownerUid,
      mime_type: input.mimeType,
      data_base64: input.dataBase64,
      expires_at: input.temporary
        ? new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString()
        : null,
    }),
  });
  return Boolean(rows?.[0]);
}

export async function sbGetThumbnail(id: string): Promise<SbThumbnailRow | null> {
  if (!isSupabaseUsersConfigured()) return null;
  const rows = await sbRequest<SbThumbnailRow[]>(
    `wp_thumbnails?id=eq.${encodeURIComponent(id)}&limit=1`,
    { method: 'GET', suppressNotFoundLog: true }
  );
  return rows?.[0] ?? null;
}

export async function sbUpsertWatchRoom(input: {
  code: string;
  movieId: number;
  movieSnapshot: SbWatchRoomMovieSnapshot;
  hostUid: string;
  hostName: string;
  name: string;
  visibility: 'public' | 'private';
  accessMode: 'open' | 'approval' | 'invite_only';
  passwordHash: string | null;
  allowMemberInvites: boolean;
  allowCallMembers: boolean;
  allowedCallMemberIds: string[];
  discordInstanceId: string | null;
  discordChannelId: string | null;
  status: 'active' | 'empty' | 'ending' | 'ended' | 'deleted';
  closeReason: string | null;
  selectedLanguage: string | null;
  playback: {
    isPlaying: boolean;
    positionSec: number;
    playbackRate: number;
    anchorTimestampMs: number;
  };
  participants: Array<{
    uid: string;
    displayName: string;
    avatarUrl: string | null;
    role: 'host' | 'participant';
    status: 'joined' | 'pending' | 'kicked' | 'left';
    joinedAt: string;
  }>;
  messages: Array<{
    id: number;
    authorUid: string;
    authorName: string;
    authorAvatar: string | null;
    content: string;
    messageType: 'text' | 'reaction' | 'system';
    deletedAt: string | null;
    createdAt: string;
  }>;
  endedAt: string | null;
}): Promise<boolean> {
  if (!isSupabaseUsersConfigured()) return false;
  const rows = await sbRequest<SbWatchRoomRow[]>('wp_watch_rooms?on_conflict=code', {
    method: 'POST',
    prefer: 'resolution=merge-duplicates,return=representation',
    suppressNotFoundLog: true,
    body: JSON.stringify({
      code: input.code,
      movie_id: input.movieId,
      movie_snapshot_json: JSON.stringify(input.movieSnapshot),
      host_uid: input.hostUid,
      host_name: input.hostName,
      name: input.name,
      visibility: input.visibility,
      access_mode: input.accessMode,
      password_hash: input.passwordHash,
      allow_member_invites: input.allowMemberInvites,
      allow_call_members: input.allowCallMembers,
      allowed_call_member_ids_json: JSON.stringify(input.allowedCallMemberIds),
      discord_instance_id: input.discordInstanceId,
      discord_channel_id: input.discordChannelId,
      status: input.status,
      close_reason: input.closeReason,
      selected_language: input.selectedLanguage,
      playback_json: JSON.stringify(input.playback),
      participants_json: JSON.stringify(input.participants),
      messages_json: JSON.stringify(input.messages.slice(-80)),
      updated_at: new Date().toISOString(),
      ended_at: input.endedAt,
    }),
  });
  return Boolean(rows?.[0]);
}

export async function sbGetWatchRoom(code: string): Promise<SbWatchRoomRow | null> {
  if (!isSupabaseUsersConfigured()) return null;
  const rows = await sbRequest<SbWatchRoomRow[]>(
    `wp_watch_rooms?code=eq.${encodeURIComponent(code.toUpperCase())}&limit=1`,
    { method: 'GET', suppressNotFoundLog: true }
  );
  return rows?.[0] ?? null;
}

export async function sbListActiveWatchRooms(): Promise<SbWatchRoomRow[]> {
  if (!isSupabaseUsersConfigured()) return [];
  const rows = await sbRequest<SbWatchRoomRow[]>(
    'wp_watch_rooms?status=in.(active,empty)&order=updated_at.desc&limit=50',
    { method: 'GET', suppressNotFoundLog: true }
  );
  return rows ?? [];
}

export async function sbEndWatchRoomsForMovie(
  movieId: number,
  reason: string
): Promise<boolean> {
  if (!isSupabaseUsersConfigured()) return true;
  const nowIso = new Date().toISOString();
  const res = await sbRequestDetailed(
    `wp_watch_rooms?movie_id=eq.${movieId}&status=in.(active,empty)`,
    {
      method: 'PATCH',
      prefer: 'return=minimal',
      suppressNotFoundLog: true,
      body: JSON.stringify({
        status: 'ended',
        close_reason: reason,
        ended_at: nowIso,
        updated_at: nowIso,
      }),
    }
  );
  return res.ok;
}

export async function sbUpdateWatchRoomState(
  code: string,
  patch: {
    status: 'active' | 'empty' | 'ending' | 'ended' | 'deleted';
    emptySince?: string | null;
    closeReason?: string | null;
    endedAt?: string | null;
  }
): Promise<boolean> {
  if (!isSupabaseUsersConfigured()) return true;
  const nowIso = new Date().toISOString();
  const body: Record<string, unknown> = {
    status: patch.status,
    updated_at: nowIso,
  };
  if (patch.emptySince !== undefined) body.empty_since = patch.emptySince;
  if (patch.closeReason !== undefined) body.close_reason = patch.closeReason;
  if (patch.endedAt !== undefined) body.ended_at = patch.endedAt;

  let res = await sbRequestDetailed(
    `wp_watch_rooms?code=eq.${encodeURIComponent(code.toUpperCase())}`,
    {
      method: 'PATCH',
      prefer: 'return=minimal',
      suppressNotFoundLog: true,
      body: JSON.stringify(body),
    }
  );
  if (!res.ok && res.message.includes('empty_since')) {
    delete body.empty_since;
    res = await sbRequestDetailed(
      `wp_watch_rooms?code=eq.${encodeURIComponent(code.toUpperCase())}`,
      {
        method: 'PATCH',
        prefer: 'return=minimal',
        suppressNotFoundLog: true,
        body: JSON.stringify(body),
      }
    );
  }
  return res.ok;
}

export async function sbDeletePublishedMovie(
  movieId: number,
  publisherUid: string
): Promise<boolean> {
  if (!isSupabaseUsersConfigured()) return true;
  const res = await sbRequestDetailed(
    `wp_published_movies?movie_id=eq.${movieId}&publisher_uid=eq.${encodeURIComponent(publisherUid)}`,
    {
      method: 'DELETE',
      prefer: 'return=minimal',
      suppressNotFoundLog: true,
    }
  );
  return res.ok;
}

export interface SbWatchHistoryRow {
  id: number;
  user_uid: string;
  movie_id: number;
  movie_title: string;
  movie_poster_url: string;
  movie_genre: string;
  session_code: string;
  host_name: string;
  last_playback_position: number;
  duration_sec: number;
  completed: boolean;
  watch_status: string;
  watched_at: string;
  updated_at: string;
}

export async function sbUpsertWatchHistory(input: {
  userUid: string;
  movieId: number;
  movieTitle: string;
  moviePosterUrl: string;
  movieGenre: string;
  sessionCode: string;
  hostName: string;
  lastPlaybackPosition: number;
  durationSec: number;
  completed: boolean;
  watchStatus: 'watching' | 'completed' | 'left';
}): Promise<void> {
  if (!isSupabaseUsersConfigured()) return;
  await sbRequest('wp_watch_history?on_conflict=user_uid,session_code', {
    method: 'POST',
    prefer: 'resolution=merge-duplicates,return=minimal',
    suppressNotFoundLog: true,
    body: JSON.stringify({
      user_uid: input.userUid,
      movie_id: input.movieId,
      movie_title: input.movieTitle,
      movie_poster_url: input.moviePosterUrl,
      movie_genre: input.movieGenre,
      session_code: input.sessionCode,
      host_name: input.hostName,
      last_playback_position: input.lastPlaybackPosition,
      duration_sec: input.durationSec,
      completed: input.completed,
      watch_status: input.watchStatus,
      watched_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }),
  });
}

export async function sbListWatchHistory(userUid: string): Promise<SbWatchHistoryRow[]> {
  if (!isSupabaseUsersConfigured()) return [];
  const rows = await sbRequest<SbWatchHistoryRow[]>(
    `wp_watch_history?user_uid=eq.${encodeURIComponent(userUid)}&order=watched_at.desc&limit=50`,
    { method: 'GET', suppressNotFoundLog: true }
  );
  return rows ?? [];
}

export async function sbDeleteWatchHistoryItem(id: number, userUid: string): Promise<boolean> {
  if (!isSupabaseUsersConfigured()) return false;
  const rows = await sbRequest<SbWatchHistoryRow[]>(
    `wp_watch_history?id=eq.${id}&user_uid=eq.${encodeURIComponent(userUid)}`,
    {
      method: 'DELETE',
      prefer: 'return=representation',
      suppressNotFoundLog: true,
    }
  );
  return Array.isArray(rows) && rows.length > 0;
}
