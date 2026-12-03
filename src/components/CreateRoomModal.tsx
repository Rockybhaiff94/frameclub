import { useMemo, useState, type FormEvent } from 'react';
import {
  Check,
  Copy,
  Globe,
  Headphones,
  Link2,
  Lock,
  Search,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import type { MovieItem, UserProfile } from '../types';
import type { DiscordActivityContext } from '../lib/discord';
import {
  extractAvailableAuthors,
  filterAuthors,
  filterMoviesBySearchAndAuthor,
  sanitizeCustomRoomCode,
} from '../lib/sessionLifecycle';
import { formatTimecode } from '../lib/syncEngine';
import { MediaPoster } from './MediaPoster';

interface CreateRoomModalProps {
  movies: MovieItem[];
  currentUser: UserProfile;
  discord: DiscordActivityContext;
  initialMovieId?: number | null;
  onClose: () => void;
  onCreate: (payload: {
    movieId: number;
    movieToken?: string;
    name: string;
    customCode?: string;
    visibility: 'public' | 'private';
    accessMode: 'open' | 'approval' | 'invite_only';
    password: string;
    allowMemberInvites: boolean;
    allowCallMembers: boolean;
    allowedCallMemberIds: string[];
  }) => Promise<void>;
}

export function CreateRoomModal({
  movies,
  currentUser,
  discord,
  initialMovieId,
  onClose,
  onCreate,
}: CreateRoomModalProps) {
  const defaultId = initialMovieId ?? movies[0]?.id ?? 0;
  const [movieId, setMovieId] = useState<number>(defaultId);
  const [movieQuery, setMovieQuery] = useState('');
  const [authorQuery, setAuthorQuery] = useState('');
  const [selectedAuthor, setSelectedAuthor] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [customSlugInput, setCustomSlugInput] = useState('');
  const [copiedPreviewLink, setCopiedPreviewLink] = useState(false);

  const [visibility, setVisibility] = useState<'public' | 'private'>('public');
  const [accessMode, setAccessMode] = useState<'open' | 'approval' | 'invite_only'>('open');
  const [password, setPassword] = useState('');
  const [allowMemberInvites, setAllowMemberInvites] = useState(true);

  const [allowCallMembers, setAllowCallMembers] = useState(true);
  const [selectedCallMemberIds, setSelectedCallMemberIds] = useState<string[]>(() =>
    discord.participants.map((p) => p.id)
  );

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const allAuthors = useMemo(() => extractAvailableAuthors(movies), [movies]);
  const visibleAuthors = useMemo(
    () => filterAuthors(allAuthors, authorQuery),
    [allAuthors, authorQuery]
  );
  const filteredMovies = useMemo(
    () => filterMoviesBySearchAndAuthor(movies, movieQuery, selectedAuthor),
    [movies, movieQuery, selectedAuthor]
  );

  const selectedMovie = movies.find((m) => m.id === movieId) ?? null;
  const sanitizedCode = useMemo(
    () => sanitizeCustomRoomCode(customSlugInput),
    [customSlugInput]
  );
  const previewShareUrl = useMemo(() => {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const codePreview = sanitizedCode || 'AUTO-GENERATED';
    return `${origin}/?room=${codePreview}`;
  }, [sanitizedCode]);

  const toggleCallMember = (memberId: string) => {
    setSelectedCallMemberIds((prev) =>
      prev.includes(memberId) ? prev.filter((id) => id !== memberId) : [...prev, memberId]
    );
  };

  const handleCopyPreviewLink = async () => {
    if (!sanitizedCode) return;
    try {
      await navigator.clipboard.writeText(previewShareUrl);
      setCopiedPreviewLink(true);
      setTimeout(() => setCopiedPreviewLink(false), 1800);
    } catch {
      // Clipboard restricted in iframe
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!movieId || !selectedMovie) {
      setError('Search and click a movie to host your watch party.');
      return;
    }
    if (customSlugInput.trim() && !sanitizedCode) {
      setError('Custom link code must be 3–24 letters, numbers, or dashes.');
      return;
    }

    setError(null);
    setSubmitting(true);
    try {
      await onCreate({
        movieId,
        movieToken: selectedMovie.movieToken,
        name: name.trim() || `${selectedMovie.title} Watch Party`,
        customCode: sanitizedCode || undefined,
        visibility,
        accessMode: visibility === 'private' ? 'invite_only' : accessMode,
        password: password.trim(),
        allowMemberInvites,
        allowCallMembers,
        allowedCallMemberIds: allowCallMembers ? selectedCallMemberIds : [],
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create watch party.');
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1917]/60 p-3 sm:p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-room-title"
    >
      <div className="paper-panel flex max-h-[92vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-4 border-b-2 border-[#1C1917] bg-[#FFFDF8] px-6 py-4">
          <div>
            <h2
              id="create-room-title"
              className="font-display text-2xl font-bold tracking-tight text-[#1C1917]"
            >
              Start a Watch Party
            </h2>
            <p className="text-xs text-[#57534E]">
              Search movies &amp; available authors, set your room link, and grant direct call access.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close create watch party dialog"
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border-2 border-transparent text-[#57534E] transition-colors hover:border-[#1C1917] hover:bg-[#F3ECDE] hover:text-[#1C1917]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Scrollable Form Body */}
        <form onSubmit={handleSubmit} className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
          {/* 1. Search Movies & Available Authors */}
          <div className="space-y-3 rounded-2xl border-2 border-[#1C1917]/25 bg-[#FAF6EE] p-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="host-movie-search" className="block text-xs font-bold text-[#1C1917]">
                  Search Movies
                </label>
                <div className="relative mt-1.5">
                  <Search
                    className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#57534E]"
                    aria-hidden="true"
                  />
                  <input
                    id="host-movie-search"
                    type="search"
                    value={movieQuery}
                    onChange={(e) => setMovieQuery(e.target.value)}
                    placeholder="Search title, genre, or synopsis..."
                    className="paper-input w-full rounded-xl py-2 pl-9 pr-3 text-sm placeholder:text-[#78716C]"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="host-author-search" className="block text-xs font-bold text-[#1C1917]">
                  Search Available Authors
                </label>
                <div className="relative mt-1.5">
                  <UserCheck
                    className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#57534E]"
                    aria-hidden="true"
                  />
                  <input
                    id="host-author-search"
                    type="search"
                    value={authorQuery}
                    onChange={(e) => setAuthorQuery(e.target.value)}
                    placeholder="Filter by publisher or author..."
                    className="paper-input w-full rounded-xl py-2 pl-9 pr-3 text-sm placeholder:text-[#78716C]"
                  />
                </div>
              </div>
            </div>

            {/* Available Authors Selector Row */}
            <div>
              <p className="text-[11px] font-bold uppercase tracking-wider text-[#57534E]">
                Available Authors ({visibleAuthors.length})
              </p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => setSelectedAuthor(null)}
                  aria-pressed={selectedAuthor === null}
                  className={`rounded-lg border-2 px-2.5 py-1 text-xs font-bold transition-all ${
                    selectedAuthor === null
                      ? 'border-[#1C1917] bg-[#F4B83A] text-[#1C1917] shadow-[2px_2px_0px_#1C1917]'
                      : 'border-[#1C1917]/25 bg-[#FFFDF8] text-[#57534E] hover:border-[#1C1917] hover:text-[#1C1917]'
                  }`}
                >
                  All Authors ({movies.length})
                </button>
                {visibleAuthors.map((author) => {
                  const active = selectedAuthor === author.name;
                  return (
                    <button
                      key={author.name}
                      type="button"
                      onClick={() => setSelectedAuthor(active ? null : author.name)}
                      aria-pressed={active}
                      className={`rounded-lg border-2 px-2.5 py-1 text-xs font-bold transition-all ${
                        active
                          ? 'border-[#1C1917] bg-[#F4B83A] text-[#1C1917] shadow-[2px_2px_0px_#1C1917]'
                          : 'border-[#1C1917]/25 bg-[#FFFDF8] text-[#57534E] hover:border-[#1C1917] hover:text-[#1C1917]'
                      }`}
                    >
                      {author.name} ({author.movieCount})
                    </button>
                  );
                })}
                {visibleAuthors.length === 0 && (
                  <span className="text-xs text-[#57534E]">No authors match "{authorQuery}".</span>
                )}
              </div>
            </div>

            {/* Searchable Clickable Movie Cards */}
            <div>
              <div className="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider text-[#57534E]">
                <span>Select Movie to Host ({filteredMovies.length})</span>
                {selectedMovie && (
                  <span className="truncate font-sans normal-case text-[#E04332]">
                    Selected: {selectedMovie.title}
                  </span>
                )}
              </div>

              {filteredMovies.length === 0 ? (
                <div className="mt-2 rounded-xl border-2 border-dashed border-[#1C1917]/25 bg-[#FFFDF8] px-4 py-6 text-center text-xs text-[#57534E]">
                  No movies match your search. Clear filters to view all available titles.
                </div>
              ) : (
                <div
                  role="listbox"
                  aria-label="Available movies to host"
                  className="mt-2 grid max-h-48 grid-cols-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2"
                >
                  {filteredMovies.map((m) => {
                    const isSelected = m.id === movieId;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        onClick={() => setMovieId(m.id)}
                        className={`flex items-center gap-2.5 rounded-xl border-2 p-2 text-left transition-all ${
                          isSelected
                            ? 'border-[#1C1917] bg-[#F4B83A]/35 shadow-[3px_3px_0px_#1C1917]'
                            : 'border-[#1C1917]/20 bg-[#FFFDF8] hover:border-[#1C1917]'
                        }`}
                      >
                        <div className="h-12 w-16 shrink-0 overflow-hidden rounded-lg border-2 border-[#1C1917] bg-[#1C1917]">
                          <MediaPoster
                            src={m.posterUrl}
                            alt=""
                            className="h-full w-full object-cover"
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-display text-xs font-bold text-[#1C1917]">
                            {m.title}
                          </p>
                          <p className="truncate text-[11px] text-[#57534E]">
                            {m.publisherName} · {m.genre}
                          </p>
                          <p className="font-mono text-[10px] tabular-nums text-[#78716C]">
                            {formatTimecode(m.durationSec)} ·{' '}
                            {m.sourceType === 'drive' ? 'Google Drive' : 'Open Cinema'}
                          </p>
                        </div>
                        {isSelected && (
                          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2 border-[#1C1917] bg-[#E04332] text-[#FFFDF8]">
                            <Check className="h-3.5 w-3.5" aria-hidden="true" />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* 2. Room Title & Custom Invite Link */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="room-name-input" className="block text-xs font-bold text-[#1C1917]">
                Room Title
              </label>
              <input
                id="room-name-input"
                type="text"
                maxLength={80}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={
                  selectedMovie ? `${selectedMovie.title} Screening` : 'Friday Night Screening'
                }
                className="paper-input mt-1.5 w-full rounded-xl px-3 py-2.5 text-sm placeholder:text-[#78716C]"
              />
            </div>

            <div>
              <label htmlFor="room-custom-link-input" className="block text-xs font-bold text-[#1C1917]">
                Custom Invite Link Code (optional)
              </label>
              <div className="relative mt-1.5">
                <Link2
                  className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#57534E]"
                  aria-hidden="true"
                />
                <input
                  id="room-custom-link-input"
                  type="text"
                  maxLength={28}
                  value={customSlugInput}
                  onChange={(e) => setCustomSlugInput(e.target.value)}
                  placeholder="e.g. FRIDAY-NOIR"
                  className="paper-input w-full rounded-xl py-2.5 pl-9 pr-3 font-mono text-sm uppercase placeholder:font-sans placeholder:normal-case placeholder:text-[#78716C]"
                />
              </div>
            </div>
          </div>

          {/* Shareable Link Preview Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border-2 border-dashed border-[#1C1917]/30 bg-[#F3ECDE] px-3.5 py-2.5">
            <div className="min-w-0 flex-1">
              <p className="text-[11px] font-bold text-[#1C1917]">Room Invite Link Preview</p>
              <p className="truncate font-mono text-xs text-[#57534E]">{previewShareUrl}</p>
            </div>
            <button
              type="button"
              disabled={!sanitizedCode}
              onClick={handleCopyPreviewLink}
              className="paper-btn-secondary inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-bold disabled:opacity-45 whitespace-nowrap"
            >
              {copiedPreviewLink ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              <span>{copiedPreviewLink ? 'Copied' : 'Copy Link'}</span>
            </button>
          </div>

          {/* 3. Direct Access for Members on This Call */}
          <div className="rounded-2xl border-2 border-[#1C1917]/25 bg-[#FAF6EE] p-4">
            <div className="flex items-start justify-between gap-3">
              <label className="flex cursor-pointer items-start gap-2.5 text-xs text-[#1C1917]">
                <input
                  type="checkbox"
                  checked={allowCallMembers}
                  onChange={(e) => setAllowCallMembers(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded accent-[#E04332]"
                />
                <span>
                  <span className="flex items-center gap-1.5 font-bold text-[#1C1917]">
                    <Headphones className="h-3.5 w-3.5 text-[#E04332]" aria-hidden="true" />
                    <span>Give direct access to members on this call</span>
                  </span>
                  <span className="mt-0.5 block text-[11px] text-[#57534E]">
                    Members currently in your Discord voice channel can enter directly without a
                    passcode or approval queue.
                  </span>
                </span>
              </label>
            </div>

            {allowCallMembers && (
              <div className="mt-3 border-t border-dashed border-[#1C1917]/20 pt-3">
                {discord.participants.length > 0 ? (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between text-[11px] font-bold text-[#57534E]">
                      <span className="inline-flex items-center gap-1">
                        <Users className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>
                          Members in Call ({selectedCallMemberIds.length}/{discord.participants.length}{' '}
                          authorized)
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedCallMemberIds(
                            selectedCallMemberIds.length === discord.participants.length
                              ? []
                              : discord.participants.map((p) => p.id)
                          )
                        }
                        className="text-[#E04332] hover:underline"
                      >
                        {selectedCallMemberIds.length === discord.participants.length
                          ? 'Clear all'
                          : 'Select all'}
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {discord.participants.map((member) => {
                        const checked = selectedCallMemberIds.includes(member.id);
                        return (
                          <button
                            key={member.id}
                            type="button"
                            onClick={() => toggleCallMember(member.id)}
                            aria-pressed={checked}
                            className={`inline-flex items-center gap-1.5 rounded-lg border-2 px-2.5 py-1 text-xs font-bold transition-all ${
                              checked
                                ? 'border-[#1C1917] bg-[#F4B83A] text-[#1C1917] shadow-[2px_2px_0px_#1C1917]'
                                : 'border-[#1C1917]/25 bg-[#FFFDF8] text-[#57534E]'
                            }`}
                          >
                            {checked && <Check className="h-3 w-3" aria-hidden="true" />}
                            <span>{member.globalName || member.username}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <p className="text-[11px] text-[#57534E]">
                    Active call sync enabled for <span className="font-semibold text-[#1C1917]">{currentUser.displayName}</span>.
                    When launched inside a Discord voice channel, all call members automatically appear here for one-click access.
                  </p>
                )}
              </div>
            )}
          </div>

          {/* 4. Room Visibility, Entry Policy & Passcode */}
          <fieldset>
            <legend className="text-xs font-bold text-[#1C1917]">Room Visibility</legend>
            <div className="mt-1.5 grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => {
                  setVisibility('public');
                  if (accessMode === 'invite_only') setAccessMode('open');
                }}
                aria-pressed={visibility === 'public'}
                className={`flex items-center justify-center gap-2 rounded-xl border-2 px-3 py-2.5 text-sm font-bold transition-all ${
                  visibility === 'public'
                    ? 'border-[#1C1917] bg-[#F4B83A] text-[#1C1917] shadow-[3px_3px_0px_#1C1917]'
                    : 'border-[#1C1917]/30 bg-[#FAF6EE] text-[#57534E] hover:border-[#1C1917] hover:text-[#1C1917]'
                }`}
              >
                <Globe className="h-4 w-4" aria-hidden="true" />
                <span>Public Room</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setVisibility('private');
                  setAccessMode('invite_only');
                }}
                aria-pressed={visibility === 'private'}
                className={`flex items-center justify-center gap-2 rounded-xl border-2 px-3 py-2.5 text-sm font-bold transition-all ${
                  visibility === 'private'
                    ? 'border-[#1C1917] bg-[#F4B83A] text-[#1C1917] shadow-[3px_3px_0px_#1C1917]'
                    : 'border-[#1C1917]/30 bg-[#FAF6EE] text-[#57534E] hover:border-[#1C1917] hover:text-[#1C1917]'
                }`}
              >
                <Lock className="h-4 w-4" aria-hidden="true" />
                <span>Private Room</span>
              </button>
            </div>
          </fieldset>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {visibility === 'public' && (
              <div>
                <label htmlFor="room-access-select" className="block text-xs font-bold text-[#1C1917]">
                  Public Entry Policy
                </label>
                <select
                  id="room-access-select"
                  value={accessMode}
                  onChange={(e) => setAccessMode(e.target.value as 'open' | 'approval')}
                  className="paper-input mt-1.5 w-full rounded-xl px-3 py-2.5 text-sm"
                >
                  <option value="open">Open Access — Join immediately</option>
                  <option value="approval">Host Approval — Request to enter</option>
                </select>
              </div>
            )}

            <div className={visibility === 'private' ? 'sm:col-span-2' : ''}>
              <label htmlFor="room-password-input" className="block text-xs font-bold text-[#1C1917]">
                Optional Room Passcode
              </label>
              <input
                id="room-password-input"
                type="password"
                maxLength={40}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Leave blank for open or invite-link access"
                className="paper-input mt-1.5 w-full rounded-xl px-3 py-2.5 text-sm placeholder:text-[#78716C]"
              />
            </div>
          </div>

          <label className="flex items-center gap-2.5 text-xs font-medium text-[#1C1917]">
            <input
              type="checkbox"
              checked={allowMemberInvites}
              onChange={(e) => setAllowMemberInvites(e.target.checked)}
              className="h-4 w-4 rounded accent-[#E04332]"
            />
            <span>Allow room participants to generate invite links</span>
          </label>

          {error && (
            <p
              role="alert"
              className="rounded-xl border-2 border-[#E04332] bg-[#E04332]/10 px-3 py-2 text-xs font-semibold text-[#B91C1C]"
            >
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-3 border-t-2 border-dashed border-[#1C1917]/25 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="paper-btn-secondary rounded-xl px-4 py-2 text-sm font-semibold"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || !selectedMovie}
              className="paper-btn-primary rounded-xl px-5 py-2 text-sm font-bold disabled:opacity-50 whitespace-nowrap"
            >
              {submitting ? 'Creating Room...' : 'Launch Watch Party'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
