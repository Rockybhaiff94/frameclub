import test from 'node:test';
import assert from 'node:assert/strict';
import type { MovieItem, WatchRoomSummary } from '../types';
import {
  buildHeroSlides,
  computeMovieRating,
  sortLatestMovies,
  sortLiveRoomsByAudience,
} from './homeSlides';

function makeMovie(overrides: Partial<MovieItem>): MovieItem {
  return {
    id: 1,
    slug: 'sample',
    title: 'Sample Film',
    description: 'Description',
    genre: 'Sci-Fi',
    releaseYear: 2026,
    durationSec: 48,
    posterUrl: '/poster.jpg',
    backdropUrl: '/backdrop.jpg',
    sourceType: 'open_cinema',
    publisherUserId: 1,
    publisherName: 'Studio',
    visibility: 'public',
    viewsCount: 1000,
    likesCount: 300,
    isFeatured: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    isLiked: false,
    inWatchlist: false,
    lastPositionSec: 0,
    watchedAt: null,
    activeRoomCode: null,
    activeRoomViewers: 0,
    ...overrides,
  };
}

function makeRoom(overrides: Partial<WatchRoomSummary>): WatchRoomSummary {
  return {
    id: 10,
    code: 'WP-AAA',
    name: 'Room A',
    visibility: 'public',
    accessMode: 'open',
    hasPassword: false,
    movieId: 1,
    movieTitle: 'Sample Film',
    moviePosterUrl: '/poster.jpg',
    movieBackdropUrl: '/backdrop.jpg',
    movieGenre: 'Sci-Fi',
    movieDurationSec: 48,
    hostUserId: 1,
    hostName: 'Host',
    hostAvatarUrl: null,
    status: 'active',
    viewerCount: 3,
    isPlaying: true,
    positionSec: 12,
    playbackRate: 1.0,
    lastSyncAtMs: Date.now(),
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

test('computeMovieRating produces bounded deterministic star ratings', () => {
  const high = computeMovieRating({ likesCount: 700, viewsCount: 1200 });
  const low = computeMovieRating({ likesCount: 10, viewsCount: 2000 });
  assert.ok(high > low);
  assert.ok(high <= 5.0 && high >= 4.1);
  assert.ok(low <= 5.0 && low >= 4.1);
});

test('buildHeroSlides leads with highest-viewer live parties then highest-rated unique movies', () => {
  const m1 = makeMovie({ id: 1, title: 'Harbor', likesCount: 400, viewsCount: 1800 });
  const m2 = makeMovie({ id: 2, title: 'Orbital', likesCount: 700, viewsCount: 2400 });
  const m3 = makeMovie({ id: 3, title: 'Velvet', likesCount: 550, viewsCount: 1100 });
  const m4 = makeMovie({ id: 4, title: 'Salt', likesCount: 200, viewsCount: 900 });

  const r1 = makeRoom({ code: 'WP-SMALL', movieId: 1, viewerCount: 2 });
  const r2 = makeRoom({ code: 'WP-CROWD', movieId: 3, viewerCount: 9 });

  const slides = buildHeroSlides([m1, m2, m3, m4], [r1, r2], 4);
  assert.equal(slides.length, 4);
  assert.equal(slides[0].kind, 'top_live_party');
  assert.equal(slides[0].movie.id, 3);
  assert.equal(slides[0].liveRoom?.code, 'WP-CROWD');
  assert.equal(slides[1].kind, 'top_live_party');
  assert.equal(slides[1].movie.id, 1);
  assert.equal(slides[2].kind, 'highest_rated');
  assert.equal(slides[2].movie.id, 2);
  // Ensure no duplicate movies
  const ids = new Set(slides.map((s) => s.movie.id));
  assert.equal(ids.size, slides.length);
});

test('sortLatestMovies and sortLiveRoomsByAudience order correctly', () => {
  const oldFilm = makeMovie({ id: 1, releaseYear: 2025, createdAt: '2025-11-01T00:00:00.000Z' });
  const newFilm = makeMovie({ id: 2, releaseYear: 2026, createdAt: '2026-03-01T00:00:00.000Z' });
  const sortedMovies = sortLatestMovies([oldFilm, newFilm]);
  assert.equal(sortedMovies[0].id, 2);

  const pausedRoom = makeRoom({ code: 'WP-1', viewerCount: 2, isPlaying: false });
  const playingRoom = makeRoom({ code: 'WP-2', viewerCount: 2, isPlaying: true });
  const crowdedRoom = makeRoom({ code: 'WP-3', viewerCount: 8, isPlaying: false });
  const sortedRooms = sortLiveRoomsByAudience([pausedRoom, playingRoom, crowdedRoom]);
  assert.deepEqual(
    sortedRooms.map((r) => r.code),
    ['WP-3', 'WP-2', 'WP-1']
  );
});
