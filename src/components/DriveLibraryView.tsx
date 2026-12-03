import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  CheckCircle2,
  Film,
  FolderOpen,
  HardDrive,
  Loader2,
  LogOut,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  Upload,
  X,
} from 'lucide-react';
import type { DriveVideoItem, MovieItem, UserProfile } from '../types';
import { api, ApiError } from '../lib/api';
import { formatTimecode } from '../lib/syncEngine';
import { MediaPoster } from './MediaPoster';

interface DriveLibraryViewProps {
  currentUser: UserProfile;
  publishedMovies: MovieItem[];
  onConnectGoogleDrive: () => Promise<void>;
  onDisconnectGoogleDrive: () => Promise<void>;
  onMoviePublished: () => Promise<void>;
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
  onConnectGoogleDrive,
  onDisconnectGoogleDrive,
  onMoviePublished,
  onStartParty,
  onNotify,
}: DriveLibraryViewProps) {
  const [driveFiles, setDriveFiles] = useState<DriveVideoItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);

  // Direct Video URL publish state
  const [urlVideoLink, setUrlVideoLink] = useState('');
  const [urlTitle, setUrlTitle] = useState('');
  const [urlGenre, setUrlGenre] = useState('Independent');
  const [urlPoster, setUrlPoster] = useState('');
  const [urlConsent, setUrlConsent] = useState(false);
  const [urlSubmitting, setUrlSubmitting] = useState(false);
  const [urlError, setUrlError] = useState<string | null>(null);

  // Publish modal state
  const [selectedFile, setSelectedFile] = useState<DriveVideoItem | null>(null);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [genre, setGenre] = useState('Independent');
  const [visibility, setVisibility] = useState<'public' | 'unlisted' | 'private'>('public');
  const [posterUrl, setPosterUrl] = useState('');
  const [sharingConsent, setSharingConsent] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);

  const loadFiles = useCallback(async (q = '') => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listDriveFiles(q);
      setDriveFiles(res.files);
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'DRIVE_NOT_CONNECTED' || err.code === 'DRIVE_AUTH_EXPIRED')) {
        setDriveFiles([]);
        setError(err.message);
      } else {
        setError(err instanceof Error ? err.message : 'Unable to browse Google Drive videos.');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (currentUser.driveConnected) {
      void loadFiles('');
    } else {
      setDriveFiles([]);
    }
  }, [currentUser.driveConnected, loadFiles]);

  const handleConnect = async () => {
    setConnecting(true);
    setError(null);
    try {
      await onConnectGoogleDrive();
      await loadFiles('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Google Drive connection cancelled.');
    } finally {
      setConnecting(false);
    }
  };

  const handlePublishUrl = async (e: FormEvent) => {
    e.preventDefault();
    if (!urlVideoLink.trim().startsWith('https://')) {
      setUrlError('Enter a valid HTTPS video URL (MP4, WebM, or MOV).');
      return;
    }
    if (urlTitle.trim().length < 2) {
      setUrlError('Enter a video title (at least 2 characters).');
      return;
    }
    if (!urlConsent) {
      setUrlError('Confirm you have permission to stream this video.');
      return;
    }
    setUrlSubmitting(true);
    setUrlError(null);
    try {
      await api.publishVideoUrl({
        videoUrl: urlVideoLink.trim(),
        title: urlTitle.trim(),
        genre: urlGenre,
        posterUrl: urlPoster.trim() || undefined,
        visibility: 'public',
        sharingConsentConfirmed: true,
      });
      setUrlVideoLink('');
      setUrlTitle('');
      setUrlPoster('');
      setUrlConsent(false);
      await onMoviePublished();
      onNotify(`Added "${urlTitle.trim()}" to Watch Party.`);
    } catch (err) {
      setUrlError(err instanceof Error ? err.message : 'Unable to add video URL.');
    } finally {
      setUrlSubmitting(false);
    }
  };

  const openPublishModal = (file: DriveVideoItem) => {
    setSelectedFile(file);
    setTitle(file.name.replace(/\.[^.]+$/, ''));
    setDescription('');
    setGenre('Independent');
    setVisibility('public');
    setPosterUrl('');
    setSharingConsent(false);
    setPublishError(null);
  };

  const handlePublish = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedFile) return;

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
      await api.publishDriveMovie({
        driveFileId: selectedFile.driveFileId,
        title: title.trim(),
        description: description.trim(),
        genre,
        visibility,
        posterUrl: posterUrl.trim() || undefined,
        sharingConsentConfirmed: true,
      });
      setSelectedFile(null);
      await Promise.all([onMoviePublished(), loadFiles(search)]);
      onNotify(`Published "${title.trim()}" to Watch Party.`);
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
            Add a direct HTTPS video stream (MP4/WebM/MOV) or connect Google Drive with read-only
            permission to host synchronized watch parties inside Discord.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {!currentUser.driveConnected ? (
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
              <span>{connecting ? 'Connecting...' : 'Connect Google Drive'}</span>
            </button>
          ) : (
            <>
              <div className="text-right">
                <p className="text-xs font-bold text-[#1C1917]">
                  Connected · {currentUser.driveEmail}
                </p>
                <p className="text-xs text-[#57534E]">Read-only video streaming enabled</p>
              </div>
              <button
                type="button"
                onClick={() => loadFiles(search)}
                disabled={loading}
                aria-label="Refresh Google Drive video list"
                className="paper-btn-secondary inline-flex h-10 items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold whitespace-nowrap"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                <span>Refresh</span>
              </button>
              <button
                type="button"
                onClick={() => setConfirmDisconnect(true)}
                className="paper-btn-secondary inline-flex h-10 items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold text-[#B91C1C] whitespace-nowrap"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>Disconnect</span>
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
                onClick={async () => {
                  setConfirmDisconnect(false);
                  await onDisconnectGoogleDrive();
                }}
                className="paper-btn-primary rounded-xl px-4 py-2 text-sm font-bold"
              >
                Confirm Disconnect
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Direct Video URL Publisher (Works directly inside Discord without popups) */}
      <section className="paper-panel rounded-2xl p-5">
        <h2 className="font-display text-lg font-bold text-[#1C1917]">
          Add Direct Video URL (MP4 / WebM / MOV)
        </h2>
        <p className="mt-0.5 text-xs text-[#57534E]">
          Paste any direct HTTPS video file link to stream it through the Watch Party byte-range proxy.
        </p>
        <form onSubmit={handlePublishUrl} className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="url-video-title" className="block text-xs font-bold text-[#1C1917]">
              Title
            </label>
            <input
              id="url-video-title"
              type="text"
              required
              value={urlTitle}
              onChange={(e) => setUrlTitle(e.target.value)}
              placeholder="Movie or video title"
              className="paper-input mt-1 w-full rounded-xl px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label htmlFor="url-video-genre" className="block text-xs font-bold text-[#1C1917]">
              Genre
            </label>
            <select
              id="url-video-genre"
              value={urlGenre}
              onChange={(e) => setUrlGenre(e.target.value)}
              className="paper-input mt-1 w-full rounded-xl px-3 py-2 text-sm"
            >
              <option value="Independent">Independent</option>
              <option value="Animation">Animation</option>
              <option value="Sci-Fi">Sci-Fi</option>
              <option value="Fantasy">Fantasy</option>
              <option value="Documentary">Documentary</option>
              <option value="Classic">Classic</option>
            </select>
          </div>
          <div>
            <label htmlFor="url-video-link" className="block text-xs font-bold text-[#1C1917]">
              Direct HTTPS Video URL
            </label>
            <input
              id="url-video-link"
              type="url"
              required
              value={urlVideoLink}
              onChange={(e) => setUrlVideoLink(e.target.value)}
              placeholder="https://example.com/movie.mp4"
              className="paper-input mt-1 w-full rounded-xl px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label htmlFor="url-video-poster" className="block text-xs font-bold text-[#1C1917]">
              Poster Image URL (optional HTTPS)
            </label>
            <input
              id="url-video-poster"
              type="url"
              value={urlPoster}
              onChange={(e) => setUrlPoster(e.target.value)}
              placeholder="https://example.com/poster.jpg"
              className="paper-input mt-1 w-full rounded-xl px-3 py-2 text-sm"
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 sm:col-span-2">
            <label className="flex items-center gap-2 text-xs text-[#1C1917]">
              <input
                type="checkbox"
                checked={urlConsent}
                onChange={(e) => setUrlConsent(e.target.checked)}
                className="h-4 w-4 accent-[#E04332]"
              />
              <span>I confirm I have permission to stream this video URL.</span>
            </label>
            <button
              type="submit"
              disabled={urlSubmitting}
              className="paper-btn-primary inline-flex h-9 items-center gap-1.5 rounded-xl px-4 text-xs font-bold disabled:opacity-50"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{urlSubmitting ? 'Adding...' : 'Add to Library'}</span>
            </button>
          </div>
          {urlError && (
            <p className="text-xs font-semibold text-[#B91C1C] sm:col-span-2" role="alert">
              {urlError}
            </p>
          )}
        </form>
      </section>

      {/* Drive Video Browser */}
      <section className="space-y-4">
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

        {!currentUser.driveConnected ? (
          <div className="paper-card flex flex-col items-center justify-center rounded-2xl px-6 py-16 text-center">
            <HardDrive className="h-10 w-10 text-[#57534E]" aria-hidden="true" />
            <h3 className="mt-4 font-display text-xl font-bold text-[#1C1917]">
              No Google Drive Connected Yet
            </h3>
            <p className="mt-2 max-w-md text-sm text-[#57534E]">
              Sign in with Google to list video files from your Drive, view durations and file
              sizes, and publish films you have permission to share into Watch Party rooms.
            </p>
            <div className="mt-6 flex flex-wrap items-center justify-center gap-6 text-xs font-medium text-[#57534E]">
              <span className="inline-flex items-center gap-1.5 text-[#1C1917]">
                <ShieldCheck className="h-4 w-4 text-[#E04332]" aria-hidden="true" />
                <span>Read-only Drive permission</span>
              </span>
              <span>HTTP 206 byte-range seeking</span>
              <span>Explicit per-file sharing consent</span>
            </div>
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
      </section>

      {/* Your Published Movies */}
      <section className="space-y-4 border-t-2 border-dashed border-[#1C1917]/25 pt-8">
        <h2 className="font-display text-2xl font-bold tracking-tight text-[#1C1917]">
          Your Published Movies ({publishedMovies.length})
        </h2>
        {publishedMovies.length === 0 ? (
          <p className="text-sm text-[#57534E]">
            Movies you publish from Google Drive will appear here for one-click watch party hosting.
          </p>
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
                  <button
                    type="button"
                    onClick={() => onStartParty(movie)}
                    className="mt-2 inline-flex items-center gap-1 text-xs font-bold text-[#E04332] hover:text-[#1C1917]"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                    <span>Host Watch Party</span>
                  </button>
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
                <label htmlFor="pub-poster" className="block text-xs font-bold text-[#1C1917]">
                  Custom Poster URL (optional HTTPS)
                </label>
                <input
                  id="pub-poster"
                  type="url"
                  value={posterUrl}
                  onChange={(e) => setPosterUrl(e.target.value)}
                  placeholder="Uses Google Drive thumbnail automatically if blank"
                  className="paper-input mt-1.5 w-full rounded-xl px-3 py-2 text-sm placeholder:text-[#78716C]"
                />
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
