import { useState, type FormEvent } from 'react';
import { Bookmark, Check, Cpu, Gamepad2, HardDrive, RefreshCw, Shield, User } from 'lucide-react';
import type { MovieItem, UserProfile } from '../types';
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
  onSignOutSupabase?: () => Promise<void>;
  onRetryDiscordSdk?: () => Promise<void>;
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
  onSignOutSupabase,
  onRetryDiscordSdk,
  onStartParty,
  onOpenWatchlist,
  onNotify,
}: ProfileViewProps) {
  const [displayName, setDisplayName] = useState(currentUser.displayName);
  const [saving, setSaving] = useState(false);
  const [retryingSdk, setRetryingSdk] = useState(false);
  const [sendingDm, setSendingDm] = useState(false);
  const [dmResult, setDmResult] = useState<DriveDmRequestResult | null>(null);
  const [avatarFailed, setAvatarFailed] = useState(false);

  const publishedCount = movies.filter((m) => m.publisherUserId === currentUser.id).length;
  const watchlistCount = movies.filter((m) => m.inWatchlist).length;
  const likedCount = movies.filter((m) => m.isLiked).length;
  const recentlyWatched = movies
    .filter((m) => m.watchedAt !== null)
    .sort((a, b) => (b.watchedAt ?? '').localeCompare(a.watchedAt ?? ''));

  const detectedSystemLabel =
    discord.inDiscord && discord.sdkStatus === 'connected'
      ? 'Discord SDK (Connected)'
      : discord.inDiscord
        ? 'Discord Iframe (Guest Session)'
        : currentUser.provider === 'supabase'
          ? 'Supabase Auth'
          : currentUser.provider === 'discord'
            ? 'Discord OAuth2 (Web)'
            : currentUser.provider === 'firebase'
              ? 'Google / Firebase Auth'
              : 'Web Guest Session';

  const handleSaveName = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = displayName.trim();
    if (trimmed.length < 2) {
      onNotify('Display name must be at least 2 characters.');
      return;
    }
    setSaving(true);
    try {
      const res = await api.updateProfile(trimmed);
      onProfileUpdated(res.user);
      onNotify('Display name updated.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to update display name.');
    } finally {
      setSaving(false);
    }
  };

  const handleRetrySdk = async () => {
    if (!onRetryDiscordSdk) return;
    setRetryingSdk(true);
    try {
      await onRetryDiscordSdk();
    } finally {
      setRetryingSdk(false);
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

          <span className="inline-flex items-center gap-1.5 rounded-xl border-2 border-[#1C1917] bg-[#F3ECDE] px-3 py-1.5 text-xs font-bold text-[#1C1917]">
            <Cpu className="h-3.5 w-3.5 text-[#E04332]" aria-hidden="true" />
            <span>Detected: {detectedSystemLabel}</span>
          </span>
          {currentUser.provider === 'supabase' && onSignOutSupabase && (
            <button
              type="button"
              onClick={() => void onSignOutSupabase()}
              className="paper-btn-secondary inline-flex h-8 items-center rounded-xl px-3 text-xs font-bold text-[#B91C1C]"
            >
              Sign Out
            </button>
          )}
        </div>

        <form onSubmit={handleSaveName} className="mt-5 flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="flex-1">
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
          <button
            type="submit"
            disabled={saving}
            className="paper-btn-primary inline-flex h-10 items-center justify-center gap-1.5 rounded-xl px-5 text-xs font-bold disabled:opacity-50 whitespace-nowrap"
          >
            <Check className="h-4 w-4" aria-hidden="true" />
            <span>{saving ? 'Saving...' : 'Save Name'}</span>
          </button>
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

          {discord.inDiscord && !currentUser.discordConnected && discord.error && (
            <p className="mt-3 rounded-xl border border-[#B91C1C]/40 bg-[#FEE2E2] px-3 py-2 text-[11px] font-semibold text-[#7F1D1D]">
              Discord SDK note: {discord.error}
            </p>
          )}

          {discord.inDiscord && discord.sdkStatus !== 'connected' && onRetryDiscordSdk && (
            <button
              type="button"
              onClick={() => void handleRetrySdk()}
              disabled={retryingSdk}
              className="paper-btn-mustard mt-3 inline-flex w-full items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${retryingSdk ? 'animate-spin' : ''}`} />
              <span>
                {retryingSdk ? 'Authorizing Discord Account...' : 'Authorize & Connect Discord'}
              </span>
            </button>
          )}

          {(!currentUser.discordConnected || !currentUser.dmAuthorized) && (
            <div className="mt-2.5 flex flex-col gap-2">
              {!currentUser.discordConnected && !discord.inDiscord && (
                <button
                  type="button"
                  onClick={() => void onConnectDiscordPopup()}
                  className="paper-btn-secondary w-full rounded-xl px-4 py-2 text-xs font-bold"
                >
                  Log In with Discord Account (OAuth2)
                </button>
              )}
              <button
                type="button"
                onClick={async () => {
                  try {
                    const { url } = await api.getBotAuthorizeUrl();
                    window.open(url, '_blank', 'noopener,noreferrer');
                  } catch (err) {
                    onNotify(
                      err instanceof Error ? err.message : 'Unable to load Bot DM authorization URL.'
                    );
                  }
                }}
                className="paper-btn-secondary w-full rounded-xl px-4 py-2 text-xs font-bold"
              >
                Authorize Discord Account + Allow Bot DMs
              </button>
            </div>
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
                {currentUser.driveConnected ? 'Connected' : 'Not connected'}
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

      {/* Recently Watched */}
      <section className="paper-card rounded-2xl p-5">
        <div className="flex items-center gap-2 text-[#1C1917]">
          <User className="h-4 w-4 text-[#E04332]" aria-hidden="true" />
          <h2 className="font-display text-base font-bold">Recently Watched</h2>
        </div>
        {recentlyWatched.length === 0 ? (
          <p className="mt-2.5 text-sm text-[#57534E]">
            Movies you play in watch parties will be tracked here so you can resume anytime.
          </p>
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
