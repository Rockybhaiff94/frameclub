import { useState, type FormEvent } from 'react';
import { Globe, Lock, X } from 'lucide-react';
import type { MovieItem } from '../types';

interface CreateRoomModalProps {
  movies: MovieItem[];
  initialMovieId?: number | null;
  onClose: () => void;
  onCreate: (payload: {
    movieId: number;
    name: string;
    visibility: 'public' | 'private';
    accessMode: 'open' | 'approval' | 'invite_only';
    password: string;
    allowMemberInvites: boolean;
  }) => Promise<void>;
}

export function CreateRoomModal({
  movies,
  initialMovieId,
  onClose,
  onCreate,
}: CreateRoomModalProps) {
  const defaultId = initialMovieId ?? movies[0]?.id ?? 0;
  const [movieId, setMovieId] = useState<number>(defaultId);
  const [name, setName] = useState('');
  const [visibility, setVisibility] = useState<'public' | 'private'>('public');
  const [accessMode, setAccessMode] = useState<'open' | 'approval' | 'invite_only'>('open');
  const [password, setPassword] = useState('');
  const [allowMemberInvites, setAllowMemberInvites] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedMovie = movies.find((m) => m.id === movieId);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!movieId) {
      setError('Select a movie to start a watch party.');
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      await onCreate({
        movieId,
        name: name.trim() || `${selectedMovie?.title ?? 'Cinema'} Watch Party`,
        visibility,
        accessMode: visibility === 'private' ? 'invite_only' : accessMode,
        password: password.trim(),
        allowMemberInvites,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create watch party.');
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1917]/60 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-room-title"
    >
      <div className="paper-panel w-full max-w-lg rounded-2xl p-6">
        <div className="flex items-center justify-between gap-4 border-b-2 border-[#1C1917] pb-4">
          <h2
            id="create-room-title"
            className="font-display text-2xl font-bold tracking-tight text-[#1C1917]"
          >
            Start a Watch Party
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close create watch party dialog"
            className="inline-flex h-9 w-9 items-center justify-center rounded-xl border-2 border-transparent text-[#57534E] transition-colors hover:border-[#1C1917] hover:bg-[#F3ECDE] hover:text-[#1C1917]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          <div>
            <label htmlFor="room-movie-select" className="block text-xs font-bold text-[#1C1917]">
              Movie
            </label>
            <select
              id="room-movie-select"
              value={movieId}
              onChange={(e) => setMovieId(Number(e.target.value))}
              className="paper-input mt-1.5 w-full rounded-xl px-3 py-2.5 text-sm"
            >
              {movies.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.title} ({m.genre} · {m.sourceType === 'drive' ? 'Google Drive' : 'Open Cinema'})
                </option>
              ))}
            </select>
          </div>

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
                <option value="open">Open Access — Anyone can join and sync immediately</option>
                <option value="approval">Host Approval — Viewers request permission to enter</option>
              </select>
            </div>
          )}

          <div>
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
              disabled={submitting}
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
