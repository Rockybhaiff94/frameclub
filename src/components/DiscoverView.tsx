import { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import type { MovieItem, UserProfile } from '../types';
import { MovieCard } from './MovieCard';

type DiscoveryTab =
  | 'trending'
  | 'recent'
  | 'most_liked'
  | 'most_watched'
  | 'popular_week'
  | 'recently_watched'
  | 'published'
  | 'watchlist';

interface DiscoverViewProps {
  movies: MovieItem[];
  currentUser: UserProfile;
  initialTab?: DiscoveryTab;
  title?: string;
  onStartParty: (movie: MovieItem) => void;
  onJoinRoom: (roomCode: string) => void;
  onOpenDetails?: (movie: MovieItem) => void;
  onToggleLike: (movieId: number) => void;
  onToggleWatchlist: (movieId: number) => void;
  onShare: (movie: MovieItem) => void;
}

const DISCOVERY_TABS: { id: DiscoveryTab; label: string }[] = [
  { id: 'trending', label: 'Trending' },
  { id: 'recent', label: 'Latest' },
  { id: 'most_liked', label: 'Most Liked' },
  { id: 'most_watched', label: 'Most Watched' },
  { id: 'popular_week', label: 'Popular This Week' },
  { id: 'recently_watched', label: 'Recently Watched' },
  { id: 'published', label: 'Your Published' },
  { id: 'watchlist', label: 'Watchlist' },
];

export function DiscoverView({
  movies,
  currentUser,
  initialTab = 'trending',
  title = 'Discover Movies',
  onStartParty,
  onJoinRoom,
  onOpenDetails,
  onToggleLike,
  onToggleWatchlist,
  onShare,
}: DiscoverViewProps) {
  const [tab, setTab] = useState<DiscoveryTab>(initialTab);
  const [query, setQuery] = useState('');
  const [genreFilter, setGenreFilter] = useState('All');
  const [visibleCount, setVisibleCount] = useState(12);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);

  const genres = useMemo(() => {
    const set = new Set<string>(['All']);
    for (const m of movies) set.add(m.genre);
    return Array.from(set);
  }, [movies]);

  const filteredMovies = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = movies.filter((m) => {
      if (genreFilter !== 'All' && m.genre !== genreFilter) return false;
      if (
        q &&
        !m.title.toLowerCase().includes(q) &&
        !m.description.toLowerCase().includes(q) &&
        !m.publisherName.toLowerCase().includes(q) &&
        !m.genre.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });

    switch (tab) {
      case 'trending':
        list = [...list].sort(
          (a, b) => b.viewsCount + b.likesCount * 3 - (a.viewsCount + a.likesCount * 3)
        );
        break;
      case 'recent':
        list = [...list].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        break;
      case 'most_liked':
        list = [...list].sort((a, b) => b.likesCount - a.likesCount);
        break;
      case 'most_watched':
        list = [...list].sort((a, b) => b.viewsCount - a.viewsCount);
        break;
      case 'popular_week':
        list = [...list].sort(
          (a, b) =>
            b.activeRoomViewers * 100 + b.viewsCount - (a.activeRoomViewers * 100 + a.viewsCount)
        );
        break;
      case 'recently_watched':
        list = list
          .filter((m) => m.watchedAt !== null)
          .sort((a, b) => (b.watchedAt ?? '').localeCompare(a.watchedAt ?? ''));
        break;
      case 'published':
        list = list.filter((m) => m.publisherUserId === currentUser.id);
        break;
      case 'watchlist':
        list = list.filter((m) => m.inWatchlist);
        break;
    }

    return list;
  }, [currentUser.id, genreFilter, movies, query, tab]);

  const visibleMovies = useMemo(
    () => filteredMovies.slice(0, visibleCount),
    [filteredMovies, visibleCount]
  );
  const hasMore = visibleCount < filteredMovies.length;

  useEffect(() => {
    setVisibleCount(12);
  }, [tab, query, genreFilter]);

  useEffect(() => {
    if (!hasMore) return;
    const target = loadMoreRef.current;
    if (!target || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisibleCount((prev) => prev + 12);
        }
      },
      { rootMargin: '200px' }
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [hasMore]);

  return (
    <div className="mx-auto max-w-[1280px] space-y-5 px-3 py-5 sm:px-5 lg:px-6">
      <div className="flex flex-col justify-between gap-3 border-b-2 border-[#1C1917] pb-5 md:flex-row md:items-end">
        <div>
          <h1 className="font-display text-2xl font-extrabold tracking-tight text-[#1C1917] sm:text-3xl">
            {title}
          </h1>
          <p className="mt-1 text-xs text-[#57534E] sm:text-sm">
            Explore open cinema, user-shared streams, and Google Drive films ready for synced watch parties.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="relative w-full sm:w-72">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#57534E]"
              aria-hidden="true"
            />
            <label htmlFor="discover-search" className="sr-only">
              Search movies
            </label>
            <input
              id="discover-search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search title, genre, or publisher..."
              className="paper-input w-full rounded-xl py-2 pl-9 pr-3 text-sm placeholder:text-[#78716C]"
            />
          </div>

          <label htmlFor="discover-genre" className="sr-only">
            Filter by genre
          </label>
          <select
            id="discover-genre"
            value={genreFilter}
            onChange={(e) => setGenreFilter(e.target.value)}
            className="paper-input rounded-xl px-3 py-2 text-sm font-medium"
          >
            {genres.map((g) => (
              <option key={g} value={g}>
                {g === 'All' ? 'All Genres' : g}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Paper Tab Filter Strip */}
      <div
        role="tablist"
        aria-label="Movie discovery categories"
        className="paper-surface-warm no-scrollbar flex items-center gap-1.5 overflow-x-auto rounded-2xl p-1.5"
      >
        {DISCOVERY_TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
            className={`rounded-xl border-2 px-3.5 py-2 text-xs font-bold transition-all whitespace-nowrap shrink-0 ${
              tab === item.id
                ? 'border-[#1C1917] bg-[#F4B83A] text-[#1C1917] shadow-[2px_2px_0px_#1C1917]'
                : 'border-transparent text-[#57534E] hover:border-[#1C1917]/30 hover:bg-[#FFFDF8] hover:text-[#1C1917]'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* Results Grid */}
      {filteredMovies.length === 0 ? (
        <div className="paper-card rounded-2xl px-6 py-16 text-center">
          <p className="font-display text-lg font-bold text-[#1C1917]">
            No movies match this section yet
          </p>
          <p className="mt-1 text-sm text-[#57534E]">
            {tab === 'watchlist'
              ? 'Bookmark any movie from Home or Discover to save it to your Watchlist.'
              : tab === 'published'
                ? 'Connect Google Drive in My Library to publish your own eligible videos.'
                : 'Try adjusting your search or switching genres.'}
          </p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {visibleMovies.map((movie) => (
              <MovieCard
                key={movie.id}
                movie={movie}
                onStartParty={onStartParty}
                onJoinActiveRoom={onJoinRoom}
                onOpenDetails={onOpenDetails}
                onToggleLike={onToggleLike}
                onToggleWatchlist={onToggleWatchlist}
                onShare={onShare}
                showProgress={tab === 'recently_watched'}
              />
            ))}
          </div>
          {hasMore && (
            <div ref={loadMoreRef} className="flex justify-center pt-4">
              <button
                type="button"
                onClick={() => setVisibleCount((prev) => prev + 12)}
                className="paper-btn-secondary rounded-xl px-5 py-2.5 text-xs font-bold"
              >
                Load More Movies ({filteredMovies.length - visibleCount} remaining)
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
