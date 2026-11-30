import { eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  chatMessages,
  movies,
  playbackStates,
  roomParticipants,
  users,
  watchRooms,
} from '../db/schema.ts';
import {
  isDbConnectionError,
  isUsingFallbackStore,
  markDbFallbackActive,
} from './fallbackStore.ts';

let seeded = false;
let seedingPromise: Promise<void> | null = null;

export const SEED_MOVIES = [
  {
    slug: 'harbor-after-rain',
    title: 'Harbor After Rain',
    description:
      'On the final ferry crossing across Tokyo Bay, a nocturnal sound recordist and a shipboard cartographer trace a forgotten maritime frequency through rain-drenched piers.',
    genre: 'Neo-Noir',
    releaseYear: 2026,
    durationSec: 48,
    posterUrl: '/src/assets/images/paper_harbor_rain_1795884510085.jpg',
    backdropUrl: '/src/assets/images/paper_harbor_rain_1795884510085.jpg',
    viewsCount: 1842,
    likesCount: 418,
    isFeatured: true,
    publisherName: 'Kurokawa Cinema Collective',
  },
  {
    slug: 'orbital-drift',
    title: 'Orbital Drift',
    description:
      'Stationed alone aboard an aging Lagrange observatory, an atmospheric physicist receives a delayed optical transmission from an amber moon that shifts her mission forever.',
    genre: 'Sci-Fi',
    releaseYear: 2026,
    durationSec: 48,
    posterUrl: '/src/assets/images/paper_orbital_drift_1795884510951.jpg',
    backdropUrl: '/src/assets/images/paper_orbital_drift_1795884510951.jpg',
    viewsCount: 2410,
    likesCount: 612,
    isFeatured: false,
    publisherName: 'Meridian Film Lab',
  },
  {
    slug: 'sleeper-car-nine',
    title: 'Sleeper Car Nine',
    description:
      'Snowed in along an Alpine mountain pass, three strangers sharing an overnight locomotive compartment uncover a decades-old manuscript tucked beneath a brass lamp.',
    genre: 'Mystery',
    releaseYear: 2025,
    durationSec: 48,
    posterUrl: '/src/assets/images/paper_sleeper_car_1795884512624.jpg',
    backdropUrl: '/src/assets/images/paper_sleeper_car_1795884512624.jpg',
    viewsCount: 1520,
    likesCount: 389,
    isFeatured: false,
    publisherName: 'Atelier Nord',
  },
  {
    slug: 'velvet-echo',
    title: 'Velvet Echo',
    description:
      'Filmed in a single nocturnal take inside a subterranean jazz cellar, a retiring tenor saxophonist records one final improvisation with the ensemble that raised him.',
    genre: 'Music',
    releaseYear: 2025,
    durationSec: 48,
    posterUrl: '/src/assets/images/paper_velvet_echo_1795884514807.jpg',
    backdropUrl: '/src/assets/images/paper_velvet_echo_1795884514807.jpg',
    viewsCount: 1194,
    likesCount: 475,
    isFeatured: false,
    publisherName: 'Blue Note Archive',
  },
  {
    slug: 'salt-horizon',
    title: 'Salt Horizon',
    description:
      'A seafaring documentary following a six-person timber research schooner charting winter swells and bioluminescent currents across the North Atlantic shelf.',
    genre: 'Documentary',
    releaseYear: 2026,
    durationSec: 48,
    posterUrl: '/src/assets/images/paper_salt_horizon_1795884514800.jpg',
    backdropUrl: '/src/assets/images/paper_salt_horizon_1795884514800.jpg',
    viewsCount: 980,
    likesCount: 264,
    isFeatured: false,
    publisherName: 'Faroe Field Works',
  },
  {
    slug: 'the-glass-conservatory',
    title: 'The Glass Conservatory',
    description:
      'After twilight closes a brutalist botanical archive, a visiting archivist discovers that the sodium-lit canopy conceals a secret acoustic chamber built in 1974.',
    genre: 'Thriller',
    releaseYear: 2026,
    durationSec: 48,
    posterUrl: '/src/assets/images/paper_glass_conservatory_1795884516177.jpg',
    backdropUrl: '/src/assets/images/paper_glass_conservatory_1795884516177.jpg',
    viewsCount: 1365,
    likesCount: 341,
    isFeatured: false,
    publisherName: 'Monolith Pictures',
  },
];

export async function ensureSeedData(): Promise<void> {
  if (seeded || isUsingFallbackStore()) return;
  if (seedingPromise) return seedingPromise;

  seedingPromise = (async () => {
    try {
      const existing = await db.select({ id: movies.id }).from(movies).limit(1);
      if (existing.length > 0) {
        // Keep seeded Open Cinema films synced to the latest paper-illustrated artwork
        for (const item of SEED_MOVIES) {
          await db
            .update(movies)
            .set({ posterUrl: item.posterUrl, backdropUrl: item.backdropUrl })
            .where(eq(movies.slug, item.slug));
        }

        // Ensure third live public screening (WP-VELVET) exists for richer Live View
        const [velvetRoom] = await db
          .select({ id: watchRooms.id })
          .from(watchRooms)
          .where(eq(watchRooms.code, 'WP-VELVET'))
          .limit(1);

        if (!velvetRoom) {
          const [curatorRow] = await db
            .select()
            .from(users)
            .where(eq(users.uid, 'system:open-cinema-curator'))
            .limit(1);
          const [velvetMovie] = await db
            .select()
            .from(movies)
            .where(eq(movies.slug, 'velvet-echo'))
            .limit(1);
          if (curatorRow && velvetMovie) {
            const [room3] = await db
              .insert(watchRooms)
              .values({
                code: 'WP-VELVET',
                name: 'Midnight Jazz Cellar Live',
                movieId: velvetMovie.id,
                hostUserId: curatorRow.id,
                visibility: 'public',
                accessMode: 'open',
                status: 'active',
                allowMemberInvites: true,
              })
              .onConflictDoNothing({ target: watchRooms.code })
              .returning();
            if (room3) {
              await db
                .insert(roomParticipants)
                .values({
                  roomId: room3.id,
                  userId: curatorRow.id,
                  displayName: curatorRow.displayName,
                  role: 'host',
                  status: 'joined',
                })
                .onConflictDoNothing();
              await db
                .insert(playbackStates)
                .values({
                  roomId: room3.id,
                  movieId: velvetMovie.id,
                  isPlaying: true,
                  positionSec: 11.0,
                  playbackRate: 1.0,
                  lastSyncAt: new Date(),
                  updatedByUserId: curatorRow.id,
                })
                .onConflictDoNothing();
            }
          }
        }

        seeded = true;
        return;
      }

      const [curator] = await db
        .insert(users)
        .values({
          uid: 'system:open-cinema-curator',
          username: 'watchparty_curator',
          displayName: 'Cinema Host',
          email: 'curator@watchparty.local',
          role: 'curator',
        })
        .onConflictDoUpdate({
          target: users.uid,
          set: { displayName: 'Cinema Host' },
        })
        .returning();

      const insertedMovies = [];
      for (const item of SEED_MOVIES) {
        const [m] = await db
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
            viewsCount: item.viewsCount,
            likesCount: item.likesCount,
            isFeatured: item.isFeatured,
          })
          .onConflictDoNothing({ target: movies.slug })
          .returning();
        if (m) insertedMovies.push(m);
      }

      const firstMovie =
        insertedMovies[0] ??
        (await db.select().from(movies).where(eq(movies.slug, 'harbor-after-rain')).limit(1))[0];
      const secondMovie =
        insertedMovies[1] ??
        (await db.select().from(movies).where(eq(movies.slug, 'orbital-drift')).limit(1))[0];

      if (firstMovie) {
        const [room1] = await db
          .insert(watchRooms)
          .values({
            code: 'WP-HARBOR',
            name: 'Late Night Harbor Screening',
            movieId: firstMovie.id,
            hostUserId: curator.id,
            visibility: 'public',
            accessMode: 'open',
            status: 'active',
            allowMemberInvites: true,
          })
          .onConflictDoNothing({ target: watchRooms.code })
          .returning();

        if (room1) {
          await db
            .insert(roomParticipants)
            .values({
              roomId: room1.id,
              userId: curator.id,
              displayName: curator.displayName,
              role: 'host',
              status: 'joined',
            })
            .onConflictDoNothing();

          await db
            .insert(playbackStates)
            .values({
              roomId: room1.id,
              movieId: firstMovie.id,
              isPlaying: true,
              positionSec: 16.5,
              playbackRate: 1.0,
              lastSyncAt: new Date(),
              updatedByUserId: curator.id,
            })
            .onConflictDoNothing();

          await db.insert(chatMessages).values({
            roomId: room1.id,
            userId: curator.id,
            authorName: curator.displayName,
            content: 'Welcome to the Harbor After Rain screening — jump in anytime, playback syncs automatically.',
            messageType: 'system',
          });
        }
      }

      if (secondMovie) {
        const [room2] = await db
          .insert(watchRooms)
          .values({
            code: 'WP-ORBIT',
            name: 'Orbital Drift 70mm Watch Party',
            movieId: secondMovie.id,
            hostUserId: curator.id,
            visibility: 'public',
            accessMode: 'open',
            status: 'active',
            allowMemberInvites: true,
          })
          .onConflictDoNothing({ target: watchRooms.code })
          .returning();

        if (room2) {
          await db
            .insert(roomParticipants)
            .values({
              roomId: room2.id,
              userId: curator.id,
              displayName: curator.displayName,
              role: 'host',
              status: 'joined',
            })
            .onConflictDoNothing();

          await db
            .insert(playbackStates)
            .values({
              roomId: room2.id,
              movieId: secondMovie.id,
              isPlaying: false,
              positionSec: 22.0,
              playbackRate: 1.0,
              lastSyncAt: new Date(),
              updatedByUserId: curator.id,
            })
            .onConflictDoNothing();
        }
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
