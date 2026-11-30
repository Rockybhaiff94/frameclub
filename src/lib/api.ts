import type {
  DriveVideoItem,
  MovieItem,
  UserProfile,
  WatchRoomDetail,
  WatchRoomSummary,
} from '../types';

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

  const resp = await fetch(path, {
    ...options,
    headers,
  });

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

  syncFirebaseAccount(payload: { driveAccessToken?: string | null; email?: string | null }) {
    return apiFetch<{ user: UserProfile }>('/api/auth/firebase', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  getMe() {
    return apiFetch<{ user: UserProfile }>('/api/auth/me');
  },

  updateProfile(displayName: string) {
    return apiFetch<{ user: UserProfile }>('/api/auth/profile', {
      method: 'PATCH',
      body: JSON.stringify({ displayName }),
    });
  },

  getDiscordAuthUrl() {
    return apiFetch<{ url: string; redirectUri: string }>('/api/discord/auth-url');
  },

  listMovies() {
    return apiFetch<{ movies: MovieItem[] }>('/api/movies');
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

  listDriveFiles(query = '') {
    const qs = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : '';
    return apiFetch<{ files: DriveVideoItem[] }>(`/api/drive/files${qs}`, {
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
    sharingConsentConfirmed: boolean;
  }) {
    return apiFetch<{ movie: MovieItem }>('/api/drive/publish', {
      method: 'POST',
      body: JSON.stringify(payload),
      includeDriveToken: true,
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
    name?: string;
    visibility: 'public' | 'private';
    accessMode: 'open' | 'approval' | 'invite_only';
    password?: string;
    allowMemberInvites?: boolean;
    discordInstanceId?: string | null;
    discordChannelId?: string | null;
  }) {
    return apiFetch<{ room: WatchRoomDetail }>('/api/rooms', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  joinRoom(code: string, payload?: { inviteToken?: string; password?: string }) {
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

  endRoom(code: string) {
    return apiFetch<{ ok: boolean }>(`/api/rooms/${encodeURIComponent(code)}/end`, {
      method: 'POST',
    });
  },
};
