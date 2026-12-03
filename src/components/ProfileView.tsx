import { useEffect, useState, type FormEvent } from 'react';
import { Bookmark, Check, Cpu, Gamepad2, HardDrive, LogOut, Shield, Trash2, User } from 'lucide-react';
import type { MovieItem, UserProfile, WatchHistoryEntry } from '../types';
import { resolveProxiedPath, type DiscordActivityContext } from '../lib/discord';
import { api } from '../lib/api';
import type { DriveDmRequestResult } from './DriveLibraryView';

interface ProfileViewProps {
  currentUser: UserProfile;
  discord: DiscordActivityContext;
  movies: MovieItem[];
  onProfileUpdated: (user: UserProfile) => void;
  onConnectGoogleDrive: () => Promise<void>;
  onConnectDiscordPopup: () => Promise<void>;
  onRequestDriveSetupDm: () => Promise<DriveDmRequestResult>;
  onLogout: () => Promise<void>;
  onStartParty: (movie: MovieItem) => void;
  onOpenWatchlist: () => void;
  onNotify: (msg: string) => void;
}

export function ProfileView({
  currentUser,
  discord,
  movies,
  onProfileUpdated,
  onConnectGoogleDrive,
  onConnectDiscordPopup,
  onRequestDriveSetupDm,
  onLogout,
  onStartParty,
  onOpenWatchlist,
  onNotify,
}: ProfileViewProps) {
  const [displayName, setDisplayName] = useState(currentUser.displayName);
  const [customMusicPref, setCustomMusicPref] = useState(
    () =>
      currentUser.customMusicPreference ??
      (typeof window !== 'undefined' ? window.localStorage.getItem('fc_custom_music_pref') ?? '' : '')
  );
  const [saving, setSaving] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [sendingDm, setSendingDm] = useState(false);
  const [dmResult, setDmResult] = useState<DriveDmRequestResult | null>(null);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [historyEntries, setHistoryEntries] = useState<WatchHistoryEntry[]>([]);

  useEffect(() => {
    void api
      .listWatchHistory()
      .then((res) => setHistoryEntries(res.history))
      .catch(() => {});
  }, [currentUser.id]);

  const publishedCount = movies.filter((m) => m.publisherUserId === currentUser.id).length;
  const watchlistCount = movies.filter((m) => m.inWatchlist).length;
  const likedCount = movies.filter((m) => m.isLiked).length;
  const recentlyWatched = movies
    .filter((m) => m.watchedAt !== null)
    .sort((a, b) => (b.watchedAt ?? '').localeCompare(a.watchedAt ?? ''));

  const detectedSystemLabel =
    discord.inDiscord && discord.sdkStatus === 'connected'
      ? 'Discord Activity'
      : discord.inDiscord
        ? 'Discord Activity (Guest)'
        : currentUser.provider === 'google' || currentUser.provider === 'firebase' || currentUser.provider === 'supabase'
          ? 'Google Account'
          : currentUser.provider === 'discord'
            ? 'Discord Account'
            : 'Guest Session';

  const handleSaveName = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = displayName.trim();
    if (trimmed.length < 2) {
      onNotify('Display name must be at least 2 characters.');
      return;
    }
    setSaving(true);
    try {
      const trimmedMusic = customMusicPref.trim();
      if (typeof window !== 'undefined') {
        if (trimmedMusic) {
          window.localStorage.setItem('fc_custom_music_pref', trimmedMusic);
        } else {
          window.localStorage.removeItem('fc_custom_music_pref');
        }
      }
      const res = await api.updateProfile(trimmed, trimmedMusic || null);
      onProfileUpdated({ ...res.user, customMusicPreference: trimmedMusic || null });
      onNotify('Profile preferences updated.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to update display name.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-6 px-4 py-6 sm:px-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b-2 border-[#1C1917] pb-5">
        <div>
          <h1 className="font-display text-2xl font-extrabold tracking-tight text-[#1C1917] sm:text-3xl">
            Profile &amp; Accounts
          </h1>
          <p className="mt-1 text-xs text-[#57534E] sm:text-sm">
            Detected runtime identity, Discord Activity SDK status, and connected media sources.
          </p>
        </div>

        <button
          type="button"
          onClick={onOpenWatchlist}
          className="paper-btn-mustard inline-flex h-9 items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold whitespace-nowrap"
        >
          <Bookmark className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Saved Watchlist ({watchlistCount})</span>
        </button>
      </div>

      {/* Identity Form + Avatar */}
      <section className="paper-panel rounded-2xl p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3.5">
            {currentUser.avatarUrl && !avatarFailed ? (
              <img
                src={resolveProxiedPath(currentUser.avatarUrl)}
                alt={currentUser.displayName}
                onError={() => setAvatarFailed(true)}
                className="h-14 w-14 rounded-2xl border-2 border-[#1C1917] object-cover shadow-[3px_3px_0px_#1C1917]"
              />
            ) : (
              <div className="flex h-14 w-14 items-center justify-center rounded-2xl border-2 border-[#1C1917] bg-[#F4B83A] font-display text-xl font-extrabold text-[#1C1917] shadow-[3px_3px_0px_#1C1917]">
                {currentUser.displayName.slice(0, 1).toUpperCase()}
              </div>
            )}
            <div>
              <h2 className="font-display text-lg font-bold text-[#1C1917] sm:text-xl">
                {currentUser.displayName}
              </h2>
              <p className="text-xs text-[#57534E]">
                @{currentUser.username} · {publishedCount} published · {watchlistCount} saved ·{' '}
                {likedCount} liked
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-xl border-2 border-[#1C1917] bg-[#F3ECDE] px-3 py-1.5 text-xs font-bold text-[#1C1917]">
              <Cpu className="h-3.5 w-3.5 text-[#E04332]" aria-hidden="true" />
              <span>Account: {detectedSystemLabel}</span>
            </span>
            {currentUser.provider !== 'guest' && (
              <button
                type="button"
                disabled={loggingOut}
                onClick={async () => {
                  setLoggingOut(true);
                  try {
                    await onLogout();
                  } finally {
                    setLoggingOut(false);
                  }
                }}
                className="paper-btn-secondary inline-flex h-8 items-center gap-1.5 rounded-xl px-3 text-xs font-bold text-[#B91C1C] disabled:opacity-60"
              >
                <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{loggingOut ? 'Logging out...' : 'Logout'}</span>
              </button>
            )}
          </div>
        </div>

        <form onSubmit={handleSaveName} className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-12 sm:items-end">
          <div className="sm:col-span-5">
            <label htmlFor="profile-display-name" className="block text-xs font-bold text-[#1C1917]">
              Display Name in Watch Rooms &amp; Chat
            </label>
            <input
              id="profile-display-name"
              type="text"
              minLength={2}
              maxLength={32}
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className="paper-input mt-1.5 w-full rounded-xl px-3 py-2 text-sm"
            />
          </div>
          <div className="sm:col-span-5">
            <label htmlFor="profile-music-pref" className="block text-xs font-bold text-[#1C1917]">
              Ambient Music Preference (Optional, never plays over movies)
            </label>
            <input
              id="profile-music-pref"
              type="text"
              maxLength={120}
              placeholder="e.g. Lo-Fi Cinema, Synthwave, Off"
              value={customMusicPref}
              onChange={(e) => setCustomMusicPref(e.target.value)}
              className="paper-input mt-1.5 w-full rounded-xl px-3 py-2 text-sm"
            />
          </div>
          <div className="sm:col-span-2">
            <button
              type="submit"
              disabled={saving}
              className="paper-btn-primary inline-flex h-10 w-full items-center justify-center gap-1.5 rounded-xl px-4 text-xs font-bold disabled:opacity-50 whitespace-nowrap"
            >
              <Check className="h-4 w-4" aria-hidden="true" />
              <span>{saving ? 'Saving...' : 'Save'}</span>
            </button>
          </div>
        </form>
      </section>

      {/* Connected Integrations */}
      <section className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {/* Discord Activity Status */}
        <div className="paper-card rounded-2xl p-5">
          <div className="flex items-center gap-2.5 text-[#1C1917]">
            <Gamepad2 className="h-5 w-5 text-[#E04332]" aria-hidden="true" />
            <h2 className="font-display text-base font-bold">Discord SDK &amp; Activity</h2>
          </div>

          <dl className="mt-3.5 space-y-2 text-xs">
            <div className="flex justify-between gap-2">
              <dt className="text-[#57534E]">Detected Environment</dt>
              <dd className="font-semibold text-[#1C1917]">
                {discord.inDiscord
                  ? `Discord Activity (${discord.platform})`
                  : `Standalone Browser (${discord.platform})`}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-[#57534E]">Discord SDK</dt>
              <dd className="font-semibold text-[#1C1917]">
                {discord.sdkStatus === 'connected'
                  ? 'Connected'
                  : discord.inDiscord
                    ? 'Iframe Active (Syncing)'
                    : 'Not in Discord Frame'}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-[#57534E]">Interactive PiP</dt>
              <dd className="font-semibold text-[#1C1917]">
                {discord.interactivePipEnabled
                  ? 'Enabled'
                  : discord.interactivePipSupported
                    ? 'Desktop supported'
                    : 'Mobile fallback mode'}
              </dd>
            </div>
            {discord.instanceId && (
              <div className="flex justify-between gap-2">
                <dt className="text-[#57534E]">Activity Instance</dt>
                <dd className="font-mono text-[#1C1917]">{discord.instanceId.slice(0, 14)}…</dd>
              </div>
            )}
            <div className="flex justify-between gap-2">
              <dt className="text-[#57534E]">Discord Account</dt>
              <dd className="font-semibold text-[#1C1917]">
                {currentUser.discordConnected
                  ? currentUser.discordUsername
                  : discord.user
                    ? discord.user.globalName || discord.user.username
                    : 'Not linked yet'}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-[#57534E]">Bot DM Authorization</dt>
              <dd className="font-semibold text-[#1C1917]">
                {currentUser.dmAuthorized || dmResult?.dmAuthorized
                  ? 'Authorized'
                  : 'Required for Bot DMs'}
              </dd>
            </div>
          </dl>

          {!discord.inDiscord && !currentUser.discordConnected && (
            <button
              type="button"
              onClick={() => void onConnectDiscordPopup()}
              className="paper-btn-secondary mt-4 w-full rounded-xl px-4 py-2 text-xs font-bold"
            >
              Log In with Discord Account (OAuth2)
            </button>
          )}
        </div>

        {/* Google Drive Status */}
        <div className="paper-card rounded-2xl p-5">
          <div className="flex items-center gap-2.5 text-[#1C1917]">
            <HardDrive className="h-5 w-5 text-[#E04332]" aria-hidden="true" />
            <h2 className="font-display text-base font-bold">Google Drive Source</h2>
          </div>

          <dl className="mt-3.5 space-y-2 text-xs">
            <div className="flex justify-between gap-2">
              <dt className="text-[#57534E]">Status</dt>
              <dd className="font-semibold text-[#1C1917]">
                {currentUser.driveConnected
                  ? 'Connected'
                  : currentUser.driveStatus === 'expired'
                    ? 'Expired — Reauthorization Required'
                    : 'Not connected'}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-[#57534E]">Google Account</dt>
              <dd className="truncate font-semibold text-[#1C1917]">
                {currentUser.driveEmail ?? '—'}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-[#57534E]">Streaming Security</dt>
              <dd className="inline-flex items-center gap-1 font-semibold text-[#1C1917]">
                <Shield className="h-3.5 w-3.5 text-[#E04332]" aria-hidden="true" />
                <span>Server byte-range proxy</span>
              </dd>
            </div>
          </dl>

          {!currentUser.driveConnected && (
            <div className="mt-4 flex flex-col gap-2">
              <button
                type="button"
                disabled={sendingDm}
                onClick={async () => {
                  setSendingDm(true);
                  try {
                    const res = await onRequestDriveSetupDm();
                    setDmResult(res);
                  } finally {
                    setSendingDm(false);
                  }
                }}
                className="paper-btn-primary w-full rounded-xl px-4 py-2 text-xs font-bold disabled:opacity-60"
              >
                {sendingDm ? 'Sending Discord Bot DM...' : 'Send Drive Setup Link in Bot DM'}
              </button>
              <button
                type="button"
                onClick={() => void onConnectGoogleDrive()}
                className="paper-btn-mustard w-full rounded-xl px-4 py-2 text-xs font-bold"
              >
                Connect Google Drive (Browser)
              </button>
            </div>
          )}
          {dmResult && !dmResult.dmAuthorized && dmResult.authorizeBotUrl && (
            <a
              href={dmResult.authorizeBotUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="paper-btn-secondary mt-2 inline-flex w-full items-center justify-center rounded-xl px-4 py-2 text-xs font-bold"
            >
              Authorize Discord Bot for Direct Messages
            </a>
          )}
        </div>
      </section>

      {/* Recently Watched / Watch History */}
      <section className="paper-card rounded-2xl p-5">
        <div className="flex items-center gap-2 text-[#1C1917]">
          <User className="h-4 w-4 text-[#E04332]" aria-hidden="true" />
          <h2 className="font-display text-base font-bold">Watch History</h2>
        </div>
        {historyEntries.length === 0 && recentlyWatched.length === 0 ? (
          <p className="mt-2.5 text-sm text-[#57534E]">
            Movies you play in watch parties will be tracked here separately from published films.
          </p>
        ) : historyEntries.length > 0 ? (
          <ul className="mt-3 divide-y divide-dashed divide-[#1C1917]/20">
            {historyEntries.slice(0, 8).map((entry) => {
              const linkedMovie = movies.find((m) => m.id === entry.movieId);
              return (
                <li key={entry.id} className="flex items-center justify-between gap-4 py-2.5">
                  <div className="min-w-0">
                    <p className="truncate font-display text-sm font-bold text-[#1C1917]">
                      {entry.movieTitle}
                    </p>
                    <p className="text-xs text-[#57534E]">
                      {entry.movieGenre} · Watched{' '}
                      {new Date(entry.joinedAt).toLocaleDateString()}
                      {entry.completed ? ' · Completed' : ''}
                    </p>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    {linkedMovie && (
                      <button
                        type="button"
                        onClick={() => onStartParty(linkedMovie)}
                        className="text-xs font-bold text-[#E04332] underline decoration-2 underline-offset-4 hover:text-[#1C1917] whitespace-nowrap"
                      >
                        Watch Again
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label={`Remove ${entry.movieTitle} from watch history`}
                      onClick={async () => {
                        try {
                          await api.deleteWatchHistory(entry.id);
                          setHistoryEntries((prev) => prev.filter((x) => x.id !== entry.id));
                          onNotify('Removed entry from watch history.');
                        } catch {
                          onNotify('Unable to delete watch history entry.');
                        }
                      }}
                      className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-transparent text-[#57534E] hover:border-[#1C1917] hover:bg-[#F3ECDE] hover:text-[#B91C1C]"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <ul className="mt-3 divide-y divide-dashed divide-[#1C1917]/20">
            {recentlyWatched.slice(0, 5).map((movie) => (
              <li key={movie.id} className="flex items-center justify-between gap-4 py-2.5">
                <div className="min-w-0">
                  <p className="truncate font-display text-sm font-bold text-[#1C1917]">
                    {movie.title}
                  </p>
                  <p className="text-xs text-[#57534E]">
                    {movie.genre} · Watched{' '}
                    {movie.watchedAt ? new Date(movie.watchedAt).toLocaleDateString() : ''}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onStartParty(movie)}
                  className="text-xs font-bold text-[#E04332] underline decoration-2 underline-offset-4 hover:text-[#1C1917] whitespace-nowrap"
                >
                  Watch Again
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
