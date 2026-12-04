import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Film,
  FolderOpen,
  HardDrive,
  Loader2,
  LogOut,
  MessageSquare,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { DriveVideoItem, MovieItem, UserProfile } from '../types';
import { api, ApiError } from '../lib/api';
import { resolveProxiedPath } from '../lib/discord';
import { detectAudioLanguagesFromTitle } from '../lib/sessionLifecycle';
import { formatTimecode } from '../lib/syncEngine';
import { MediaPoster } from './MediaPoster';

export interface DriveDmRequestResult {
  sent: boolean;
  dmAuthorized: boolean;
  setupUrl: string;
  authorizeBotUrl: string | null;
  error?: string;
}

interface DriveLibraryViewProps {
  currentUser: UserProfile;
  publishedMovies: MovieItem[];
  publishedLoading?: boolean;
  publishedError?: string | null;
  onConnectGoogleDrive: () => Promise<void>;
  onDisconnectGoogleDrive: () => Promise<void>;
  onRequestDriveSetupDm: () => Promise<DriveDmRequestResult>;
  onRefreshPublished: () => Promise<void>;
  onSyncDriveStatus?: (status: {
    driveConnected: boolean;
    driveStatus: 'connected' | 'expired' | 'disconnected';
    driveEmail: string | null;
    driveAccounts: UserProfile['driveAccounts'];
  }) => void;
  onMoviePublished: (movie?: MovieItem) => Promise<void>;
  onUnpublishMovie?: (movieId: number) => Promise<void>;
  onStartParty: (movie: MovieItem) => void;
  onNotify: (msg: string) => void;
}

function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function DriveLibraryView({
  currentUser,
  publishedMovies,
  publishedLoading = false,
  publishedError = null,
  onConnectGoogleDrive,
  onDisconnectGoogleDrive,
  onRequestDriveSetupDm,
  onRefreshPublished,
  onSyncDriveStatus,
  onMoviePublished,
  onUnpublishMovie,
  onStartParty,
  onNotify,
}: DriveLibraryViewProps) {
  const [driveFiles, setDriveFiles] = useState<DriveVideoItem[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [driveAuthExpired, setDriveAuthExpired] = useState(
    currentUser.driveStatus === 'expired'
  );
  const [verifyingStatus, setVerifyingStatus] = useState(false);
  const [statusVerifyError, setStatusVerifyError] = useState<string | null>(null);
  const [sendingDm, setSendingDm] = useState(false);
  const [dmState, setDmState] = useState<DriveDmRequestResult | null>(null);
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [confirmUnpublishId, setConfirmUnpublishId] = useState<number | null>(null);
  const [unpublishingId, setUnpublishingId] = useState<number | null>(null);
  const filesReqSeqRef = useRef(0);
  const statusSeqRef = useRef(0);
  const refreshingRef = useRef(false);
  const filesSectionRef = useRef<HTMLElement | null>(null);

  // Publish modal state
  const [selectedFile, setSelectedFile] = useState<DriveVideoItem | null>(null);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [genre, setGenre] = useState('Independent');
  const [visibility, setVisibility] = useState<'public' | 'unlisted' | 'private'>('public');
  const [posterUrl, setPosterUrl] = useState('');
  const [audioTracksInput, setAudioTracksInput] = useState('Original Stereo');
  const [uploadingThumb, setUploadingThumb] = useState(false);
  const [sharingConsent, setSharingConsent] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);

  const loadFiles = useCallback(async (q = '', pageToken = '', append = false) => {
    const seq = ++filesReqSeqRef.current;
    if (append) setLoadingMore(true);
    else setLoading(true);
    setError(null);
    try {
      const res = await api.listDriveFiles(q, pageToken);
      if (seq !== filesReqSeqRef.current) return;
      setDriveAuthExpired(false);
      setNextPageToken(res.nextPageToken ?? null);
      setDriveFiles((prev) => (append ? [...prev, ...res.files] : res.files));
    } catch (err) {
      if (seq !== filesReqSeqRef.current) return;
      if (err instanceof ApiError && err.code === 'DRIVE_AUTH_EXPIRED') {
        setDriveAuthExpired(true);
        if (!append) setDriveFiles([]);
        setNextPageToken(null);
        setError('Your Google Drive authorization has expired.');
      } else if (err instanceof ApiError && err.code === 'DRIVE_NOT_CONNECTED') {
        setDriveAuthExpired(false);
        if (!append) setDriveFiles([]);
        setNextPageToken(null);
        setError(err.message);
      } else {
        setError(err instanceof Error ? err.message : 'Unable to browse Google Drive videos.');
      }
    } finally {
      if (seq === filesReqSeqRef.current) {
        if (append) setLoadingMore(false);
        else setLoading(false);
      }
    }
  }, []);

  const verifyDriveStatus = useCallback(
    async (forceRefresh = false) => {
      if (refreshingRef.current && forceRefresh) return null;
      const seq = ++statusSeqRef.current;
      if (forceRefresh) refreshingRef.current = true;
      setVerifyingStatus(true);
      setStatusVerifyError(null);
      try {
        const status = await api.getDriveStatus(forceRefresh);
        if (seq !== statusSeqRef.current) return null;
        setDriveAuthExpired(status.driveStatus === 'expired');
        onSyncDriveStatus?.(status);
        return status;
      } catch (err) {
        if (seq !== statusSeqRef.current) return null;
        const msg =
          err instanceof Error ? err.message : 'Unable to verify Google Drive connection status.';
        setStatusVerifyError(msg);
        return null;
      } finally {
        if (forceRefresh) refreshingRef.current = false;
        if (seq === statusSeqRef.current) {
          setVerifyingStatus(false);
        }
      }
    },
    [onSyncDriveStatus]
  );

  useEffect(() => {
    void verifyDriveStatus(false);
  }, [currentUser.uid, verifyDriveStatus]);

  useEffect(() => {
    setDriveAuthExpired(currentUser.driveStatus === 'expired');
    if (currentUser.driveConnected && currentUser.driveStatus !== 'expired') {
      void loadFiles('');
    } else if (!verifyingStatus && !statusVerifyError) {
      setDriveFiles([]);
      setNextPageToken(null);
    }
  }, [currentUser.driveConnected, currentUser.driveStatus, loadFiles, verifyingStatus, statusVerifyError]);

  const handleRefreshAll = useCallback(async () => {
    const status = await verifyDriveStatus(true);
    if (status?.driveConnected && status.driveStatus !== 'expired') {
      await loadFiles(search);
    }
  }, [loadFiles, search, verifyDriveStatus]);

  const handleBrowseFiles = useCallback(async () => {
    filesSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    await loadFiles(search);
  }, [loadFiles, search]);

  useEffect(() => {
    void onRefreshPublished();
  }, [onRefreshPublished]);

  const handleConnect = async () => {
    if (connecting) return;
    setConnecting(true);
    setError(null);
    try {
      await onConnectGoogleDrive();
      setDriveAuthExpired(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Google Drive connection cancelled.');
    } finally {
      setConnecting(false);
    }
  };

  const handleRequestDm = async () => {
    setSendingDm(true);
    setError(null);
    try {
      const res = await onRequestDriveSetupDm();
      setDmState(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to send Discord DM setup link.');
    } finally {
      setSendingDm(false);
    }
  };

  const openPublishModal = (file: DriveVideoItem) => {
    const cleanTitle = file.name.replace(/\.[^.]+$/, '');
    setSelectedFile(file);
    setTitle(cleanTitle);
    setDescription('');
    setGenre('Independent');
    setVisibility('public');
    setPosterUrl('');
    setAudioTracksInput(detectAudioLanguagesFromTitle(file.name).join(', '));
    setSharingConsent(false);
    setPublishError(null);
  };

  const handleThumbnailUpload = async (file: File | undefined) => {
    if (!file) return;
    setUploadingThumb(true);
    setPublishError(null);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Unable to read thumbnail file.'));
        reader.readAsDataURL(file);
      });

      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Unsupported image format. Please choose JPG, PNG, or WebP.'));
        el.src = dataUrl;
      });

      const maxW = 960;
      const scale = img.width > maxW ? maxW / img.width : 1;
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas unavailable for image optimization.');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

      const compressed = canvas.toDataURL('image/jpeg', 0.85);
      const uploaded = await api.uploadThumbnail('image/jpeg', compressed);
      setPosterUrl(uploaded.thumbnailUrl);
      onNotify('Thumbnail uploaded and attached.');
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : 'Failed to upload thumbnail.');
    } finally {
      setUploadingThumb(false);
    }
  };

  const handlePublish = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedFile || publishing) return;

    if (title.trim().length < 2) {
      setPublishError('Enter a movie title (at least 2 characters).');
      return;
    }
    if (description.trim().length < 10) {
      setPublishError('Add a short description (at least 10 characters).');
      return;
    }
    if (!sharingConsent) {
      setPublishError('Confirm you own or are legally authorized to share this video.');
      return;
    }

    setPublishing(true);
    setPublishError(null);
    try {
      const parsedTracks = audioTracksInput
        .split(/[,+/|]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const publishedRes = await api.publishDriveMovie({
        driveFileId: selectedFile.driveFileId,
        title: title.trim(),
        description: description.trim(),
        genre,
        visibility,
        posterUrl: posterUrl.trim() || undefined,
        audioTracks: parsedTracks.length > 0 ? parsedTracks : undefined,
        sharingConsentConfirmed: true,
      });
      setSelectedFile(null);
      await onMoviePublished(publishedRes.movie);
      onNotify(
        publishedRes.alreadyPublished
          ? `"${publishedRes.movie.title}" is already published — showing existing record.`
          : `Published "${publishedRes.movie.title}" to Watch Party.`
      );
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : 'Failed to publish movie.');
    } finally {
      setPublishing(false);
    }
  };

  return (
    <div className="mx-auto max-w-[1280px] space-y-8 px-3 py-5 sm:px-5 lg:px-6">
      {/* Header & Google Drive Connection Card */}
      <section className="flex flex-col justify-between gap-4 border-b-2 border-[#1C1917] pb-6 lg:flex-row lg:items-end">
        <div className="max-w-2xl">
          <h1 className="font-display text-2xl font-extrabold tracking-tight text-[#1C1917] sm:text-3xl">
            My Library
          </h1>
          <p className="mt-1.5 text-xs leading-relaxed text-[#57534E] sm:text-sm">
            All uploaded videos come directly from your connected Google Drive. Request a Discord Bot
            setup DM or connect Google Drive below to publish your videos to Watch Party.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {connecting ? (
            <div className="inline-flex h-11 items-center gap-2.5 rounded-xl border-2 border-[#1C1917] bg-[#F3ECDE] px-4 text-xs font-bold text-[#1C1917]">
              <Loader2 className="h-4 w-4 animate-spin text-[#E04332]" aria-hidden="true" />
              <span>Connecting Google Drive...</span>
            </div>
          ) : verifyingStatus && !currentUser.driveConnected ? (
            <div className="inline-flex h-11 items-center gap-2.5 rounded-xl border-2 border-[#1C1917] bg-[#F3ECDE] px-4 text-xs font-bold text-[#1C1917]">
              <Loader2 className="h-4 w-4 animate-spin text-[#E04332]" aria-hidden="true" />
              <span>Verifying Google Drive connection...</span>
            </div>
          ) : statusVerifyError && !currentUser.driveConnected ? (
            <>
              <div className="flex items-center gap-2 rounded-xl border-2 border-[#E04332] bg-[#E04332]/10 px-3.5 py-2 text-left">
                <AlertTriangle className="h-4 w-4 shrink-0 text-[#E04332]" aria-hidden="true" />
                <div>
                  <p className="text-xs font-bold text-[#991B1B]">
                    Connection verification failed
                  </p>
                  <p className="text-[11px] text-[#7F1D1D]">{statusVerifyError}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void verifyDriveStatus(true)}
                className="paper-btn-primary inline-flex h-10 items-center gap-2 rounded-xl px-4 text-xs font-bold whitespace-nowrap"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Retry</span>
              </button>
            </>
          ) : driveAuthExpired || currentUser.driveStatus === 'expired' ? (
            <>
              <div className="flex items-center gap-2 rounded-xl border-2 border-[#B45309] bg-[#FEF3C7] px-3.5 py-2 text-left">
                <ShieldAlert className="h-4 w-4 shrink-0 text-[#B45309]" aria-hidden="true" />
                <div>
                  <p className="text-xs font-bold text-[#78350F]">
                    Your Google Drive authorization has expired.
                  </p>
                  {currentUser.driveEmail && (
                    <p className="text-[11px] text-[#92400E]">{currentUser.driveEmail}</p>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={handleConnect}
                disabled={connecting}
                className="paper-btn-primary inline-flex h-10 items-center gap-2 rounded-xl px-4 text-xs font-bold disabled:opacity-60 whitespace-nowrap"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Reauthorize Google Drive</span>
              </button>
              <button
                type="button"
                onClick={() => setConfirmDisconnect(true)}
                disabled={disconnecting}
                className="paper-btn-secondary inline-flex h-10 items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold text-[#B91C1C] whitespace-nowrap"
              >
                <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Disconnect</span>
              </button>
            </>
          ) : currentUser.driveConnected ? (
            <>
              <div className="flex items-center gap-2 text-right">
                <span
                  className="inline-block h-2.5 w-2.5 shrink-0 rounded-full bg-[#16A34A]"
                  aria-hidden="true"
                />
                <div>
                  <p className="text-xs font-bold text-[#1C1917]">
                    Google Drive Connected · {currentUser.driveEmail}
                  </p>
                  <p className="text-xs text-[#57534E]">Read-only video streaming enabled</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleBrowseFiles()}
                disabled={loading}
                aria-label="Browse Google Drive video files"
                className="paper-btn-primary inline-flex h-10 items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold whitespace-nowrap disabled:opacity-60"
              >
                <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Browse Files</span>
              </button>
              <button
                type="button"
                onClick={() => void handleRefreshAll()}
                disabled={loading || verifyingStatus}
                aria-label="Refresh Google Drive connection and video list"
                className="paper-btn-secondary inline-flex h-10 items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold whitespace-nowrap disabled:opacity-60"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading || verifyingStatus ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
              <button
                type="button"
                onClick={() => setConfirmDisconnect(true)}
                disabled={disconnecting}
                className="paper-btn-secondary inline-flex h-10 items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold text-[#B91C1C] whitespace-nowrap"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>Disconnect</span>
              </button>
            </>
          ) : (
            <>
              <span className="text-xs font-medium text-[#57534E]">
                Google Drive Not Connected.
              </span>
              <button
                type="button"
                onClick={handleConnect}
                disabled={connecting}
                className="paper-btn-secondary inline-flex h-11 items-center gap-3 rounded-xl px-5 text-sm font-bold disabled:opacity-60 whitespace-nowrap"
              >
                <svg className="h-5 w-5 shrink-0" viewBox="0 0 48 48" aria-hidden="true">
                  <path
                    fill="#EA4335"
                    d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                  />
                  <path
                    fill="#4285F4"
                    d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                  />
                  <path
                    fill="#34A853"
                    d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                  />
                </svg>
                <span>Connect Google Drive</span>
              </button>
            </>
          )}
        </div>
      </section>

      {/* Disconnect Confirmation Dialog */}
      {confirmDisconnect && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="disconnect-drive-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1917]/60 p-4 backdrop-blur-xs"
        >
          <div className="paper-panel w-full max-w-md rounded-2xl p-6">
            <h2 id="disconnect-drive-title" className="font-display text-xl font-bold text-[#1C1917]">
              Disconnect Google Drive?
            </h2>
            <p className="mt-2 text-sm text-[#57534E]">
              Your encrypted Drive access token will be cleared from the server. Movies you
              published from Google Drive will pause streaming until you reconnect.
            </p>
            <div className="mt-5 flex justify-end gap-3">
              <button
                type="button"
                onClick={() => setConfirmDisconnect(false)}
                className="paper-btn-secondary rounded-xl px-4 py-2 text-sm font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={disconnecting}
                onClick={async () => {
                  setConfirmDisconnect(false);
                  setDisconnecting(true);
                  try {
                    await onDisconnectGoogleDrive();
                    setDriveAuthExpired(false);
                    setDriveFiles([]);
                    setNextPageToken(null);
                  } finally {
                    setDisconnecting(false);
                  }
                }}
                className="paper-btn-primary rounded-xl px-4 py-2 text-sm font-bold disabled:opacity-60"
              >
                {disconnecting ? 'Disconnecting...' : 'Confirm Disconnect'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Discord Bot DM & Google Drive Connection Hub (only shown when Drive is not connected or expired) */}
      {(!currentUser.driveConnected || driveAuthExpired || currentUser.driveStatus === 'expired') && (
        <section className="paper-panel rounded-2xl p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-xl">
            <h2 className="font-display text-lg font-bold text-[#1C1917]">
              Connect Google Drive via Discord Bot DM
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-[#57534E]">
              Inside Discord, the Watch Party Bot sends a Components V2 setup card directly to your
              DMs with your private Google Drive authorization link, publish controls, and settings.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => void handleRequestDm()}
              disabled={sendingDm}
              className="paper-btn-primary inline-flex h-10 items-center gap-2 rounded-xl px-4 text-xs font-bold disabled:opacity-60 whitespace-nowrap"
            >
              <MessageSquare className="h-4 w-4" aria-hidden="true" />
              <span>{sendingDm ? 'Sending Bot DM...' : 'Send Setup Link in DMs'}</span>
            </button>
            <button
              type="button"
              onClick={handleConnect}
              disabled={connecting}
              className="paper-btn-mustard inline-flex h-10 items-center gap-2 rounded-xl px-4 text-xs font-bold disabled:opacity-60 whitespace-nowrap"
            >
              <HardDrive className="h-4 w-4" aria-hidden="true" />
              <span>{connecting ? 'Connecting...' : 'Browser Connect'}</span>
            </button>
          </div>
        </div>

        {dmState && (
          <div
            className={`mt-4 rounded-xl border-2 border-[#1C1917] p-3.5 text-xs ${
              dmState.sent ? 'bg-[#DCFCE7] text-[#14532D]' : 'bg-[#FEF3C7] text-[#78350F]'
            }`}
          >
            <p className="font-bold">
              {dmState.sent
                ? 'Sent! Open your Discord DMs to connect Google Drive and publish videos with Components V2 controls.'
                : dmState.error || 'Bot DM authorization is required before the bot can message you directly.'}
            </p>
            <div className="mt-2.5 flex flex-wrap gap-2">
              {!dmState.dmAuthorized && dmState.authorizeBotUrl && (
                <a
                  href={dmState.authorizeBotUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="paper-btn-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-bold"
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  <span>Authorize Discord Bot DMs</span>
                </a>
              )}
              <a
                href={dmState.setupUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="paper-btn-secondary inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-bold"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                <span>Open Setup Page</span>
              </a>
            </div>
          </div>
        )}
        </section>
      )}

      {/* Drive Video Browser */}
      <section ref={filesSectionRef} className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h2 className="font-display text-2xl font-bold tracking-tight text-[#1C1917]">
            Eligible Google Drive Videos
          </h2>
          {currentUser.driveConnected && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void loadFiles(search);
              }}
              className="flex w-full max-w-sm items-center gap-2"
            >
              <div className="relative flex-1">
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#57534E]"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search Drive videos..."
                  aria-label="Search Google Drive videos"
                  className="paper-input w-full rounded-xl py-2 pl-9 pr-3 text-sm placeholder:text-[#78716C]"
                />
              </div>
              <button
                type="submit"
                className="paper-btn-secondary rounded-xl px-3.5 py-2 text-xs font-bold"
              >
                Search
              </button>
            </form>
          )}
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-xl border-2 border-[#E04332] bg-[#E04332]/10 p-4 text-sm font-semibold text-[#991B1B]"
          >
            {error}
          </div>
        )}

        {verifyingStatus && !currentUser.driveConnected ? (
          <div className="flex items-center justify-center py-16 text-sm text-[#57534E]">
            <Loader2 className="mr-2 h-5 w-5 animate-spin text-[#E04332]" aria-hidden="true" />
            <span>Verifying Google Drive connection...</span>
          </div>
        ) : statusVerifyError && !currentUser.driveConnected ? (
          <div className="paper-card flex flex-col items-center justify-center rounded-2xl px-6 py-16 text-center">
            <AlertTriangle className="h-10 w-10 text-[#E04332]" aria-hidden="true" />
            <h3 className="mt-4 font-display text-xl font-bold text-[#1C1917]">
              Unable to verify Google Drive connection
            </h3>
            <p className="mt-2 max-w-md text-sm text-[#57534E]">{statusVerifyError}</p>
            <button
              type="button"
              onClick={() => void verifyDriveStatus(true)}
              className="paper-btn-primary mt-5 inline-flex h-10 items-center gap-2 rounded-xl px-5 text-xs font-bold"
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              <span>Retry Verification</span>
            </button>
          </div>
        ) : !currentUser.driveConnected || driveAuthExpired || currentUser.driveStatus === 'expired' ? (
          <div className="paper-card flex flex-col items-center justify-center rounded-2xl px-6 py-16 text-center">
            <HardDrive className="h-10 w-10 text-[#57534E]" aria-hidden="true" />
            <h3 className="mt-4 font-display text-xl font-bold text-[#1C1917]">
              {driveAuthExpired || currentUser.driveStatus === 'expired'
                ? 'Your Google Drive authorization has expired.'
                : 'Google Drive is not connected.'}
            </h3>
            <p className="mt-2 max-w-md text-sm text-[#57534E]">
              {driveAuthExpired || currentUser.driveStatus === 'expired'
                ? 'Reauthorize your Google Drive connection below to resume browsing files and streaming your published movies. Your Frame Club login and published movie listings remain intact.'
                : 'Connect your Google Drive account to browse video files, view durations and sizes, and publish films into Watch Party rooms.'}
            </p>
            <button
              type="button"
              onClick={handleConnect}
              disabled={connecting}
              className="paper-btn-primary mt-5 inline-flex h-10 items-center gap-2 rounded-xl px-5 text-xs font-bold disabled:opacity-60"
            >
              <RefreshCw className={`h-4 w-4 ${connecting ? 'animate-spin' : ''}`} aria-hidden="true" />
              <span>
                {driveAuthExpired || currentUser.driveStatus === 'expired'
                  ? 'Reauthorize Google Drive'
                  : 'Connect Google Drive'}
              </span>
            </button>
          </div>
        ) : loading ? (
          <div className="flex items-center justify-center py-16 text-sm text-[#57534E]">
            <Loader2 className="mr-2 h-5 w-5 animate-spin text-[#E04332]" aria-hidden="true" />
            <span>Loading video files from Google Drive...</span>
          </div>
        ) : driveFiles.length === 0 ? (
          <div className="paper-card flex flex-col items-center justify-center rounded-2xl px-6 py-14 text-center">
            <FolderOpen className="h-9 w-9 text-[#57534E]" aria-hidden="true" />
            <p className="mt-3 font-display text-base font-bold text-[#1C1917]">
              No video files found in Drive
            </p>
            <p className="mt-1 text-xs text-[#57534E]">
              Upload an MP4 or WebM video to your Google Drive, then click Refresh.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
            {driveFiles.map((file) => (
              <article
                key={file.driveFileId}
                className="paper-card paper-card-hover flex flex-col justify-between overflow-hidden rounded-2xl"
              >
                <div className="relative aspect-video w-full border-b-2 border-[#1C1917] bg-[#1C1917]">
                  <MediaPoster
                    src={file.thumbnailUrl}
                    alt={`${file.name} thumbnail`}
                    title={file.name}
                    className="h-full w-full object-cover"
                  />
                  {file.durationSec > 0 && (
                    <span className="absolute bottom-2 right-2 rounded-md border border-[#1C1917] bg-[#FFFDF8] px-1.5 py-0.5 font-mono text-xs font-bold tabular-nums text-[#1C1917]">
                      {formatTimecode(file.durationSec)}
                    </span>
                  )}
                </div>

                <div className="flex flex-1 flex-col justify-between p-4">
                  <div>
                    <h3 className="truncate font-display text-sm font-bold text-[#1C1917]">
                      {file.name}
                    </h3>
                    <p className="mt-1 font-mono text-xs tabular-nums text-[#57534E]">
                      {formatFileSize(file.sizeBytes)} ·{' '}
                      {file.mimeType.replace('video/', '').toUpperCase()}
                      {file.createdTime
                        ? ` · ${new Date(file.createdTime).toLocaleDateString()}`
                        : ''}
                    </p>
                  </div>

                  <div className="mt-4 flex items-center justify-between border-t border-dashed border-[#1C1917]/25 pt-3">
                    {!file.canDownload ? (
                      <span className="text-xs text-[#57534E]">Download restricted by Drive</span>
                    ) : file.publishedMovieId ? (
                      <span className="inline-flex items-center gap-1.5 text-xs font-bold text-[#15803D]">
                        <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                        <span>Published</span>
                      </span>
                    ) : (
                      <span className="text-xs text-[#57534E]">Ready to publish</span>
                    )}

                    <button
                      type="button"
                      disabled={!file.canDownload}
                      onClick={() => openPublishModal(file)}
                      className="paper-btn-primary inline-flex h-9 items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold disabled:opacity-40 whitespace-nowrap"
                    >
                      <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{file.publishedMovieId ? 'Publish Again' : 'Select & Publish'}</span>
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}

        {currentUser.driveConnected && nextPageToken && (
          <div className="flex justify-center pt-2">
            <button
              type="button"
              disabled={loadingMore}
              onClick={() => void loadFiles(search, nextPageToken, true)}
              className="paper-btn-secondary inline-flex items-center gap-2 rounded-xl px-5 py-2 text-xs font-bold disabled:opacity-60"
            >
              {loadingMore ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              <span>{loadingMore ? 'Loading more...' : 'Load More Videos'}</span>
            </button>
          </div>
        )}
      </section>

      {/* Your Published Movies (Database Authoritative — Independent of Drive File Listing) */}
      <section className="space-y-4 border-t-2 border-dashed border-[#1C1917]/25 pt-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-2xl font-bold tracking-tight text-[#1C1917]">
              Your Published Movies ({publishedMovies.length})
            </h2>
            <p className="mt-0.5 text-xs text-[#57534E]">
              Persisted in Supabase until you explicitly unpublish a movie.
            </p>
          </div>
          <button
            type="button"
            disabled={publishedLoading}
            onClick={() => void onRefreshPublished()}
            className="paper-btn-secondary inline-flex h-9 items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold disabled:opacity-60"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${publishedLoading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>{publishedLoading ? 'Refreshing...' : 'Refresh Published'}</span>
          </button>
        </div>

        {publishedError && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-[#B45309] bg-[#FEF3C7] px-4 py-3 text-xs text-[#78350F]">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 text-[#B45309]" aria-hidden="true" />
              <span>{publishedError} Showing your last loaded list safely.</span>
            </div>
            <button
              type="button"
              onClick={() => void onRefreshPublished()}
              className="rounded-lg border border-[#78350F] bg-[#FFFDF8] px-3 py-1 font-bold text-[#78350F] hover:bg-[#FDE68A]"
            >
              Retry
            </button>
          </div>
        )}

        {publishedMovies.length === 0 ? (
          publishedLoading ? (
            <div className="flex items-center gap-2 py-4 text-sm text-[#57534E]">
              <Loader2 className="h-4 w-4 animate-spin text-[#E04332]" aria-hidden="true" />
              <span>Loading your published movies...</span>
            </div>
          ) : (
            <p className="text-sm text-[#57534E]">
              Movies you publish from Google Drive will appear here for one-click watch party hosting.
            </p>
          )
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {publishedMovies.map((movie) => (
              <div
                key={movie.id}
                className="paper-card flex items-center gap-4 rounded-xl p-3"
              >
                <div className="h-16 w-24 shrink-0 overflow-hidden rounded-lg border-2 border-[#1C1917] bg-[#1C1917]">
                  <MediaPoster
                    src={movie.posterUrl}
                    alt={`${movie.title} poster`}
                    title={movie.title}
                    className="h-full w-full object-cover"
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <h3 className="truncate font-display text-sm font-bold text-[#1C1917]">
                    {movie.title}
                  </h3>
                  <p className="mt-0.5 text-xs text-[#57534E]">
                    {movie.visibility} · {movie.viewsCount} views · {movie.likesCount} likes
                  </p>
                  {movie.playbackAvailable === false && (
                    <p className="mt-1 text-[11px] font-semibold text-[#B45309]">
                      Reconnect Google Drive to stream
                    </p>
                  )}
                  <div className="mt-2 flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => onStartParty(movie)}
                      className="inline-flex items-center gap-1 text-xs font-bold text-[#E04332] hover:text-[#1C1917]"
                    >
                      <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                      <span>Host Watch Party</span>
                    </button>
                    {onUnpublishMovie && (
                      confirmUnpublishId === movie.id ? (
                        <span className="inline-flex items-center gap-1.5 text-[11px]">
                          <button
                            type="button"
                            disabled={unpublishingId === movie.id}
                            onClick={async () => {
                              setUnpublishingId(movie.id);
                              try {
                                await onUnpublishMovie(movie.id);
                                setConfirmUnpublishId(null);
                              } finally {
                                setUnpublishingId(null);
                              }
                            }}
                            className="font-bold text-[#B91C1C] underline"
                          >
                            {unpublishingId === movie.id ? 'Removing...' : 'Confirm'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmUnpublishId(null)}
                            className="text-[#57534E] underline"
                          >
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmUnpublishId(movie.id)}
                          className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#57534E] hover:text-[#B91C1C]"
                        >
                          <Trash2 className="h-3 w-3" aria-hidden="true" />
                          <span>Unpublish</span>
                        </button>
                      )
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Publish Movie Modal */}
      {selectedFile && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="publish-movie-heading"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1917]/60 p-4 backdrop-blur-xs"
        >
          <div className="paper-panel w-full max-w-lg rounded-2xl p-6">
            <div className="flex items-center justify-between border-b-2 border-[#1C1917] pb-4">
              <div className="flex items-center gap-2">
                <Film className="h-5 w-5 text-[#E04332]" aria-hidden="true" />
                <h2
                  id="publish-movie-heading"
                  className="font-display text-xl font-bold text-[#1C1917]"
                >
                  Publish Movie from Google Drive
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setSelectedFile(null)}
                aria-label="Close publish modal"
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg border-2 border-transparent text-[#57534E] hover:border-[#1C1917] hover:bg-[#F3ECDE] hover:text-[#1C1917]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handlePublish} className="mt-4 space-y-4">
              <p className="truncate text-xs text-[#57534E]">
                Source file: <span className="font-mono font-semibold text-[#1C1917]">{selectedFile.name}</span>
              </p>

              <div>
                <label htmlFor="pub-title" className="block text-xs font-bold text-[#1C1917]">
                  Movie Title
                </label>
                <input
                  id="pub-title"
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="paper-input mt-1.5 w-full rounded-xl px-3 py-2 text-sm"
                />
              </div>

              <div>
                <label htmlFor="pub-desc" className="block text-xs font-bold text-[#1C1917]">
                  Description
                </label>
                <textarea
                  id="pub-desc"
                  rows={3}
                  required
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Describe this film for your Watch Party audience..."
                  className="paper-input mt-1.5 w-full rounded-xl px-3 py-2 text-sm placeholder:text-[#78716C]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="pub-genre" className="block text-xs font-bold text-[#1C1917]">
                    Genre
                  </label>
                  <select
                    id="pub-genre"
                    value={genre}
                    onChange={(e) => setGenre(e.target.value)}
                    className="paper-input mt-1.5 w-full rounded-xl px-3 py-2 text-sm"
                  >
                    <option value="Independent">Independent</option>
                    <option value="Drama">Drama</option>
                    <option value="Sci-Fi">Sci-Fi</option>
                    <option value="Documentary">Documentary</option>
                    <option value="Mystery">Mystery</option>
                    <option value="Music">Music</option>
                    <option value="Thriller">Thriller</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="pub-vis" className="block text-xs font-bold text-[#1C1917]">
                    Visibility
                  </label>
                  <select
                    id="pub-vis"
                    value={visibility}
                    onChange={(e) =>
                      setVisibility(e.target.value as 'public' | 'unlisted' | 'private')
                    }
                    className="paper-input mt-1.5 w-full rounded-xl px-3 py-2 text-sm"
                  >
                    <option value="public">Public Discovery</option>
                    <option value="unlisted">Unlisted (Rooms Only)</option>
                    <option value="private">Private (Only You &amp; Invited Rooms)</option>
                  </select>
                </div>
              </div>

              <div>
                <label htmlFor="pub-audio" className="block text-xs font-bold text-[#1C1917]">
                  Audio Languages (comma-separated, e.g. Hindi, English)
                </label>
                <input
                  id="pub-audio"
                  type="text"
                  value={audioTracksInput}
                  onChange={(e) => setAudioTracksInput(e.target.value)}
                  placeholder="Hindi, English"
                  className="paper-input mt-1.5 w-full rounded-xl px-3 py-2 text-sm placeholder:text-[#78716C]"
                />
              </div>

              <div>
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="pub-poster" className="block text-xs font-bold text-[#1C1917]">
                    Custom Thumbnail (Upload Image or HTTPS URL)
                  </label>
                  <label className="paper-btn-secondary inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-bold">
                    <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{uploadingThumb ? 'Uploading...' : 'Upload Thumbnail'}</span>
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      disabled={uploadingThumb}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        void handleThumbnailUpload(f);
                        e.currentTarget.value = '';
                      }}
                      className="sr-only"
                    />
                  </label>
                </div>
                <input
                  id="pub-poster"
                  type="text"
                  value={posterUrl}
                  onChange={(e) => setPosterUrl(e.target.value)}
                  placeholder="Upload an image above or paste an HTTPS poster URL (uses Drive thumbnail if blank)"
                  className="paper-input mt-1.5 w-full rounded-xl px-3 py-2 text-sm placeholder:text-[#78716C]"
                />
                {posterUrl && (
                  <div className="mt-2 flex items-center gap-3 rounded-xl border border-[#1C1917]/20 bg-[#FAF6EE] p-2">
                    <img
                      src={resolveProxiedPath(posterUrl)}
                      alt="Thumbnail preview"
                      className="h-12 w-20 rounded-lg border border-[#1C1917]/25 object-cover"
                    />
                    <span className="min-w-0 flex-1 truncate text-xs text-[#57534E]">
                      Custom thumbnail ready
                    </span>
                    <button
                      type="button"
                      onClick={() => setPosterUrl('')}
                      className="text-xs font-semibold text-[#E04332] hover:underline"
                    >
                      Clear
                    </button>
                  </div>
                )}
              </div>

              <label className="flex items-start gap-2.5 rounded-xl border-2 border-[#1C1917]/30 bg-[#F3ECDE] p-3 text-xs text-[#1C1917]">
                <input
                  type="checkbox"
                  checked={sharingConsent}
                  onChange={(e) => setSharingConsent(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 accent-[#E04332]"
                />
                <span>
                  I confirm that I own or hold legal permission to stream this file and explicitly
                  authorize Watch Party to stream it to my selected audience.
                </span>
              </label>

              {publishError && (
                <p
                  role="alert"
                  className="rounded-xl border-2 border-[#E04332] bg-[#E04332]/10 px-3 py-2 text-xs font-semibold text-[#991B1B]"
                >
                  {publishError}
                </p>
              )}

              <div className="flex justify-end gap-3 border-t-2 border-dashed border-[#1C1917]/25 pt-4">
                <button
                  type="button"
                  onClick={() => setSelectedFile(null)}
                  className="paper-btn-secondary rounded-xl px-4 py-2 text-sm font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={publishing}
                  className="paper-btn-primary rounded-xl px-5 py-2 text-sm font-bold disabled:opacity-50"
                >
                  {publishing ? 'Publishing...' : 'Publish Movie'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
