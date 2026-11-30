import { useState, type FormEvent } from 'react';
import { Bookmark, Check, Gamepad2, HardDrive, Shield, User } from 'lucide-react';
import type { MovieItem, UserProfile } from '../types';
import type { DiscordActivityContext } from '../lib/discord';
import { api } from '../lib/api';

interface ProfileViewProps {
  currentUser: UserProfile;
  discord: DiscordActivityContext;
  movies: MovieItem[];
  onProfileUpdated: (user: UserProfile) => void;
  onConnectGoogleDrive: () => Promise<void>;
  onConnectDiscordPopup: () => Promise<void>;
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
  onStartParty,
  onOpenWatchlist,
  onNotify,
}: ProfileViewProps) {
  const [displayName, setDisplayName] = useState(currentUser.displayName);
  const [saving, setSaving] = useState(false);

  const publishedCount = movies.filter((m) => m.publisherUserId === currentUser.id).length;
  const watchlistCount = movies.filter((m) => m.inWatchlist).length;
  const likedCount = movies.filter((m) => m.isLiked).length;
  const recentlyWatched = movies
    .filter((m) => m.watchedAt !== null)
    .sort((a, b) => (b.watchedAt ?? '').localeCompare(a.watchedAt ?? ''));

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

  return (
    <div className="mx-auto max-w-4xl space-y-8 px-4 py-8 sm:px-6 lg:px-8">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b-2 border-[#1C1917] pb-6">
        <div>
          <h1 className="font-display text-3xl font-extrabold tracking-tight text-[#1C1917] sm:text-4xl">
            Profile &amp; Accounts
          </h1>
          <p className="mt-1.5 text-sm text-[#57534E]">
            Manage your Watch Party display identity, Discord Authorized Activity link, and Google
            Drive library.
          </p>
        </div>

        <button
          type="button"
          onClick={onOpenWatchlist}
          className="paper-btn-mustard inline-flex h-10 items-center gap-1.5 rounded-xl px-4 text-xs font-bold whitespace-nowrap"
        >
          <Bookmark className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Saved Watchlist ({watchlistCount})</span>
        </button>
      </div>

      {/* Identity Form */}
      <section className="paper-panel rounded-2xl p-6">
        <div className="flex items-center gap-4">
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl border-2 border-[#1C1917] bg-[#F4B83A] font-display text-xl font-extrabold text-[#1C1917] shadow-[3px_3px_0px_#1C1917]">
            {currentUser.displayName.slice(0, 1).toUpperCase()}
          </div>
          <div>
            <h2 className="font-display text-xl font-bold text-[#1C1917]">
              {currentUser.displayName}
            </h2>
            <p className="text-xs text-[#57534E]">
              @{currentUser.username} · {publishedCount} published · {watchlistCount} saved ·{' '}
              {likedCount} liked
            </p>
          </div>
        </div>

        <form onSubmit={handleSaveName} className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-end">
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
      <section className="grid grid-cols-1 gap-5 md:grid-cols-2">
        {/* Discord Activity Status */}
        <div className="paper-card rounded-2xl p-6">
          <div className="flex items-center gap-2.5 text-[#1C1917]">
            <Gamepad2 className="h-5 w-5 text-[#E04332]" aria-hidden="true" />
            <h2 className="font-display text-lg font-bold">Discord Authorized Activity</h2>
          </div>

          <dl className="mt-4 space-y-2.5 text-xs">
            <div className="flex justify-between gap-2">
              <dt className="text-[#57534E]">Runtime Context</dt>
              <dd className="font-semibold text-[#1C1917]">
                {discord.inDiscord
                  ? `Discord (${discord.platform})`
                  : `Web Preview (${discord.platform})`}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-[#57534E]">Interactive Picture-in-Picture</dt>
              <dd className="font-semibold text-[#1C1917]">
                {discord.interactivePipEnabled
                  ? 'Enabled (use_interactive_pip)'
                  : discord.interactivePipSupported
                    ? 'Ready (Desktop supported)'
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
                {currentUser.discordConnected ? currentUser.discordUsername : 'Not linked yet'}
              </dd>
            </div>
          </dl>

          {!discord.inDiscord && !currentUser.discordConnected && (
            <button
              type="button"
              onClick={() => void onConnectDiscordPopup()}
              className="paper-btn-secondary mt-5 w-full rounded-xl px-4 py-2.5 text-xs font-bold"
            >
              Link Discord Account (OAuth2)
            </button>
          )}
        </div>

        {/* Google Drive Status */}
        <div className="paper-card rounded-2xl p-6">
          <div className="flex items-center gap-2.5 text-[#1C1917]">
            <HardDrive className="h-5 w-5 text-[#E04332]" aria-hidden="true" />
            <h2 className="font-display text-lg font-bold">Google Drive Source</h2>
          </div>

          <dl className="mt-4 space-y-2.5 text-xs">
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
            <button
              type="button"
              onClick={() => void onConnectGoogleDrive()}
              className="paper-btn-mustard mt-5 w-full rounded-xl px-4 py-2.5 text-xs font-bold"
            >
              Connect Google Drive
            </button>
          )}
        </div>
      </section>

      {/* Recently Watched */}
      <section className="paper-card rounded-2xl p-6">
        <div className="flex items-center gap-2 text-[#1C1917]">
          <User className="h-4 w-4 text-[#E04332]" aria-hidden="true" />
          <h2 className="font-display text-lg font-bold">Recently Watched</h2>
        </div>
        {recentlyWatched.length === 0 ? (
          <p className="mt-3 text-sm text-[#57534E]">
            Movies you play in watch parties will be tracked here so you can resume anytime.
          </p>
        ) : (
          <ul className="mt-4 divide-y divide-dashed divide-[#1C1917]/20">
            {recentlyWatched.slice(0, 5).map((movie) => (
              <li key={movie.id} className="flex items-center justify-between gap-4 py-3">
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
