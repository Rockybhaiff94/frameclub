import { isSupabaseUsersConfigured, sbRequest } from './supabaseUsers.ts';

/**
 * Lightweight Supabase state sync for:
 * 1) Temporary published Google Drive movie reference IDs (`wp_published_movies`) — no video files stored
 * 2) Uploaded thumbnails (`wp_thumbnails`)
 * 3) Cross-instance / Web <-> Discord synced active watch rooms (`wp_watch_rooms`)
 */

export interface SbPublishedMovieRow {
  id: number;
  movie_id: number;
  public_id?: string | null;
  slug: string;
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
  status: 'active' | 'ended';
  close_reason: string | null;
  selected_language: string | null;
  playback_json: string;
  participants_json: string;
  messages_json: string;
  updated_at: string;
  ended_at: string | null;
}

export async function sbUpsertPublishedMovie(input: {
  movieId: number;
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
}): Promise<SbPublishedMovieRow | null> {
  if (!isSupabaseUsersConfigured()) return null;
  const rows = await sbRequest<SbPublishedMovieRow[]>(
    'wp_published_movies?on_conflict=publisher_uid,drive_file_id',
    {
      method: 'POST',
      prefer: 'resolution=merge-duplicates,return=representation',
      suppressNotFoundLog: true,
      body: JSON.stringify({
        movie_id: input.movieId,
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
        unlisted_token: input.unlistedToken,
        media_format: input.mediaFormat,
        quality_label: input.qualityLabel,
        audio_tracks_json: JSON.stringify(input.audioTracks),
        expires_at: null,
        revoked_at: null,
        updated_at: new Date().toISOString(),
      }),
    }
  );
  return rows?.[0] ?? null;
}

export async function sbListActivePublishedMovies(): Promise<SbPublishedMovieRow[]> {
  if (!isSupabaseUsersConfigured()) return [];
  const rows = await sbRequest<SbPublishedMovieRow[]>(
    'wp_published_movies?revoked_at=is.null&order=created_at.desc&limit=200',
    { method: 'GET', suppressNotFoundLog: true }
  );
  return (rows ?? []).filter((r) => !r.publication_status || r.publication_status === 'published');
}

export async function sbRevokePublishedMovie(movieId: number, publisherUid: string): Promise<void> {
  if (!isSupabaseUsersConfigured()) return;
  await sbRequest(
    `wp_published_movies?movie_id=eq.${movieId}&publisher_uid=eq.${encodeURIComponent(publisherUid)}`,
    {
      method: 'PATCH',
      prefer: 'return=minimal',
      suppressNotFoundLog: true,
      body: JSON.stringify({
        revoked_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }),
    }
  );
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
  status: 'active' | 'ended';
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
    'wp_watch_rooms?status=eq.active&order=updated_at.desc&limit=50',
    { method: 'GET', suppressNotFoundLog: true }
  );
  return rows ?? [];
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
