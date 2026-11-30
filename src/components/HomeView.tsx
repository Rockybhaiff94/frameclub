import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark,
  ChevronLeft,
  ChevronRight,
  Heart,
  Info,
  Play,
  Radio,
  Star,
  Users,
} from 'lucide-react';
import type { MovieItem, WatchRoomSummary } from '../types';
import {
  buildHeroSlides,
  computeMovieRating,
  sortLatestMovies,
  sortLiveRoomsByAudience,
} from '../lib/homeSlides';
import { formatTimecode } from '../lib/syncEngine';
import { MediaPoster } from './MediaPoster';
import { MovieCard } from './MovieCard';

interface HomeViewProps {
  movies: MovieItem[];
  liveRooms: WatchRoomSummary[];
  onStartParty: (movie: MovieItem) => void;
  onJoinRoom: (roomCode: string) => void;
  onOpenDetails?: (movie: MovieItem) => void;
  onToggleLike: (movieId: number) => void;
  onToggleWatchlist: (movieId: number) => void;
  onShare: (movie: MovieItem) => void;
  onNavigateLive: () => void;
  onNavigateDiscover: () => void;
}

function HandDrawnUnderline() {
  return (
    <svg
      viewBox="0 0 180 10"
      className="mt-1 h-2.5 w-32 text-[#E04332]"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M2 7.5C42 2.5 118 2 178 6.5"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function HomeView({
  movies,
  liveRooms,
  onStartParty,
  onJoinRoom,
  onOpenDetails,
  onToggleLike,
  onToggleWatchlist,
  onShare,
  onNavigateLive,
  onNavigateDiscover,
}: HomeViewProps) {
  const slides = useMemo(() => buildHeroSlides(movies, liveRooms, 5), [movies, liveRooms]);
  const latestMovies = useMemo(() => sortLatestMovies(movies), [movies]);
  const sortedLiveRooms = useMemo(() => sortLiveRoomsByAudience(liveRooms), [liveRooms]);
  const topRatedMovies = useMemo(
    () =>
      [...movies].sort(
        (a, b) =>
          computeMovieRating(b) * 1000 +
          b.likesCount * 2 -
          (computeMovieRating(a) * 1000 + a.likesCount * 2)
      ),
    [movies]
  );
  const continueWatching = useMemo(
    () =>
      movies
        .filter((m) => m.watchedAt !== null)
        .sort((a, b) => (b.watchedAt ?? '').localeCompare(a.watchedAt ?? '')),
    [movies]
  );

  const [activeSlideIdx, setActiveSlideIdx] = useState(0);
  const [carouselPaused, setCarouselPaused] = useState(false);

  const latestRowRef = useRef<HTMLDivElement | null>(null);
  const liveRowRef = useRef<HTMLDivElement | null>(null);
  const ratedRowRef = useRef<HTMLDivElement | null>(null);

  const safeIdx = slides.length > 0 ? activeSlideIdx % slides.length : 0;
  const activeSlide = slides[safeIdx] ?? null;

  // Auto-advance Netflix-style sliding hero banner (pauses on hover/focus & respects reduced motion)
  useEffect(() => {
    if (slides.length <= 1 || carouselPaused) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    const timer = setInterval(() => {
      setActiveSlideIdx((prev) => (prev + 1) % slides.length);
    }, 6500);

    return () => clearInterval(timer);
  }, [carouselPaused, slides.length]);

  const goPrevSlide = () => {
    if (slides.length <= 1) return;
    setActiveSlideIdx((prev) => (prev - 1 + slides.length) % slides.length);
  };

  const goNextSlide = () => {
    if (slides.length <= 1) return;
    setActiveSlideIdx((prev) => (prev + 1) % slides.length);
  };

  const scrollRow = (ref: React.RefObject<HTMLDivElement | null>, dir: -1 | 1) => {
    const el = ref.current;
    if (!el) return;
    const distance = Math.max(320, Math.floor(el.clientWidth * 0.78));
    el.scrollBy({ left: dir * distance, behavior: 'smooth' });
  };

  return (
    <div className="mx-auto max-w-[1440px] space-y-12 px-4 pt-5 pb-16 sm:px-6 lg:px-8">
      {/* 1. Netflix-Style Multi-Slide Hero Carousel (No generic top banner) */}
      {activeSlide && (
        <section
          aria-roledescription="carousel"
          aria-label="Featured highest-rated movies and most popular live watch parties"
          onMouseEnter={() => setCarouselPaused(true)}
          onMouseLeave={() => setCarouselPaused(false)}
          onFocusCapture={() => setCarouselPaused(true)}
          onBlurCapture={() => setCarouselPaused(false)}
          className="relative"
        >
          {/* Main Illustrated Paper Stage */}
          <div className="paper-panel relative overflow-hidden rounded-2xl bg-[#1C1917]">
            <div className="relative min-h-[450px] w-full sm:min-h-[500px] lg:min-h-[540px]">
              {/* Stacked Crossfading & Sliding Images */}
              {slides.map((slide, idx) => {
                const isCurrent = idx === safeIdx;
                return (
                  <div
                    key={slide.id}
                    aria-hidden={!isCurrent}
                    className={`absolute inset-0 transition-all duration-500 ease-out ${
                      isCurrent
                        ? 'z-10 opacity-100 scale-100'
                        : 'pointer-events-none z-0 opacity-0 scale-[1.03]'
                    }`}
                  >
                    <MediaPoster
                      src={slide.movie.backdropUrl || slide.movie.posterUrl}
                      alt={`${slide.movie.title} featured movie artwork`}
                      title={slide.movie.title}
                      loading={idx === 0 ? 'eager' : 'lazy'}
                      className="h-full w-full object-cover"
                    />
                  </div>
                );
              })}

              {/* High-contrast Editorial Scrim for crisp WCAG AA legibility */}
              <div className="pointer-events-none absolute inset-0 z-20 bg-gradient-to-r from-[#1C1917]/92 via-[#1C1917]/65 to-[#1C1917]/15" />
              <div className="pointer-events-none absolute inset-0 z-20 bg-gradient-to-t from-[#1C1917]/90 via-transparent to-[#1C1917]/20" />

              {/* Top-Right Slide Controls (Previous / Counter / Next) */}
              {slides.length > 1 && (
                <div className="absolute right-4 top-4 z-30 flex items-center gap-2 sm:right-6 sm:top-6">
                  <span className="rounded-lg border-2 border-[#1C1917] bg-[#FFFDF8] px-2.5 py-1.5 font-mono text-xs font-bold tabular-nums text-[#1C1917] shadow-[2px_2px_0px_#1C1917]">
                    {safeIdx + 1} / {slides.length}
                  </span>
                  <button
                    type="button"
                    onClick={goPrevSlide}
                    aria-label="Previous featured movie"
                    className="paper-btn-secondary inline-flex h-10 w-10 items-center justify-center rounded-lg"
                  >
                    <ChevronLeft className="h-5 w-5" />
                  </button>
                  <button
                    type="button"
                    onClick={goNextSlide}
                    aria-label="Next featured movie"
                    className="paper-btn-secondary inline-flex h-10 w-10 items-center justify-center rounded-lg"
                  >
                    <ChevronRight className="h-5 w-5" />
                  </button>
                </div>
              )}

              {/* Foreground Movie Info Overlay */}
              <div className="relative z-30 flex min-h-[460px] max-w-3xl flex-col justify-end px-5 pb-6 pt-20 sm:min-h-[500px] sm:px-10 sm:pb-10 sm:pt-14 lg:min-h-[540px] lg:px-12 lg:pb-12 lg:pt-16">
                {/* Spotlight Reason (Live crowd count or Highest Rating) — clean unboxed typography */}
                <p className="flex flex-wrap items-center gap-2 text-xs font-bold tracking-wide text-[#F4B83A] sm:text-sm">
                  {activeSlide.kind === 'top_live_party' ? (
                    <Radio className="h-4 w-4 shrink-0 text-[#E04332]" aria-hidden="true" />
                  ) : (
                    <Star className="h-4 w-4 shrink-0 fill-[#F4B83A] text-[#F4B83A]" aria-hidden="true" />
                  )}
                  <span>{activeSlide.spotlightLabel}</span>
                </p>

                <h1
                  className="mt-2.5 font-display text-3xl font-extrabold tracking-tight text-[#FFFDF8] sm:text-5xl lg:text-6xl"
                  style={{ textWrap: 'balance' }}
                >
                  {activeSlide.movie.title}
                </h1>

                <p className="mt-3 max-w-xl text-sm leading-relaxed text-[#F3ECDE] sm:text-base">
                  {activeSlide.movie.description}
                </p>

                <p className="mt-3.5 font-mono text-xs tabular-nums text-[#E7DFD0]">
                  {activeSlide.movie.genre} · {activeSlide.movie.releaseYear} ·{' '}
                  {activeSlide.rating.toFixed(1)} ★ ·{' '}
                  {formatTimecode(activeSlide.movie.durationSec)} ·{' '}
                  {activeSlide.movie.viewsCount.toLocaleString()} views ·{' '}
                  {activeSlide.movie.likesCount.toLocaleString()} likes
                </p>

                {/* Primary & Secondary Actions */}
                <div className="mt-6 flex flex-wrap items-center gap-2.5 sm:gap-3">
                  {activeSlide.liveRoom ? (
                    <>
                      <button
                        type="button"
                        onClick={() => onJoinRoom(activeSlide.liveRoom!.code)}
                        className="paper-btn-primary inline-flex h-11 items-center gap-2 rounded-xl px-6 text-sm font-bold whitespace-nowrap"
                      >
                        <Radio className="h-4 w-4" aria-hidden="true" />
                        <span>
                          Join Watch Party ({activeSlide.liveRoom.viewerCount} live)
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onStartParty(activeSlide.movie)}
                        className="paper-btn-mustard inline-flex h-11 items-center gap-2 rounded-xl px-5 text-sm font-bold whitespace-nowrap"
                      >
                        <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                        <span>Host Own Room</span>
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onStartParty(activeSlide.movie)}
                      className="paper-btn-primary inline-flex h-11 items-center gap-2 rounded-xl px-6 text-sm font-bold whitespace-nowrap"
                    >
                      <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                      <span>Start Watch Party</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => onToggleWatchlist(activeSlide.movie.id)}
                    aria-label={`${activeSlide.movie.inWatchlist ? 'Remove' : 'Add'} ${activeSlide.movie.title} ${activeSlide.movie.inWatchlist ? 'from' : 'to'} Watchlist`}
                    className="paper-btn-secondary inline-flex h-11 items-center gap-2 rounded-xl px-4 text-sm font-semibold whitespace-nowrap"
                  >
                    <Bookmark
                      className={`h-4 w-4 ${activeSlide.movie.inWatchlist ? 'fill-[#E04332] text-[#E04332]' : ''}`}
                      aria-hidden="true"
                    />
                    <span>{activeSlide.movie.inWatchlist ? 'Saved' : 'Watchlist'}</span>
                  </button>

                  {onOpenDetails && (
                    <button
                      type="button"
                      onClick={() => onOpenDetails(activeSlide.movie)}
                      aria-label={`View details and comments for ${activeSlide.movie.title}`}
                      className="paper-btn-secondary inline-flex h-11 items-center gap-2 rounded-xl px-4 text-sm font-semibold whitespace-nowrap"
                    >
                      <Info className="h-4 w-4" aria-hidden="true" />
                      <span>Details</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => onToggleLike(activeSlide.movie.id)}
                    aria-label={`${activeSlide.movie.isLiked ? 'Unlike' : 'Like'} ${activeSlide.movie.title}`}
                    className={`paper-btn-secondary inline-flex h-11 w-11 items-center justify-center rounded-xl ${
                      activeSlide.movie.isLiked ? 'bg-[#F4B83A]' : ''
                    }`}
                  >
                    <Heart
                      className={`h-4 w-4 ${activeSlide.movie.isLiked ? 'fill-[#E04332] text-[#E04332]' : ''}`}
                    />
                  </button>
                </div>
              </div>
            </div>

            {/* Bottom Interactive Paper Filmstrip Slide Selector */}
            {slides.length > 1 && (
              <div
                role="tablist"
                aria-label="Choose featured slide"
                className="no-scrollbar flex gap-2.5 overflow-x-auto border-t-2 border-[#1C1917] bg-[#F3ECDE] p-3 lg:grid lg:grid-cols-5 lg:overflow-visible"
              >
                {slides.map((slide, idx) => {
                  const selected = idx === safeIdx;
                  return (
                    <button
                      key={slide.id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      aria-label={`Show slide ${idx + 1}: ${slide.movie.title}`}
                      onClick={() => setActiveSlideIdx(idx)}
                      className={`flex min-w-[210px] shrink-0 items-center gap-2.5 rounded-xl border-2 p-2 text-left transition-all lg:min-w-0 ${
                        selected
                          ? 'border-[#1C1917] bg-[#FFFDF8] shadow-[3px_3px_0px_#1C1917] -translate-y-0.5'
                          : 'border-[#1C1917]/25 bg-[#FAF6EE]/80 hover:border-[#1C1917] hover:bg-[#FFFDF8]'
                      }`}
                    >
                      <div className="h-11 w-16 shrink-0 overflow-hidden rounded-lg border-2 border-[#1C1917] bg-[#1C1917]">
                        <MediaPoster
                          src={slide.movie.posterUrl}
                          alt=""
                          className="h-full w-full object-cover"
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-display text-xs font-bold text-[#1C1917]">
                          {slide.movie.title}
                        </p>
                        <p className="mt-0.5 truncate font-mono text-[11px] tabular-nums text-[#57534E]">
                          {slide.liveRoom
                            ? `Live · ${slide.liveRoom.viewerCount} watching`
                            : `Rated ${slide.rating.toFixed(1)} ★`}
                        </p>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      )}

      {/* 2. Netflix-Style Row: Latest Movies */}
      <section aria-labelledby="home-latest-heading">
        <div className="mb-4 flex items-end justify-between gap-4">
          <div>
            <h2
              id="home-latest-heading"
              className="font-display text-2xl font-bold tracking-tight text-[#1C1917] sm:text-3xl"
            >
              Latest Movies
            </h2>
            <HandDrawnUnderline />
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onNavigateDiscover}
              className="mr-1 text-sm font-semibold text-[#E04332] underline decoration-2 underline-offset-4 hover:text-[#1C1917] whitespace-nowrap"
            >
              Browse all
            </button>
            <button
              type="button"
              onClick={() => scrollRow(latestRowRef, -1)}
              aria-label="Scroll latest movies left"
              className="paper-btn-secondary hidden h-9 w-9 items-center justify-center rounded-lg sm:inline-flex"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => scrollRow(latestRowRef, 1)}
              aria-label="Scroll latest movies right"
              className="paper-btn-secondary hidden h-9 w-9 items-center justify-center rounded-lg sm:inline-flex"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div
          ref={latestRowRef}
          className="no-scrollbar flex snap-x snap-mandatory gap-5 overflow-x-auto pb-3 pr-2"
        >
          {latestMovies.map((movie) => (
            <MovieCard
              key={movie.id}
              movie={movie}
              onStartParty={onStartParty}
              onJoinActiveRoom={onJoinRoom}
              onOpenDetails={onOpenDetails}
              onToggleLike={onToggleLike}
              onToggleWatchlist={onToggleWatchlist}
              onShare={onShare}
              className="w-[290px] shrink-0 snap-start sm:w-[320px] lg:w-[340px]"
            />
          ))}
        </div>
      </section>

      {/* 3. Live View Section: Showing ALL Live Movies & Watch Parties */}
      <section aria-labelledby="home-live-heading">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
          <div>
            <h2
              id="home-live-heading"
              className="font-display text-2xl font-bold tracking-tight text-[#1C1917] sm:text-3xl"
            >
              Live View — Now Playing Together
            </h2>
            <p className="mt-1 text-sm text-[#57534E]">
              All active watch party screenings right now. Jump into any room and sync straight to
              the live timestamp.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onNavigateLive}
              className="paper-btn-primary inline-flex h-10 items-center gap-1.5 rounded-xl px-4 text-xs font-bold whitespace-nowrap"
            >
              <Radio className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Open Live View ({sortedLiveRooms.length})</span>
            </button>
            <button
              type="button"
              onClick={() => scrollRow(liveRowRef, -1)}
              aria-label="Scroll live watch parties left"
              className="paper-btn-secondary hidden h-10 w-10 items-center justify-center rounded-xl sm:inline-flex"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => scrollRow(liveRowRef, 1)}
              aria-label="Scroll live watch parties right"
              className="paper-btn-secondary hidden h-10 w-10 items-center justify-center rounded-xl sm:inline-flex"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>

        {sortedLiveRooms.length === 0 ? (
          <div className="paper-card rounded-2xl p-8 text-center">
            <p className="font-display text-lg font-bold text-[#1C1917]">
              No live movies running yet
            </p>
            <p className="mt-1 text-sm text-[#57534E]">
              Pick any film above and start the first synchronized watch party for your friends.
            </p>
          </div>
        ) : (
          <div
            ref={liveRowRef}
            className="no-scrollbar flex snap-x snap-mandatory gap-5 overflow-x-auto pb-3 pr-2"
          >
            {sortedLiveRooms.map((room) => (
              <article
                key={room.code}
                className="paper-card paper-card-hover flex w-[310px] shrink-0 snap-start flex-col overflow-hidden rounded-xl sm:w-[360px]"
              >
                <div className="relative aspect-[16/9] w-full overflow-hidden border-b-2 border-[#1C1917] bg-[#1C1917]">
                  <MediaPoster
                    src={room.movieBackdropUrl}
                    alt={`${room.movieTitle} live watch party`}
                    title={room.movieTitle}
                    className="h-full w-full object-cover"
                  />
                  <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#1C1917]/88 via-[#1C1917]/20 to-transparent" />

                  <div className="absolute inset-x-3 bottom-2.5 flex items-center justify-between text-xs text-[#FFFDF8]">
                    <span className="inline-flex items-center gap-1.5 font-semibold">
                      <Radio
                        className={`h-3.5 w-3.5 ${room.isPlaying ? 'text-[#E04332]' : 'text-[#F4B83A]'}`}
                        aria-hidden="true"
                      />
                      <span>{room.isPlaying ? 'Playing' : 'Paused'}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">
                        {formatTimecode(room.positionSec)} / {formatTimecode(room.movieDurationSec)}
                      </span>
                    </span>
                    <span className="inline-flex items-center gap-1 font-mono font-semibold tabular-nums">
                      <Users className="h-3.5 w-3.5 text-[#F4B83A]" aria-hidden="true" />
                      <span>{room.viewerCount}</span>
                    </span>
                  </div>
                </div>

                <div className="flex flex-1 flex-col justify-between gap-3 p-4">
                  <div className="min-w-0">
                    <h3 className="truncate font-display text-base font-bold text-[#1C1917]">
                      {room.name}
                    </h3>
                    <p className="mt-0.5 truncate text-xs text-[#57534E]">
                      {room.movieTitle} · Host: {room.hostName}
                    </p>
                  </div>
                  <div className="flex items-center justify-between gap-2 border-t-2 border-dashed border-[#1C1917]/15 pt-2.5">
                    <span className="font-mono text-xs font-semibold text-[#57534E]">
                      Code {room.code}
                    </span>
                    <button
                      type="button"
                      onClick={() => onJoinRoom(room.code)}
                      aria-label={`Join ${room.name}`}
                      className="paper-btn-primary inline-flex h-9 shrink-0 items-center rounded-lg px-3.5 text-xs font-bold whitespace-nowrap"
                    >
                      Join Live
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {/* 4. Continue Watching (appears automatically once user watches a movie) */}
      {continueWatching.length > 0 && (
        <section aria-labelledby="home-continue-heading">
          <div className="mb-4">
            <h2
              id="home-continue-heading"
              className="font-display text-2xl font-bold tracking-tight text-[#1C1917] sm:text-3xl"
            >
              Continue Watching
            </h2>
            <HandDrawnUnderline />
          </div>
          <div className="no-scrollbar flex snap-x snap-mandatory gap-5 overflow-x-auto pb-3 pr-2">
            {continueWatching.map((movie) => (
              <MovieCard
                key={movie.id}
                movie={movie}
                onStartParty={onStartParty}
                onJoinActiveRoom={onJoinRoom}
                onOpenDetails={onOpenDetails}
                onToggleLike={onToggleLike}
                onToggleWatchlist={onToggleWatchlist}
                onShare={onShare}
                showProgress
                className="w-[290px] shrink-0 snap-start sm:w-[320px] lg:w-[340px]"
              />
            ))}
          </div>
        </section>
      )}

      {/* 5. Netflix-Style Row: Highest Rated & Most Liked */}
      <section aria-labelledby="home-rated-heading">
        <div className="mb-4 flex items-end justify-between gap-4">
          <div>
            <h2
              id="home-rated-heading"
              className="font-display text-2xl font-bold tracking-tight text-[#1C1917] sm:text-3xl"
            >
              Highest Rated &amp; Crowd Favorites
            </h2>
            <HandDrawnUnderline />
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => scrollRow(ratedRowRef, -1)}
              aria-label="Scroll highest rated movies left"
              className="paper-btn-secondary hidden h-9 w-9 items-center justify-center rounded-lg sm:inline-flex"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => scrollRow(ratedRowRef, 1)}
              aria-label="Scroll highest rated movies right"
              className="paper-btn-secondary hidden h-9 w-9 items-center justify-center rounded-lg sm:inline-flex"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div
          ref={ratedRowRef}
          className="no-scrollbar flex snap-x snap-mandatory gap-5 overflow-x-auto pb-3 pr-2"
        >
          {topRatedMovies.map((movie) => (
            <MovieCard
              key={movie.id}
              movie={movie}
              onStartParty={onStartParty}
              onJoinActiveRoom={onJoinRoom}
              onOpenDetails={onOpenDetails}
              onToggleLike={onToggleLike}
              onToggleWatchlist={onToggleWatchlist}
              onShare={onShare}
              className="w-[290px] shrink-0 snap-start sm:w-[320px] lg:w-[340px]"
            />
          ))}
        </div>
      </section>
    </div>
  );
}
