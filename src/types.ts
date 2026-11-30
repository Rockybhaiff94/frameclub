export interface UserProfile {
  id: number;
  uid: string;
  username: string;
  displayName: string;
  email: string | null;
  avatarUrl: string | null;
  provider: 'guest' | 'discord' | 'firebase';
  driveConnected: boolean;
  driveEmail: string | null;
  discordConnected: boolean;
  discordUsername: string | null;
}

export interface MovieItem {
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
  publisherUserId: number;
  publisherName: string;
  visibility: 'public' | 'unlisted' | 'private';
  viewsCount: number;
  likesCount: number;
  isFeatured: boolean;
  createdAt: string;
  isLiked: boolean;
  inWatchlist: boolean;
  lastPositionSec: number;
  watchedAt: string | null;
  activeRoomCode: string | null;
  activeRoomViewers: number;
}

export interface DriveVideoItem {
  driveFileId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number;
  thumbnailUrl: string | null;
  createdTime: string | null;
  canDownload: boolean;
  publishedMovieId: number | null;
}

export interface PlaybackSnapshot {
  movieId: number;
  isPlaying: boolean;
  positionSec: number;
  playbackRate: number;
  lastSyncAtMs: number;
  durationSec: number;
  serverNowMs: number;
}

export interface RoomParticipantInfo {
  userId: number;
  displayName: string;
  avatarUrl: string | null;
  role: 'host' | 'participant';
  status: 'joined' | 'pending' | 'kicked' | 'left';
  online: boolean;
  joinedAt: string;
}

export interface ChatMessageItem {
  id: number;
  roomId: number;
  userId: number;
  authorName: string;
  authorAvatar: string | null;
  content: string;
  messageType: 'text' | 'reaction' | 'system';
  deletedAt: string | null;
  createdAt: string;
}

export interface WatchRoomSummary {
  id: number;
  code: string;
  name: string;
  movieId: number;
  movieTitle: string;
  moviePosterUrl: string;
  movieBackdropUrl: string;
  movieDurationSec: number;
  movieGenre: string;
  hostUserId: number;
  hostName: string;
  hostAvatarUrl: string | null;
  visibility: 'public' | 'private';
  accessMode: 'open' | 'approval' | 'invite_only';
  hasPassword: boolean;
  status: 'active' | 'ended';
  viewerCount: number;
  isPlaying: boolean;
  positionSec: number;
  playbackRate: number;
  lastSyncAtMs: number;
  createdAt: string;
}

export interface WatchRoomDetail extends WatchRoomSummary {
  allowMemberInvites: boolean;
  movie: MovieItem;
  playback: PlaybackSnapshot;
  participants: RoomParticipantInfo[];
  messages: ChatMessageItem[];
  inviteToken: string | null;
  streamUrl: string;
  myRole: 'host' | 'participant';
  myStatus: 'joined' | 'pending';
}

export type NavSection = 'home' | 'discover' | 'live' | 'library' | 'watchlist' | 'profile';
