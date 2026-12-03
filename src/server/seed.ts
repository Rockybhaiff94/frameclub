import { eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { movies, users } from '../db/schema.ts';
import {
  isDbConnectionError,
  isUsingFallbackStore,
  markDbFallbackActive,
} from './fallbackStore.ts';

let seeded = false;
let seedingPromise: Promise<void> | null = null;

function proxyImg(url: string): string {
  return `/api/media/image?url=${encodeURIComponent(url)}`;
}

export interface SeedMovieDef {
  slug: string;
  title: string;
  description: string;
  genre: string;
  releaseYear: number;
  durationSec: number;
  posterUrl: string;
  backdropUrl: string;
  streamUrl: string;
  mimeType: string;
  viewsCount: number;
  likesCount: number;
  isFeatured: boolean;
  publisherName: string;
}

export const SEED_MOVIES: SeedMovieDef[] = [
  {
    slug: 'big-buck-bunny',
    title: 'Big Buck Bunny',
    description:
      'A gentle giant rabbit living in an idyllic forest meadow deals with three mischievous rodents in the Blender Foundation open-source animated comedy.',
    genre: 'Animation',
    releaseYear: 2008,
    durationSec: 596,
    posterUrl: proxyImg('https://peach.blender.org/wp-content/uploads/title_anouncement.jpg?x11217'),
    backdropUrl: proxyImg('https://peach.blender.org/wp-content/uploads/title_anouncement.jpg?x11217'),
    streamUrl:
      'https://archive.org/download/BigBuckBunny_124/Content/big_buck_bunny_720p_surround.mp4',
    mimeType: 'video/mp4',
    viewsCount: 0,
    likesCount: 0,
    isFeatured: true,
    publisherName: 'Blender Foundation',
  },
  {
    slug: 'sintel',
    title: 'Sintel',
    description:
      'A lonely young woman travels across harsh wastelands in search of a baby dragon she once befriended in Blender Studio’s fantasy short film.',
    genre: 'Fantasy',
    releaseYear: 2010,
    durationSec: 888,
    posterUrl: proxyImg('https://archive.org/download/Sintel/Poster.jpg'),
    backdropUrl: proxyImg('https://archive.org/download/Sintel/Poster.jpg'),
    streamUrl: 'https://archive.org/download/Sintel/sintel-2048-stereo_512kb.mp4',
    mimeType: 'video/mp4',
    viewsCount: 0,
    likesCount: 0,
    isFeatured: true,
    publisherName: 'Blender Foundation',
  },
  {
    slug: 'elephants-dream',
    title: 'Elephants Dream',
    description:
      'Two companions, Proog and Emo, navigate an ever-shifting surreal mechanical labyrinth in the world’s first open-source animated short.',
    genre: 'Sci-Fi',
    releaseYear: 2006,
    durationSec: 654,
    posterUrl: proxyImg(
      'https://upload.wikimedia.org/wikipedia/commons/thumb/9/90/Elephants_Dream_s1_proog.jpg/1280px-Elephants_Dream_s1_proog.jpg'
    ),
    backdropUrl: proxyImg(
      'https://upload.wikimedia.org/wikipedia/commons/thumb/9/90/Elephants_Dream_s1_proog.jpg/1280px-Elephants_Dream_s1_proog.jpg'
    ),
    streamUrl: 'https://archive.org/download/ElephantsDream/ed_1024_512kb.mp4',
    mimeType: 'video/mp4',
    viewsCount: 0,
    likesCount: 0,
    isFeatured: false,
    publisherName: 'Orange Open Movie Project',
  },
  {
    slug: 'tears-of-steel',
    title: 'Tears of Steel',
    description:
      'In a futuristic Amsterdam overrun by robots, a small band of scientists and soldiers race to rewrite a pivotal moment in human history.',
    genre: 'Sci-Fi',
    releaseYear: 2012,
    durationSec: 734,
    posterUrl: proxyImg('https://archive.org/services/img/TearsOfSteel'),
    backdropUrl: proxyImg('https://archive.org/services/img/TearsOfSteel'),
    streamUrl: 'https://download.blender.org/demo/movies/ToS/tears_of_steel_720p.mov',
    mimeType: 'video/quicktime',
    viewsCount: 0,
    likesCount: 0,
    isFeatured: false,
    publisherName: 'Blender Foundation',
  },
  {
    slug: 'popeye-for-president',
    title: 'Popeye for President',
    description:
      'Popeye and Bluto campaign head-to-head for the presidency while trying to win Olive Oyl’s deciding vote in this 1956 public-domain classic.',
    genre: 'Classic',
    releaseYear: 1956,
    durationSec: 370,
    posterUrl: proxyImg('https://archive.org/services/img/Popeye_forPresident'),
    backdropUrl: proxyImg('https://archive.org/services/img/Popeye_forPresident'),
    streamUrl: 'https://archive.org/download/Popeye_forPresident/Popeye_forPresident_512kb.mp4',
    mimeType: 'video/mp4',
    viewsCount: 0,
    likesCount: 0,
    isFeatured: false,
    publisherName: 'Public Domain Archive',
  },
];

export const OPEN_CINEMA_STREAM_MAP = new Map<string, { url: string; mimeType: string }>(
  SEED_MOVIES.map((m) => [m.slug, { url: m.streamUrl, mimeType: m.mimeType }])
);

export async function ensureSeedData(): Promise<void> {
  if (seeded || isUsingFallbackStore()) return;
  if (seedingPromise) return seedingPromise;

  seedingPromise = (async () => {
    try {
      const existing = await db.select({ id: movies.id }).from(movies).limit(1);
      if (existing.length > 0) {
        seeded = true;
        return;
      }

      const [curator] = await db
        .insert(users)
        .values({
          uid: 'system:open-cinema-curator',
          username: 'open_cinema',
          displayName: 'Open Cinema',
          email: null,
          role: 'curator',
        })
        .onConflictDoUpdate({
          target: users.uid,
          set: { displayName: 'Open Cinema' },
        })
        .returning();

      for (const item of SEED_MOVIES) {
        await db
          .insert(movies)
          .values({
            slug: item.slug,
            title: item.title,
            description: item.description,
            genre: item.genre,
            releaseYear: item.releaseYear,
            durationSec: item.durationSec,
            posterUrl: item.posterUrl,
            backdropUrl: item.backdropUrl,
            sourceType: 'open_cinema',
            publisherUserId: curator.id,
            publisherName: item.publisherName,
            visibility: 'public',
            sharingConsentConfirmed: true,
            viewsCount: 0,
            likesCount: 0,
            isFeatured: item.isFeatured,
          })
          .onConflictDoNothing({ target: movies.slug });
      }

      seeded = true;
    } catch (err) {
      if (isDbConnectionError(err)) {
        markDbFallbackActive();
        seedingPromise = null;
        return;
      }
      console.error('Seed initialization warning:', err);
      seedingPromise = null;
    }
  })();

  return seedingPromise;
}
