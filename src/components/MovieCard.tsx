import { Bookmark, Heart, Info, Play, Radio, Share2, Star } from 'lucide-react';
import type { MovieItem } from '../types';
import { computeMovieRating } from '../lib/homeSlides';
import { formatTimecode } from '../lib/syncEngine';
import { MediaPoster } from './MediaPoster';

interface MovieCardProps {
  movie: MovieItem;
  onStartParty: (movie: MovieItem) => void;
  onJoinActiveRoom?: (roomCode: string) => void;
  onOpenDetails?: (movie: MovieItem) => void;
  onToggleLike: (movieId: number) => void;
  onToggleWatchlist: (movieId: number) => void;
  onShare: (movie: MovieItem) => void;
  showProgress?: boolean;
  className?: string;
}

export function MovieCard({
  movie,
  onStartParty,
  onJoinActiveRoom,
  onOpenDetails,
  onToggleLike,
  onToggleWatchlist,
  onShare,
  showProgress = false,
  className = '',
}: MovieCardProps) {
  const progressPct =
    showProgress && movie.durationSec > 0 && movie.lastPositionSec > 0
      ? Math.min(100, Math.round((movie.lastPositionSec / movie.durationSec) * 100))
      : 0;
  const rating = computeMovieRating(movie);

  return (
    <article
      className={`paper-card paper-card-hover group flex flex-col overflow-hidden rounded-xl ${className}`}
    >
      {/* Widescreen 16:9 frame — no hover zoom/enlargement */}
      <div className="relative aspect-[16/9] w-full overflow-hidden border-b-2 border-[#1C1917] bg-[#1C1917]">
        <MediaPoster
          src={movie.backdropUrl || movie.posterUrl}
          alt={`${movie.title} artwork`}
          title={movie.title}
          className="h-full w-full object-cover object-center"
        />
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#1C1917]/80 via-[#1C1917]/15 to-transparent" />

        {progressPct > 0 && (
          <div className="absolute inset-x-0 bottom-0 h-1.5 bg-[#FAF6EE]/40">
            <div className="h-full bg-[#E04332]" style={{ width: `${progressPct}%` }} />
          </div>
        )}

        {/* Bottom scrim metadata & primary watch button */}
        <div className="absolute inset-x-3 bottom-2.5 flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1 font-mono text-xs font-semibold tabular-nums text-[#FFFDF8] drop-shadow">
            <Star className="h-3.5 w-3.5 fill-[#F4B83A] text-[#F4B83A]" aria-hidden="true" />
            <span>{rating.toFixed(1)}</span>
            <span aria-hidden="true">·</span>
            <span>{formatTimecode(movie.durationSec)}</span>
          </span>

          {movie.activeRoomCode && onJoinActiveRoom ? (
            <button
              type="button"
              onClick={() => onJoinActiveRoom(movie.activeRoomCode!)}
              aria-label={`Join live watch party for ${movie.title}`}
              className="paper-btn-primary inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold whitespace-nowrap shrink-0"
            >
              <Radio className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>Join Live ({movie.activeRoomViewers})</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onStartParty(movie)}
              aria-label={`Watch ${movie.title}`}
              className="paper-btn-mustard inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-bold whitespace-nowrap shrink-0"
            >
              <Play className="h-3.5 w-3.5 shrink-0 fill-current" aria-hidden="true" />
              <span>Watch</span>
            </button>
          )}
        </div>
      </div>

      {/* Paper-written card footer */}
      <div className="flex flex-1 flex-col justify-between p-3">
        <div>
          {onOpenDetails ? (
            <button
              type="button"
              onClick={() => onOpenDetails(movie)}
              className="block w-full truncate text-left font-display text-sm font-bold tracking-tight text-[#1C1917] hover:text-[#E04332] hover:underline decoration-2 underline-offset-4"
            >
              {movie.title}
            </button>
          ) : (
            <h3 className="truncate font-display text-sm font-bold tracking-tight text-[#1C1917]">
              {movie.title}
            </h3>
          )}
          <p className="mt-0.5 truncate text-[11px] text-[#57534E]">
            {movie.genre} · {movie.releaseYear} · {movie.publisherName} ·{' '}
            {movie.price && movie.price > 0 ? `$${movie.price.toFixed(2)}` : 'Free'}
          </p>
          {movie.sourceType === 'drive' && movie.playbackAvailable === false && (
            <p className="mt-1 text-[11px] font-semibold text-[#B45309]">
              Source paused until publisher reconnects Drive
            </p>
          )}
        </div>

        <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-dashed border-[#1C1917]/25 pt-2 text-[11px] text-[#57534E]">
          <span className="truncate font-mono tabular-nums">
            {movie.viewsCount.toLocaleString()} views · {movie.likesCount.toLocaleString()} likes
          </span>

          <div className="flex items-center gap-0.5 shrink-0">
            {onOpenDetails && (
              <button
                type="button"
                onClick={() => onOpenDetails(movie)}
                aria-label={`Details and comments for ${movie.title}`}
                className="inline-flex h-7 w-7 items-center justify-center rounded-lg border-2 border-transparent text-[#57534E] transition-colors hover:border-[#1C1917] hover:bg-[#F3ECDE] hover:text-[#1C1917] focus-visible:outline-2 focus-visible:outline-[#E04332]"
              >
                <Info className="h-3.5 w-3.5" />
              </button>
            )}

            <button
              type="button"
              onClick={() => onToggleLike(movie.id)}
              aria-label={`${movie.isLiked ? 'Unlike' : 'Like'} ${movie.title}`}
              aria-pressed={movie.isLiked}
              className={`inline-flex h-7 w-7 items-center justify-center rounded-lg border-2 transition-colors focus-visible:outline-2 focus-visible:outline-[#E04332] ${
                movie.isLiked
                  ? 'border-[#1C1917] bg-[#E04332] text-[#FFFDF8]'
                  : 'border-transparent text-[#57534E] hover:border-[#1C1917] hover:bg-[#F3ECDE] hover:text-[#1C1917]'
              }`}
            >
              <Heart className={`h-3.5 w-3.5 ${movie.isLiked ? 'fill-current' : ''}`} />
            </button>

            <button
              type="button"
              onClick={() => onToggleWatchlist(movie.id)}
              aria-label={`${movie.inWatchlist ? 'Remove' : 'Add'} ${movie.title} ${movie.inWatchlist ? 'from' : 'to'} Watchlist`}
              aria-pressed={movie.inWatchlist}
              className={`inline-flex h-7 w-7 items-center justify-center rounded-lg border-2 transition-colors focus-visible:outline-2 focus-visible:outline-[#E04332] ${
                movie.inWatchlist
                  ? 'border-[#1C1917] bg-[#F4B83A] text-[#1C1917]'
                  : 'border-transparent text-[#57534E] hover:border-[#1C1917] hover:bg-[#F3ECDE] hover:text-[#1C1917]'
              }`}
            >
              <Bookmark className={`h-3.5 w-3.5 ${movie.inWatchlist ? 'fill-current' : ''}`} />
            </button>

            <button
              type="button"
              onClick={() => onShare(movie)}
              aria-label={`Share ${movie.title}`}
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg border-2 border-transparent text-[#57534E] transition-colors hover:border-[#1C1917] hover:bg-[#F3ECDE] hover:text-[#1C1917] focus-visible:outline-2 focus-visible:outline-[#E04332]"
            >
              <Share2 className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>
    </article>
  );
}
