import test from 'node:test';
import assert from 'node:assert/strict';
import type { MovieItem } from '../types';
import { evaluateRoomAccess } from './security';
import {
  evaluateMovieAccess,
  extractAvailableAuthors,
  filterAuthors,
  filterMoviesBySearchAndAuthor,
  isMovieCompleted,
  sanitizeCustomRoomCode,
  selectDeterministicReplacementHost,
  selectRandomEligibleReplacementHost,
} from './sessionLifecycle';

const SAMPLE_MOVIES: MovieItem[] = [
  {
    id: 1,
    slug: 'harbor-after-rain',
    title: 'Harbor After Rain',
    description: 'Ferry crossing across Tokyo Bay.',
    genre: 'Neo-Noir',
    releaseYear: 2026,
    durationSec: 48,
    posterUrl: '/src/assets/images/paper_harbor_rain_1795884510085.jpg',
    backdropUrl: '/src/assets/images/paper_harbor_rain_1795884510085.jpg',
    sourceType: 'open_cinema',
    publisherUserId: 1,
    publisherName: 'Kurokawa Cinema Collective',
    visibility: 'public',
    viewsCount: 1842,
    likesCount: 418,
    isFeatured: true,
    createdAt: '2026-11-28T00:00:00.000Z',
    isLiked: false,
    inWatchlist: false,
    lastPositionSec: 0,
    watchedAt: null,
    activeRoomCode: 'WP-HARBOR',
    activeRoomViewers: 6,
  },
  {
    id: 2,
    slug: 'orbital-drift',
    title: 'Orbital Drift',
    description: 'Lagrange observatory optical signal.',
    genre: 'Sci-Fi',
    releaseYear: 2026,
    durationSec: 48,
    posterUrl: '/src/assets/images/paper_orbital_drift_1795884510951.jpg',
    backdropUrl: '/src/assets/images/paper_orbital_drift_1795884510951.jpg',
    sourceType: 'drive',
    publisherUserId: 2,
    publisherName: 'Meridian Film Lab',
    visibility: 'public',
    viewsCount: 2410,
    likesCount: 612,
    isFeatured: false,
    createdAt: '2026-11-27T00:00:00.000Z',
    isLiked: false,
    inWatchlist: false,
    lastPositionSec: 0,
    watchedAt: null,
    activeRoomCode: null,
    activeRoomViewers: 0,
  },
];

test('extractAvailableAuthors and filterMoviesBySearchAndAuthor support searching movies and authors', () => {
  const authors = extractAvailableAuthors(SAMPLE_MOVIES);
  assert.equal(authors.length, 2);

  const matchedAuthors = filterAuthors(authors, 'meridian');
  assert.equal(matchedAuthors.length, 1);
  assert.equal(matchedAuthors[0].name, 'Meridian Film Lab');

  const byMovie = filterMoviesBySearchAndAuthor(SAMPLE_MOVIES, 'harbor', '');
  assert.equal(byMovie.length, 1);
  assert.equal(byMovie[0].id, 1);

  const byAuthor = filterMoviesBySearchAndAuthor(SAMPLE_MOVIES, '', 'Meridian Film Lab');
  assert.equal(byAuthor.length, 1);
  assert.equal(byAuthor[0].id, 2);
});

test('sanitizeCustomRoomCode normalizes slugs and rejects too-short or invalid inputs', () => {
  assert.equal(sanitizeCustomRoomCode('  friday night! '), 'FRIDAY-NIGHT');
  assert.equal(sanitizeCustomRoomCode('wp_club_99'), 'WP-CLUB-99');
  assert.equal(sanitizeCustomRoomCode('a!'), null);
  assert.equal(sanitizeCustomRoomCode('this-slug-is-way-too-long-for-room-links'), null);
});

test('selectDeterministicReplacementHost picks earliest online joined participant and ignores offline/kicked', () => {
  const winner = selectDeterministicReplacementHost(
    [
      { userId: 10, displayName: 'Host', status: 'joined', online: true, joinedAtMs: 1000 },
      { userId: 11, displayName: 'OfflineFirst', status: 'joined', online: false, joinedAtMs: 1100 },
      { userId: 12, displayName: 'Pending', status: 'pending', online: true, joinedAtMs: 1200 },
      { userId: 14, displayName: 'SecondViewer', status: 'joined', online: true, joinedAtMs: 2500 },
      { userId: 13, displayName: 'FirstOnline', status: 'joined', online: true, joinedAtMs: 1500 },
    ],
    10
  );
  assert.equal(winner?.userId, 13);

  const none = selectDeterministicReplacementHost(
    [{ userId: 10, displayName: 'Host', status: 'joined', online: true, joinedAtMs: 1000 }],
    10
  );
  assert.equal(none, null);
});

test('evaluateMovieAccess enforces public, unlisted, private, owner, and source-revocation rules', () => {
  assert.equal(
    evaluateMovieAccess({
      visibility: 'public',
      publisherUserId: 1,
      viewerUserId: 9,
      hasValidUnlistedToken: false,
      isAuthorizedInRoom: false,
      isSourceAvailable: true,
    }).allowed,
    true
  );

  // Unlisted requires valid share token or authorized room
  assert.equal(
    evaluateMovieAccess({
      visibility: 'unlisted',
      publisherUserId: 1,
      viewerUserId: 9,
      hasValidUnlistedToken: false,
      isAuthorizedInRoom: false,
      isSourceAvailable: true,
    }).allowed,
    false
  );
  assert.equal(
    evaluateMovieAccess({
      visibility: 'unlisted',
      publisherUserId: 1,
      viewerUserId: 9,
      hasValidUnlistedToken: true,
      isAuthorizedInRoom: false,
      isSourceAvailable: true,
    }).allowed,
    true
  );

  // Private blocks outsiders even with token, allows owner or authorized room member
  assert.equal(
    evaluateMovieAccess({
      visibility: 'private',
      publisherUserId: 1,
      viewerUserId: 9,
      hasValidUnlistedToken: true,
      isAuthorizedInRoom: false,
      isSourceAvailable: true,
    }).allowed,
    false
  );
  assert.equal(
    evaluateMovieAccess({
      visibility: 'private',
      publisherUserId: 1,
      viewerUserId: 1,
      hasValidUnlistedToken: false,
      isAuthorizedInRoom: false,
      isSourceAvailable: true,
    }).allowed,
    true
  );

  // Revoked source always blocks with 410
  const revoked = evaluateMovieAccess({
    visibility: 'public',
    publisherUserId: 1,
    viewerUserId: 1,
    hasValidUnlistedToken: true,
    isAuthorizedInRoom: true,
    isSourceAvailable: false,
  });
  assert.equal(revoked.allowed, false);
  if (!revoked.allowed) assert.equal(revoked.statusCode, 410);
});

test('evaluateRoomAccess grants direct entry to authorized Discord call members even in private rooms', () => {
  const decision = evaluateRoomAccess({
    visibility: 'private',
    accessMode: 'invite_only',
    isHost: false,
    hasValidInvite: false,
    hasPassword: true,
    passwordValid: false,
    isDirectCallMemberAuthorized: true,
  });
  assert.equal(decision.allowed, true);

  // Kicked members remain blocked even if on call
  const kicked = evaluateRoomAccess({
    visibility: 'private',
    accessMode: 'invite_only',
    isHost: false,
    existingStatus: 'kicked',
    hasValidInvite: true,
    hasPassword: false,
    passwordValid: false,
    isDirectCallMemberAuthorized: true,
  });
  assert.equal(kicked.allowed, false);
});

test('isMovieCompleted detects >= 90% playback completion cleanly', () => {
  assert.equal(isMovieCompleted(44, 48), true);
  assert.equal(isMovieCompleted(30, 48), false);
  assert.equal(isMovieCompleted(10, 0), false);
});

test('selectRandomEligibleReplacementHost excludes outgoing host, offline, and non-joined participants', () => {
  const candidates = [
    { userId: 1, displayName: 'Host', status: 'joined' as const, online: true, joinedAtMs: 100 },
    { userId: 2, displayName: 'Offline', status: 'joined' as const, online: false, joinedAtMs: 200 },
    { userId: 3, displayName: 'Left', status: 'left' as const, online: true, joinedAtMs: 300 },
    { userId: 4, displayName: 'ViewerA', status: 'joined' as const, online: true, joinedAtMs: 400 },
    { userId: 5, displayName: 'ViewerB', status: 'joined' as const, online: true, joinedAtMs: 500 },
  ];
  for (let i = 0; i < 10; i++) {
    const picked = selectRandomEligibleReplacementHost(candidates, 1);
    assert.ok(picked && (picked.userId === 4 || picked.userId === 5));
  }
  assert.equal(
    selectRandomEligibleReplacementHost(
      [
        { userId: 1, displayName: 'Host', status: 'joined', online: true, joinedAtMs: 100 },
        { userId: 2, displayName: 'Offline', status: 'joined', online: false, joinedAtMs: 200 },
      ],
      1
    ),
    null
  );
});
