import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from './src/db/index.ts';
import {
  chatMessages,
  discordAccounts,
  driveFiles,
  googleAccounts,
  movieLikes,
  movies,
  movieViews,
  notifications,
  playbackStates,
  roomInvitations,
  roomParticipants,
  users,
  watchlists,
  watchRooms,
} from './src/db/schema.ts';
import {
  createSessionToken,
  createStreamTicket,
  decryptSecret,
  encryptSecret,
  evaluateRoomAccess,
  hashPassword,
  isSafeMediaUrl,
  SlidingWindowRateLimiter,
  verifyPassword,
  verifyStreamTicket,
} from './src/lib/security.ts';
import {
  buildUserProfile,
  optionalAuth,
  requireAuth,
  upsertUserRecord,
  type AuthedRequest,
} from './src/server/auth.ts';
import {
  fetchGoogleDriveFileMeta,
  listGoogleDriveVideos,
  proxyGoogleDriveStream,
  streamLocalMediaFile,
} from './src/server/driveProxy.ts';
import {
  buildRoomDetail,
  getMovieCatalogForUser,
  listPublicLiveRooms,
} from './src/server/roomsService.ts';
import { ensureSeedData } from './src/server/seed.ts';
import {
  fallbackStore,
  isDbConnectionError,
  isUsingFallbackStore,
  markDbFallbackActive,
} from './src/server/fallbackStore.ts';
import { WatchPartyWsHub } from './src/server/wsHub.ts';

const PORT = Number(process.env.PORT) || 3000;
const isProd = process.env.NODE_ENV === 'production';

const apiLimiter = new SlidingWindowRateLimiter(120, 60_000);
const authLimiter = new SlidingWindowRateLimiter(30, 60_000);

function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  const bytes = crypto.randomBytes(4);
  for (let i = 0; i < 4; i++) {
    suffix += chars[bytes[i] % chars.length];
  }
  return `WP-${suffix}`;
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);

  app.use(express.json({ limit: '512kb' }));

  // Basic security headers compatible with Discord Activity & AI Studio iframes
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Global lightweight API rate limiting
  app.use('/api', (req, res, next) => {
    const ip = req.ip || 'unknown';
    if (!apiLimiter.allow(`api:${ip}`)) {
      res.status(429).json({ error: 'Too many requests. Please slow down.' });
      return;
    }
    next();
  });

  const httpServer = http.createServer(app);
  const wsHub = new WatchPartyWsHub(httpServer);

  // ---------------------------------------------------------------------------
  // 1. AUTHENTICATION & USER PROFILE ROUTES
  // ---------------------------------------------------------------------------

  // Create or resume a Web Activity session (for browser preview or non-Discord web users)
  app.post('/api/auth/session', async (req, res) => {
    const ip = req.ip || 'unknown';
    if (!authLimiter.allow(`sess:${ip}`)) {
      res.status(429).json({ error: 'Too many authentication attempts.' });
      return;
    }
    try {
      await ensureSeedData();
      const rawName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim() : '';
      const safeName = rawName.slice(0, 32) || `Guest_${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
      const uid = `web:${crypto.randomUUID()}`;
      const username = safeName.toLowerCase().replace(/[^a-z0-9_]/g, '_') || 'guest';

      const user = await upsertUserRecord({
        uid,
        username,
        displayName: safeName,
      });

      const token = createSessionToken({
        uid: user.uid,
        userId: user.id,
        provider: 'guest',
      });
      const profile = await buildUserProfile(user.id, 'guest');
      res.json({ token, user: profile });
    } catch (error) {
      console.error('Session creation failed:', error);
      res.status(500).json({ error: 'Failed to start session.' });
    }
  });

  // Sync Firebase Auth user and optionally store encrypted Google Drive access token
  app.post('/api/auth/firebase', requireAuth, async (req: AuthedRequest, res) => {
    try {
      await ensureSeedData();
      const user = req.authUser!;
      const driveAccessToken =
        typeof req.body?.driveAccessToken === 'string' ? req.body.driveAccessToken.trim() : '';
      const email = user.email ?? (typeof req.body?.email === 'string' ? req.body.email.trim() : '');

      if (driveAccessToken && email) {
        const encrypted = encryptSecret(driveAccessToken);
        await db
          .insert(googleAccounts)
          .values({
            userId: user.id,
            googleSub: user.uid,
            email,
            scope: 'https://www.googleapis.com/auth/drive.readonly',
            encryptedAccessToken: encrypted,
            tokenExpiresAt: new Date(Date.now() + 55 * 60 * 1000),
            driveConnected: true,
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: googleAccounts.userId,
            set: {
              email,
              encryptedAccessToken: encrypted,
              tokenExpiresAt: new Date(Date.now() + 55 * 60 * 1000),
              driveConnected: true,
              updatedAt: new Date(),
            },
          });
      }

      const profile = await buildUserProfile(user.id, 'firebase');
      res.json({ user: profile });
    } catch (error) {
      console.error('Firebase sync failed:', error);
      res.status(500).json({ error: 'Failed to synchronize Google account.' });
    }
  });

  app.get('/api/auth/me', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const profile = await buildUserProfile(req.authUser!.id, req.authUser!.provider);
      res.json({ user: profile });
    } catch (error) {
      console.error('Fetch me failed:', error);
      res.status(500).json({ error: 'Failed to fetch user profile.' });
    }
  });

  app.patch('/api/auth/profile', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const displayName =
        typeof req.body?.displayName === 'string' ? req.body.displayName.trim() : '';
      if (displayName.length < 2 || displayName.length > 32) {
        res.status(400).json({ error: 'Display name must be between 2 and 32 characters.' });
        return;
      }

      if (isUsingFallbackStore()) {
        fallbackStore.updateUserDisplayName(req.authUser!.id, displayName);
      } else {
        try {
          await db
            .update(users)
            .set({ displayName, updatedAt: new Date() })
            .where(eq(users.id, req.authUser!.id));
        } catch (err) {
          if (isDbConnectionError(err)) {
            markDbFallbackActive();
            fallbackStore.updateUserDisplayName(req.authUser!.id, displayName);
          } else {
            throw err;
          }
        }
      }

      const profile = await buildUserProfile(req.authUser!.id, req.authUser!.provider);
      res.json({ user: profile });
    } catch (error) {
      console.error('Profile update failed:', error);
      res.status(500).json({ error: 'Failed to update display name.' });
    }
  });

  // ---------------------------------------------------------------------------
  // 2. DISCORD EMBEDDED ACTIVITY & OAUTH2 ROUTES
  // ---------------------------------------------------------------------------

  // Token exchange endpoint for Discord Embedded App SDK (client secret stays strictly server-side)
  app.post('/api/discord/token', async (req, res) => {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    const clientId = process.env.DISCORD_CLIENT_ID || process.env.VITE_DISCORD_CLIENT_ID;
    const clientSecret = process.env.DISCORD_CLIENT_SECRET;

    if (!code) {
      res.status(400).json({ error: 'Missing Discord authorization code.' });
      return;
    }
    if (!clientId || !clientSecret) {
      res.status(503).json({
        error: 'Discord OAuth credentials are not configured on the server.',
      });
      return;
    }

    try {
      const tokenResp = await fetch('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: 'authorization_code',
          code,
        }),
      });

      if (!tokenResp.ok) {
        res.status(401).json({ error: 'Discord authorization code exchange failed.' });
        return;
      }

      const tokenData = (await tokenResp.json()) as {
        access_token: string;
        expires_in?: number;
      };

      // Retrieve Discord user identity to create/link PostgreSQL account
      const userResp = await fetch('https://discord.com/api/users/@me', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });

      let sessionToken: string | undefined;
      if (userResp.ok) {
        const dUser = (await userResp.json()) as {
          id: string;
          username: string;
          global_name?: string | null;
          avatar?: string | null;
          email?: string | null;
        };

        const avatarUrl = dUser.avatar
          ? `https://cdn.discordapp.com/avatars/${dUser.id}/${dUser.avatar}.png?size=128`
          : null;

        const record = await upsertUserRecord({
          uid: `discord:${dUser.id}`,
          username: dUser.username,
          displayName: dUser.global_name || dUser.username,
          email: dUser.email ?? null,
          avatarUrl,
        });

        await db
          .insert(discordAccounts)
          .values({
            userId: record.id,
            discordUserId: dUser.id,
            username: dUser.username,
            globalName: dUser.global_name ?? null,
            avatarHash: dUser.avatar ?? null,
            encryptedAccessToken: encryptSecret(tokenData.access_token),
            tokenExpiresAt: new Date(Date.now() + (tokenData.expires_in ?? 3600) * 1000),
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: discordAccounts.userId,
            set: {
              username: dUser.username,
              globalName: dUser.global_name ?? null,
              avatarHash: dUser.avatar ?? null,
              encryptedAccessToken: encryptSecret(tokenData.access_token),
              tokenExpiresAt: new Date(Date.now() + (tokenData.expires_in ?? 3600) * 1000),
              updatedAt: new Date(),
            },
          });

        sessionToken = createSessionToken({
          uid: record.uid,
          userId: record.id,
          provider: 'discord',
        });
      }

      res.json({
        access_token: tokenData.access_token,
        sessionToken,
      });
    } catch (error) {
      console.error('Discord token exchange error:', error);
      res.status(500).json({ error: 'Discord authentication failed.' });
    }
  });

  // Optional web popup Discord OAuth URL (iframe-safe postMessage flow)
  app.get('/api/discord/auth-url', (_req, res) => {
    const clientId = process.env.DISCORD_CLIENT_ID || process.env.VITE_DISCORD_CLIENT_ID;
    const appUrl = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
    if (!clientId) {
      res.status(503).json({
        error: 'DISCORD_CLIENT_ID is not configured yet. Configure it in Secrets to link Discord outside the Activity iframe.',
      });
      return;
    }
    const redirectUri = `${appUrl}/auth/discord/callback`;
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'identify',
    });
    res.json({ url: `https://discord.com/oauth2/authorize?${params.toString()}`, redirectUri });
  });

  app.get(['/auth/discord/callback', '/auth/discord/callback/'], async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const clientId = process.env.DISCORD_CLIENT_ID || process.env.VITE_DISCORD_CLIENT_ID;
    const clientSecret = process.env.DISCORD_CLIENT_SECRET;
    const appUrl = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');

    if (!code || !clientId || !clientSecret) {
      res.status(400).send('Discord OAuth configuration incomplete.');
      return;
    }

    try {
      const tokenResp = await fetch('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: 'authorization_code',
          code,
          redirect_uri: `${appUrl}/auth/discord/callback`,
        }),
      });
      if (!tokenResp.ok) {
        res.status(401).send('Discord authorization failed.');
        return;
      }
      const tokenData = (await tokenResp.json()) as { access_token: string; expires_in?: number };
      const userResp = await fetch('https://discord.com/api/users/@me', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      const dUser = (await userResp.json()) as {
        id: string;
        username: string;
        global_name?: string | null;
        avatar?: string | null;
      };
      const avatarUrl = dUser.avatar
        ? `https://cdn.discordapp.com/avatars/${dUser.id}/${dUser.avatar}.png?size=128`
        : null;
      const record = await upsertUserRecord({
        uid: `discord:${dUser.id}`,
        username: dUser.username,
        displayName: dUser.global_name || dUser.username,
        avatarUrl,
      });

      await db
        .insert(discordAccounts)
        .values({
          userId: record.id,
          discordUserId: dUser.id,
          username: dUser.username,
          globalName: dUser.global_name ?? null,
          avatarHash: dUser.avatar ?? null,
          encryptedAccessToken: encryptSecret(tokenData.access_token),
          tokenExpiresAt: new Date(Date.now() + (tokenData.expires_in ?? 3600) * 1000),
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: discordAccounts.userId,
          set: {
            username: dUser.username,
            globalName: dUser.global_name ?? null,
            avatarHash: dUser.avatar ?? null,
            encryptedAccessToken: encryptSecret(tokenData.access_token),
            updatedAt: new Date(),
          },
        });

      const sessionToken = createSessionToken({
        uid: record.uid,
        userId: record.id,
        provider: 'discord',
      });

      res.send(`<!doctype html><html><body style="background:#09090b;color:#f4f4f5;font-family:sans-serif;padding:24px;">
        <script>
          if (window.opener) {
            window.opener.postMessage({ type: 'DISCORD_AUTH_SUCCESS', token: ${JSON.stringify(sessionToken)} }, '*');
            window.close();
          } else {
            window.location.href = '/';
          }
        </script>
        <p>Discord connected. Closing window...</p>
      </body></html>`);
    } catch {
      res.status(500).send('Discord callback error.');
    }
  });

  // ---------------------------------------------------------------------------
  // 3. GOOGLE DRIVE LIBRARY & PUBLISHING ROUTES
  // ---------------------------------------------------------------------------

  app.post('/api/drive/disconnect', requireAuth, async (req: AuthedRequest, res) => {
    try {
      await db
        .update(googleAccounts)
        .set({ driveConnected: false, encryptedAccessToken: null, updatedAt: new Date() })
        .where(eq(googleAccounts.userId, req.authUser!.id));
      const profile = await buildUserProfile(req.authUser!.id, req.authUser!.provider);
      res.json({ user: profile });
    } catch (error) {
      console.error('Drive disconnect failed:', error);
      res.status(500).json({ error: 'Failed to disconnect Google Drive.' });
    }
  });

  app.get('/api/drive/files', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const userId = req.authUser!.id;
      const query = typeof req.query.q === 'string' ? req.query.q : '';
      const headerDriveToken =
        typeof req.headers['x-drive-access-token'] === 'string'
          ? req.headers['x-drive-access-token'].trim()
          : '';

      let driveAccessToken = headerDriveToken;
      if (!driveAccessToken) {
        const [gAcc] = await db
          .select()
          .from(googleAccounts)
          .where(eq(googleAccounts.userId, userId))
          .limit(1);
        if (gAcc?.driveConnected && gAcc.encryptedAccessToken) {
          driveAccessToken = decryptSecret(gAcc.encryptedAccessToken) ?? '';
        }
      }

      if (!driveAccessToken) {
        res.status(401).json({
          code: 'DRIVE_NOT_CONNECTED',
          error: 'Connect your Google Drive account to browse eligible video files.',
        });
        return;
      }

      const rawFiles = await listGoogleDriveVideos(driveAccessToken, query);

      // Sync file metadata cache into PostgreSQL drive_files table
      const existingMovies = await db
        .select({ id: movies.id, driveFileRecordId: movies.driveFileRecordId })
        .from(movies)
        .where(eq(movies.publisherUserId, userId));

      const results = [];
      for (const f of rawFiles) {
        const durationSec = f.videoMediaMetadata?.durationMillis
          ? Math.max(1, Math.round(Number(f.videoMediaMetadata.durationMillis) / 1000))
          : 0;
        const canDownload = f.capabilities?.canDownload !== false;

        const [saved] = await db
          .insert(driveFiles)
          .values({
            ownerUserId: userId,
            driveFileId: f.id,
            name: f.name,
            mimeType: f.mimeType,
            sizeBytes: f.size ?? '0',
            durationSec,
            thumbnailUrl: f.thumbnailLink ?? null,
            driveCreatedTime: f.createdTime ?? null,
            canDownload,
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: [driveFiles.ownerUserId, driveFiles.driveFileId],
            set: {
              name: f.name,
              mimeType: f.mimeType,
              sizeBytes: f.size ?? '0',
              durationSec,
              thumbnailUrl: f.thumbnailLink ?? null,
              canDownload,
              updatedAt: new Date(),
            },
          })
          .returning();

        const published = existingMovies.find((m) => m.driveFileRecordId === saved.id);
        results.push({
          driveFileId: f.id,
          name: f.name,
          mimeType: f.mimeType,
          sizeBytes: Number(f.size ?? 0),
          durationSec,
          thumbnailUrl: f.thumbnailLink ?? null,
          createdTime: f.createdTime ?? null,
          canDownload,
          publishedMovieId: published?.id ?? null,
        });
      }

      res.json({ files: results });
    } catch (error) {
      if (error instanceof Error && error.message === 'DRIVE_AUTH_EXPIRED') {
        res.status(401).json({
          code: 'DRIVE_AUTH_EXPIRED',
          error: 'Your Google Drive access token expired. Click Connect Google Drive to refresh.',
        });
        return;
      }
      console.error('Drive files listing failed:', error);
      res.status(502).json({ error: 'Unable to fetch videos from Google Drive.' });
    }
  });

  app.post('/api/drive/publish', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.authUser!;
      const driveFileId =
        typeof req.body?.driveFileId === 'string' ? req.body.driveFileId.trim() : '';
      const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
      const description =
        typeof req.body?.description === 'string' ? req.body.description.trim() : '';
      const genre = typeof req.body?.genre === 'string' ? req.body.genre.trim() : 'Independent';
      const visibility =
        req.body?.visibility === 'private' || req.body?.visibility === 'unlisted'
          ? req.body.visibility
          : 'public';
      const sharingConsentConfirmed = req.body?.sharingConsentConfirmed === true;
      const customPosterUrl =
        typeof req.body?.posterUrl === 'string' ? req.body.posterUrl.trim() : '';

      if (!driveFileId || !title || title.length < 2 || title.length > 120) {
        res.status(400).json({ error: 'Valid Google Drive file and title (2–120 chars) required.' });
        return;
      }
      if (!description || description.length < 10) {
        res.status(400).json({ error: 'Please provide a brief movie description (at least 10 characters).' });
        return;
      }
      if (!sharingConsentConfirmed) {
        res.status(400).json({
          error: 'You must confirm you own or are legally authorized to share this video.',
        });
        return;
      }
      if (customPosterUrl && !isSafeMediaUrl(customPosterUrl)) {
        res.status(400).json({ error: 'Poster URL must be a valid HTTPS image URL.' });
        return;
      }

      const headerDriveToken =
        typeof req.headers['x-drive-access-token'] === 'string'
          ? req.headers['x-drive-access-token'].trim()
          : '';
      let driveAccessToken = headerDriveToken;
      if (!driveAccessToken) {
        const [gAcc] = await db
          .select()
          .from(googleAccounts)
          .where(eq(googleAccounts.userId, user.id))
          .limit(1);
        if (gAcc?.driveConnected && gAcc.encryptedAccessToken) {
          driveAccessToken = decryptSecret(gAcc.encryptedAccessToken) ?? '';
        }
      }
      if (!driveAccessToken) {
        res.status(401).json({ error: 'Connect Google Drive before publishing a movie.' });
        return;
      }

      // Verify ownership, existence, and download capability via Google Drive API
      const meta = await fetchGoogleDriveFileMeta(driveAccessToken, driveFileId);
      if (meta.capabilities?.canDownload === false) {
        res.status(403).json({
          error: 'Google Drive restricts downloading this file, so it cannot be streamed.',
        });
        return;
      }

      const durationSec = meta.videoMediaMetadata?.durationMillis
        ? Math.max(1, Math.round(Number(meta.videoMediaMetadata.durationMillis) / 1000))
        : 1800;

      const [driveRecord] = await db
        .insert(driveFiles)
        .values({
          ownerUserId: user.id,
          driveFileId: meta.id,
          name: meta.name,
          mimeType: meta.mimeType,
          sizeBytes: meta.size ?? '0',
          durationSec,
          thumbnailUrl: meta.thumbnailLink ?? null,
          driveCreatedTime: meta.createdTime ?? null,
          canDownload: true,
          sharingAuthorized: true,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [driveFiles.ownerUserId, driveFiles.driveFileId],
          set: {
            sharingAuthorized: true,
            canDownload: true,
            durationSec,
            thumbnailUrl: meta.thumbnailLink ?? null,
            updatedAt: new Date(),
          },
        })
        .returning();

      const fallbackPoster = '/src/assets/images/paper_harbor_rain_1795884510085.jpg';
      const safePoster =
        (customPosterUrl && isSafeMediaUrl(customPosterUrl) ? customPosterUrl : null) ??
        (meta.thumbnailLink && isSafeMediaUrl(meta.thumbnailLink) ? meta.thumbnailLink : null) ??
        fallbackPoster;

      const slugBase = title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '')
        .slice(0, 48);
      const slug = `${slugBase || 'film'}-${crypto.randomBytes(3).toString('hex')}`;

      const [createdMovie] = await db
        .insert(movies)
        .values({
          slug,
          title,
          description,
          genre: genre.slice(0, 32) || 'Independent',
          releaseYear: new Date().getFullYear(),
          durationSec,
          posterUrl: safePoster,
          backdropUrl: safePoster,
          sourceType: 'drive',
          driveFileRecordId: driveRecord.id,
          publisherUserId: user.id,
          publisherName: user.displayName,
          visibility,
          sharingConsentConfirmed: true,
        })
        .returning();

      res.status(201).json({ movie: createdMovie });
    } catch (error) {
      if (error instanceof Error && error.message === 'DRIVE_AUTH_EXPIRED') {
        res.status(401).json({ error: 'Google Drive session expired. Please reconnect.' });
        return;
      }
      console.error('Publish movie failed:', error);
      res.status(500).json({ error: 'Failed to publish movie from Google Drive.' });
    }
  });

  // ---------------------------------------------------------------------------
  // 4. MOVIES, DISCOVERY, LIKES, VIEWS & SECURE STREAMING ROUTES
  // ---------------------------------------------------------------------------

  app.get('/api/movies', optionalAuth, async (req: AuthedRequest, res) => {
    try {
      await ensureSeedData();
      const list = await getMovieCatalogForUser(req.authUser?.id ?? null, wsHub);
      res.json({ movies: list });
    } catch (error) {
      console.error('GET /api/movies failed:', error);
      res.status(500).json({ error: 'Unable to load movie catalog.' });
    }
  });

  app.post('/api/movies/:id/like', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      if (!Number.isFinite(movieId)) {
        res.status(400).json({ error: 'Invalid movie ID.' });
        return;
      }
      const userId = req.authUser!.id;

      if (isUsingFallbackStore()) {
        const result = fallbackStore.toggleLike(movieId, userId);
        res.json({ movieId, ...result });
        return;
      }

      try {
        const [existing] = await db
          .select()
          .from(movieLikes)
          .where(and(eq(movieLikes.movieId, movieId), eq(movieLikes.userId, userId)))
          .limit(1);

        let isLiked = false;
        if (existing) {
          await db.delete(movieLikes).where(eq(movieLikes.id, existing.id));
          await db
            .update(movies)
            .set({ likesCount: sql`GREATEST(${movies.likesCount} - 1, 0)` })
            .where(eq(movies.id, movieId));
          isLiked = false;
        } else {
          await db
            .insert(movieLikes)
            .values({ movieId, userId })
            .onConflictDoNothing();
          await db
            .update(movies)
            .set({ likesCount: sql`${movies.likesCount} + 1` })
            .where(eq(movies.id, movieId));
          isLiked = true;
        }

        const [updated] = await db
          .select({ likesCount: movies.likesCount })
          .from(movies)
          .where(eq(movies.id, movieId))
          .limit(1);

        res.json({ movieId, isLiked, likesCount: updated?.likesCount ?? 0 });
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          const result = fallbackStore.toggleLike(movieId, userId);
          res.json({ movieId, ...result });
          return;
        }
        throw err;
      }
    } catch (error) {
      console.error('Like toggle failed:', error);
      res.status(500).json({ error: 'Unable to update like status.' });
    }
  });

  app.post('/api/movies/:id/watchlist', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      if (!Number.isFinite(movieId)) {
        res.status(400).json({ error: 'Invalid movie ID.' });
        return;
      }
      const userId = req.authUser!.id;

      if (isUsingFallbackStore()) {
        const result = fallbackStore.toggleWatchlist(movieId, userId);
        res.json({ movieId, ...result });
        return;
      }

      try {
        const [existing] = await db
          .select()
          .from(watchlists)
          .where(and(eq(watchlists.movieId, movieId), eq(watchlists.userId, userId)))
          .limit(1);

        let inWatchlist = false;
        if (existing) {
          await db.delete(watchlists).where(eq(watchlists.id, existing.id));
          inWatchlist = false;
        } else {
          await db
            .insert(watchlists)
            .values({ movieId, userId })
            .onConflictDoNothing();
          inWatchlist = true;
        }

        res.json({ movieId, inWatchlist });
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          const result = fallbackStore.toggleWatchlist(movieId, userId);
          res.json({ movieId, ...result });
          return;
        }
        throw err;
      }
    } catch (error) {
      console.error('Watchlist toggle failed:', error);
      res.status(500).json({ error: 'Unable to update watchlist.' });
    }
  });

  // Unique view counter + continue watching position tracker (prevents refresh inflation)
  app.post('/api/movies/:id/view', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      if (!Number.isFinite(movieId)) {
        res.status(400).json({ error: 'Invalid movie ID.' });
        return;
      }
      const positionSec =
        typeof req.body?.positionSec === 'number' && Number.isFinite(req.body.positionSec)
          ? Math.max(0, req.body.positionSec)
          : 0;
      const userId = req.authUser!.id;

      if (isUsingFallbackStore()) {
        const result = fallbackStore.recordView(movieId, userId, positionSec);
        res.json({ movieId, viewsCount: result.viewsCount, lastPositionSec: positionSec });
        return;
      }

      try {
        const [existing] = await db
          .select()
          .from(movieViews)
          .where(and(eq(movieViews.movieId, movieId), eq(movieViews.userId, userId)))
          .limit(1);

        if (!existing) {
          const inserted = await db
            .insert(movieViews)
            .values({ movieId, userId, lastPositionSec: positionSec, watchedAt: new Date() })
            .onConflictDoNothing()
            .returning();

          if (inserted.length > 0) {
            await db
              .update(movies)
              .set({ viewsCount: sql`${movies.viewsCount} + 1` })
              .where(eq(movies.id, movieId));
          }
        } else {
          await db
            .update(movieViews)
            .set({ lastPositionSec: positionSec, watchedAt: new Date() })
            .where(eq(movieViews.id, existing.id));
        }

        const [updated] = await db
          .select({ viewsCount: movies.viewsCount })
          .from(movies)
          .where(eq(movies.id, movieId))
          .limit(1);

        res.json({ movieId, viewsCount: updated?.viewsCount ?? 0, lastPositionSec: positionSec });
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          const result = fallbackStore.recordView(movieId, userId, positionSec);
          res.json({ movieId, viewsCount: result.viewsCount, lastPositionSec: positionSec });
          return;
        }
        throw err;
      }
    } catch (error) {
      console.error('Record view failed:', error);
      res.status(500).json({ error: 'Unable to record playback view.' });
    }
  });

  // Issue short-lived signed streaming ticket after enforcing movie & room access control
  app.post('/api/movies/:id/stream-ticket', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      const roomCode = typeof req.body?.roomCode === 'string' ? req.body.roomCode.trim().toUpperCase() : '';
      const userId = req.authUser!.id;

      if (isUsingFallbackStore()) {
        const movie = fallbackStore.movies.get(movieId);
        if (!movie) {
          res.status(404).json({ error: 'Movie not found.' });
          return;
        }
        const room = roomCode ? fallbackStore.rooms.get(roomCode) : undefined;
        const part = room ? fallbackStore.participants.get(room.id)?.get(userId) : undefined;
        const authorizedRoomId = room && part?.status === 'joined' ? room.id : undefined;
        if (movie.visibility === 'private' && movie.publisherUserId !== userId && !authorizedRoomId) {
          res.status(403).json({ error: 'You do not have permission to stream this private file.' });
          return;
        }
        const ticket = createStreamTicket({ movieId: movie.id, userId, roomId: authorizedRoomId }, 600);
        res.json({ streamUrl: `/api/movies/${movie.id}/stream?ticket=${encodeURIComponent(ticket)}` });
        return;
      }

      const [movie] = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);
      if (!movie) {
        res.status(404).json({ error: 'Movie not found.' });
        return;
      }

      let authorizedRoomId: number | undefined;
      if (roomCode) {
        const [room] = await db
          .select()
          .from(watchRooms)
          .where(and(eq(watchRooms.code, roomCode), eq(watchRooms.movieId, movie.id)))
          .limit(1);
        if (room) {
          const [part] = await db
            .select()
            .from(roomParticipants)
            .where(
              and(
                eq(roomParticipants.roomId, room.id),
                eq(roomParticipants.userId, userId),
                eq(roomParticipants.status, 'joined')
              )
            )
            .limit(1);
          if (part) authorizedRoomId = room.id;
        }
      }

      // Enforce access control: private movies only accessible by publisher or authorized room participant
      if (
        movie.visibility === 'private' &&
        movie.publisherUserId !== userId &&
        !authorizedRoomId
      ) {
        res.status(403).json({ error: 'You do not have permission to stream this private file.' });
        return;
      }

      const ticket = createStreamTicket({ movieId: movie.id, userId, roomId: authorizedRoomId }, 600);
      res.json({
        streamUrl: `/api/movies/${movie.id}/stream?ticket=${encodeURIComponent(ticket)}`,
      });
    } catch (error) {
      console.error('Stream ticket issue failed:', error);
      res.status(500).json({ error: 'Failed to authorize media stream.' });
    }
  });

  // Secure HTTP Range video stream endpoint (Google Drive proxy OR local Open Cinema reel)
  app.get('/api/movies/:id/stream', async (req, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      const ticket = typeof req.query.ticket === 'string' ? req.query.ticket : '';
      if (!Number.isFinite(movieId) || !ticket) {
        res.status(401).json({ error: 'Missing streaming authorization ticket.' });
        return;
      }

      const verified = verifyStreamTicket(ticket, movieId);
      if (!verified) {
        res.status(403).json({ error: 'Invalid or expired streaming ticket.' });
        return;
      }

      if (isUsingFallbackStore()) {
        const movie = fallbackStore.movies.get(movieId);
        if (!movie) {
          res.status(404).json({ error: 'Movie not found.' });
          return;
        }
        const localPath = path.resolve(process.cwd(), 'public', 'media', 'cinema_reel.mp4');
        streamLocalMediaFile(req, res, localPath);
        return;
      }

      const [movie] = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);
      if (!movie) {
        res.status(404).json({ error: 'Movie not found.' });
        return;
      }

      // Re-verify private access at stream time
      if (movie.visibility === 'private' && movie.publisherUserId !== verified.userId) {
        if (!verified.roomId) {
          res.status(403).json({ error: 'Access denied for private movie.' });
          return;
        }
        const [part] = await db
          .select()
          .from(roomParticipants)
          .where(
            and(
              eq(roomParticipants.roomId, verified.roomId),
              eq(roomParticipants.userId, verified.userId),
              eq(roomParticipants.status, 'joined')
            )
          )
          .limit(1);
        if (!part) {
          res.status(403).json({ error: 'Room membership revoked.' });
          return;
        }
      }

      if (movie.sourceType === 'drive' && movie.driveFileRecordId) {
        const [dFile] = await db
          .select()
          .from(driveFiles)
          .where(eq(driveFiles.id, movie.driveFileRecordId))
          .limit(1);

        if (!dFile || !dFile.sharingAuthorized || !dFile.canDownload) {
          res.status(403).json({ error: 'This Google Drive file is not authorized for streaming.' });
          return;
        }

        const [ownerGoogle] = await db
          .select()
          .from(googleAccounts)
          .where(eq(googleAccounts.userId, dFile.ownerUserId))
          .limit(1);

        const decryptedToken = ownerGoogle?.encryptedAccessToken
          ? decryptSecret(ownerGoogle.encryptedAccessToken)
          : null;

        if (!decryptedToken) {
          res.status(403).json({
            error: 'Publisher Google Drive session is offline. Reconnect Google Drive to stream.',
          });
          return;
        }

        await proxyGoogleDriveStream(req, res, decryptedToken, dFile.driveFileId, dFile.mimeType);
        return;
      }

      // Open Cinema showcase MP4 with HTTP 206 Partial Content byte-range seeking
      const localPath = path.resolve(process.cwd(), 'public', 'media', 'cinema_reel.mp4');
      streamLocalMediaFile(req, res, localPath);
    } catch (error) {
      console.error('Stream proxy error:', error);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Streaming failed.' });
      }
    }
  });

  // ---------------------------------------------------------------------------
  // 5. WATCH PARTY ROOMS & REAL-TIME MULTIPLAYER ROUTES
  // ---------------------------------------------------------------------------

  app.get('/api/rooms/live', async (_req, res) => {
    try {
      await ensureSeedData();
      const rooms = await listPublicLiveRooms(wsHub);
      res.json({ rooms });
    } catch (error) {
      console.error('GET /api/rooms/live failed:', error);
      res.status(500).json({ error: 'Unable to load live rooms.' });
    }
  });

  app.post('/api/rooms', requireAuth, async (req: AuthedRequest, res) => {
    try {
      await ensureSeedData();
      const user = req.authUser!;
      const movieId = Number.parseInt(String(req.body?.movieId), 10);
      const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      const visibility = req.body?.visibility === 'private' ? 'private' : 'public';
      const accessMode =
        visibility === 'private'
          ? 'invite_only'
          : req.body?.accessMode === 'approval'
            ? 'approval'
            : 'open';
      const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
      const discordInstanceId =
        typeof req.body?.discordInstanceId === 'string' ? req.body.discordInstanceId.trim() : null;
      const discordChannelId =
        typeof req.body?.discordChannelId === 'string' ? req.body.discordChannelId.trim() : null;

      if (!Number.isFinite(movieId)) {
        res.status(400).json({ error: 'Please select a movie for the watch party.' });
        return;
      }

      if (isUsingFallbackStore()) {
        const movie = fallbackStore.movies.get(movieId);
        if (!movie) {
          res.status(404).json({ error: 'Selected movie not found.' });
          return;
        }
        if (movie.visibility === 'private' && movie.publisherUserId !== user.id) {
          res.status(403).json({ error: 'You cannot host a room for someone else’s private movie.' });
          return;
        }
        const hostMem =
          fallbackStore.getUserById(user.id) ??
          fallbackStore.upsertUser({
            uid: user.uid,
            username: user.username,
            displayName: user.displayName,
            email: user.email,
            avatarUrl: user.avatarUrl,
          });
        const code = generateRoomCode();
        const roomName = (rawName || `${movie.title} Watch Party`).slice(0, 80);
        const created = fallbackStore.createRoom({
          code,
          name: roomName,
          movieId: movie.id,
          host: hostMem,
          visibility,
          accessMode,
          password,
          allowMemberInvites: req.body?.allowMemberInvites !== false,
          discordInstanceId,
          discordChannelId,
        });
        if (!created) {
          res.status(500).json({ error: 'Failed to create watch party room.' });
          return;
        }
        wsHub.broadcastLobbyRefresh();
        const detail = fallbackStore.buildRoomDetail(created.code, hostMem.id, wsHub);
        res.status(201).json({ room: detail });
        return;
      }

      const [movie] = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);
      if (!movie) {
        res.status(404).json({ error: 'Selected movie not found.' });
        return;
      }
      if (movie.visibility === 'private' && movie.publisherUserId !== user.id) {
        res.status(403).json({ error: 'You cannot host a room for someone else’s private movie.' });
        return;
      }

      const code = generateRoomCode();
      const roomName = (rawName || `${movie.title} Watch Party`).slice(0, 80);

      const [room] = await db
        .insert(watchRooms)
        .values({
          code,
          name: roomName,
          movieId: movie.id,
          hostUserId: user.id,
          discordInstanceId,
          discordChannelId,
          visibility,
          accessMode,
          passwordHash: password ? hashPassword(password) : null,
          status: 'active',
          allowMemberInvites: req.body?.allowMemberInvites !== false,
        })
        .returning();

      await db.insert(roomParticipants).values({
        roomId: room.id,
        userId: user.id,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl,
        role: 'host',
        status: 'joined',
      });

      await db.insert(playbackStates).values({
        roomId: room.id,
        movieId: movie.id,
        isPlaying: false,
        positionSec: 0,
        playbackRate: 1.0,
        lastSyncAt: new Date(),
        updatedByUserId: user.id,
      });

      const inviteToken = crypto.randomBytes(12).toString('base64url');
      await db.insert(roomInvitations).values({
        roomId: room.id,
        createdByUserId: user.id,
        token: inviteToken,
        maxUses: 50,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      });

      await db.insert(chatMessages).values({
        roomId: room.id,
        userId: user.id,
        authorName: 'Watch Party',
        content: `${user.displayName} opened the screening room for ${movie.title}.`,
        messageType: 'system',
      });

      wsHub.broadcastLobbyRefresh();
      const detail = await buildRoomDetail(room.code, user.id, wsHub);
      res.status(201).json({ room: detail });
    } catch (error) {
      console.error('POST /api/rooms failed:', error);
      res.status(500).json({ error: 'Failed to create watch party room.' });
    }
  });

  app.post('/api/rooms/:code/join', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const user = req.authUser!;
      const inviteToken =
        typeof req.body?.inviteToken === 'string' ? req.body.inviteToken.trim() : '';
      const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';

      if (isUsingFallbackStore()) {
        const memUser =
          fallbackStore.getUserById(user.id) ??
          fallbackStore.upsertUser({
            uid: user.uid,
            username: user.username,
            displayName: user.displayName,
            email: user.email,
            avatarUrl: user.avatarUrl,
          });
        const outcome = fallbackStore.joinRoom({
          code,
          user: memUser,
          inviteToken,
          password,
        });
        if (outcome.outcome === 'not_found') {
          res.status(404).json({ error: 'Watch room not found or has already ended.' });
          return;
        }
        if (outcome.outcome === 'pending') {
          await wsHub.notifyJoinRequestPending(outcome.roomCode);
          res.status(202).json({ status: 'pending', message: outcome.reason, roomCode: outcome.roomCode });
          return;
        }
        if (outcome.outcome === 'denied') {
          res.status(403).json({
            error: outcome.reason,
            requiresPassword: outcome.requiresPassword,
            visibility: outcome.visibility,
          });
          return;
        }
        wsHub.broadcastLobbyRefresh();
        const detail = fallbackStore.buildRoomDetail(outcome.room.code, memUser.id, wsHub);
        res.json({ status: 'joined', room: detail });
        return;
      }

      const [room] = await db
        .select()
        .from(watchRooms)
        .where(and(eq(watchRooms.code, code), eq(watchRooms.status, 'active')))
        .limit(1);

      if (!room) {
        res.status(404).json({ error: 'Watch room not found or has already ended.' });
        return;
      }

      const [existingPart] = await db
        .select()
        .from(roomParticipants)
        .where(and(eq(roomParticipants.roomId, room.id), eq(roomParticipants.userId, user.id)))
        .limit(1);

      let validInviteRow = null;
      if (inviteToken) {
        const [inv] = await db
          .select()
          .from(roomInvitations)
          .where(and(eq(roomInvitations.roomId, room.id), eq(roomInvitations.token, inviteToken)))
          .limit(1);
        if (inv && inv.expiresAt > new Date() && inv.usesCount < inv.maxUses) {
          validInviteRow = inv;
        }
      }

      const passwordValid = room.passwordHash
        ? Boolean(password && verifyPassword(password, room.passwordHash))
        : false;

      const decision = evaluateRoomAccess({
        visibility: room.visibility === 'private' ? 'private' : 'public',
        accessMode: room.accessMode as 'open' | 'approval' | 'invite_only',
        isHost: room.hostUserId === user.id,
        existingStatus: existingPart?.status as 'joined' | 'pending' | 'kicked' | 'left' | undefined,
        hasValidInvite: Boolean(validInviteRow),
        hasPassword: Boolean(room.passwordHash),
        passwordValid,
      });

      if (!decision.allowed) {
        if (decision.nextStatus === 'pending') {
          await db
            .insert(roomParticipants)
            .values({
              roomId: room.id,
              userId: user.id,
              displayName: user.displayName,
              avatarUrl: user.avatarUrl,
              role: 'participant',
              status: 'pending',
            })
            .onConflictDoUpdate({
              target: [roomParticipants.roomId, roomParticipants.userId],
              set: { status: 'pending', displayName: user.displayName, lastSeenAt: new Date() },
            });

          await db.insert(notifications).values({
            userId: room.hostUserId,
            type: 'join_request',
            title: 'Join Request',
            body: `${user.displayName} requested to join ${room.name}.`,
            roomCode: room.code,
          });

          await wsHub.notifyJoinRequestPending(room.code);
          res.status(202).json({ status: 'pending', message: decision.reason, roomCode: room.code });
          return;
        }

        res.status(403).json({
          error: decision.reason,
          requiresPassword: Boolean(room.passwordHash),
          visibility: room.visibility,
        });
        return;
      }

      if (validInviteRow) {
        await db
          .update(roomInvitations)
          .set({ usesCount: sql`${roomInvitations.usesCount} + 1` })
          .where(eq(roomInvitations.id, validInviteRow.id));
      }

      await db
        .insert(roomParticipants)
        .values({
          roomId: room.id,
          userId: user.id,
          displayName: user.displayName,
          avatarUrl: user.avatarUrl,
          role: room.hostUserId === user.id ? 'host' : 'participant',
          status: 'joined',
        })
        .onConflictDoUpdate({
          target: [roomParticipants.roomId, roomParticipants.userId],
          set: {
            status: 'joined',
            displayName: user.displayName,
            avatarUrl: user.avatarUrl,
            lastSeenAt: new Date(),
          },
        });

      wsHub.broadcastLobbyRefresh();
      const detail = await buildRoomDetail(room.code, user.id, wsHub);
      res.json({ status: 'joined', room: detail });
    } catch (error) {
      console.error('POST /api/rooms/:code/join failed:', error);
      res.status(500).json({ error: 'Unable to join watch room.' });
    }
  });

  app.get('/api/rooms/:code', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const detail = await buildRoomDetail(code, req.authUser!.id, wsHub);
      if (!detail) {
        res.status(404).json({ error: 'Watch room unavailable or access not granted.' });
        return;
      }
      res.json({ room: detail });
    } catch (error) {
      console.error('GET /api/rooms/:code failed:', error);
      res.status(500).json({ error: 'Unable to load watch room.' });
    }
  });

  app.post('/api/rooms/:code/invite', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const userId = req.authUser!.id;
      const [room] = await db
        .select()
        .from(watchRooms)
        .where(and(eq(watchRooms.code, code), eq(watchRooms.status, 'active')))
        .limit(1);

      if (!room) {
        res.status(404).json({ error: 'Room not found.' });
        return;
      }
      if (room.hostUserId !== userId && !room.allowMemberInvites) {
        res.status(403).json({ error: 'Only the host can generate invite links for this room.' });
        return;
      }

      const token = crypto.randomBytes(12).toString('base64url');
      await db.insert(roomInvitations).values({
        roomId: room.id,
        createdByUserId: userId,
        token,
        maxUses: 25,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      });

      res.json({ inviteToken: token, roomCode: room.code });
    } catch (error) {
      console.error('Create invite failed:', error);
      res.status(500).json({ error: 'Failed to create room invitation.' });
    }
  });

  app.patch('/api/rooms/:code/settings', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const userId = req.authUser!.id;
      const [room] = await db
        .select()
        .from(watchRooms)
        .where(and(eq(watchRooms.code, code), eq(watchRooms.status, 'active')))
        .limit(1);

      if (!room) {
        res.status(404).json({ error: 'Room not found.' });
        return;
      }
      if (room.hostUserId !== userId) {
        res.status(403).json({ error: 'Only the host can change room settings.' });
        return;
      }

      const updates: Partial<typeof watchRooms.$inferInsert> = {};
      if (req.body?.visibility === 'public' || req.body?.visibility === 'private') {
        updates.visibility = req.body.visibility;
      }
      if (
        req.body?.accessMode === 'open' ||
        req.body?.accessMode === 'approval' ||
        req.body?.accessMode === 'invite_only'
      ) {
        updates.accessMode = req.body.accessMode;
      }
      if (typeof req.body?.allowMemberInvites === 'boolean') {
        updates.allowMemberInvites = req.body.allowMemberInvites;
      }
      if (typeof req.body?.password === 'string') {
        const trimmed = req.body.password.trim();
        updates.passwordHash = trimmed ? hashPassword(trimmed) : null;
      }

      await db.update(watchRooms).set(updates).where(eq(watchRooms.id, room.id));
      await wsHub.notifyRoomSettingsUpdated(room.code, {
        visibility: updates.visibility ?? room.visibility,
        accessMode: updates.accessMode ?? room.accessMode,
        allowMemberInvites: updates.allowMemberInvites ?? room.allowMemberInvites,
        hasPassword:
          updates.passwordHash !== undefined
            ? Boolean(updates.passwordHash)
            : Boolean(room.passwordHash),
      });

      const detail = await buildRoomDetail(room.code, userId, wsHub);
      res.json({ room: detail });
    } catch (error) {
      console.error('Update room settings failed:', error);
      res.status(500).json({ error: 'Failed to update room settings.' });
    }
  });

  app.post('/api/rooms/:code/participants/:targetUserId/kick', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const targetUserId = Number.parseInt(String(req.params.targetUserId), 10);
      const userId = req.authUser!.id;

      const [room] = await db
        .select()
        .from(watchRooms)
        .where(and(eq(watchRooms.code, code), eq(watchRooms.status, 'active')))
        .limit(1);

      if (!room) {
        res.status(404).json({ error: 'Room not found.' });
        return;
      }
      if (room.hostUserId !== userId) {
        res.status(403).json({ error: 'Only the room host can remove participants.' });
        return;
      }
      if (targetUserId === userId) {
        res.status(400).json({ error: 'Host cannot kick themselves.' });
        return;
      }

      await db
        .update(roomParticipants)
        .set({ status: 'kicked', lastSeenAt: new Date() })
        .where(
          and(eq(roomParticipants.roomId, room.id), eq(roomParticipants.userId, targetUserId))
        );

      await wsHub.notifyParticipantRemoved(
        room.code,
        targetUserId,
        'You have been removed from the watch party by the host.'
      );
      res.json({ ok: true });
    } catch (error) {
      console.error('Kick participant failed:', error);
      res.status(500).json({ error: 'Failed to remove participant.' });
    }
  });

  app.post('/api/rooms/:code/participants/:targetUserId/approve', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const targetUserId = Number.parseInt(String(req.params.targetUserId), 10);
      const userId = req.authUser!.id;

      const [room] = await db
        .select()
        .from(watchRooms)
        .where(and(eq(watchRooms.code, code), eq(watchRooms.status, 'active')))
        .limit(1);

      if (!room || room.hostUserId !== userId) {
        res.status(403).json({ error: 'Only the room host can approve join requests.' });
        return;
      }

      await db
        .update(roomParticipants)
        .set({ status: 'joined', lastSeenAt: new Date() })
        .where(
          and(eq(roomParticipants.roomId, room.id), eq(roomParticipants.userId, targetUserId))
        );

      await wsHub.notifyJoinApproved(room.code, targetUserId);
      res.json({ ok: true });
    } catch (error) {
      console.error('Approve participant failed:', error);
      res.status(500).json({ error: 'Failed to approve participant.' });
    }
  });

  app.post('/api/rooms/:code/transfer-host', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const targetUserId = Number.parseInt(String(req.body?.targetUserId), 10);
      const userId = req.authUser!.id;

      const [room] = await db
        .select()
        .from(watchRooms)
        .where(and(eq(watchRooms.code, code), eq(watchRooms.status, 'active')))
        .limit(1);

      if (!room || room.hostUserId !== userId) {
        res.status(403).json({ error: 'Only the current host can transfer host privileges.' });
        return;
      }

      const [targetPart] = await db
        .select()
        .from(roomParticipants)
        .where(
          and(
            eq(roomParticipants.roomId, room.id),
            eq(roomParticipants.userId, targetUserId),
            eq(roomParticipants.status, 'joined')
          )
        )
        .limit(1);

      if (!targetPart) {
        res.status(404).json({ error: 'Target participant is not in this room.' });
        return;
      }

      await db
        .update(watchRooms)
        .set({ hostUserId: targetUserId })
        .where(eq(watchRooms.id, room.id));
      await db
        .update(roomParticipants)
        .set({ role: 'participant' })
        .where(eq(roomParticipants.roomId, room.id));
      await db
        .update(roomParticipants)
        .set({ role: 'host' })
        .where(
          and(eq(roomParticipants.roomId, room.id), eq(roomParticipants.userId, targetUserId))
        );

      await wsHub.notifyHostChanged(room.code, targetUserId);
      res.json({ ok: true, hostUserId: targetUserId });
    } catch (error) {
      console.error('Transfer host failed:', error);
      res.status(500).json({ error: 'Failed to transfer host privileges.' });
    }
  });

  app.post('/api/rooms/:code/end', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const userId = req.authUser!.id;

      if (isUsingFallbackStore()) {
        const room = fallbackStore.rooms.get(code);
        if (!room || room.status !== 'active' || room.hostUserId !== userId) {
          res.status(403).json({ error: 'Only the host can end the session.' });
          return;
        }
        room.status = 'ended';
        room.endedAt = new Date();
        await wsHub.notifyRoomEnded(room.code);
        res.json({ ok: true });
        return;
      }

      const [room] = await db
        .select()
        .from(watchRooms)
        .where(and(eq(watchRooms.code, code), eq(watchRooms.status, 'active')))
        .limit(1);

      if (!room || room.hostUserId !== userId) {
        res.status(403).json({ error: 'Only the host can end the session.' });
        return;
      }

      await db
        .update(watchRooms)
        .set({ status: 'ended', endedAt: new Date() })
        .where(eq(watchRooms.id, room.id));

      await wsHub.notifyRoomEnded(room.code);
      res.json({ ok: true });
    } catch (error) {
      console.error('End session failed:', error);
      res.status(500).json({ error: 'Failed to end watch party.' });
    }
  });

  app.get('/api/notifications', requireAuth, async (req: AuthedRequest, res) => {
    try {
      if (isUsingFallbackStore()) {
        const list = fallbackStore.notifications.get(req.authUser!.id) ?? [];
        res.json({ notifications: list });
        return;
      }
      const list = await db
        .select()
        .from(notifications)
        .where(eq(notifications.userId, req.authUser!.id))
        .orderBy(desc(notifications.createdAt))
        .limit(20);
      res.json({ notifications: list });
    } catch (error) {
      console.error('Fetch notifications failed:', error);
      res.status(500).json({ error: 'Failed to load notifications.' });
    }
  });

  // ---------------------------------------------------------------------------
  // 6. FRONTEND SERVING (VITE MIDDLEWARE IN DEV / DIST IN PROD)
  // ---------------------------------------------------------------------------
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use('/media', express.static(path.resolve(process.cwd(), 'public', 'media')));
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Watch Party server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
