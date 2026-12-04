import type {
  ChatMessageItem,
  DiscordCustomEmoji,
  DriveVideoItem,
  GoogleDriveAccountSummary,
  MovieCommentItem,
  MovieDetailsResponse,
  MovieItem,
  MovieMediaInfo,
  PlaybackSnapshot,
  RoomParticipantInfo,
  UserProfile,
  WatchHistoryEntry,
  WatchRoomDetail,
  WatchRoomSummary,
} from '../types';
import { resolveProxiedPath } from './discord';

// Keep auth & Google Drive OAuth tokens strictly in JS memory (never localStorage)
let authToken: string | null = null;
let driveAccessToken: string | null = null;

export function setAuthToken(token: string | null) {
  authToken = token;
}

export function getAuthToken(): string | null {
  return authToken;
}

export function setDriveAccessToken(token: string | null) {
  driveAccessToken = token;
}

export function getDriveAccessToken(): string | null {
  return driveAccessToken;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  data?: Record<string, unknown>;

  constructor(message: string, status: number, data?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = typeof data?.code === 'string' ? data.code : undefined;
    this.data = data;
  }
}

async function apiFetch<T>(
  path: string,
  options: RequestInit & { includeDriveToken?: boolean } = {}
): Promise<T> {
  const headers = new Headers(options.headers);
  if (!headers.has('Content-Type') && options.body && typeof options.body === 'string') {
    headers.set('Content-Type', 'application/json');
  }
  if (authToken) {
    headers.set('Authorization', `Bearer ${authToken}`);
  }
  if (options.includeDriveToken && driveAccessToken) {
    headers.set('x-drive-access-token', driveAccessToken);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  let resp: Response;
  try {
    resp = await fetch(resolveProxiedPath(path), {
      cache: 'no-store',
      ...options,
      headers,
      signal: options.signal ?? controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new ApiError('Server request timed out. Please retry.', 504);
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }

  const text = await resp.text();
  let json: Record<string, unknown> = {};
  if (text) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { error: text };
    }
  }

  if (!resp.ok) {
    throw new ApiError(
      typeof json.error === 'string' ? json.error : `Request failed (${resp.status})`,
      resp.status,
      json
    );
  }

  return json as T;
}

export const api = {
  createGuestSession(displayName?: string) {
    return apiFetch<{ token: string; user: UserProfile }>('/api/auth/session', {
      method: 'POST',
      body: JSON.stringify({ displayName }),
    });
  },

  syncFirebaseAccount(payload: {
    driveAccessToken?: string | null;
    email?: string | null;
    label?: string;
  }) {
    return apiFetch<{ user: UserProfile }>('/api/auth/firebase', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getMe() {
    return apiFetch<{ user: UserProfile }>('/api/auth/me');
  },

  updateProfile(displayName: string, customMusicPreference?: string | null) {
    return apiFetch<{ user: UserProfile }>('/api/auth/profile', {
      method: 'PATCH',
      body: JSON.stringify({ displayName, customMusicPreference }),
    });
  },

  getDiscordAuthUrl() {
    return apiFetch<{ url: string; redirectUri: string }>('/api/discord/auth-url');
  },

  resumeDiscordSession() {
    return apiFetch<{ token: string | null; user: UserProfile | null }>(
      '/api/auth/resume-discord'
    );
  },

  getSupabaseConfig() {
    return apiFetch<{ configured: boolean; url: string | null; publishableKey: string | null }>(
      '/api/supabase/config'
    );
  },

  getProtectedAccount() {
    return apiFetch<{
      protected: boolean;
      provider: string;
      supabaseUsersConfigured: boolean;
      user: UserProfile;
    }>('/api/protected/account');
  },

  getGoogleLoginUrl() {
    return apiFetch<{ url: string }>('/api/auth/google/url');
  },

  logout() {
    return apiFetch<{ ok: boolean }>('/api/auth/logout', { method: 'POST' });
  },

  getDriveStatus(forceRefresh = false) {
    const qs = forceRefresh ? '?refresh=1' : '';
    return apiFetch<{
      driveConnected: boolean;
      driveStatus: 'connected' | 'expired' | 'disconnected';
      driveEmail: string | null;
      driveAccounts: GoogleDriveAccountSummary[];
      discordConnected: boolean;
      discordUsername: string | null;
      verifiedAt: string;
    }>(`/api/drive/status${qs}`);
  },

  getGoogleAuthUrl(source: 'popup' | 'setup' = 'setup') {
    return apiFetch<{ url: string; setupUrl: string; googleOAuthConfigured: boolean }>(
      `/api/google/auth-url?source=${encodeURIComponent(source)}`
    );
  },

  getBotAuthorizeUrl() {
    return apiFetch<{ url: string }>('/api/discord/bot/auth-url');
  },

  requestDriveSetupDm() {
    return apiFetch<{
      sent: boolean;
      dmAuthorized: boolean;
      setupUrl: string;
      authorizeBotUrl: string | null;
      error?: string;
    }>('/api/discord/bot/request-drive-dm', {
      method: 'POST',
    });
  },

  listMovies() {
    return apiFetch<{ movies: MovieItem[] }>('/api/movies');
  },

  listPublishedMovies() {
    return apiFetch<{ movies: MovieItem[]; totalCount: number; correlationId?: string }>(
      '/api/movies/published'
    );
  },

  getMovieDetails(movieId: number, unlistedToken?: string) {
    const qs = unlistedToken ? `?unlistedToken=${encodeURIComponent(unlistedToken)}` : '';
    return apiFetch<MovieDetailsResponse>(`/api/movies/${movieId}/details${qs}`);
  },

  updateMovie(
    movieId: number,
    patch: {
      title?: string;
      description?: string;
      genre?: string;
      visibility?: 'public' | 'unlisted' | 'private';
    }
  ) {
    return apiFetch<{ movie: MovieItem }>(`/api/movies/${movieId}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  unpublishMovie(movieId: number) {
    return apiFetch<{
      ok: boolean;
      publicationStatus: string;
      terminatedSessions: number;
      deletedPublicationId?: string | null;
    }>(`/api/movies/${movieId}/unpublish`, { method: 'POST' });
  },

  validateMovieSource(movieId: number) {
    return apiFetch<{ ok: boolean; status: string; code?: string; error?: string }>(
      `/api/movies/${movieId}/validate-source`,
      { method: 'POST' }
    );
  },

  refreshStreamTicket(movieId: number, roomCode?: string, movieToken?: string) {
    return apiFetch<{ streamUrl: string; expiresAt?: number }>(
      `/api/movies/${movieId}/stream-ticket`,
      {
        method: 'POST',
        body: JSON.stringify({ roomCode, movieToken }),
      }
    );
  },

  deleteMovie(movieId: number) {
    return apiFetch<{ ok: boolean; deleted?: boolean; driveFilePreserved: boolean }>(
      `/api/movies/${movieId}`,
      {
        method: 'DELETE',
      }
    );
  },

  addMovieComment(movieId: number, content: string) {
    return apiFetch<{ comment: MovieCommentItem }>(`/api/movies/${movieId}/comments`, {
      method: 'POST',
      body: JSON.stringify({ content }),
    });
  },

  editMovieComment(movieId: number, commentId: number, content: string) {
    return apiFetch<{ comment: MovieCommentItem }>(
      `/api/movies/${movieId}/comments/${commentId}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ content }),
      }
    );
  },

  deleteMovieComment(movieId: number, commentId: number) {
    return apiFetch<{ ok: boolean }>(`/api/movies/${movieId}/comments/${commentId}`, {
      method: 'DELETE',
    });
  },

  reportMovie(movieId: number, payload: { reason: string; details?: string; commentId?: number }) {
    return apiFetch<{ ok: boolean }>(`/api/movies/${movieId}/report`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  toggleLike(movieId: number) {
    return apiFetch<{ movieId: number; isLiked: boolean; likesCount: number }>(
      `/api/movies/${movieId}/like`,
      { method: 'POST' }
    );
  },

  toggleWatchlist(movieId: number) {
    return apiFetch<{ movieId: number; inWatchlist: boolean }>(
      `/api/movies/${movieId}/watchlist`,
      { method: 'POST' }
    );
  },

  recordView(movieId: number, positionSec: number) {
    return apiFetch<{ movieId: number; viewsCount: number; lastPositionSec: number }>(
      `/api/movies/${movieId}/view`,
      {
        method: 'POST',
        body: JSON.stringify({ positionSec }),
      }
    );
  },

  listDriveAccounts() {
    return apiFetch<{ accounts: GoogleDriveAccountSummary[] }>('/api/drive/accounts');
  },

  connectDriveAccount(payload: {
    email: string;
    driveAccessToken: string;
    label?: string;
    googleSub?: string;
  }) {
    return apiFetch<{ user: UserProfile; accounts: GoogleDriveAccountSummary[] }>(
      '/api/drive/accounts',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },

  disconnectDriveAccount(accountId: number) {
    return apiFetch<{ user: UserProfile; accounts: GoogleDriveAccountSummary[] }>(
      `/api/drive/accounts/${accountId}`,
      { method: 'DELETE' }
    );
  },

  listDriveFiles(query = '', pageToken = '', accountId?: number) {
    const params = new URLSearchParams();
    if (query.trim()) params.set('q', query.trim());
    if (pageToken.trim()) params.set('pageToken', pageToken.trim());
    if (accountId) params.set('accountId', String(accountId));
    const qs = params.toString() ? `?${params.toString()}` : '';
    return apiFetch<{ files: DriveVideoItem[]; nextPageToken?: string | null }>(`/api/drive/files${qs}`, {
      includeDriveToken: true,
    });
  },

  publishDriveMovie(payload: {
    driveFileId: string;
    title: string;
    description: string;
    genre: string;
    visibility: 'public' | 'unlisted' | 'private';
    posterUrl?: string;
    audioTracks?: string[];
    accountId?: number;
    sharingConsentConfirmed: boolean;
  }) {
    return apiFetch<{
      movie: MovieItem;
      alreadyPublished?: boolean;
      correlationId?: string;
    }>('/api/drive/publish', {
      method: 'POST',
      body: JSON.stringify(payload),
      includeDriveToken: true,
    });
  },

  uploadThumbnail(mimeType: string, dataBase64: string) {
    return apiFetch<{ thumbnailUrl: string }>('/api/media/thumbnail', {
      method: 'POST',
      body: JSON.stringify({ mimeType, dataBase64 }),
    });
  },

  publishVideoUrl(payload: {
    videoUrl: string;
    title: string;
    description?: string;
    genre?: string;
    visibility?: 'public' | 'unlisted' | 'private';
    posterUrl?: string;
    sharingConsentConfirmed: boolean;
  }) {
    return apiFetch<{ movie: MovieItem }>('/api/movies/url', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  disconnectDrive() {
    return apiFetch<{ user: UserProfile }>('/api/drive/disconnect', { method: 'POST' });
  },

  listLiveRooms() {
    return apiFetch<{ rooms: WatchRoomSummary[] }>('/api/rooms/live');
  },

  createRoom(payload: {
    movieId: number;
    movieToken?: string;
    name?: string;
    customCode?: string;
    visibility: 'public' | 'private';
    accessMode: 'open' | 'approval' | 'invite_only';
    password?: string;
    allowMemberInvites?: boolean;
    allowCallMembers?: boolean;
    allowedCallMemberIds?: string[];
    discordInstanceId?: string | null;
    discordChannelId?: string | null;
  }) {
    return apiFetch<{ room: WatchRoomDetail }>('/api/rooms', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  joinRoom(
    code: string,
    payload?: {
      inviteToken?: string;
      password?: string;
      discordInstanceId?: string | null;
      discordUserId?: string | null;
    }
  ) {
    return apiFetch<
      | { status: 'joined'; room: WatchRoomDetail }
      | { status: 'pending'; message: string; roomCode: string }
    >(`/api/rooms/${encodeURIComponent(code)}/join`, {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    });
  },

  getRoom(code: string) {
    return apiFetch<{ room: WatchRoomDetail }>(`/api/rooms/${encodeURIComponent(code)}`);
  },

  createRoomInvite(code: string) {
    return apiFetch<{ inviteToken: string; roomCode: string }>(
      `/api/rooms/${encodeURIComponent(code)}/invite`,
      { method: 'POST' }
    );
  },

  updateRoomSettings(
    code: string,
    payload: {
      visibility?: 'public' | 'private';
      accessMode?: 'open' | 'approval' | 'invite_only';
      allowMemberInvites?: boolean;
      password?: string;
    }
  ) {
    return apiFetch<{ room: WatchRoomDetail }>(
      `/api/rooms/${encodeURIComponent(code)}/settings`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    );
  },

  kickParticipant(code: string, targetUserId: number) {
    return apiFetch<{ ok: boolean }>(
      `/api/rooms/${encodeURIComponent(code)}/participants/${targetUserId}/kick`,
      { method: 'POST' }
    );
  },

  approveParticipant(code: string, targetUserId: number) {
    return apiFetch<{ ok: boolean }>(
      `/api/rooms/${encodeURIComponent(code)}/participants/${targetUserId}/approve`,
      { method: 'POST' }
    );
  },

  transferHost(code: string, targetUserId: number) {
    return apiFetch<{ ok: boolean; hostUserId: number }>(
      `/api/rooms/${encodeURIComponent(code)}/transfer-host`,
      {
        method: 'POST',
        body: JSON.stringify({ targetUserId }),
      }
    );
  },

  leaveRoom(code: string, mode: 'deterministic' | 'random' = 'deterministic') {
    return apiFetch<{
      ok: boolean;
      sessionPreserved: boolean;
      singleHostEnded?: boolean;
      transferredHostUserId: number | null;
      transferredHostName: string | null;
    }>(`/api/rooms/${encodeURIComponent(code)}/leave`, {
      method: 'POST',
      body: JSON.stringify({ mode }),
    });
  },

  closeRoom(code: string) {
    return apiFetch<{ ok: boolean; moviePreserved: boolean }>(
      `/api/rooms/${encodeURIComponent(code)}/close`,
      { method: 'POST' }
    );
  },

  endRoom(code: string) {
    return apiFetch<{ ok: boolean; moviePreserved?: boolean }>(
      `/api/rooms/${encodeURIComponent(code)}/close`,
      { method: 'POST' }
    );
  },

  heartbeatRoom(code: string, sessionId: string) {
    return apiFetch<{ ok: boolean; sessionId: string; platform: string; viewerCount: number }>(
      `/api/rooms/${encodeURIComponent(code)}/heartbeat`,
      {
        method: 'POST',
        body: JSON.stringify({ sessionId }),
      }
    );
  },

  disconnectPresence(code: string, sessionId: string) {
    const token = getAuthToken();
    const url = resolveProxiedPath(`/api/rooms/${encodeURIComponent(code)}/presence/disconnect`);
    const payload = JSON.stringify({ sessionId, token });
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        const blob = new Blob([payload], { type: 'application/json' });
        if (navigator.sendBeacon(url, blob)) return;
      }
    } catch {
      // Fallback to fetch keepalive
    }
    if (typeof fetch === 'function') {
      void fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: payload,
        keepalive: true,
      }).catch(() => {});
    }
  },

  listWatchHistory() {
    return apiFetch<{ history: WatchHistoryEntry[] }>('/api/history');
  },

  deleteWatchHistory(historyId: number) {
    return apiFetch<{ ok: boolean }>(`/api/history/${historyId}`, {
      method: 'DELETE',
    });
  },

  syncRoom(code: string) {
    return apiFetch<{
      roomCode: string;
      status: 'active' | 'ended';
      hostUserId: number;
      visibility: 'public' | 'private';
      accessMode: 'open' | 'approval' | 'invite_only';
      allowMemberInvites: boolean;
      selectedLanguage?: string | null;
      playback: PlaybackSnapshot;
      participants: RoomParticipantInfo[];
      messages: ChatMessageItem[];
      reactions: { id: string; emoji: string; authorName: string; ts: number }[];
    }>(`/api/rooms/${encodeURIComponent(code)}/sync`);
  },

  setRoomLanguage(code: string, language: string) {
    return apiFetch<{ ok: boolean; selectedLanguage: string }>(
      `/api/rooms/${encodeURIComponent(code)}/language`,
      {
        method: 'POST',
        body: JSON.stringify({ language }),
      }
    );
  },

  sendPlaybackCommand(
    code: string,
    payload: {
      action: 'play' | 'pause' | 'seek' | 'rate';
      positionSec?: number;
      playbackRate?: number;
    }
  ) {
    return apiFetch<{ playback: PlaybackSnapshot }>(
      `/api/rooms/${encodeURIComponent(code)}/playback`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },

  sendRoomChat(code: string, content: string) {
    return apiFetch<{ message: ChatMessageItem }>(
      `/api/rooms/${encodeURIComponent(code)}/chat`,
      {
        method: 'POST',
        body: JSON.stringify({ content }),
      }
    );
  },

  deleteRoomChat(code: string, messageId: number) {
    return apiFetch<{ ok: boolean }>(
      `/api/rooms/${encodeURIComponent(code)}/chat/${messageId}`,
      {
        method: 'DELETE',
      }
    );
  },

  sendRoomReaction(code: string, emoji: string) {
    return apiFetch<{ ok: boolean; id: string; emoji: string; authorName: string }>(
      `/api/rooms/${encodeURIComponent(code)}/reactions`,
      {
        method: 'POST',
        body: JSON.stringify({ emoji }),
      }
    );
  },

  listDiscordEmojis(params: { guildId?: string | null; roomCode?: string | null }) {
    const qs = new URLSearchParams();
    if (params.guildId) qs.set('guildId', params.guildId);
    if (params.roomCode) qs.set('roomCode', params.roomCode);
    const query = qs.toString() ? `?${qs.toString()}` : '';
    return apiFetch<{ emojis: DiscordCustomEmoji[]; source: string; guildId: string | null }>(
      `/api/discord/emojis${query}`
    );
  },

  getMovieMediaInfo(movieId: number, ticket?: string) {
    const qs = ticket ? `?ticket=${encodeURIComponent(ticket)}` : '';
    return apiFetch<MovieMediaInfo>(`/api/movies/${movieId}/media-info${qs}`);
  },
};
