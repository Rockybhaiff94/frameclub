export interface GoogleDriveAccountSummary {
  id: number;
  email: string;
  label: string;
  status: 'connected' | 'expired' | 'disconnected';
  scope: string;
  driveConnected: boolean;
  updatedAt: string;
}

export interface UserProfile {
  id: number;
  uid: string;
  username: string;
  displayName: string;
  email: string | null;
  avatarUrl: string | null;
  provider: 'guest' | 'discord' | 'google' | 'firebase' | 'supabase';
  driveConnected: boolean;
  driveStatus?: 'connected' | 'expired' | 'disconnected';
  driveEmail: string | null;
  driveAccounts?: GoogleDriveAccountSummary[];
  discordConnected: boolean;
  discordUsername: string | null;
  discordUserId?: string | null;
  dmAuthorized?: boolean;
  customMusicPreference?: string | null;
}

export interface MovieItem {
  id: number;
  publicId?: string;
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
  publisherUid?: string;
  publisherName: string;
  driveFileId?: string;
  visibility: 'public' | 'unlisted' | 'private';
  viewsCount: number;
  likesCount: number;
  commentsCount?: number;
  mediaFormat?: string;
  qualityLabel?: string;
  unlistedToken?: string | null;
  movieToken?: string;
  audioTracks?: string[];
  publicationStatus?: 'published' | 'unpublished' | 'deleted';
  isPublished?: boolean;
  playbackAvailable?: boolean;
  price?: number;
  currency?: string;
  isFeatured: boolean;
  createdAt: string;
  isLiked: boolean;
  inWatchlist: boolean;
  lastPositionSec: number;
  watchedAt: string | null;
  activeRoomCode: string | null;
  activeRoomViewers: number;
  privateMovieId?: number | null;
  publicationId?: string | null;
  mediaSourceStatus?: 'connected' | 'disconnected' | 'checking' | 'error';
}

export type PlayerLifecycleState =
  | 'initializing'
  | 'connecting'
  | 'metadata_loaded'
  | 'waiting_for_frame'
  | 'source_validated'
  | 'loading'
  | 'buffering'
  | 'seeking'
  | 'switching_audio'
  | 'switching_format'
  | 'recovering'
  | 'playing'
  | 'paused'
  | 'ended'
  | 'disconnected'
  | 'failed';

export interface PlaybackRequestItem {
  id: number;
  privateMovieId: number;
  movieTitle: string;
  ownerUserId: number;
  requesterUserId: number;
  requesterName: string;
  status: 'pending' | 'approved' | 'rejected';
  roomCode: string | null;
  createdAt: string;
}

export interface MovieCommentItem {
  id: number;
  movieId: number;
  userId: number;
  authorName: string;
  authorAvatar: string | null;
  content: string;
  editedAt: string | null;
  createdAt: string;
}

export interface MovieDetailsResponse {
  movie: MovieItem;
  comments: MovieCommentItem[];
  activeRooms: WatchRoomSummary[];
  audioTracks: string[];
  subtitleTracks: string[];
  canManage: boolean;
}

export interface WatchHistoryEntry {
  id: number;
  movieId: number;
  movieTitle: string;
  moviePosterUrl: string;
  movieGenre: string;
  roomId: number | null;
  roomCode: string;
  hostName: string;
  joinedAt: string;
  leftAt: string | null;
  lastPositionSec: number;
  durationSec: number;
  completed: boolean;
  terminationReason: string;
}

export interface DriveVideoItem {
  driveFileId: string;
  googleAccountId?: number | null;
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

export type RoomSessionStatus = 'active' | 'empty' | 'ending' | 'ended' | 'deleted';
export type MoviePublicationStatus = 'published' | 'unpublished' | 'deleted';
export type MediaSourceStatus = 'connected' | 'disconnected' | 'checking' | 'error';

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
  allowCallMembers?: boolean;
  allowedCallMemberIds?: string[];
  status: RoomSessionStatus;
  viewerCount: number;
  isPlaying: boolean;
  positionSec: number;
  playbackRate: number;
  lastSyncAtMs: number;
  createdAt: string;
}

export interface WatchRoomDetail extends WatchRoomSummary {
  allowMemberInvites: boolean;
  selectedLanguage?: string | null;
  movie: MovieItem;
  playback: PlaybackSnapshot;
  participants: RoomParticipantInfo[];
  messages: ChatMessageItem[];
  inviteToken: string | null;
  streamUrl: string;
  myRole: 'host' | 'participant';
  myStatus: 'joined' | 'pending';
}

export interface DiscordCustomEmoji {
  id: string;
  name: string;
  animated: boolean;
  markup: string;
  url: string;
}

export interface ProbedAudioTrack {
  index: number;
  streamIndex: number;
  codec: string;
  sampleRate: number;
  channels: number;
  channelLayout: string;
  language: string | null;
  title: string | null;
  label: string;
  browserSupported: boolean;
}

export interface MovieMediaInfo {
  movieId: number;
  container: string;
  videoCodec: string | null;
  videoProfile?: string | null;
  pixelFormat?: string | null;
  bitDepth?: number | null;
  fps?: number | null;
  width: number | null;
  height: number | null;
  videoBrowserSupported?: boolean;
  containerBrowserSupported?: boolean;
  needsVideoTranscode?: boolean;
  needsAudioTranscode: boolean;
  needsContainerRemux?: boolean;
  compatibilityReasons?: string[];
  audioTracks: ProbedAudioTrack[];
}

export type NavSection = 'home' | 'discover' | 'live' | 'library' | 'watchlist' | 'profile';
