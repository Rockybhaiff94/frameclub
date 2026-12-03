import type { MovieItem, RoomParticipantInfo } from '../types';

export interface AuthorOption {
  name: string;
  movieCount: number;
  sourceTypes: ('drive' | 'open_cinema')[];
}

/**
 * Extracts unique available movie authors/publishers with counts, sorted by count then name.
 */
export function extractAvailableAuthors(movies: MovieItem[]): AuthorOption[] {
  const map = new Map<string, { count: number; sources: Set<'drive' | 'open_cinema'> }>();
  for (const movie of movies) {
    const name = movie.publisherName.trim() || 'Community Publisher';
    const entry = map.get(name) ?? { count: 0, sources: new Set() };
    entry.count += 1;
    entry.sources.add(movie.sourceType);
    map.set(name, entry);
  }
  return Array.from(map.entries())
    .map(([name, info]) => ({
      name,
      movieCount: info.count,
      sourceTypes: Array.from(info.sources),
    }))
    .sort((a, b) => b.movieCount - a.movieCount || a.name.localeCompare(b.name));
}

/**
 * Filters available authors by a user's author search query.
 */
export function filterAuthors(authors: AuthorOption[], authorQuery: string): AuthorOption[] {
  const q = authorQuery.trim().toLowerCase();
  if (!q) return authors;
  return authors.filter((a) => a.name.toLowerCase().includes(q));
}

/**
 * Filters movies by title/genre/description/author search text and optional selected author.
 */
export function filterMoviesBySearchAndAuthor(
  movies: MovieItem[],
  movieQuery: string,
  selectedAuthor: string | null
): MovieItem[] {
  const q = movieQuery.trim().toLowerCase();
  const authorFilter = selectedAuthor?.trim().toLowerCase() ?? '';

  return movies.filter((m) => {
    if (authorFilter && m.publisherName.trim().toLowerCase() !== authorFilter) {
      return false;
    }
    if (!q) return true;
    return (
      m.title.toLowerCase().includes(q) ||
      m.genre.toLowerCase().includes(q) ||
      m.publisherName.toLowerCase().includes(q) ||
      m.description.toLowerCase().includes(q)
    );
  });
}

/**
 * Normalizes and validates a user-chosen custom room link/code slug.
 * Returns normalized uppercase code (e.g. "FRIDAY-NOIR") or null if invalid.
 */
export function sanitizeCustomRoomCode(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  if (cleaned.length < 3 || cleaned.length > 24) {
    return null;
  }
  return cleaned;
}

export interface EligibleParticipant {
  userId: number;
  displayName: string;
  status: RoomParticipantInfo['status'];
  online: boolean;
  joinedAtMs: number;
}

/**
 * Deterministically picks the next room host from remaining eligible participants:
 * 1. Must not be the outgoing host.
 * 2. Must have status === 'joined' and online === true.
 * 3. Earliest joinedAtMs wins; tie-breaker is lowest userId for atomic determinism.
 */
export function selectDeterministicReplacementHost(
  participants: EligibleParticipant[],
  outgoingHostUserId: number
): EligibleParticipant | null {
  const eligible = participants.filter(
    (p) => p.userId !== outgoingHostUserId && p.status === 'joined' && p.online
  );
  if (eligible.length === 0) return null;

  eligible.sort((a, b) => a.joinedAtMs - b.joinedAtMs || a.userId - b.userId);
  return eligible[0];
}

/**
 * Randomly picks the next room host from remaining eligible connected participants:
 * 1. Must not be the outgoing host.
 * 2. Must have status === 'joined' and online === true.
 */
export function selectRandomEligibleReplacementHost(
  participants: EligibleParticipant[],
  outgoingHostUserId: number
): EligibleParticipant | null {
  const eligible = participants.filter(
    (p) => p.userId !== outgoingHostUserId && p.status === 'joined' && p.online
  );
  if (eligible.length === 0) return null;
  const idx = Math.floor(Math.random() * eligible.length);
  return eligible[idx] ?? eligible[0];
}

export interface MovieAccessInput {
  visibility: 'public' | 'unlisted' | 'private';
  publisherUserId: number;
  viewerUserId: number | null;
  hasValidUnlistedToken: boolean;
  isAuthorizedInRoom: boolean;
  isSourceAvailable: boolean;
}

export type MovieAccessResult =
  | { allowed: true }
  | { allowed: false; statusCode: 403 | 404 | 410; reason: string };

/**
 * Enforces individual file-level movie permissions for Public, Unlisted, and Private movies.
 */
export function evaluateMovieAccess(input: MovieAccessInput): MovieAccessResult {
  if (!input.isSourceAvailable) {
    return {
      allowed: false,
      statusCode: 410,
      reason: 'This movie source is currently unavailable or sharing access was revoked by its owner.',
    };
  }

  const isOwner = input.viewerUserId !== null && input.viewerUserId === input.publisherUserId;
  if (isOwner) {
    return { allowed: true };
  }

  if (input.visibility === 'public') {
    return { allowed: true };
  }

  if (input.visibility === 'unlisted') {
    if (input.hasValidUnlistedToken || input.isAuthorizedInRoom) {
      return { allowed: true };
    }
    return {
      allowed: false,
      statusCode: 403,
      reason: 'This unlisted movie requires a valid authorized sharing link.',
    };
  }

  // Private movie: owner or explicitly authorized room member only
  if (input.isAuthorizedInRoom) {
    return { allowed: true };
  }
  return {
    allowed: false,
    statusCode: 403,
    reason: 'This movie is private and only accessible to its owner or authorized viewers.',
  };
}

/**
 * Determines whether a participant completed watching a movie (>= 90% of duration).
 */
export function isMovieCompleted(lastPositionSec: number, durationSec: number): boolean {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return false;
  if (!Number.isFinite(lastPositionSec) || lastPositionSec <= 0) return false;
  return lastPositionSec / durationSec >= 0.9;
}

const KNOWN_LANGUAGE_PATTERNS: { label: string; regex: RegExp }[] = [
  { label: 'Hindi', regex: /\bhindi\b|\bhin\b/i },
  { label: 'English', regex: /\benglish\b|\beng\b/i },
  { label: 'Tamil', regex: /\btamil\b|\btam\b/i },
  { label: 'Telugu', regex: /\btelugu\b|\btel\b/i },
  { label: 'Malayalam', regex: /\bmalayalam\b|\bmal\b/i },
  { label: 'Kannada', regex: /\bkannada\b|\bkan\b/i },
  { label: 'Japanese', regex: /\bjapanese\b|\bjpn\b/i },
  { label: 'Korean', regex: /\bkorean\b|\bkor\b/i },
  { label: 'Spanish', regex: /\bspanish\b|\besp\b|\bspa\b/i },
  { label: 'French', regex: /\bfrench\b|\bfre\b|\bfra\b/i },
  { label: 'German', regex: /\bgerman\b|\bger\b|\bdeu\b/i },
  { label: 'Dual Audio', regex: /\bdual[\s._-]*audio\b|\bmulti[\s._-]*audio\b/i },
];

/**
 * Extracts likely audio/dubbing languages from a filename or title
 * (e.g., "Resident Evil (2026) 1080p Hindi + English.mkv" -> ["Hindi", "English"]).
 */
export function detectAudioLanguagesFromTitle(titleOrFilename: string): string[] {
  const found: string[] = [];
  for (const item of KNOWN_LANGUAGE_PATTERNS) {
    if (item.regex.test(titleOrFilename) && !found.includes(item.label)) {
      found.push(item.label);
    }
  }
  return found.length > 0 ? found : ['Original Stereo'];
}
