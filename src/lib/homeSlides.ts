import type { MovieItem, WatchRoomSummary } from '../types';

export interface HeroSlide {
  id: string;
  kind: 'top_live_party' | 'highest_rated';
  spotlightLabel: string;
  movie: MovieItem;
  liveRoom: WatchRoomSummary | null;
  rating: number;
}

/**
 * Computes a deterministic community star rating (4.1 - 5.0) from likes and views.
 */
export function computeMovieRating(movie: Pick<MovieItem, 'likesCount' | 'viewsCount'>): number {
  const likes = Math.max(0, movie.likesCount);
  const views = Math.max(1, movie.viewsCount);
  const approvalRatio = Math.min(1, likes / Math.max(200, views * 0.45));
  const raw = 4.2 + approvalRatio * 0.75;
  return Math.round(Math.min(5.0, Math.max(4.1, raw)) * 10) / 10;
}

/**
 * Sorts active watch party rooms by highest live audience first, then playing state.
 */
export function sortLiveRoomsByAudience(liveRooms: WatchRoomSummary[]): WatchRoomSummary[] {
  return [...liveRooms].sort((a, b) => {
    if (b.viewerCount !== a.viewerCount) return b.viewerCount - a.viewerCount;
    if (a.isPlaying !== b.isPlaying) return a.isPlaying ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Sorts movies with the newest release year / most recently published first.
 */
export function sortLatestMovies(movies: MovieItem[]): MovieItem[] {
  return [...movies].sort((a, b) => {
    if (b.releaseYear !== a.releaseYear) return b.releaseYear - a.releaseYear;
    const dateCmp = b.createdAt.localeCompare(a.createdAt);
    if (dateCmp !== 0) return dateCmp;
    return b.id - a.id;
  });
}

/**
 * Builds the Netflix-style multi-slide hero carousel items.
 * Prioritizes:
 *  1. Top active Watch Party rooms with the highest live viewer counts
 *  2. Highest-rated / most-liked films in the catalog
 * Every slide represents a unique movie (deduplicated) up to `maxSlides`.
 */
export function buildHeroSlides(
  movies: MovieItem[],
  liveRooms: WatchRoomSummary[],
  maxSlides = 5
): HeroSlide[] {
  const slides: HeroSlide[] = [];
  const usedMovieIds = new Set<number>();
  const movieById = new Map(movies.map((m) => [m.id, m]));

  // 1. Highest-audience live Watch Party movies first
  const rankedRooms = sortLiveRoomsByAudience(liveRooms);
  for (const room of rankedRooms) {
    if (slides.length >= Math.min(2, maxSlides)) break;
    const movie = movieById.get(room.movieId);
    if (!movie || usedMovieIds.has(movie.id)) continue;
    usedMovieIds.add(movie.id);
    const rating = computeMovieRating(movie);
    slides.push({
      id: `live-${room.code}`,
      kind: 'top_live_party',
      spotlightLabel: `Most People Live · ${room.viewerCount} watching in ${room.code}`,
      movie,
      liveRoom: room,
      rating,
    });
  }

  // 2. Highest-rated & most-liked movies
  const rankedMovies = [...movies].sort((a, b) => {
    const scoreA = computeMovieRating(a) * 1000 + a.likesCount * 2 + a.viewsCount * 0.25;
    const scoreB = computeMovieRating(b) * 1000 + b.likesCount * 2 + b.viewsCount * 0.25;
    return scoreB - scoreA;
  });

  for (const movie of rankedMovies) {
    if (slides.length >= maxSlides) break;
    if (usedMovieIds.has(movie.id)) continue;
    usedMovieIds.add(movie.id);
    const rating = computeMovieRating(movie);
    const matchingRoom =
      rankedRooms.find((r) => r.movieId === movie.id) ?? null;
    slides.push({
      id: `rated-${movie.id}`,
      kind: 'highest_rated',
      spotlightLabel: matchingRoom
        ? `Highest Rated · ${rating.toFixed(1)} ★ · Live Now (${matchingRoom.viewerCount})`
        : `Highest Rated · ${rating.toFixed(1)} ★ · ${movie.likesCount.toLocaleString()} likes`,
      movie,
      liveRoom: matchingRoom,
      rating,
    });
  }

  return slides;
}
