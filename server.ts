import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from './src/db/index.ts';
import {
  auditLogs,
  chatMessages,
  discordAccounts,
  driveFiles,
  googleAccounts,
  hostTransfers,
  movieComments,
  movieLikes,
  movieReports,
  movies,
  movieViews,
  notifications,
  playbackStates,
  roomInvitations,
  roomParticipants,
  users,
  watchHistory,
  watchlists,
  watchRooms,
} from './src/db/schema.ts';
import {
  createDriveSetupToken,
  createOAuthLoginStateToken,
  createSessionToken,
  createStreamTicket,
  decryptSecret,
  encryptSecret,
  evaluateRoomAccess,
  hashPassword,
  isSafeMediaUrl,
  isValidReactionEmoji,
  revokeRoomStreamTickets,
  SlidingWindowRateLimiter,
  verifyDriveSetupToken,
  verifyMovieToken,
  verifyOAuthLoginStateToken,
  verifyPassword,
  verifySessionToken,
  verifyStreamTicket,
  verifyStreamTicketDetailed,
} from './src/lib/security.ts';
import {
  detectAudioLanguagesFromTitle,
  evaluateMovieAccess,
  isMovieCompleted,
  sanitizeCustomRoomCode,
  selectDeterministicReplacementHost,
  selectRandomEligibleReplacementHost,
} from './src/lib/sessionLifecycle.ts';
import { computeExpectedPosition } from './src/lib/syncEngine.ts';
import {
  buildUserProfile,
  hydrateUserFromSupabase,
  optionalAuth,
  requireAuth,
  requireVerifiedAuth,
  resolveBearerUser,
  upsertUserRecord,
  type AuthedRequest,
} from './src/server/auth.ts';
import { presenceRegistry } from './src/server/presenceRegistry.ts';
import {
  permanentlyDeleteMovieCascade,
  reconcileRoomsOnStartup,
  sweepExpiredEmptyRooms,
  syncRoomEmptyState,
  unpublishMovieLifecycle,
} from './src/server/sessionLifecycleManager.ts';
import {
  buildBotDmAuthorizeUrl,
  checkAndPersistBotDmAccess,
  handleDiscordInteraction,
  isDiscordBotConfigured,
  sendGoogleDriveSetupDm,
  syncDiscordSlashCommands,
  verifyInteractionRequest,
} from './src/server/discordBot.ts';
import {
  buildGoogleOAuthAuthorizeUrl,
  buildGoogleWebsiteLoginUrl,
  exchangeGoogleAuthCode,
  fetchGoogleUserInfo,
  isGoogleOAuthConfigured,
  renderDriveSetupHtml,
  resolvePublicAppOrigin,
  resolveValidDriveAccessToken,
  revokeGoogleTokenBestEffort,
  validateDriveSourceAccess,
} from './src/server/googleDriveOAuth.ts';
import {
  isSupabaseUsersConfigured,
  sbDisconnectGoogleAccounts,
  sbMarkGoogleAccountExpired,
  sbSetDiscordDmAuthorized,
  sbTouchUserLastSeen,
  sbUpdateUserDisplayName,
  sbUpdateUserProfileFields,
  sbUpsertDiscordAccount,
  sbUpsertGoogleAccount,
} from './src/server/supabaseUsers.ts';
import {
  computeDeterministicMovieId,
  logPublishLifecycle,
  sbDeleteWatchHistoryItem,
  sbGetThumbnail,
  sbGetWatchRoom,
  sbListActivePublishedMovies,
  sbListPublishedMoviesForOwnerResult,
  sbListWatchHistory,
  sbPublishMovieIdempotent,
  sbSaveThumbnail,
  sbRevokePublishedMovie,
  sbUpsertPublishedMovie,
  sbUpsertWatchHistory,
  sbUpsertWatchRoom,
  type SbPublishMovieOutcome,
} from './src/server/supabaseState.ts';
import { runWeeklyCleanup } from './src/server/cleanupJob.ts';
import {
  cancelStreamsForMovie,
  cancelStreamsForRoom,
  fetchGoogleDriveFileMeta,
  generatePreviewFrame,
  generateSegmentMp4,
  getCachedMediaProbe,
  listGoogleDriveVideos,
  probeMediaStreams,
  proxyGoogleDriveStream,
  proxyRemoteImage,
  proxyRemoteVideoStream,
  resolveFfmpegBinary,
  streamLocalMediaFile,
  streamTranscodedAacStream,
  type TranscodeSource,
} from './src/server/driveProxy.ts';
import {
  buildRoomDetail,
  CatalogFetchError,
  getMovieCatalogForUser,
  getPublishedMoviesForUser,
  listPublicLiveRooms,
} from './src/server/roomsService.ts';
import { ensureSeedData, OPEN_CINEMA_STREAM_MAP } from './src/server/seed.ts';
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

export async function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  app.use(
    express.json({
      limit: '2mb',
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );

  // Strip Discord Activity `/.proxy` prefix transparently if forwarded intact
  app.use((req, _res, next) => {
    if (req.url === '/.proxy') {
      req.url = '/';
    } else if (req.url.startsWith('/.proxy/')) {
      req.url = req.url.slice('/.proxy'.length);
    }
    next();
  });

  // Security, iframe framing, and CORS headers compatible with Discord Activity & AI Studio iframes
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader(
      'Content-Security-Policy',
      "frame-ancestors 'self' https://discord.com https://*.discord.com https://*.discordsays.com https://aistudio.google.com https://*.aistudio.google.com https://*.scf.usercontent.goog"
    );
    if (req.path.startsWith('/api') || req.path.startsWith('/auth')) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type,Authorization,Range,x-drive-access-token'
      );
      res.setHeader(
        'Access-Control-Expose-Headers',
        'Content-Range,Accept-Ranges,Content-Length'
      );
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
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

  const syncRoomStateToSupabase = async (code: string) => {
    const payload = fallbackStore.buildSupabaseRoomSyncPayload(code, wsHub);
    if (payload) {
      await sbUpsertWatchRoom(payload);
    }
  };

  const persistPublishedMoviePointer = async (
    movie: ReturnType<typeof fallbackStore.publishDriveMovie>,
    publisherUid: string,
    driveFileMeta: { id: string; mimeType: string; size?: string; googleAccountId: number | null },
    correlationId?: string
  ): Promise<SbPublishMovieOutcome> => {
    return sbPublishMovieIdempotent({
      correlationId: correlationId || crypto.randomUUID(),
      ownerUserId: movie.publisherUserId,
      movieId: movie.id,
      publicId: movie.slug,
      slug: movie.slug,
      publisherUid,
      publisherName: movie.publisherName,
      driveFileId: driveFileMeta.id,
      googleAccountId: driveFileMeta.googleAccountId,
      mimeType: driveFileMeta.mimeType,
      sizeBytes: driveFileMeta.size ?? '0',
      title: movie.title,
      description: movie.description,
      genre: movie.genre,
      releaseYear: movie.releaseYear,
      durationSec: movie.durationSec,
      posterUrl: movie.posterUrl,
      visibility: movie.visibility,
      unlistedToken: movie.unlistedToken,
      mediaFormat: movie.mediaFormat,
      qualityLabel: movie.qualityLabel,
      audioTracks: movie.audioTracks,
    });
  };

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      storage: isSupabaseUsersConfigured()
        ? 'supabase-users'
        : isUsingFallbackStore()
          ? 'memory'
          : 'postgres',
      supabaseUsersConfigured: isSupabaseUsersConfigured(),
      googleOAuthConfigured: isGoogleOAuthConfigured(),
      discordBotConfigured: isDiscordBotConfigured(),
      discordConfigured: Boolean(
        (process.env.DISCORD_CLIENT_ID || process.env.VITE_DISCORD_CLIENT_ID) &&
          process.env.DISCORD_CLIENT_SECRET
      ),
    });
  });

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
        platform: 'website',
        username: user.username,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl,
      });
      const profile = await buildUserProfile(user.id, 'guest');
      res.json({ token, user: profile });
    } catch (error) {
      console.error('Session creation failed:', error);
      res.status(500).json({ error: 'Failed to start session.' });
    }
  });

  // Sync Firebase Auth user and store encrypted Google Drive access token (supports multiple accounts)
  app.post('/api/auth/firebase', requireAuth, async (req: AuthedRequest, res) => {
    try {
      await ensureSeedData();
      const user = req.authUser!;
      const driveAccessToken =
        typeof req.body?.driveAccessToken === 'string' ? req.body.driveAccessToken.trim() : '';
      const email =
        (typeof req.body?.email === 'string' && req.body.email.trim()) || user.email || '';
      const label = typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 40) : '';

      if (driveAccessToken && email) {
        const encrypted = encryptSecret(driveAccessToken);
        if (isSupabaseUsersConfigured()) {
          await sbUpsertGoogleAccount({
            uid: user.uid,
            username: user.username,
            displayName: user.displayName,
            email: user.email,
            avatarUrl: user.avatarUrl,
            driveEmail: email,
            googleSub: user.uid,
            label: label || undefined,
            encryptedAccessToken: encrypted,
          });
        }
        if (isUsingFallbackStore()) {
          fallbackStore.upsertGoogleAccount(user.id, email, user.uid, encrypted, label || undefined);
        } else {
          try {
            await db
              .insert(googleAccounts)
              .values({
                userId: user.id,
                googleSub: user.uid,
                email,
                label: label || 'Primary Drive',
                scope: 'https://www.googleapis.com/auth/drive.readonly',
                encryptedAccessToken: encrypted,
                tokenExpiresAt: new Date(Date.now() + 55 * 60 * 1000),
                driveConnected: true,
                status: 'connected',
                updatedAt: new Date(),
              })
              .onConflictDoUpdate({
                target: [googleAccounts.userId, googleAccounts.email],
                set: {
                  googleSub: user.uid,
                  label: label || 'Primary Drive',
                  encryptedAccessToken: encrypted,
                  tokenExpiresAt: new Date(Date.now() + 55 * 60 * 1000),
                  driveConnected: true,
                  status: 'connected',
                  updatedAt: new Date(),
                },
              });
          } catch (err) {
            if (isDbConnectionError(err)) {
              markDbFallbackActive();
              fallbackStore.upsertGoogleAccount(
                user.id,
                email,
                user.uid,
                encrypted,
                label || undefined
              );
            } else {
              throw err;
            }
          }
        }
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
      res.setHeader('Cache-Control', 'private, no-store');
      if (isSupabaseUsersConfigured()) {
        void sbTouchUserLastSeen(req.authUser!.uid);
        if (isUsingFallbackStore()) {
          await hydrateUserFromSupabase(req.authUser!.uid);
        }
      }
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
      const rawMusic =
        typeof req.body?.customMusicPreference === 'string'
          ? req.body.customMusicPreference.trim().slice(0, 120)
          : req.body?.customMusicPreference === null
            ? null
            : undefined;
      if (displayName.length < 2 || displayName.length > 32) {
        res.status(400).json({ error: 'Display name must be between 2 and 32 characters.' });
        return;
      }

      if (isSupabaseUsersConfigured()) {
        void sbUpdateUserProfileFields(req.authUser!.uid, {
          displayName,
          customMusicPreference: rawMusic,
        });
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

  // Public runtime Discord Activity client ID (safe to expose; secret stays server-side)
  app.get('/api/discord/config', (_req, res) => {
    const clientId = (process.env.DISCORD_CLIENT_ID || process.env.VITE_DISCORD_CLIENT_ID || '').trim() || null;
    res.json({ clientId });
  });

  // Token exchange endpoint for Discord Embedded App SDK (client secret stays strictly server-side)
  app.post('/api/discord/token', async (req, res) => {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    const clientId = (process.env.DISCORD_CLIENT_ID || process.env.VITE_DISCORD_CLIENT_ID || '').trim();
    const clientSecret = (process.env.DISCORD_CLIENT_SECRET || '').trim();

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
      await ensureSeedData();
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
        const errBody = await tokenResp.text().catch(() => '');
        let detail = 'Discord authorization code exchange failed.';
        try {
          const parsedErr = JSON.parse(errBody) as { error_description?: string; error?: string };
          if (parsedErr.error_description) detail = parsedErr.error_description;
          else if (parsedErr.error) detail = parsedErr.error;
        } catch {
          // Non-JSON error body
        }
        console.error('Discord token exchange failed:', tokenResp.status, errBody.slice(0, 240));
        res.status(401).json({ error: detail });
        return;
      }

      const tokenData = (await tokenResp.json()) as {
        access_token: string;
        expires_in?: number;
      };

      // Retrieve Discord user identity to create/link account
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

        const encryptedToken = encryptSecret(tokenData.access_token);
        const expiresInSec = tokenData.expires_in ?? 3600;
        const persistDiscordFallback = (dmAuthorized = false) => {
          fallbackStore.upsertDiscordAccount({
            userId: record.id,
            discordUserId: dUser.id,
            username: dUser.username,
            globalName: dUser.global_name ?? null,
            avatarHash: dUser.avatar ?? null,
            encryptedAccessToken: encryptedToken,
            expiresInSec,
            dmAuthorized,
          });
        };

        if (isUsingFallbackStore()) {
          persistDiscordFallback(false);
        } else {
          try {
            await db
              .insert(discordAccounts)
              .values({
                userId: record.id,
                discordUserId: dUser.id,
                username: dUser.username,
                globalName: dUser.global_name ?? null,
                avatarHash: dUser.avatar ?? null,
                encryptedAccessToken: encryptedToken,
                tokenExpiresAt: new Date(Date.now() + expiresInSec * 1000),
                updatedAt: new Date(),
              })
              .onConflictDoUpdate({
                target: discordAccounts.userId,
                set: {
                  username: dUser.username,
                  globalName: dUser.global_name ?? null,
                  avatarHash: dUser.avatar ?? null,
                  encryptedAccessToken: encryptedToken,
                  tokenExpiresAt: new Date(Date.now() + expiresInSec * 1000),
                  updatedAt: new Date(),
                },
              });
          } catch (dbErr) {
            if (isDbConnectionError(dbErr)) {
              markDbFallbackActive();
              persistDiscordFallback(false);
            } else {
              throw dbErr;
            }
          }
        }

        const dmAuthorized = await checkAndPersistBotDmAccess(dUser.id, record.id);
        if (isSupabaseUsersConfigured()) {
          await sbUpsertDiscordAccount({
            uid: record.uid,
            username: record.username,
            displayName: record.displayName,
            avatarUrl: record.avatarUrl,
            discordUserId: dUser.id,
            discordUsername: dUser.username,
            globalName: dUser.global_name ?? null,
            avatarHash: dUser.avatar ?? null,
            encryptedAccessToken: encryptedToken,
            expiresInSec,
            dmAuthorized,
          });
        }

        sessionToken = createSessionToken(
          {
            uid: record.uid,
            userId: record.id,
            provider: 'discord',
            platform: 'discord_activity',
            username: record.username,
            displayName: record.displayName,
            avatarUrl: record.avatarUrl,
          },
          60 * 60 * 24 * 30
        );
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

  const resolveAppOrigin = (req: express.Request): string => {
    const envUrl = process.env.APP_URL?.trim();
    if (envUrl && envUrl !== 'MY_APP_URL') {
      return envUrl.replace(/\/$/, '');
    }
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000').split(',')[0].trim();
    return `${proto}://${host}`.replace(/\/$/, '');
  };

  // Website Google Login URL (logically separate grant: openid email profile ONLY, never requests Drive scope)
  app.get('/api/auth/google/url', (req, res) => {
    const appOrigin = resolvePublicAppOrigin(req);
    const state = createOAuthLoginStateToken({ purpose: 'google_login' });
    const url = buildGoogleWebsiteLoginUrl(appOrigin, state);
    if (!url) {
      res.status(503).json({
        error: 'Google login is not configured on the server yet.',
      });
      return;
    }
    res.json({ url });
  });

  // Optional web popup Discord OAuth URL (iframe-safe postMessage flow)
  app.get('/api/discord/auth-url', (req, res) => {
    const clientId = (process.env.DISCORD_CLIENT_ID || process.env.VITE_DISCORD_CLIENT_ID || '').trim();
    const appUrl = resolveAppOrigin(req);
    if (!clientId) {
      res.status(503).json({
        error: 'DISCORD_CLIENT_ID is not configured yet. Configure it in Secrets to link Discord outside the Activity iframe.',
      });
      return;
    }
    const redirectUri = `${appUrl}/auth/discord/callback`;
    const state = createOAuthLoginStateToken({ purpose: 'discord_login' });
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'identify',
      state,
    });
    res.json({ url: `https://discord.com/oauth2/authorize?${params.toString()}`, redirectUri });
  });

  app.get(['/auth/discord/callback', '/auth/discord/callback/'], async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const clientId = (process.env.DISCORD_CLIENT_ID || process.env.VITE_DISCORD_CLIENT_ID || '').trim();
    const clientSecret = (process.env.DISCORD_CLIENT_SECRET || '').trim();
    const appUrl = resolveAppOrigin(req);

    if (state && !verifyOAuthLoginStateToken(state, 'discord_login')) {
      res.status(400).send('Discord OAuth authorization state invalid or expired.');
      return;
    }

    if (!code || !clientId || !clientSecret) {
      res.status(400).send('Discord OAuth configuration incomplete.');
      return;
    }

    try {
      await ensureSeedData();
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

      const encryptedToken = encryptSecret(tokenData.access_token);
      const expiresInSec = tokenData.expires_in ?? 3600;
      const persistDiscordFallback = (dmAuthorized = false) => {
        fallbackStore.upsertDiscordAccount({
          userId: record.id,
          discordUserId: dUser.id,
          username: dUser.username,
          globalName: dUser.global_name ?? null,
          avatarHash: dUser.avatar ?? null,
          encryptedAccessToken: encryptedToken,
          expiresInSec,
          dmAuthorized,
        });
      };

      if (isUsingFallbackStore()) {
        persistDiscordFallback(false);
      } else {
        try {
          await db
            .insert(discordAccounts)
            .values({
              userId: record.id,
              discordUserId: dUser.id,
              username: dUser.username,
              globalName: dUser.global_name ?? null,
              avatarHash: dUser.avatar ?? null,
              encryptedAccessToken: encryptedToken,
              tokenExpiresAt: new Date(Date.now() + expiresInSec * 1000),
              updatedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: discordAccounts.userId,
              set: {
                username: dUser.username,
                globalName: dUser.global_name ?? null,
                avatarHash: dUser.avatar ?? null,
                encryptedAccessToken: encryptedToken,
                updatedAt: new Date(),
              },
            });
        } catch (dbErr) {
          if (isDbConnectionError(dbErr)) {
            markDbFallbackActive();
            persistDiscordFallback(false);
          } else {
            throw dbErr;
          }
        }
      }

      const dmAuthorized = await checkAndPersistBotDmAccess(dUser.id, record.id);
      if (isSupabaseUsersConfigured()) {
        await sbUpsertDiscordAccount({
          uid: record.uid,
          username: record.username,
          displayName: record.displayName,
          avatarUrl: record.avatarUrl,
          discordUserId: dUser.id,
          discordUsername: dUser.username,
          globalName: dUser.global_name ?? null,
          avatarHash: dUser.avatar ?? null,
          encryptedAccessToken: encryptedToken,
          expiresInSec,
          dmAuthorized,
        });
      }

      const sessionToken = createSessionToken(
        {
          uid: record.uid,
          userId: record.id,
          provider: 'discord',
          platform: 'website',
          username: record.username,
          displayName: record.displayName,
          avatarUrl: record.avatarUrl,
        },
        60 * 60 * 24 * 30
      );

      const isHttps = appUrl.startsWith('https://');
      const cookieFlags = `Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${isHttps ? '; Secure' : ''}`;
      res.setHeader('Set-Cookie', [
        `wp_discord_session=${encodeURIComponent(sessionToken)}; ${cookieFlags}`,
        `wp_frameclub_session=${encodeURIComponent(sessionToken)}; ${cookieFlags}`,
      ]);
      res.send(`<!doctype html><html><body style="background:#09090b;color:#f4f4f5;font-family:sans-serif;padding:24px;">
        <script>
          if (window.opener) {
            window.opener.postMessage({ type: 'FRAMECLUB_AUTH_SUCCESS', provider: 'discord', token: ${JSON.stringify(sessionToken)} }, '*');
            window.opener.postMessage({ type: 'DISCORD_AUTH_SUCCESS', token: ${JSON.stringify(sessionToken)} }, '*');
            window.close();
          } else {
            window.location.href = '/';
          }
        </script>
        <p>Discord connected. Redirecting...</p>
      </body></html>`);
    } catch {
      res.status(500).send('Discord callback error.');
    }
  });

  app.get('/api/auth/resume-discord', async (req, res) => {
    try {
      const rawCookie = req.headers.cookie || '';
      const frameMatch = rawCookie.match(/(?:^|;\s*)wp_frameclub_session=([^;]+)/);
      const discMatch = rawCookie.match(/(?:^|;\s*)wp_discord_session=([^;]+)/);
      const match = frameMatch ?? discMatch;
      if (!match) {
        res.json({ token: null, user: null });
        return;
      }
      const token = decodeURIComponent(match[1]);
      const session = verifySessionToken(token);
      if (!session || !session.uid) {
        res.setHeader('Set-Cookie', [
          'wp_discord_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
          'wp_frameclub_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
        ]);
        res.json({ token: null, user: null });
        return;
      }
      const hydrated =
        (await hydrateUserFromSupabase(session.uid)) ??
        fallbackStore.upsertUser({
          uid: session.uid,
          username: session.username || 'member',
          displayName: session.displayName || 'Frame Club User',
          avatarUrl: session.avatarUrl ?? null,
        });
      const profile = await buildUserProfile(hydrated.id, session.provider);
      res.json({ token, user: profile });
    } catch {
      res.json({ token: null, user: null });
    }
  });

  // Explicit Website Logout: revokes & disconnects Drive, handles hosted sessions, clears cookies, preserves user & movies
  app.post('/api/auth/logout', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const userId = req.authUser!.id;
      const uid = req.authUser!.uid;

      // 1. Revoke and clear Drive credentials before destroying session context
      const { affectedMovieIds, revokedTokens } = fallbackStore.disconnectGoogleAccount(userId);
      for (const movieId of affectedMovieIds) {
        cancelStreamsForMovie(movieId);
      }
      for (const tok of revokedTokens) {
        await revokeGoogleTokenBestEffort(tok);
      }
      if (isSupabaseUsersConfigured()) {
        await sbDisconnectGoogleAccounts(uid);
      }
      if (!isUsingFallbackStore()) {
        try {
          await db
            .update(googleAccounts)
            .set({
              driveConnected: false,
              status: 'disconnected',
              encryptedAccessToken: null,
              updatedAt: new Date(),
            })
            .where(eq(googleAccounts.userId, userId));
        } catch (dbErr) {
          if (isDbConnectionError(dbErr)) markDbFallbackActive();
        }
      }

      // 2. Apply host-transfer / solo-session-cleanup for any active hosted watch party
      for (const room of Array.from(fallbackStore.rooms.values())) {
        if (room.status !== 'active' || room.hostUserId !== userId) continue;
        const livePb = wsHub.getLivePlaybackSnapshot(room.code);
        const livePos = livePb ? computeExpectedPosition(livePb, Date.now()) : 0;
        const onlineIds = wsHub.getOnlineUserIds(room.code);
        const outcome = fallbackStore.leaveRoom(
          room.code,
          userId,
          onlineIds,
          livePos,
          livePb?.isPlaying ?? false,
          'host_left'
        );
        await wsHub.notifyParticipantLeft(room.code, userId);
        if (outcome.wasHost && outcome.newHostUserId) {
          await wsHub.notifyHostChanged(room.code, outcome.newHostUserId, outcome.systemMessage);
        }
        if (outcome.singleHostEnded) {
          cancelStreamsForRoom(room.id);
        }
        await syncRoomStateToSupabase(room.code);
        wsHub.broadcastLobbyRefresh();
      }

      // 3. Clear website session cookies (user record, published movies, & history remain intact)
      res.setHeader('Set-Cookie', [
        'wp_discord_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
        'wp_frameclub_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
      ]);
      res.json({ ok: true });
    } catch (error) {
      console.error('POST /api/auth/logout failed:', error);
      res.status(500).json({ error: 'Unable to complete logout cleanly.' });
    }
  });

  // ---------------------------------------------------------------------------
  // 2B. DISCORD BOT INTERACTIONS, DM AUTHORIZATION & GOOGLE OAUTH2 SETUP PORTAL
  // ---------------------------------------------------------------------------

  app.get('/api/supabase/config', (_req, res) => {
    const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
    const publishableKey = (
      process.env.SUPABASE_PUBLISHABLE_KEY ||
      process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
      ''
    ).trim();
    res.json({
      configured: Boolean(url && publishableKey),
      url: url || null,
      publishableKey: publishableKey || null,
    });
  });

  app.get('/api/protected/account', requireVerifiedAuth, async (req: AuthedRequest, res) => {
    try {
      const profile = await buildUserProfile(req.authUser!.id, req.authUser!.provider);
      res.json({
        protected: true,
        provider: req.authUser!.provider,
        supabaseUsersConfigured: isSupabaseUsersConfigured(),
        user: profile,
      });
    } catch (error) {
      console.error('Protected account read failed:', error);
      res.status(500).json({ error: 'Unable to load protected account.' });
    }
  });

  app.get('/api/google/config', (_req, res) => {
    res.json({
      googleOAuthConfigured: isGoogleOAuthConfigured(),
      discordBotConfigured: isDiscordBotConfigured(),
      supabaseUsersConfigured: isSupabaseUsersConfigured(),
    });
  });

  app.get('/api/discord/bot/auth-url', optionalAuth, (req: AuthedRequest, res) => {
    const appOrigin = resolvePublicAppOrigin(req);
    const url = buildBotDmAuthorizeUrl(appOrigin, req.authUser?.uid);
    if (!url) {
      res.status(503).json({ error: 'Discord Bot client ID is not configured yet.' });
      return;
    }
    res.json({ url });
  });

  app.get(['/auth/discord/bot-callback', '/auth/discord/bot-callback/'], async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const clientId = (process.env.DISCORD_CLIENT_ID || process.env.VITE_DISCORD_CLIENT_ID || '').trim();
    const clientSecret = (process.env.DISCORD_CLIENT_SECRET || '').trim();
    const appOrigin = resolvePublicAppOrigin(req);

    if (!code || !clientId || !clientSecret) {
      res.status(400).send('Discord Bot OAuth configuration incomplete.');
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
          redirect_uri: `${appOrigin}/auth/discord/bot-callback`,
        }),
      });
      if (!tokenResp.ok) {
        res.status(401).send('Discord Bot authorization failed.');
        return;
      }
      const tokenData = (await tokenResp.json()) as { access_token: string; expires_in?: number };
      const userResp = await fetch('https://discord.com/api/users/@me', {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      if (!userResp.ok) {
        res.status(401).send('Unable to verify Discord profile.');
        return;
      }
      const dUser = (await userResp.json()) as {
        id: string;
        username: string;
        global_name?: string | null;
        avatar?: string | null;
      };
      const avatarUrl = dUser.avatar
        ? `https://cdn.discordapp.com/avatars/${dUser.id}/${dUser.avatar}.png?size=128`
        : null;
      const uid = `discord:${dUser.id}`;
      const record = await upsertUserRecord({
        uid,
        username: dUser.username,
        displayName: dUser.global_name || dUser.username,
        avatarUrl,
      });

      const encryptedToken = encryptSecret(tokenData.access_token);
      const expiresInSec = tokenData.expires_in ?? 3600;
      fallbackStore.upsertDiscordAccount({
        userId: record.id,
        discordUserId: dUser.id,
        username: dUser.username,
        globalName: dUser.global_name ?? null,
        avatarHash: dUser.avatar ?? null,
        encryptedAccessToken: encryptedToken,
        expiresInSec,
        dmAuthorized: true,
      });

      if (isSupabaseUsersConfigured()) {
        await sbUpsertDiscordAccount({
          uid: record.uid,
          username: record.username,
          displayName: record.displayName,
          avatarUrl: record.avatarUrl,
          discordUserId: dUser.id,
          discordUsername: dUser.username,
          globalName: dUser.global_name ?? null,
          avatarHash: dUser.avatar ?? null,
          encryptedAccessToken: encryptedToken,
          expiresInSec,
          dmAuthorized: true,
        });
      }

      const sessionToken = createSessionToken({
        uid: record.uid,
        userId: record.id,
        provider: 'discord',
        platform: 'website',
        username: record.username,
        displayName: record.displayName,
        avatarUrl: record.avatarUrl,
      });

      const dmResult = await sendGoogleDriveSetupDm({
        discordUserId: dUser.id,
        uid: record.uid,
        userId: record.id,
        displayName: record.displayName,
        appOrigin,
        noticeText: 'Direct Message authorization completed! Use the Google Drive button below to finish connecting your library.',
      });

      const isHttps = appOrigin.startsWith('https://');
      res.setHeader(
        'Set-Cookie',
        `wp_discord_session=${encodeURIComponent(sessionToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${isHttps ? '; Secure' : ''}`
      );
      res.send(`<!doctype html><html><body style="background:#FBF7EE;color:#1C1917;font-family:Inter,sans-serif;padding:32px;">
        <div style="max-width:560px;margin:0 auto;background:#FFFDF8;border:2px solid #1C1917;border-radius:18px;padding:24px;box-shadow:4px 4px 0 #1C1917;">
          <h1 style="margin-top:0;">Watch Party Bot &amp; Discord Authorized</h1>
          <p>${
            dmResult.sent
              ? 'Your Discord account is linked and we just sent your interactive Google Drive Setup panel directly to your Discord DMs!'
              : dmResult.error || 'Discord is still blocking DMs—open the setup page directly below or allow DMs from server members.'
          }</p>
          <p style="margin-top:18px;display:flex;gap:10px;flex-wrap:wrap;">
            <a href="${dmResult.setupUrl}" style="display:inline-block;background:#E04332;color:#fff;padding:10px 18px;border-radius:10px;text-decoration:none;font-weight:700;border:2px solid #1C1917;">Continue to Google Drive Setup</a>
            <a href="/" style="display:inline-block;background:#F4B83A;color:#1C1917;padding:10px 18px;border-radius:10px;text-decoration:none;font-weight:700;border:2px solid #1C1917;">Open Watch Party</a>
          </p>
        </div>
        <script>
          if (window.opener) {
            window.opener.postMessage({ type: 'DISCORD_AUTH_SUCCESS', token: ${JSON.stringify(sessionToken)} }, '*');
          }
        </script>
      </body></html>`);
    } catch (err) {
      console.error('Bot callback error:', err);
      res.status(500).send('Discord bot authorization callback error.');
    }
  });

  app.post('/api/discord/bot/request-drive-dm', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.authUser!;
      const appOrigin = resolvePublicAppOrigin(req);

      let dAcc = fallbackStore.discordAccounts.get(user.id);
      if (!dAcc && user.uid.startsWith('discord:')) {
        await hydrateUserFromSupabase(user.uid);
        dAcc = fallbackStore.discordAccounts.get(user.id);
      }

      const discordUserId =
        dAcc?.discordUserId ||
        (user.uid.startsWith('discord:') ? user.uid.slice('discord:'.length) : '');

      if (!discordUserId) {
        const authorizeBotUrl = buildBotDmAuthorizeUrl(appOrigin, user.uid);
        const setupToken = createDriveSetupToken({
          uid: user.uid,
          userId: user.id,
          discordUserId: null,
          displayName: user.displayName,
        });
        res.status(409).json({
          code: 'DISCORD_NOT_LINKED',
          dmAuthorized: false,
          authorizeBotUrl,
          setupUrl: `${appOrigin}/drive-setup?token=${encodeURIComponent(setupToken)}`,
          error: 'Link your Discord account first so the Watch Party Bot can DM your Google Drive setup link.',
        });
        return;
      }

      const result = await sendGoogleDriveSetupDm({
        discordUserId,
        uid: user.uid,
        userId: user.id,
        displayName: user.displayName,
        appOrigin,
      });

      res.json(result);
    } catch (error) {
      console.error('Request Drive DM failed:', error);
      res.status(500).json({ error: 'Unable to send Discord Bot DM.' });
    }
  });

  app.post('/api/discord/bot/sync-commands', async (_req, res) => {
    const result = await syncDiscordSlashCommands();
    res.status(result.ok ? 200 : 503).json(result);
  });

  app.post('/api/discord/interactions', async (req, res) => {
    const rawBody = (req as express.Request & { rawBody?: Buffer }).rawBody;
    const sig = typeof req.headers['x-signature-ed25519'] === 'string' ? req.headers['x-signature-ed25519'] : undefined;
    const ts = typeof req.headers['x-signature-timestamp'] === 'string' ? req.headers['x-signature-timestamp'] : undefined;

    if (!rawBody || !verifyInteractionRequest(rawBody, sig, ts)) {
      res.status(401).send('Invalid request signature');
      return;
    }

    try {
      const appOrigin = resolvePublicAppOrigin(req);
      const reply = await handleDiscordInteraction(req.body as Record<string, unknown>, appOrigin);
      res.json(reply);
    } catch (err) {
      console.error('Discord interaction error:', err);
      res.status(500).json({ error: 'Interaction handling failed.' });
    }
  });

  app.get('/api/google/auth-url', requireVerifiedAuth, (req: AuthedRequest, res) => {
    const user = req.authUser!;
    const appOrigin = resolvePublicAppOrigin(req);
    const dAcc = fallbackStore.discordAccounts.get(user.id);
    const source = req.query.source === 'popup' ? 'web_popup' : 'drive_setup';
    const setupToken = createDriveSetupToken({
      uid: user.uid,
      userId: user.id,
      discordUserId:
        dAcc?.discordUserId ??
        (user.uid.startsWith('discord:') ? user.uid.slice('discord:'.length) : null),
      displayName: user.displayName,
      source,
      nonce: crypto.randomBytes(8).toString('hex'),
    });
    const setupUrl = `${appOrigin}/drive-setup?token=${encodeURIComponent(setupToken)}`;
    const googleUrl = buildGoogleOAuthAuthorizeUrl(appOrigin, setupToken);
    res.json({
      url: googleUrl || setupUrl,
      setupUrl,
      googleOAuthConfigured: Boolean(googleUrl),
    });
  });

  app.get('/drive-setup', async (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    const errMsg = typeof req.query.error === 'string' ? req.query.error : null;
    const connected = req.query.connected === '1';
    const payload = verifyDriveSetupToken(token);
    const appOrigin = resolvePublicAppOrigin(req);

    if (!payload) {
      res.status(400).send('Invalid or expired Google Drive setup link. Request a fresh link from Watch Party or `/connect-drive`.');
      return;
    }

    await hydrateUserFromSupabase(payload.uid);
    const localUser = fallbackStore.usersByUid.get(payload.uid);
    const connectedEmails = localUser
      ? fallbackStore
          .listGoogleAccounts(localUser.id)
          .filter((a) => a.driveConnected)
          .map((a) => a.email)
      : [];

    const html = renderDriveSetupHtml({
      token,
      payload,
      appOrigin,
      googleAuthorizeUrl: buildGoogleOAuthAuthorizeUrl(appOrigin, token),
      connectedEmails,
      errorMessage: errMsg,
      connectedJustNow: connected,
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  });

  app.get(['/auth/google/callback', '/auth/google/callback/'], async (req, res) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const oauthError = typeof req.query.error === 'string' ? req.query.error : '';
    const appOrigin = resolvePublicAppOrigin(req);

    // 1. Check whether this callback belongs to a Website Google Login (openid email profile ONLY)
    const loginPayload = verifyOAuthLoginStateToken(state, 'google_login');
    if (loginPayload) {
      if (oauthError || !code) {
        const msg = oauthError === 'access_denied' ? 'Google sign-in cancelled.' : 'Google sign-in failed.';
        res.status(400).send(`<!doctype html><html><body><script>
          if (window.opener) {
            window.opener.postMessage({ type: 'FRAMECLUB_AUTH_ERROR', provider: 'google', error: ${JSON.stringify(msg)} }, '*');
            window.close();
          }
        </script><p>${msg}</p></body></html>`);
        return;
      }

      try {
        await ensureSeedData();
        const tokens = await exchangeGoogleAuthCode(code, appOrigin);
        const profile = await fetchGoogleUserInfo(tokens.accessToken);
        const uid = `google:${profile.sub}`;
        const baseUsername = (profile.email.split('@')[0] || 'member')
          .toLowerCase()
          .replace(/[^a-z0-9_]/g, '_')
          .slice(0, 28) || 'member';
        const record = await upsertUserRecord({
          uid,
          username: baseUsername,
          displayName: profile.name || profile.email.split('@')[0] || 'Member',
          email: profile.email,
          avatarUrl: profile.picture ?? null,
        });

        const sessionToken = createSessionToken(
          {
            uid: record.uid,
            userId: record.id,
            provider: 'google',
            platform: 'website',
            username: record.username,
            displayName: record.displayName,
            avatarUrl: record.avatarUrl,
          },
          60 * 60 * 24 * 30
        );
        const isHttps = appOrigin.startsWith('https://');
        res.setHeader(
          'Set-Cookie',
          `wp_frameclub_session=${encodeURIComponent(sessionToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${isHttps ? '; Secure' : ''}`
        );
        res.send(`<!doctype html><html><body style="background:#FAF6EE;color:#1C1917;font-family:sans-serif;padding:24px;">
          <script>
            if (window.opener) {
              window.opener.postMessage({ type: 'FRAMECLUB_AUTH_SUCCESS', provider: 'google', token: ${JSON.stringify(sessionToken)} }, '*');
              window.close();
            } else {
              window.location.href = '/';
            }
          </script>
          <p>Signed in with Google. Redirecting...</p>
        </body></html>`);
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Google login failed.';
        res.status(500).send(`<!doctype html><html><body><script>
          if (window.opener) {
            window.opener.postMessage({ type: 'FRAMECLUB_AUTH_ERROR', provider: 'google', error: ${JSON.stringify(msg)} }, '*');
            window.close();
          }
        </script><p>${msg}</p></body></html>`);
        return;
      }
    }

    // 2. Otherwise handle Google Drive Authorization (drive.readonly + offline refresh token)
    const payload = verifyDriveSetupToken(state);
    if (!code || !payload) {
      if (oauthError) {
        res.status(400).send(`<!doctype html><html><body><script>
          if (window.opener) {
            window.opener.postMessage({ type: 'DRIVE_AUTH_ERROR', error: 'Google Drive authorization was cancelled.' }, '*');
            window.close();
          }
        </script><p>Google Drive authorization cancelled.</p></body></html>`);
        return;
      }
      res.status(400).send('Google OAuth callback missing valid authorization state.');
      return;
    }

    try {
      const tokens = await exchangeGoogleAuthCode(code, appOrigin);
      const profile = await fetchGoogleUserInfo(tokens.accessToken);
      const userRecord = await upsertUserRecord({
        uid: payload.uid,
        username: payload.uid.replace(/[^a-z0-9_]/gi, '_').slice(0, 32) || 'member',
        displayName: payload.displayName || profile.name || profile.email,
        email: profile.email,
      });

      const encAccess = encryptSecret(tokens.accessToken);
      const encRefresh = tokens.refreshToken ? encryptSecret(tokens.refreshToken) : null;

      fallbackStore.upsertGoogleAccount(
        userRecord.id,
        profile.email,
        profile.sub,
        encAccess,
        profile.name ? `${profile.name}'s Drive` : undefined,
        {
          encryptedRefreshToken: encRefresh,
          expiresInSec: tokens.expiresInSec,
          scope: tokens.scope,
        }
      );

      if (isSupabaseUsersConfigured()) {
        await sbUpsertGoogleAccount({
          uid: userRecord.uid,
          username: userRecord.username,
          displayName: userRecord.displayName,
          email: userRecord.email,
          avatarUrl: userRecord.avatarUrl,
          driveEmail: profile.email,
          googleSub: profile.sub,
          label: profile.name ? `${profile.name}'s Drive` : 'Primary Drive',
          scope: tokens.scope,
          encryptedAccessToken: encAccess,
          encryptedRefreshToken: encRefresh,
          expiresInSec: tokens.expiresInSec,
        });
      }

      if (payload.discordUserId) {
        void sendGoogleDriveSetupDm({
          discordUserId: payload.discordUserId,
          uid: userRecord.uid,
          userId: userRecord.id,
          displayName: userRecord.displayName,
          appOrigin,
          noticeText: `Connected Google Drive **${profile.email}**. Click **My Drive Videos** below to publish videos to Watch Party!`,
        });
      }

      if (payload.source === 'web_popup') {
        res.send(`<!doctype html><html><body style="background:#FAF6EE;color:#1C1917;font-family:sans-serif;padding:24px;">
          <script>
            if (window.opener) {
              window.opener.postMessage({ type: 'DRIVE_AUTH_SUCCESS', email: ${JSON.stringify(profile.email)} }, '*');
              window.close();
            } else {
              window.location.href = '/';
            }
          </script>
          <p>Google Drive connected (${profile.email}). You can close this window.</p>
        </body></html>`);
        return;
      }

      res.redirect(`${appOrigin}/drive-setup?token=${encodeURIComponent(state)}&connected=1`);
    } catch (err) {
      console.error('Google OAuth callback failed:', err);
      const msg = err instanceof Error ? err.message : 'Google Drive authorization failed.';
      if (payload.source === 'web_popup') {
        res.send(`<!doctype html><html><body><script>
          if (window.opener) {
            window.opener.postMessage({ type: 'DRIVE_AUTH_ERROR', error: ${JSON.stringify(msg)} }, '*');
            window.close();
          }
        </script><p>${msg}</p></body></html>`);
        return;
      }
      res.redirect(
        `${appOrigin}/drive-setup?token=${encodeURIComponent(state)}&error=${encodeURIComponent(msg)}`
      );
    }
  });

  app.post('/api/google/drive-setup/complete', async (req, res) => {
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    const driveAccessToken =
      typeof req.body?.driveAccessToken === 'string' ? req.body.driveAccessToken.trim() : '';
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const googleSub =
      typeof req.body?.googleSub === 'string' ? req.body.googleSub.trim() : `google:${email}`;

    const payload = verifyDriveSetupToken(token);
    if (!payload || !driveAccessToken || !email) {
      res.status(400).json({ error: 'Valid setup token, Google email, and Drive token required.' });
      return;
    }

    const userRecord = await upsertUserRecord({
      uid: payload.uid,
      username: payload.uid.replace(/[^a-z0-9_]/gi, '_').slice(0, 32) || 'member',
      displayName: payload.displayName || email.split('@')[0] || 'Member',
      email,
    });

    const encAccess = encryptSecret(driveAccessToken);
    fallbackStore.upsertGoogleAccount(userRecord.id, email, googleSub, encAccess);

    if (isSupabaseUsersConfigured()) {
      await sbUpsertGoogleAccount({
        uid: userRecord.uid,
        username: userRecord.username,
        displayName: userRecord.displayName,
        email: userRecord.email,
        avatarUrl: userRecord.avatarUrl,
        driveEmail: email,
        googleSub,
        encryptedAccessToken: encAccess,
      });
    }

    if (payload.discordUserId) {
      const appOrigin = resolvePublicAppOrigin(req);
      void sendGoogleDriveSetupDm({
        discordUserId: payload.discordUserId,
        uid: userRecord.uid,
        userId: userRecord.id,
        displayName: userRecord.displayName,
        appOrigin,
        noticeText: `Connected Google Drive **${email}**! Click **My Drive Videos** below to publish directly.`,
      });
    }

    res.json({ ok: true, email });
  });

  app.get('/api/google/drive-setup/files', async (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    const payload = verifyDriveSetupToken(token);
    if (!payload) {
      res.status(401).json({ error: 'Invalid or expired setup link.' });
      return;
    }

    await hydrateUserFromSupabase(payload.uid);
    const userRecord = fallbackStore.usersByUid.get(payload.uid);
    if (!userRecord) {
      res.status(404).json({ error: 'User profile not found.' });
      return;
    }

    const resolved = await resolveValidDriveAccessToken(userRecord.id);
    if (!resolved) {
      res.status(401).json({ error: 'Connect a Google Drive account first.' });
      return;
    }

    try {
      const { files: rawFiles } = await listGoogleDriveVideos(resolved.accessToken, '');
      const existingMovies = Array.from(fallbackStore.movies.values()).filter(
        (m) => m.publisherUserId === userRecord.id && !m.revokedAt
      );
      const files = rawFiles.map((f) => {
        const saved = fallbackStore.upsertDriveFile({
          ownerUserId: userRecord.id,
          googleAccountId: resolved.accountId,
          driveFileId: f.id,
          name: f.name,
          mimeType: f.mimeType,
          sizeBytes: f.size ?? '0',
          durationSec: f.videoMediaMetadata?.durationMillis
            ? Math.max(1, Math.round(Number(f.videoMediaMetadata.durationMillis) / 1000))
            : 0,
          thumbnailUrl: f.thumbnailLink ?? null,
          driveCreatedTime: f.createdTime ?? null,
          canDownload: f.capabilities?.canDownload !== false,
          sharingAuthorized: false,
        });
        const published = existingMovies.find((m) => m.driveFileRecordId === saved.id);
        return {
          driveFileId: f.id,
          name: f.name,
          mimeType: f.mimeType,
          sizeBytes: Number(f.size ?? 0),
          publishedMovieId: published?.id ?? null,
        };
      });
      res.json({ files });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to list Google Drive files.',
      });
    }
  });

  app.post('/api/google/drive-setup/publish', async (req, res) => {
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    const driveFileId =
      typeof req.body?.driveFileId === 'string' ? req.body.driveFileId.trim() : '';
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const genre = typeof req.body?.genre === 'string' ? req.body.genre.trim() : 'Independent';
    const visibility =
      req.body?.visibility === 'private' || req.body?.visibility === 'unlisted'
        ? req.body.visibility
        : 'public';

    const payload = verifyDriveSetupToken(token);
    if (!payload || !driveFileId || title.length < 2) {
      res.status(400).json({ error: 'Valid setup token, Google Drive file, and title required.' });
      return;
    }

    await hydrateUserFromSupabase(payload.uid);
    const userRecord = fallbackStore.usersByUid.get(payload.uid);
    if (!userRecord) {
      res.status(404).json({ error: 'User profile not found.' });
      return;
    }

    const resolved = await resolveValidDriveAccessToken(userRecord.id);
    if (!resolved) {
      res.status(401).json({ error: 'Connect Google Drive before publishing.' });
      return;
    }

    try {
      const meta = await fetchGoogleDriveFileMeta(resolved.accessToken, driveFileId);
      if (meta.capabilities?.canDownload === false) {
        res.status(403).json({ error: 'Google Drive restricts downloading this file.' });
        return;
      }
      const { publishDriveFileInStore } = await import('./src/server/googleDriveOAuth.ts');
      const movie = publishDriveFileInStore({
        meta,
        ownerUserId: userRecord.id,
        publisherName: userRecord.displayName,
        googleAccountId: resolved.accountId,
        title,
        description: `Uploaded from ${userRecord.displayName}'s Google Drive.`,
        genre,
        visibility,
      });
      const createdMem = fallbackStore.movies.get(movie.id);
      if (createdMem && isSupabaseUsersConfigured()) {
        const persisted = await persistPublishedMoviePointer(createdMem, userRecord.uid, {
          id: meta.id,
          mimeType: meta.mimeType,
          size: meta.size,
          googleAccountId: resolved.accountId,
        });
        if (!persisted.ok) {
          res.status(502).json({
            error: 'Unable to persist published movie to database. Please try again.',
            code: 'PUBLISH_PERSISTENCE_FAILED',
          });
          return;
        }
        fallbackStore.hydratePublishedMovieRow(persisted.row);
      }

      if (payload.discordUserId) {
        const appOrigin = resolvePublicAppOrigin(req);
        void sendGoogleDriveSetupDm({
          discordUserId: payload.discordUserId,
          uid: userRecord.uid,
          userId: userRecord.id,
          displayName: userRecord.displayName,
          appOrigin,
          noticeText: `Published **${movie.title}** (${movie.visibility}) to Watch Party!`,
        });
      }

      res.status(201).json({ movie });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to publish Google Drive video.',
      });
    }
  });

  // ---------------------------------------------------------------------------
  // 3. GOOGLE DRIVE LIBRARY & PUBLISHING ROUTES
  // ---------------------------------------------------------------------------

  app.get('/api/drive/status', requireVerifiedAuth, async (req: AuthedRequest, res) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      if (isSupabaseUsersConfigured() && isUsingFallbackStore()) {
        await hydrateUserFromSupabase(req.authUser!.uid);
      }
      const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
      await resolveValidDriveAccessToken(req.authUser!.id, null, forceRefresh);
      const profile = await buildUserProfile(req.authUser!.id, req.authUser!.provider);
      if (!profile) {
        res.status(404).json({ error: 'User profile not found.' });
        return;
      }
      res.json({
        driveConnected: profile.driveConnected,
        driveStatus: profile.driveStatus,
        driveEmail: profile.driveEmail,
        driveAccounts: profile.driveAccounts,
        discordConnected: profile.discordConnected,
        discordUsername: profile.discordUsername,
        verifiedAt: new Date().toISOString(),
      });
    } catch (error) {
      console.error('Verify Drive status failed:', error);
      res.status(503).json({ error: 'Unable to verify Google Drive connection right now.' });
    }
  });

  app.get('/api/drive/accounts', requireAuth, async (req: AuthedRequest, res) => {
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      if (isSupabaseUsersConfigured() && isUsingFallbackStore()) {
        await hydrateUserFromSupabase(req.authUser!.uid);
      }
      const profile = await buildUserProfile(req.authUser!.id, req.authUser!.provider);
      res.json({ accounts: profile?.driveAccounts ?? [] });
    } catch (error) {
      console.error('List Drive accounts failed:', error);
      res.status(500).json({ error: 'Unable to load connected Google Drive accounts.' });
    }
  });

  app.post('/api/drive/accounts', requireVerifiedAuth, async (req: AuthedRequest, res) => {
    try {
      const user = req.authUser!;
      const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
      const driveAccessToken =
        typeof req.body?.driveAccessToken === 'string' ? req.body.driveAccessToken.trim() : '';
      const label = typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 40) : '';
      const googleSub =
        typeof req.body?.googleSub === 'string' && req.body.googleSub.trim()
          ? req.body.googleSub.trim()
          : `${user.uid}:${email}`;

      if (!email || !driveAccessToken) {
        res.status(400).json({ error: 'Google account email and access token are required.' });
        return;
      }

      const encrypted = encryptSecret(driveAccessToken);
      if (isSupabaseUsersConfigured()) {
        await sbUpsertGoogleAccount({
          uid: user.uid,
          username: user.username,
          displayName: user.displayName,
          email: user.email,
          avatarUrl: user.avatarUrl,
          driveEmail: email,
          googleSub,
          label: label || undefined,
          encryptedAccessToken: encrypted,
        });
      }
      if (isUsingFallbackStore()) {
        fallbackStore.upsertGoogleAccount(user.id, email, googleSub, encrypted, label || undefined);
      } else {
        try {
          await db
            .insert(googleAccounts)
            .values({
              userId: user.id,
              googleSub,
              email,
              label: label || 'Connected Drive',
              scope: 'https://www.googleapis.com/auth/drive.readonly',
              encryptedAccessToken: encrypted,
              tokenExpiresAt: new Date(Date.now() + 55 * 60 * 1000),
              driveConnected: true,
              status: 'connected',
              updatedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: [googleAccounts.userId, googleAccounts.email],
              set: {
                label: label || 'Connected Drive',
                encryptedAccessToken: encrypted,
                tokenExpiresAt: new Date(Date.now() + 55 * 60 * 1000),
                driveConnected: true,
                status: 'connected',
                updatedAt: new Date(),
              },
            });
        } catch (err) {
          if (isDbConnectionError(err)) {
            markDbFallbackActive();
            fallbackStore.upsertGoogleAccount(user.id, email, googleSub, encrypted, label || undefined);
          } else {
            throw err;
          }
        }
      }

      const profile = await buildUserProfile(user.id, user.provider);
      res.status(201).json({ user: profile, accounts: profile?.driveAccounts ?? [] });
    } catch (error) {
      console.error('Connect additional Drive account failed:', error);
      res.status(500).json({ error: 'Failed to connect Google Drive account.' });
    }
  });

  app.delete('/api/drive/accounts/:accountId', requireVerifiedAuth, async (req: AuthedRequest, res) => {
    try {
      const userId = req.authUser!.id;
      const accountId = Number.parseInt(String(req.params.accountId), 10);
      if (!Number.isFinite(accountId)) {
        res.status(400).json({ error: 'Invalid Google Drive account ID.' });
        return;
      }

      if (isSupabaseUsersConfigured()) {
        const target = fallbackStore.googleAccountsById.get(accountId);
        await sbDisconnectGoogleAccounts(req.authUser!.uid, target?.email);
      }

      const disconnectRes = fallbackStore.disconnectGoogleAccount(userId, accountId);
      for (const tok of disconnectRes.revokedTokens) {
        await revokeGoogleTokenBestEffort(tok);
      }
      if (isUsingFallbackStore()) {
        for (const movieId of disconnectRes.affectedMovieIds) {
          cancelStreamsForMovie(movieId);
        }
      } else {
        try {
          await db
            .update(googleAccounts)
            .set({
              driveConnected: false,
              status: 'disconnected',
              encryptedAccessToken: null,
              updatedAt: new Date(),
            })
            .where(and(eq(googleAccounts.id, accountId), eq(googleAccounts.userId, userId)));

          const ownedMovies = await db
            .select({ id: movies.id })
            .from(movies)
            .where(and(eq(movies.publisherUserId, userId), eq(movies.sourceType, 'drive')));
          for (const m of ownedMovies) {
            cancelStreamsForMovie(m.id);
          }
        } catch (err) {
          if (isDbConnectionError(err)) {
            markDbFallbackActive();
            for (const movieId of disconnectRes.affectedMovieIds) cancelStreamsForMovie(movieId);
          } else {
            throw err;
          }
        }
      }

      const profile = await buildUserProfile(userId, req.authUser!.provider);
      res.json({ user: profile, accounts: profile?.driveAccounts ?? [] });
    } catch (error) {
      console.error('Disconnect specific Drive account failed:', error);
      res.status(500).json({ error: 'Failed to disconnect Google Drive account.' });
    }
  });

  app.post('/api/drive/disconnect', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const userId = req.authUser!.id;
      if (isSupabaseUsersConfigured()) {
        await sbDisconnectGoogleAccounts(req.authUser!.uid);
      }
      const disconnectRes = fallbackStore.disconnectGoogleAccount(userId);
      for (const tok of disconnectRes.revokedTokens) {
        await revokeGoogleTokenBestEffort(tok);
      }
      if (isUsingFallbackStore()) {
        for (const movieId of disconnectRes.affectedMovieIds) {
          cancelStreamsForMovie(movieId);
          wsHub.notifyDriveDisconnected(movieId);
        }
      } else {
        try {
          await db
            .update(googleAccounts)
            .set({
              driveConnected: false,
              status: 'disconnected',
              encryptedAccessToken: null,
              updatedAt: new Date(),
            })
            .where(eq(googleAccounts.userId, userId));
          const ownedMovies = await db
            .select({ id: movies.id })
            .from(movies)
            .where(and(eq(movies.publisherUserId, userId), eq(movies.sourceType, 'drive')));
          for (const m of ownedMovies) {
            cancelStreamsForMovie(m.id);
            wsHub.notifyDriveDisconnected(m.id);
          }
        } catch (err) {
          if (isDbConnectionError(err)) {
            markDbFallbackActive();
            for (const movieId of disconnectRes.affectedMovieIds) {
              cancelStreamsForMovie(movieId);
              wsHub.notifyDriveDisconnected(movieId);
            }
          } else {
            throw err;
          }
        }
      }
      const profile = await buildUserProfile(userId, req.authUser!.provider);
      res.json({ user: profile });
    } catch (error) {
      console.error('Drive disconnect failed:', error);
      res.status(500).json({ error: 'Failed to disconnect Google Drive.' });
    }
  });

  app.get('/api/drive/files', requireVerifiedAuth, async (req: AuthedRequest, res) => {
    try {
      const userId = req.authUser!.id;
      const query = typeof req.query.q === 'string' ? req.query.q : '';
      const pageToken = typeof req.query.pageToken === 'string' ? req.query.pageToken : '';
      const accountIdParam =
        typeof req.query.accountId === 'string' ? Number.parseInt(req.query.accountId, 10) : NaN;
      const headerDriveToken =
        typeof req.headers['x-drive-access-token'] === 'string'
          ? req.headers['x-drive-access-token'].trim()
          : '';

      let driveAccessToken = headerDriveToken;
      let resolvedAccountId: number | null = Number.isFinite(accountIdParam) ? accountIdParam : null;

      if (!driveAccessToken) {
        const resolved = await resolveValidDriveAccessToken(userId, resolvedAccountId);
        if (resolved) {
          driveAccessToken = resolved.accessToken;
          resolvedAccountId = resolved.accountId;
        }
      } else {
        const existingPersisted = await resolveValidDriveAccessToken(userId, resolvedAccountId);
        if (!existingPersisted || existingPersisted.accessToken !== driveAccessToken) {
          const email = req.authUser!.email || `${req.authUser!.uid}@drive.frameclub.app`;
          const encrypted = encryptSecret(driveAccessToken);
          fallbackStore.upsertGoogleAccount(userId, email, req.authUser!.uid, encrypted);
          if (isSupabaseUsersConfigured()) {
            await sbUpsertGoogleAccount({
              uid: req.authUser!.uid,
              username: req.authUser!.username,
              displayName: req.authUser!.displayName,
              email: req.authUser!.email,
              avatarUrl: req.authUser!.avatarUrl,
              driveEmail: email,
              googleSub: req.authUser!.uid,
              encryptedAccessToken: encrypted,
            });
          }
        }
      }

      if (!driveAccessToken) {
        const existingProfile = await buildUserProfile(userId, req.authUser!.provider);
        const isExpired = existingProfile?.driveStatus === 'expired';
        res.status(401).json({
          code: isExpired ? 'DRIVE_AUTH_EXPIRED' : 'DRIVE_NOT_CONNECTED',
          error: isExpired
            ? 'Your Google Drive authorization has expired.'
            : 'Connect your Google Drive account to browse eligible video files.',
        });
        return;
      }

      let listed: { files: Awaited<ReturnType<typeof listGoogleDriveVideos>>['files']; nextPageToken: string | null };
      try {
        listed = await listGoogleDriveVideos(driveAccessToken, query, pageToken);
      } catch (err) {
        if (err instanceof Error && err.message === 'DRIVE_AUTH_EXPIRED' && !headerDriveToken) {
          // Force server-side refresh once and retry request automatically
          const retried = await resolveValidDriveAccessToken(userId, resolvedAccountId, true);
          if (!retried) {
            fallbackStore.markGoogleAccountExpired(userId, resolvedAccountId ?? undefined);
            if (isSupabaseUsersConfigured()) {
              await sbMarkGoogleAccountExpired(req.authUser!.uid);
            }
            res.status(401).json({
              code: 'DRIVE_AUTH_EXPIRED',
              error: 'Your Google Drive authorization has expired.',
            });
            return;
          }
          listed = await listGoogleDriveVideos(retried.accessToken, query, pageToken);
        } else {
          throw err;
        }
      }
      const rawFiles = listed.files;

      if (isUsingFallbackStore()) {
        const existingMovies = Array.from(fallbackStore.movies.values()).filter(
          (m) => m.publisherUserId === userId && !m.revokedAt
        );
        const results = rawFiles.map((f) => {
          const durationSec = f.videoMediaMetadata?.durationMillis
            ? Math.max(1, Math.round(Number(f.videoMediaMetadata.durationMillis) / 1000))
            : 0;
          const canDownload = f.capabilities?.canDownload !== false;
          const saved = fallbackStore.upsertDriveFile({
            ownerUserId: userId,
            googleAccountId: resolvedAccountId,
            driveFileId: f.id,
            name: f.name,
            mimeType: f.mimeType,
            sizeBytes: f.size ?? '0',
            durationSec,
            thumbnailUrl: f.thumbnailLink ?? null,
            driveCreatedTime: f.createdTime ?? null,
            canDownload,
            sharingAuthorized: false,
          });
          const published = existingMovies.find((m) => m.driveFileRecordId === saved.id);
          return {
            driveFileId: f.id,
            name: f.name,
            mimeType: f.mimeType,
            sizeBytes: Number(f.size ?? 0),
            durationSec,
            thumbnailUrl: f.thumbnailLink ?? null,
            createdTime: f.createdTime ?? null,
            canDownload,
            publishedMovieId: published?.id ?? null,
          };
        });
        res.json({ files: results, nextPageToken: listed.nextPageToken });
        return;
      }

      // Sync file metadata cache into PostgreSQL drive_files table
      const existingMovies = await db
        .select({ id: movies.id, driveFileRecordId: movies.driveFileRecordId, revokedAt: movies.revokedAt })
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
            googleAccountId: resolvedAccountId,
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
              googleAccountId: resolvedAccountId ?? undefined,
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

        const published = existingMovies.find((m) => m.driveFileRecordId === saved.id && !m.revokedAt);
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

      res.json({ files: results, nextPageToken: listed.nextPageToken });
    } catch (error) {
      if (error instanceof Error && error.message === 'DRIVE_AUTH_EXPIRED') {
        fallbackStore.markGoogleAccountExpired(req.authUser!.id);
        if (isSupabaseUsersConfigured()) {
          await sbMarkGoogleAccountExpired(req.authUser!.uid);
        }
        res.status(401).json({
          code: 'DRIVE_AUTH_EXPIRED',
          error: 'Your Google Drive authorization has expired.',
        });
        return;
      }
      console.error('Drive files listing failed:', error);
      res.status(502).json({ error: 'Unable to fetch videos from Google Drive.' });
    }
  });

  app.post('/api/drive/publish', requireVerifiedAuth, async (req: AuthedRequest, res) => {
    const correlationId = crypto.randomUUID();
    const user = req.authUser!;
    const requestedDriveFileId =
      typeof req.body?.driveFileId === 'string' ? req.body.driveFileId.trim() : '';

    logPublishLifecycle('movie_publish_requested', {
      correlationId,
      userId: user.uid,
      driveFileId: requestedDriveFileId || null,
    });

    try {
      const driveFileId = requestedDriveFileId;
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
      const rawAudioTracks = Array.isArray(req.body?.audioTracks)
        ? req.body.audioTracks
            .filter((t: unknown): t is string => typeof t === 'string' && t.trim().length > 0)
            .map((t: string) => t.trim().slice(0, 32))
            .slice(0, 12)
        : [];
      const accountIdParam =
        typeof req.body?.accountId === 'number' && Number.isFinite(req.body.accountId)
          ? req.body.accountId
          : null;

      if (!driveFileId || !title || title.length < 2 || title.length > 120) {
        logPublishLifecycle('movie_publish_failed', {
          correlationId,
          userId: user.uid,
          driveFileId: driveFileId || null,
          errorCode: 'INVALID_PAYLOAD',
        });
        res.status(400).json({ error: 'Valid Google Drive file and title (2–120 chars) required.' });
        return;
      }
      if (!description || description.length < 10) {
        logPublishLifecycle('movie_publish_failed', {
          correlationId,
          userId: user.uid,
          driveFileId,
          errorCode: 'INVALID_DESCRIPTION',
        });
        res.status(400).json({ error: 'Please provide a brief movie description (at least 10 characters).' });
        return;
      }
      if (!sharingConsentConfirmed) {
        logPublishLifecycle('movie_publish_failed', {
          correlationId,
          userId: user.uid,
          driveFileId,
          errorCode: 'CONSENT_REQUIRED',
        });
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
      let resolvedAccountId = accountIdParam;

      if (!driveAccessToken) {
        const resolved = await resolveValidDriveAccessToken(user.id, resolvedAccountId);
        if (resolved) {
          driveAccessToken = resolved.accessToken;
          resolvedAccountId = resolved.accountId;
        }
      } else {
        const existingPersisted = await resolveValidDriveAccessToken(user.id, resolvedAccountId);
        if (!existingPersisted || existingPersisted.accessToken !== driveAccessToken) {
          const email = user.email || `${user.uid}@drive.frameclub.app`;
          const encrypted = encryptSecret(driveAccessToken);
          fallbackStore.upsertGoogleAccount(user.id, email, user.uid, encrypted);
          if (isSupabaseUsersConfigured()) {
            await sbUpsertGoogleAccount({
              uid: user.uid,
              username: user.username,
              displayName: user.displayName,
              email: user.email,
              avatarUrl: user.avatarUrl,
              driveEmail: email,
              googleSub: user.uid,
              encryptedAccessToken: encrypted,
            });
          }
        }
      }
      if (!driveAccessToken) {
        const existingProfile = await buildUserProfile(user.id, user.provider);
        const isExpired = existingProfile?.driveStatus === 'expired';
        logPublishLifecycle('movie_publish_failed', {
          correlationId,
          userId: user.uid,
          driveFileId,
          errorCode: isExpired ? 'DRIVE_AUTH_EXPIRED' : 'DRIVE_NOT_CONNECTED',
        });
        res.status(401).json({
          code: isExpired ? 'DRIVE_AUTH_EXPIRED' : 'DRIVE_NOT_CONNECTED',
          error: isExpired
            ? 'Your Google Drive authorization has expired.'
            : 'Connect Google Drive before publishing a movie.',
        });
        return;
      }

      // Verify ownership, existence, and download capability via Google Drive API (retry once after refresh on 401)
      let meta: Awaited<ReturnType<typeof fetchGoogleDriveFileMeta>>;
      try {
        meta = await fetchGoogleDriveFileMeta(driveAccessToken, driveFileId);
      } catch (err) {
        if (err instanceof Error && err.message === 'DRIVE_AUTH_EXPIRED' && !headerDriveToken) {
          const retried = await resolveValidDriveAccessToken(user.id, resolvedAccountId, true);
          if (!retried) {
            fallbackStore.markGoogleAccountExpired(user.id, resolvedAccountId ?? undefined);
            if (isSupabaseUsersConfigured()) {
              await sbMarkGoogleAccountExpired(user.uid);
            }
            logPublishLifecycle('movie_publish_failed', {
              correlationId,
              userId: user.uid,
              driveFileId,
              errorCode: 'DRIVE_AUTH_EXPIRED',
            });
            res.status(401).json({
              code: 'DRIVE_AUTH_EXPIRED',
              error: 'Your Google Drive authorization has expired.',
            });
            return;
          }
          driveAccessToken = retried.accessToken;
          resolvedAccountId = retried.accountId;
          meta = await fetchGoogleDriveFileMeta(driveAccessToken, driveFileId);
        } else {
          throw err;
        }
      }
      if (meta.capabilities?.canDownload === false) {
        logPublishLifecycle('movie_publish_failed', {
          correlationId,
          userId: user.uid,
          driveFileId,
          errorCode: 'DOWNLOAD_RESTRICTED',
        });
        res.status(403).json({
          error: 'Google Drive restricts downloading this file, so it cannot be streamed.',
        });
        return;
      }

      logPublishLifecycle('movie_publish_validated', {
        correlationId,
        userId: user.uid,
        driveFileId: meta.id,
      });

      const durationSec = meta.videoMediaMetadata?.durationMillis
        ? Math.max(1, Math.round(Number(meta.videoMediaMetadata.durationMillis) / 1000))
        : 1800;
      const height = meta.videoMediaMetadata?.height ?? 0;
      const qualityLabel =
        height >= 2160 ? '4K UHD' : height >= 1080 ? '1080p HD' : height >= 720 ? '720p HD' : 'HD Stream';
      const mediaFormat = meta.mimeType
        ? meta.mimeType.replace('video/', '').toUpperCase()
        : 'MP4';

      const safePoster =
        (customPosterUrl && isSafeMediaUrl(customPosterUrl) ? customPosterUrl : null) ??
        (meta.thumbnailLink && isSafeMediaUrl(meta.thumbnailLink)
          ? `/api/media/image?url=${encodeURIComponent(meta.thumbnailLink)}`
          : null) ??
        '';

      const slugBase = title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '')
        .slice(0, 48);
      const slug = `${slugBase || 'film'}-${crypto.randomBytes(3).toString('hex')}`;
      const unlistedToken = crypto.randomBytes(10).toString('base64url');
      const canonicalMovieId = computeDeterministicMovieId(user.uid, meta.id);

      const detectedTracks =
        rawAudioTracks.length > 0
          ? rawAudioTracks
          : detectAudioLanguagesFromTitle(`${title} ${meta.name}`);

      if (isUsingFallbackStore()) {
        if (isSupabaseUsersConfigured()) {
          // Authoritative commit to Supabase FIRST — never report 201 if persistence fails
          const commitRes = await sbPublishMovieIdempotent({
            correlationId,
            ownerUserId: user.id,
            movieId: canonicalMovieId,
            publicId: slug,
            slug,
            publisherUid: user.uid,
            publisherName: user.displayName,
            driveFileId: meta.id,
            googleAccountId: resolvedAccountId,
            mimeType: meta.mimeType,
            sizeBytes: meta.size ?? '0',
            title,
            description,
            genre: genre.slice(0, 32) || 'Independent',
            releaseYear: new Date().getFullYear(),
            durationSec,
            posterUrl: safePoster,
            visibility,
            unlistedToken,
            mediaFormat,
            qualityLabel,
            audioTracks: detectedTracks,
          });

          if (!commitRes.ok) {
            const isMissingTable = commitRes.code === 'PGRST205';
            res.status(isMissingTable ? 503 : commitRes.status >= 500 ? commitRes.status : 500).json({
              code: isMissingTable ? 'PGRST205' : 'PUBLISH_PERSISTENCE_FAILED',
              error: isMissingTable
                ? 'Database table public.wp_published_movies is missing (PGRST205). Run supabase/user_schema.sql in Supabase SQL Editor.'
                : 'Unable to commit published movie to database. Please retry.',
              correlationId,
            });
            return;
          }

          const canonicalMem = fallbackStore.hydratePublishedMovieRow(commitRes.row);
          const statusCode = commitRes.action === 'already_exists' ? 200 : 201;
          res.status(statusCode).json({
            movie: fallbackStore.formatMovieItem(canonicalMem, user.id),
            alreadyPublished: commitRes.action === 'already_exists',
            correlationId,
          });
          return;
        }

        const driveRecord = fallbackStore.upsertDriveFile({
          ownerUserId: user.id,
          googleAccountId: resolvedAccountId,
          driveFileId: meta.id,
          name: meta.name,
          mimeType: meta.mimeType,
          sizeBytes: meta.size ?? '0',
          durationSec,
          thumbnailUrl: meta.thumbnailLink ?? null,
          driveCreatedTime: meta.createdTime ?? null,
          canDownload: true,
          sharingAuthorized: true,
        });
        const created = fallbackStore.publishDriveMovie({
          canonicalId: canonicalMovieId,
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
          mediaFormat,
          qualityLabel,
          audioTracks: detectedTracks,
          subtitleTracks: [],
        });
        logPublishLifecycle('movie_publish_database_committed', {
          correlationId,
          userId: user.uid,
          driveFileId: meta.id,
          movieId: created.id,
          publicationStatus: 'published',
        });
        res.status(201).json({ movie: fallbackStore.formatMovieItem(created, user.id), correlationId });
        return;
      }

      const txOutcome = await db.transaction(async (tx) => {
        const [driveRecord] = await tx
          .insert(driveFiles)
          .values({
            ownerUserId: user.id,
            googleAccountId: resolvedAccountId,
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
              googleAccountId: resolvedAccountId ?? undefined,
              sharingAuthorized: true,
              canDownload: true,
              durationSec,
              thumbnailUrl: meta.thumbnailLink ?? null,
              updatedAt: new Date(),
            },
          })
          .returning();

        const [existingMovie] = await tx
          .select()
          .from(movies)
          .where(and(eq(movies.publisherUserId, user.id), eq(movies.driveFileRecordId, driveRecord.id)))
          .limit(1);

        if (existingMovie && !existingMovie.revokedAt) {
          return { movie: existingMovie, action: 'already_exists' as const };
        }
        if (existingMovie && existingMovie.revokedAt) {
          const [republished] = await tx
            .update(movies)
            .set({
              title,
              description,
              genre: genre.slice(0, 32) || 'Independent',
              posterUrl: safePoster,
              backdropUrl: safePoster,
              visibility,
              revokedAt: null,
            })
            .where(eq(movies.id, existingMovie.id))
            .returning();
          return { movie: republished, action: 'republished' as const };
        }

        const [createdMovie] = await tx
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
            unlistedToken,
            mediaFormat,
            qualityLabel,
            sharingConsentConfirmed: true,
          })
          .returning();

        return { movie: createdMovie, action: 'created' as const };
      });

      if (txOutcome.action === 'already_exists') {
        logPublishLifecycle('movie_publish_already_exists', {
          correlationId,
          userId: user.uid,
          driveFileId: meta.id,
          movieId: txOutcome.movie.id,
          publicationStatus: 'published',
        });
      } else {
        logPublishLifecycle('movie_publish_database_committed', {
          correlationId,
          userId: user.uid,
          driveFileId: meta.id,
          movieId: txOutcome.movie.id,
          publicationStatus: 'published',
        });
      }

      res
        .status(txOutcome.action === 'already_exists' ? 200 : 201)
        .json({
          movie: txOutcome.movie,
          alreadyPublished: txOutcome.action === 'already_exists',
          correlationId,
        });
    } catch (error) {
      logPublishLifecycle('movie_publish_failed', {
        correlationId,
        userId: user.uid,
        driveFileId: requestedDriveFileId || null,
        errorCode: error instanceof Error ? error.message : 'PUBLISH_ERROR',
      });
      if (error instanceof Error && error.message === 'DRIVE_AUTH_EXPIRED') {
        res.status(401).json({ error: 'Google Drive session expired. Please reconnect.' });
        return;
      }
      console.error('Publish movie failed:', error);
      res.status(500).json({ error: 'Failed to publish movie from Google Drive.', correlationId });
    }
  });

  // ---------------------------------------------------------------------------
  // 4. MOVIES, DISCOVERY, LIKES, VIEWS & SECURE STREAMING ROUTES
  // ---------------------------------------------------------------------------

  // Authoritative owner-only endpoint for My Library Published Movies (separate from Drive file listing)
  app.get('/api/movies/published', requireVerifiedAuth, async (req: AuthedRequest, res) => {
    const correlationId = crypto.randomUUID();
    try {
      res.setHeader('Cache-Control', 'private, no-store');
      await ensureSeedData();
      const moviesList = await getPublishedMoviesForUser(
        req.authUser!.id,
        req.authUser!.uid,
        wsHub,
        correlationId
      );
      res.json({
        movies: moviesList,
        totalCount: moviesList.length,
        correlationId,
      });
    } catch (error) {
      if (error instanceof CatalogFetchError) {
        res.status(error.status).json({
          code: error.code,
          error: error.message,
          correlationId,
        });
        return;
      }
      logPublishLifecycle('published_movies_fetch_failed', {
        correlationId,
        userId: req.authUser?.uid ?? null,
        errorCode: error instanceof Error ? error.message : 'PUBLISHED_FETCH_ERROR',
      });
      console.error('GET /api/movies/published failed:', error);
      res.status(503).json({
        code: 'CATALOG_FETCH_FAILED',
        error: 'Unable to fetch your published movies from database.',
        correlationId,
      });
    }
  });

  app.get('/api/movies', optionalAuth, async (req: AuthedRequest, res) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      await ensureSeedData();
      const list = await getMovieCatalogForUser(req.authUser?.id ?? null, wsHub);
      res.json({ movies: list });
    } catch (error) {
      if (error instanceof CatalogFetchError) {
        res.status(error.status).json({ code: error.code, error: error.message });
        return;
      }
      console.error('GET /api/movies failed:', error);
      res.status(500).json({ error: 'Unable to load movie catalog.' });
    }
  });

  // Detailed movie view with metadata, active rooms, and community comments
  app.get('/api/movies/:id/details', optionalAuth, async (req: AuthedRequest, res) => {
    try {
      await ensureSeedData();
      const movieId = Number.parseInt(String(req.params.id), 10);
      if (!Number.isFinite(movieId)) {
        res.status(400).json({ error: 'Invalid movie ID.' });
        return;
      }
      const userId = req.authUser?.id ?? null;
      const unlistedToken =
        typeof req.query.unlistedToken === 'string' ? req.query.unlistedToken.trim() : '';

      const serveFromFallback = async () => {
        let m = fallbackStore.movies.get(movieId);
        if (!m && isSupabaseUsersConfigured()) {
          const rows = await sbListActivePublishedMovies();
          for (const row of rows) fallbackStore.hydratePublishedMovieRow(row);
          m = fallbackStore.movies.get(movieId);
        }
        if (!m || m.revokedAt) {
          res.status(404).json({ code: 'MOVIE_UNAVAILABLE', error: 'Movie not found or no longer available.' });
          return;
        }
        const access = evaluateMovieAccess({
          visibility: m.visibility,
          publisherUserId: m.publisherUserId,
          viewerUserId: userId,
          hasValidUnlistedToken: Boolean(unlistedToken && unlistedToken === m.unlistedToken),
          isAuthorizedInRoom: false,
          isSourceAvailable: !m.revokedAt,
        });
        if (!access.allowed) {
          res.status(403).json({
            error: 'reason' in access ? access.reason : 'Access denied.',
          });
          return;
        }
        const details = fallbackStore.getMovieDetails(movieId, userId, wsHub);
        res.json(details);
      };

      if (isUsingFallbackStore()) {
        await serveFromFallback();
        return;
      }

      try {
        const [m] = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);
        if (!m || m.revokedAt) {
          res.status(404).json({ code: 'MOVIE_UNAVAILABLE', error: 'Movie not found or no longer available.' });
          return;
        }
        const access = evaluateMovieAccess({
          visibility: m.visibility as 'public' | 'unlisted' | 'private',
          publisherUserId: m.publisherUserId,
          viewerUserId: userId,
          hasValidUnlistedToken: Boolean(unlistedToken && unlistedToken === m.unlistedToken),
          isAuthorizedInRoom: false,
          isSourceAvailable: !m.revokedAt,
        });
        if (!access.allowed) {
          res.status(403).json({
            error: 'reason' in access ? access.reason : 'Access denied.',
          });
          return;
        }

        const [commentRows, allLiveRooms, likedRow, watchlistRow, viewRow] = await Promise.all([
          db
            .select()
            .from(movieComments)
            .where(eq(movieComments.movieId, movieId))
            .orderBy(desc(movieComments.createdAt))
            .limit(100),
          listPublicLiveRooms(wsHub),
          userId
            ? db
                .select()
                .from(movieLikes)
                .where(and(eq(movieLikes.movieId, movieId), eq(movieLikes.userId, userId)))
                .limit(1)
            : Promise.resolve([]),
          userId
            ? db
                .select()
                .from(watchlists)
                .where(and(eq(watchlists.movieId, movieId), eq(watchlists.userId, userId)))
                .limit(1)
            : Promise.resolve([]),
          userId
            ? db
                .select()
                .from(movieViews)
                .where(and(eq(movieViews.movieId, movieId), eq(movieViews.userId, userId)))
                .limit(1)
            : Promise.resolve([]),
        ]);

        const activeRooms = allLiveRooms.filter((r) => r.movieId === movieId);
        const visibleComments = commentRows
          .filter((c) => !c.deletedAt)
          .map((c) => ({
            id: c.id,
            movieId: c.movieId,
            userId: c.userId,
            authorName: c.authorName,
            authorAvatar: c.authorAvatar,
            content: c.content,
            editedAt: c.editedAt ? c.editedAt.toISOString() : null,
            createdAt: c.createdAt.toISOString(),
          }));

        let audioTracks: string[] = ['Original Stereo'];
        let subtitleTracks: string[] = [];
        try {
          const parsedA = JSON.parse(m.audioTracksJson || '["Original Stereo"]');
          if (Array.isArray(parsedA)) audioTracks = parsedA.map(String);
          const parsedS = JSON.parse(m.subtitleTracksJson || '[]');
          if (Array.isArray(parsedS)) subtitleTracks = parsedS.map(String);
        } catch {
          // Use defaults
        }

        res.json({
          movie: {
            id: m.id,
            slug: m.slug,
            title: m.title,
            description: m.description,
            genre: m.genre,
            releaseYear: m.releaseYear,
            durationSec: m.durationSec,
            posterUrl: m.posterUrl,
            backdropUrl: m.backdropUrl,
            sourceType: m.sourceType === 'drive' ? 'drive' : 'open_cinema',
            publisherUserId: m.publisherUserId,
            publisherName: m.publisherName,
            visibility: m.visibility as 'public' | 'unlisted' | 'private',
            viewsCount: m.viewsCount,
            likesCount: m.likesCount,
            commentsCount: visibleComments.length,
            mediaFormat: m.mediaFormat ?? 'MP4 (H.264 / AAC)',
            qualityLabel: m.qualityLabel ?? '1080p HD',
            unlistedToken: userId === m.publisherUserId ? (m.unlistedToken ?? null) : null,
            isFeatured: m.isFeatured,
            createdAt: m.createdAt.toISOString(),
            isLiked: likedRow.length > 0,
            inWatchlist: watchlistRow.length > 0,
            lastPositionSec: viewRow[0]?.lastPositionSec ?? 0,
            watchedAt: viewRow[0]?.watchedAt ? viewRow[0].watchedAt.toISOString() : null,
            activeRoomCode: activeRooms[0]?.code ?? null,
            activeRoomViewers: activeRooms[0]?.viewerCount ?? 0,
          },
          comments: visibleComments,
          activeRooms,
          audioTracks,
          subtitleTracks,
          canManage: userId !== null && userId === m.publisherUserId,
        });
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          serveFromFallback();
          return;
        }
        throw err;
      }
    } catch (error) {
      console.error('GET /api/movies/:id/details failed:', error);
      res.status(500).json({ error: 'Unable to load movie details.' });
    }
  });

  // Update movie metadata or visibility (owner only; immediate permission update)
  app.patch('/api/movies/:id', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      if (!Number.isFinite(movieId)) {
        res.status(400).json({ error: 'Invalid movie ID.' });
        return;
      }
      const userId = req.authUser!.id;
      const patch: {
        title?: string;
        description?: string;
        genre?: string;
        visibility?: 'public' | 'unlisted' | 'private';
      } = {};
      if (typeof req.body?.title === 'string' && req.body.title.trim().length >= 2) {
        patch.title = req.body.title.trim().slice(0, 120);
      }
      if (typeof req.body?.description === 'string' && req.body.description.trim().length >= 5) {
        patch.description = req.body.description.trim().slice(0, 1200);
      }
      if (typeof req.body?.genre === 'string' && req.body.genre.trim()) {
        patch.genre = req.body.genre.trim().slice(0, 32);
      }
      if (
        req.body?.visibility === 'public' ||
        req.body?.visibility === 'unlisted' ||
        req.body?.visibility === 'private'
      ) {
        patch.visibility = req.body.visibility;
      }

      if (isUsingFallbackStore()) {
        const updated = fallbackStore.updateMovie(movieId, userId, patch);
        if (!updated) {
          res.status(403).json({ error: 'Only the movie owner can update this movie.' });
          return;
        }
        if (patch.visibility === 'private') {
          cancelStreamsForMovie(movieId);
        }
        res.json({ movie: fallbackStore.formatMovieItem(updated, userId) });
        return;
      }

      try {
        const [existing] = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);
        if (!existing || existing.revokedAt || existing.publisherUserId !== userId) {
          res.status(403).json({ error: 'Only the movie owner can update this movie.' });
          return;
        }
        const updateSet: Partial<typeof movies.$inferInsert> = { ...patch };
        if (patch.visibility === 'unlisted' && !existing.unlistedToken) {
          updateSet.unlistedToken = crypto.randomBytes(10).toString('base64url');
        }
        const [updated] = await db
          .update(movies)
          .set(updateSet)
          .where(eq(movies.id, movieId))
          .returning();

        await db.insert(auditLogs).values({
          actorUserId: userId,
          action: 'movie.updated',
          resourceType: 'movie',
          resourceId: String(movieId),
          metadataJson: JSON.stringify(patch),
        });

        if (patch.visibility === 'private') {
          cancelStreamsForMovie(movieId);
        }

        res.json({ movie: updated });
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          const updated = fallbackStore.updateMovie(movieId, userId, patch);
          if (!updated) {
            res.status(403).json({ error: 'Only the movie owner can update this movie.' });
            return;
          }
          if (patch.visibility === 'private') cancelStreamsForMovie(movieId);
          res.json({ movie: fallbackStore.formatMovieItem(updated, userId) });
          return;
        }
        throw err;
      }
    } catch (error) {
      console.error('PATCH /api/movies/:id failed:', error);
      res.status(500).json({ error: 'Unable to update movie settings.' });
    }
  });

  // Unpublish movie (preserves metadata for later re-publish, immediately removes from public listings & ends active rooms)
  app.post('/api/movies/:id/unpublish', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      if (!Number.isFinite(movieId)) {
        res.status(400).json({ error: 'Invalid movie ID.' });
        return;
      }
      const result = await unpublishMovieLifecycle(
        movieId,
        req.authUser!.id,
        req.authUser!.uid,
        wsHub
      );
      if (!result.ok) {
        res.status(403).json({ error: 'Only the movie owner can unpublish this movie.' });
        return;
      }
      res.json({ ok: true, publicationStatus: 'unpublished', terminatedSessions: result.terminatedSessions, deletedPublicationId: result.deletedPublicationId });
    } catch (error) {
      console.error('POST /api/movies/:id/unpublish failed:', error);
      res.status(502).json({ error: 'Unable to unpublish movie.' });
    }
  });

  // Genuine backend source validation for Retry Stream / preflight checks
  app.post('/api/movies/:id/validate-source', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      if (!Number.isFinite(movieId)) {
        res.status(400).json({ error: 'Invalid movie ID.' });
        return;
      }
      const memMovie = fallbackStore.movies.get(movieId);
      if (!memMovie || memMovie.revokedAt || memMovie.publicationStatus === 'unpublished') {
        res.status(404).json({ ok: false, code: 'MOVIE_UNAVAILABLE', error: 'This movie publication is no longer available.' });
        return;
      }
      if (memMovie.sourceType !== 'drive') {
        res.json({ ok: true, status: 'connected' });
        return;
      }
      const dFile = memMovie.driveFileRecordId ? fallbackStore.driveFiles.get(memMovie.driveFileRecordId) : null;
      if (!dFile) {
        res.status(403).json({
          ok: false,
          code: 'DRIVE_DISCONNECTED',
          status: 'disconnected',
          error: 'Unable to stream this Google Drive file. Please verify that the publisher\'s Google Drive is still connected.',
        });
        return;
      }
      const ownerUser = fallbackStore.getUserById(dFile.ownerUserId);
      if (ownerUser?.uid && (fallbackStore.googleAccounts.get(dFile.ownerUserId)?.length ?? 0) === 0) {
        await hydrateUserFromSupabase(ownerUser.uid);
      }
      let check = await validateDriveSourceAccess(dFile.ownerUserId, dFile.googleAccountId, dFile.driveFileId);
      if (!check.ok) {
        const pubFallback = await resolvePublicDriveTokenFallback(dFile.driveFileId);
        if (pubFallback) {
          check = await validateDriveSourceAccess(pubFallback.ownerId, pubFallback.resolved.accountId, dFile.driveFileId);
        }
      }
      if (!check.ok) {
        res.status(403).json({
          ok: false,
          code: 'DRIVE_DISCONNECTED',
          status: check.status,
          error: check.error,
        });
        return;
      }
      res.json({ ok: true, status: 'connected' });
    } catch (error) {
      console.error('POST /api/movies/:id/validate-source failed:', error);
      res.status(500).json({ ok: false, error: 'Unable to validate media source.' });
    }
  });

  // Owner's preserved private movies (remains intact across unpublish and Drive disconnect)
  app.get('/api/drive/private-movies', requireVerifiedAuth, async (req: AuthedRequest, res) => {
    try {
      const list = fallbackStore.getPrivateMoviesForOwner(req.authUser!.id);
      res.json({ privateMovies: list });
    } catch (error) {
      console.error('GET /api/drive/private-movies failed:', error);
      res.status(500).json({ error: 'Unable to load private movies.' });
    }
  });

  // Republish from a preserved private movie record -> creates a brand-new publicationId & movieId
  app.post('/api/private-movies/:privateMovieId/republish', requireVerifiedAuth, async (req: AuthedRequest, res) => {
    try {
      const privateMovieId = Number.parseInt(String(req.params.privateMovieId), 10);
      const priv = fallbackStore.privateMovies.get(privateMovieId);
      if (!priv || priv.ownerUserId !== req.authUser!.id) {
        res.status(404).json({ error: 'Private movie record not found.' });
        return;
      }
      const check = await validateDriveSourceAccess(req.authUser!.id, null, priv.driveFileId);
      if (!check.ok) {
        res.status(403).json({
          code: 'DRIVE_DISCONNECTED',
          error: check.error,
        });
        return;
      }
      const visibility =
        req.body?.visibility === 'private' || req.body?.visibility === 'unlisted'
          ? req.body.visibility
          : 'public';
      const published = fallbackStore.publishDriveMovie({
        slug: `${priv.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)}-${crypto.randomBytes(3).toString('hex')}`,
        title: typeof req.body?.title === 'string' && req.body.title.trim() ? req.body.title.trim() : priv.title,
        description:
          typeof req.body?.description === 'string' && req.body.description.trim()
            ? req.body.description.trim()
            : priv.description,
        genre: priv.genre,
        releaseYear: priv.releaseYear,
        durationSec: priv.durationSec,
        posterUrl: priv.posterUrl,
        backdropUrl: priv.backdropUrl,
        sourceType: 'drive',
        driveFileRecordId: priv.driveFileRecordId,
        publisherUserId: req.authUser!.id,
        publisherName: req.authUser!.displayName,
        visibility,
        sharingConsentConfirmed: true,
        mediaFormat: priv.mediaFormat,
        qualityLabel: priv.qualityLabel,
        audioTracks: priv.audioTracks,
        subtitleTracks: priv.subtitleTracks,
      });
      if (isSupabaseUsersConfigured()) {
        await sbPublishMovieIdempotent({
          correlationId: crypto.randomUUID(),
          movieId: published.id,
          slug: published.slug,
          ownerUserId: req.authUser!.id,
          publisherUid: req.authUser!.uid,
          publisherName: req.authUser!.displayName,
          driveFileId: priv.driveFileId,
          googleAccountId: check.accountId,
          mimeType: check.meta.mimeType || 'video/mp4',
          sizeBytes: check.meta.size ?? '0',
          title: published.title,
          description: published.description,
          genre: published.genre,
          releaseYear: published.releaseYear,
          durationSec: published.durationSec,
          posterUrl: published.posterUrl,
          visibility: published.visibility,
          unlistedToken: published.unlistedToken,
          mediaFormat: published.mediaFormat,
          qualityLabel: published.qualityLabel,
          audioTracks: published.audioTracks,
        });
      }
      wsHub.broadcastLobbyRefresh();
      res.status(201).json({ movie: fallbackStore.formatMovieItem(published, req.authUser!.id) });
    } catch (error) {
      console.error('POST /api/private-movies/:privateMovieId/republish failed:', error);
      res.status(500).json({ error: 'Unable to republish movie.' });
    }
  });

  // Request-to-play from a private movie source (uses privateMovieId + ownerUserId; never exposes Drive file IDs/tokens)
  app.post('/api/private-movies/:privateMovieId/request-play', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const privateMovieId = Number.parseInt(String(req.params.privateMovieId), 10);
      const requester = fallbackStore.getUserById(req.authUser!.id);
      if (!requester) {
        res.status(401).json({ error: 'User session not found.' });
        return;
      }
      const created = fallbackStore.createPlaybackRequest(privateMovieId, requester);
      if (!created) {
        res.status(404).json({ error: 'Private movie not found or requests are disabled.' });
        return;
      }
      res.status(201).json({
        request: {
          id: created.id,
          privateMovieId: created.privateMovieId,
          movieTitle: created.movieTitle,
          ownerUserId: created.ownerUserId,
          requesterUserId: created.requesterUserId,
          requesterName: created.requesterName,
          status: created.status,
          roomCode: created.roomCode,
          createdAt: created.createdAt.toISOString(),
        },
      });
    } catch (error) {
      console.error('POST /api/private-movies/:privateMovieId/request-play failed:', error);
      res.status(500).json({ error: 'Unable to submit playback request.' });
    }
  });

  app.get('/api/playback-requests', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUser!.id;
    const list = Array.from(fallbackStore.playbackRequests.values())
      .filter((r) => r.ownerUserId === uid || r.requesterUserId === uid)
      .map((r) => ({
        id: r.id,
        privateMovieId: r.privateMovieId,
        movieTitle: r.movieTitle,
        ownerUserId: r.ownerUserId,
        requesterUserId: r.requesterUserId,
        requesterName: r.requesterName,
        status: r.status,
        roomCode: r.roomCode,
        createdAt: r.createdAt.toISOString(),
      }));
    res.json({ requests: list });
  });

  app.post('/api/playback-requests/:id/decide', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const requestId = Number.parseInt(String(req.params.id), 10);
      const decision = req.body?.decision === 'approved' ? 'approved' : 'rejected';
      const existing = fallbackStore.playbackRequests.get(requestId);
      if (!existing || existing.ownerUserId !== req.authUser!.id) {
        res.status(404).json({ error: 'Playback request not found.' });
        return;
      }
      if (decision === 'approved') {
        const priv = fallbackStore.privateMovies.get(existing.privateMovieId);
        if (!priv) {
          res.status(404).json({ error: 'Original private movie record not found.' });
          return;
        }
        const check = await validateDriveSourceAccess(req.authUser!.id, null, priv.driveFileId);
        if (!check.ok) {
          res.status(403).json({
            code: 'DRIVE_DISCONNECTED',
            error: check.error,
          });
          return;
        }
      }
      const updated = fallbackStore.decidePlaybackRequest(
        requestId,
        req.authUser!.id,
        decision,
        typeof req.body?.roomCode === 'string' ? req.body.roomCode : null
      );
      res.json({ request: updated });
    } catch (error) {
      console.error('POST /api/playback-requests/:id/decide failed:', error);
      res.status(500).json({ error: 'Unable to update playback request.' });
    }
  });

  // Permanently delete movie and all movie-specific records (preserves external Google Drive files & unrelated users)
  app.delete('/api/movies/:id', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      if (!Number.isFinite(movieId)) {
        res.status(400).json({ error: 'Invalid movie ID.' });
        return;
      }
      const userId = req.authUser!.id;
      if (isUsingFallbackStore() && !fallbackStore.movies.has(movieId) && isSupabaseUsersConfigured()) {
        const ownerRes = await sbListPublishedMoviesForOwnerResult(req.authUser!.uid);
        if (ownerRes.ok) {
          for (const row of ownerRes.rows) fallbackStore.hydratePublishedMovieRow(row);
        }
      }
      const result = await permanentlyDeleteMovieCascade(
        movieId,
        userId,
        req.authUser!.uid,
        wsHub
      );
      if (!result.ok) {
        res.status(403).json({ error: 'Only the movie owner can delete this movie.' });
        return;
      }
      res.json({ ok: true, deleted: true, driveFilePreserved: true });
    } catch (error) {
      console.error('DELETE /api/movies/:id failed:', error);
      res.status(500).json({ error: 'Unable to delete movie from library.' });
    }
  });

  // Movie community comments (create, edit own, delete own/owner)
  app.post('/api/movies/:id/comments', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
      if (!Number.isFinite(movieId) || content.length < 1 || content.length > 800) {
        res.status(400).json({ error: 'Comment must be between 1 and 800 characters.' });
        return;
      }
      const user = req.authUser!;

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
        const comment = fallbackStore.addMovieComment({ movieId, user: memUser, content });
        if (!comment) {
          res.status(404).json({ error: 'Movie not found.' });
          return;
        }
        res.status(201).json({ comment });
        return;
      }

      try {
        const [m] = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);
        if (!m || m.revokedAt) {
          res.status(404).json({ error: 'Movie not found.' });
          return;
        }
        const [inserted] = await db
          .insert(movieComments)
          .values({
            movieId,
            userId: user.id,
            authorName: user.displayName,
            authorAvatar: user.avatarUrl,
            content,
          })
          .returning();
        await db
          .update(movies)
          .set({ commentsCount: sql`${movies.commentsCount} + 1` })
          .where(eq(movies.id, movieId));

        res.status(201).json({
          comment: {
            id: inserted.id,
            movieId: inserted.movieId,
            userId: inserted.userId,
            authorName: inserted.authorName,
            authorAvatar: inserted.authorAvatar,
            content: inserted.content,
            editedAt: null,
            createdAt: inserted.createdAt.toISOString(),
          },
        });
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          const memUser =
            fallbackStore.getUserById(user.id) ??
            fallbackStore.upsertUser({
              uid: user.uid,
              username: user.username,
              displayName: user.displayName,
              email: user.email,
              avatarUrl: user.avatarUrl,
            });
          const comment = fallbackStore.addMovieComment({ movieId, user: memUser, content });
          if (!comment) {
            res.status(404).json({ error: 'Movie not found.' });
            return;
          }
          res.status(201).json({ comment });
          return;
        }
        throw err;
      }
    } catch (error) {
      console.error('POST /api/movies/:id/comments failed:', error);
      res.status(500).json({ error: 'Unable to post comment.' });
    }
  });

  app.patch('/api/movies/:id/comments/:commentId', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      const commentId = Number.parseInt(String(req.params.commentId), 10);
      const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
      if (!Number.isFinite(movieId) || !Number.isFinite(commentId) || !content || content.length > 800) {
        res.status(400).json({ error: 'Valid comment content (1–800 chars) is required.' });
        return;
      }
      const userId = req.authUser!.id;

      if (isUsingFallbackStore()) {
        const updated = fallbackStore.editMovieComment(movieId, commentId, userId, content);
        if (!updated) {
          res.status(403).json({ error: 'You can only edit your own comments.' });
          return;
        }
        res.json({ comment: updated });
        return;
      }

      try {
        const [existing] = await db
          .select()
          .from(movieComments)
          .where(and(eq(movieComments.id, commentId), eq(movieComments.movieId, movieId)))
          .limit(1);
        if (!existing || existing.deletedAt || existing.userId !== userId) {
          res.status(403).json({ error: 'You can only edit your own comments.' });
          return;
        }
        const [updated] = await db
          .update(movieComments)
          .set({ content, editedAt: new Date() })
          .where(eq(movieComments.id, commentId))
          .returning();

        res.json({
          comment: {
            id: updated.id,
            movieId: updated.movieId,
            userId: updated.userId,
            authorName: updated.authorName,
            authorAvatar: updated.authorAvatar,
            content: updated.content,
            editedAt: updated.editedAt ? updated.editedAt.toISOString() : null,
            createdAt: updated.createdAt.toISOString(),
          },
        });
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          const updated = fallbackStore.editMovieComment(movieId, commentId, userId, content);
          if (!updated) {
            res.status(403).json({ error: 'You can only edit your own comments.' });
            return;
          }
          res.json({ comment: updated });
          return;
        }
        throw err;
      }
    } catch (error) {
      console.error('PATCH comment failed:', error);
      res.status(500).json({ error: 'Unable to edit comment.' });
    }
  });

  app.delete('/api/movies/:id/comments/:commentId', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      const commentId = Number.parseInt(String(req.params.commentId), 10);
      const userId = req.authUser!.id;

      if (isUsingFallbackStore()) {
        const ok = fallbackStore.deleteMovieComment(movieId, commentId, userId);
        if (!ok) {
          res.status(403).json({ error: 'Not authorized to delete this comment.' });
          return;
        }
        res.json({ ok: true });
        return;
      }

      try {
        const [existing] = await db
          .select()
          .from(movieComments)
          .where(and(eq(movieComments.id, commentId), eq(movieComments.movieId, movieId)))
          .limit(1);
        const [m] = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);
        if (!existing || existing.deletedAt || (existing.userId !== userId && m?.publisherUserId !== userId)) {
          res.status(403).json({ error: 'Not authorized to delete this comment.' });
          return;
        }
        await db
          .update(movieComments)
          .set({ deletedAt: new Date() })
          .where(eq(movieComments.id, commentId));
        await db
          .update(movies)
          .set({ commentsCount: sql`GREATEST(${movies.commentsCount} - 1, 0)` })
          .where(eq(movies.id, movieId));
        res.json({ ok: true });
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          const ok = fallbackStore.deleteMovieComment(movieId, commentId, userId);
          if (!ok) {
            res.status(403).json({ error: 'Not authorized to delete this comment.' });
            return;
          }
          res.json({ ok: true });
          return;
        }
        throw err;
      }
    } catch (error) {
      console.error('DELETE comment failed:', error);
      res.status(500).json({ error: 'Unable to delete comment.' });
    }
  });

  // Content moderation report endpoint
  app.post('/api/movies/:id/report', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 80) : '';
      const details =
        typeof req.body?.details === 'string' ? req.body.details.trim().slice(0, 500) : null;
      const commentId =
        typeof req.body?.commentId === 'number' && Number.isFinite(req.body.commentId)
          ? req.body.commentId
          : null;

      if (!Number.isFinite(movieId) || !reason) {
        res.status(400).json({ error: 'Please select a reason for your report.' });
        return;
      }

      if (isUsingFallbackStore()) {
        fallbackStore.addMovieReport({
          movieId,
          commentId,
          reporterUserId: req.authUser!.id,
          reason,
          details,
        });
        res.status(201).json({ ok: true });
        return;
      }

      try {
        await db.insert(movieReports).values({
          movieId,
          commentId,
          reporterUserId: req.authUser!.id,
          reason,
          details,
        });
        res.status(201).json({ ok: true });
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          fallbackStore.addMovieReport({
            movieId,
            commentId,
            reporterUserId: req.authUser!.id,
            reason,
            details,
          });
          res.status(201).json({ ok: true });
          return;
        }
        throw err;
      }
    } catch (error) {
      console.error('POST report failed:', error);
      res.status(500).json({ error: 'Unable to submit report.' });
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
        const viewedMovie = fallbackStore.movies.get(movieId);
        if (viewedMovie && isSupabaseUsersConfigured()) {
          await sbUpsertWatchHistory({
            userUid: req.authUser!.uid,
            movieId: viewedMovie.id,
            movieTitle: viewedMovie.title,
            moviePosterUrl: viewedMovie.posterUrl,
            movieGenre: viewedMovie.genre,
            sessionCode: `movie-${viewedMovie.id}`,
            hostName: viewedMovie.publisherName,
            lastPlaybackPosition: positionSec,
            durationSec: viewedMovie.durationSec,
            completed: isMovieCompleted(positionSec, viewedMovie.durationSec),
            watchStatus: isMovieCompleted(positionSec, viewedMovie.durationSec)
              ? 'completed'
              : 'watching',
          });
        }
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
  const resolveOrRestoreFallbackMovie = async (movieId: number, movieToken?: unknown) => {
    let movie = fallbackStore.movies.get(movieId);
    if (!movie && isSupabaseUsersConfigured()) {
      const rows = await sbListActivePublishedMovies();
      for (const row of rows) fallbackStore.hydratePublishedMovieRow(row);
      movie = fallbackStore.movies.get(movieId);
    }
    if (!movie && typeof movieToken === 'string' && movieToken.trim()) {
      const verifiedMovie = verifyMovieToken(movieToken.trim(), movieId);
      if (verifiedMovie) {
        await hydrateUserFromSupabase(verifiedMovie.publisherUid);
        movie = fallbackStore.restoreMovieFromToken(verifiedMovie);
      }
    }
    return movie;
  };

  app.post('/api/movies/:id/stream-ticket', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      const roomCode = typeof req.body?.roomCode === 'string' ? req.body.roomCode.trim().toUpperCase() : '';
      const userId = req.authUser!.id;

      if (isUsingFallbackStore()) {
        const movie = await resolveOrRestoreFallbackMovie(movieId, req.body?.movieToken);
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
        const ttlSec = 3600;
        const ticket = createStreamTicket(
          fallbackStore.buildStreamTicketPayload(movie, userId, authorizedRoomId),
          ttlSec
        );
        res.json({
          streamUrl: `/api/movies/${movie.id}/stream?ticket=${encodeURIComponent(ticket)}`,
          expiresAt: Date.now() + ttlSec * 1000,
        });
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

      const ttlSec = 3600;
      const ticket = createStreamTicket({ movieId: movie.id, userId, roomId: authorizedRoomId }, ttlSec);
      res.json({
        streamUrl: `/api/movies/${movie.id}/stream?ticket=${encodeURIComponent(ticket)}`,
        expiresAt: Date.now() + ttlSec * 1000,
      });
    } catch (error) {
      console.error('Stream ticket issue failed:', error);
      res.status(500).json({ error: 'Failed to authorize media stream.' });
    }
  });

  // Safe same-origin image proxy for posters & Discord avatars inside Discord's iframe CSP
  app.get('/api/media/image', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    if (!rawUrl) {
      res.status(400).end();
      return;
    }
    await proxyRemoteImage(res, rawUrl);
  });

  // Upload custom movie poster/thumbnail (JPEG/PNG/WEBP, persisted in Supabase wp_thumbnails)
  app.post('/api/media/thumbnail', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType.trim().toLowerCase() : '';
      const rawBase64 = typeof req.body?.dataBase64 === 'string' ? req.body.dataBase64.trim() : '';
      if (
        mimeType !== 'image/jpeg' &&
        mimeType !== 'image/png' &&
        mimeType !== 'image/webp'
      ) {
        res.status(400).json({ error: 'Thumbnail must be a JPEG, PNG, or WebP image.' });
        return;
      }
      const cleanBase64 = rawBase64.replace(/^data:image\/[a-z0-9+.-]+;base64,/i, '');
      const buf = Buffer.from(cleanBase64, 'base64');
      if (!buf.length || buf.length > 1_200_000) {
        res.status(400).json({ error: 'Thumbnail image must be non-empty and under 1.2 MB.' });
        return;
      }
      // Verify magic bytes for JPEG, PNG, or WEBP
      const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
      const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
      const isWebp = buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
      if (!isJpeg && !isPng && !isWebp) {
        res.status(400).json({ error: 'Invalid image file signature.' });
        return;
      }
      const id = crypto.randomBytes(10).toString('hex');
      fallbackStore.thumbnails.set(id, {
        mimeType,
        buffer: buf,
        ownerUid: req.authUser!.uid,
      });
      await sbSaveThumbnail({
        id,
        ownerUid: req.authUser!.uid,
        mimeType,
        dataBase64: buf.toString('base64'),
      });
      res.status(201).json({ thumbnailUrl: `/api/media/thumbnail/${id}` });
    } catch (error) {
      console.error('POST /api/media/thumbnail failed:', error);
      res.status(500).json({ error: 'Failed to save uploaded thumbnail.' });
    }
  });

  app.get('/api/media/thumbnail/:id', async (req, res) => {
    try {
      const id = String(req.params.id).trim();
      if (!/^[a-f0-9]{12,40}$/i.test(id)) {
        res.status(400).end();
        return;
      }
      let item = fallbackStore.thumbnails.get(id);
      if (!item) {
        const sbRow = await sbGetThumbnail(id);
        if (sbRow) {
          const buf = Buffer.from(sbRow.data_base64, 'base64');
          item = { mimeType: sbRow.mime_type, buffer: buf, ownerUid: sbRow.owner_uid };
          fallbackStore.thumbnails.set(id, item);
        }
      }
      if (!item) {
        res.status(404).end();
        return;
      }
      res.setHeader('Content-Type', item.mimeType);
      res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.send(item.buffer);
    } catch {
      res.status(500).end();
    }
  });

  // Publish a direct HTTPS video URL (MP4 / WebM / MOV) to the user's library for Watch Party hosting
  app.post('/api/movies/url', requireAuth, async (req: AuthedRequest, res) => {
    try {
      await ensureSeedData();
      const user = req.authUser!;
      const videoUrl = typeof req.body?.videoUrl === 'string' ? req.body.videoUrl.trim() : '';
      const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
      const description =
        typeof req.body?.description === 'string' ? req.body.description.trim() : '';
      const genre = typeof req.body?.genre === 'string' ? req.body.genre.trim() : 'Independent';
      const posterUrl = typeof req.body?.posterUrl === 'string' ? req.body.posterUrl.trim() : '';
      const visibility =
        req.body?.visibility === 'private' || req.body?.visibility === 'unlisted'
          ? req.body.visibility
          : 'public';

      if (!videoUrl || !videoUrl.startsWith('https://') || !isSafeMediaUrl(videoUrl)) {
        res.status(400).json({ error: 'Enter a valid public HTTPS video URL (MP4, WebM, or MOV).' });
        return;
      }
      if (title.length < 2 || title.length > 100) {
        res.status(400).json({ error: 'Title must be between 2 and 100 characters.' });
        return;
      }
      if (!req.body?.sharingConsentConfirmed) {
        res.status(400).json({ error: 'Confirm you have permission to share this video.' });
        return;
      }

      const safePoster =
        posterUrl && posterUrl.startsWith('https://') && isSafeMediaUrl(posterUrl)
          ? `/api/media/image?url=${encodeURIComponent(posterUrl)}`
          : '';
      const slugBase = title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '')
        .slice(0, 48);
      const slug = `${slugBase || 'video'}-${crypto.randomBytes(3).toString('hex')}`;
      const mimeType = videoUrl.toLowerCase().includes('.webm')
        ? 'video/webm'
        : videoUrl.toLowerCase().includes('.mov')
          ? 'video/quicktime'
          : 'video/mp4';

      const memUser = fallbackStore.upsertUser({
        uid: user.uid,
        username: user.username,
        displayName: user.displayName,
        email: user.email,
        avatarUrl: user.avatarUrl,
      });

      const created = fallbackStore.publishDriveMovie({
        slug,
        title,
        description: description || `Direct video stream shared by ${user.displayName}.`,
        genre: genre || 'Independent',
        releaseYear: new Date().getFullYear(),
        durationSec: 600,
        posterUrl: safePoster,
        backdropUrl: safePoster,
        sourceType: 'open_cinema',
        driveFileRecordId: null,
        publisherUserId: memUser.id,
        publisherName: user.displayName,
        visibility,
        sharingConsentConfirmed: true,
        mediaFormat: mimeType.replace('video/', '').toUpperCase(),
        qualityLabel: 'HD Stream',
        audioTracks: ['Original Stereo'],
        subtitleTracks: [],
      });
      fallbackStore.customStreamUrls.set(created.id, { url: videoUrl, mimeType });

      res.status(201).json({ movie: fallbackStore.formatMovieItem(created, user.id) });
    } catch (error) {
      console.error('POST /api/movies/url failed:', error);
      res.status(500).json({ error: 'Unable to publish video URL.' });
    }
  });

  const resolvePublicDriveTokenFallback = async (
    driveFileId: string
  ): Promise<{
    ownerId: number;
    resolved: NonNullable<Awaited<ReturnType<typeof resolveValidDriveAccessToken>>>;
  } | null> => {
    if (!isSupabaseUsersConfigured()) return null;
    const rows = await sbListActivePublishedMovies();
    const match = rows.find(
      (r) =>
        r.drive_file_id === driveFileId &&
        r.visibility === 'public' &&
        !r.revoked_at &&
        r.publisher_uid
    );
    if (!match) return null;
    if (!fallbackStore.usersByUid.get(match.publisher_uid)) {
      await hydrateUserFromSupabase(match.publisher_uid);
    }
    const pubUser = fallbackStore.usersByUid.get(match.publisher_uid);
    if (!pubUser) return null;
    const tok = await resolveValidDriveAccessToken(pubUser.id, match.google_account_id ?? null);
    if (!tok) return null;
    return { ownerId: pubUser.id, resolved: tok };
  };

  // Inspect real audio/video streams (container, codecs, and selectable language tracks) with caching
  app.get('/api/movies/:id/media-info', optionalAuth, async (req: AuthedRequest, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      const ticket = typeof req.query.ticket === 'string' ? req.query.ticket : '';
      const ticketCheck = ticket ? verifyStreamTicketDetailed(ticket, movieId) : null;
      const verified = ticketCheck && ticketCheck.ok ? ticketCheck.payload : null;
      if (!Number.isFinite(movieId) || (!verified && !req.authUser)) {
        if (ticketCheck && !ticketCheck.ok && ticketCheck.reason === 'expired') {
          res.status(401).json({
            code: 'STREAM_TICKET_EXPIRED',
            error: 'Streaming ticket expired. Renewing playback session...',
          });
          return;
        }
        res.status(401).json({ error: 'Authentication or stream ticket required.' });
        return;
      }

      if (!resolveFfmpegBinary()) {
        const backendOrigin = (
          process.env.BACKEND_PUBLIC_URL || 'https://frameclub-backend.onrender.com'
        ).replace(/\/+$/, '');
        if (backendOrigin && req.headers['x-fc-transcode-hop'] !== '1') {
          try {
            const upstream = await fetch(
              `${backendOrigin}/api/movies/${movieId}/media-info${ticket ? `?ticket=${encodeURIComponent(ticket)}` : ''}`,
              {
                headers: {
                  'x-fc-transcode-hop': '1',
                  ...(req.headers.authorization ? { Authorization: req.headers.authorization } : {}),
                },
              }
            );
            if (upstream.ok) {
              const json = await upstream.json();
              res.json(json);
              return;
            }
          } catch {
            // Fall through to metadata fallback below
          }
        }
      }

      let probeSource: TranscodeSource | null = null;
      let cacheKey = `movie:${movieId}`;

      const memMovie = fallbackStore.movies.get(movieId);
      if (memMovie?.sourceType === 'drive' && memMovie.driveFileRecordId) {
        const dFile = fallbackStore.driveFiles.get(memMovie.driveFileRecordId);
        if (dFile) {
          const ownerUid = verified?.ownerUid ?? fallbackStore.getUserById(dFile.ownerUserId)?.uid;
          if (ownerUid && (fallbackStore.googleAccounts.get(dFile.ownerUserId)?.length ?? 0) === 0) {
            await hydrateUserFromSupabase(ownerUid);
          }
          let resolvedOwnerId = dFile.ownerUserId;
          let resolved = await resolveValidDriveAccessToken(dFile.ownerUserId, dFile.googleAccountId);
          if (!resolved) {
            const pubFallback = await resolvePublicDriveTokenFallback(dFile.driveFileId);
            if (pubFallback) {
              resolved = pubFallback.resolved;
              resolvedOwnerId = pubFallback.ownerId;
            }
          }
          if (resolved) {
            const acctId = resolved.accountId;
            probeSource = {
              type: 'drive',
              driveFileId: dFile.driveFileId,
              accessToken: resolved.accessToken,
              refreshAccessToken: async () => {
                const refreshed = await resolveValidDriveAccessToken(resolvedOwnerId, acctId, true);
                return refreshed?.accessToken ?? null;
              },
            };
            cacheKey = `drive:${dFile.driveFileId}`;
          }
        }
      } else if (!memMovie && verified?.driveFileId && verified?.ownerUid) {
        if (!fallbackStore.usersByUid.get(verified.ownerUid)) {
          await hydrateUserFromSupabase(verified.ownerUid);
        }
        const owner = fallbackStore.usersByUid.get(verified.ownerUid);
        let resolvedOwnerId = owner?.id ?? 0;
        let resolved = owner ? await resolveValidDriveAccessToken(owner.id, null) : null;
        if (!resolved) {
          const pubFallback = await resolvePublicDriveTokenFallback(verified.driveFileId);
          if (pubFallback) {
            resolved = pubFallback.resolved;
            resolvedOwnerId = pubFallback.ownerId;
          }
        }
        if (resolved) {
          const acctId = resolved.accountId;
          probeSource = {
            type: 'drive',
            driveFileId: verified.driveFileId,
            accessToken: resolved.accessToken,
            refreshAccessToken: async () => {
              const refreshed = await resolveValidDriveAccessToken(resolvedOwnerId, acctId, true);
              return refreshed?.accessToken ?? null;
            },
          };
          cacheKey = `drive:${verified.driveFileId}`;
        }
      } else if (memMovie) {
        const remote =
          fallbackStore.customStreamUrls.get(memMovie.id) ?? OPEN_CINEMA_STREAM_MAP.get(memMovie.slug);
        if (remote) {
          probeSource = { type: 'remote', url: remote.url };
          cacheKey = `remote:${remote.url}`;
        }
      }

      if (!probeSource && !isUsingFallbackStore()) {
        const [dbMovie] = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);
        if (dbMovie?.sourceType === 'drive' && dbMovie.driveFileRecordId) {
          const [dFile] = await db
            .select()
            .from(driveFiles)
            .where(eq(driveFiles.id, dbMovie.driveFileRecordId))
            .limit(1);
          if (dFile) {
            const resolved = await resolveValidDriveAccessToken(dFile.ownerUserId, dFile.googleAccountId);
            if (resolved) {
              const acctId = resolved.accountId;
              probeSource = {
                type: 'drive',
                driveFileId: dFile.driveFileId,
                accessToken: resolved.accessToken,
                refreshAccessToken: async () => {
                  const refreshed = await resolveValidDriveAccessToken(dFile.ownerUserId, acctId, true);
                  return refreshed?.accessToken ?? null;
                },
              };
              cacheKey = `drive:${dFile.driveFileId}`;
            }
          }
        }
      }

      const summary = probeSource ? await probeMediaStreams(probeSource, cacheKey) : null;
      if (!summary) {
        res.json({
          movieId,
          container: 'unknown',
          videoCodec: null,
          videoProfile: null,
          pixelFormat: null,
          bitDepth: null,
          fps: null,
          width: null,
          height: null,
          videoBrowserSupported: true,
          containerBrowserSupported: true,
          needsVideoTranscode: false,
          needsAudioTranscode: false,
          needsContainerRemux: false,
          compatibilityReasons: [],
          audioTracks: [],
        });
        return;
      }

      res.json({
        movieId,
        container: summary.container,
        videoCodec: summary.videoCodec,
        videoProfile: summary.videoProfile,
        pixelFormat: summary.pixelFormat,
        bitDepth: summary.bitDepth,
        fps: summary.fps,
        width: summary.width,
        height: summary.height,
        videoBrowserSupported: summary.videoBrowserSupported,
        containerBrowserSupported: summary.containerBrowserSupported,
        needsVideoTranscode: summary.needsVideoTranscode,
        needsAudioTranscode:
          summary.needsAudioTranscode || summary.needsContainerRemux || summary.needsVideoTranscode,
        needsContainerRemux: summary.needsContainerRemux,
        compatibilityReasons: summary.compatibilityReasons,
        audioTracks: summary.audioTracks,
      });
    } catch (error) {
      console.error('Media info probe failed:', error);
      res.status(500).json({ error: 'Unable to inspect movie streams.' });
    }
  });

  // Secure HTTP Range video stream endpoint (Google Drive proxy OR Open Cinema / direct video stream)
  app.get('/api/movies/:id/stream', async (req, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      const ticket = typeof req.query.ticket === 'string' ? req.query.ticket : '';
      if (!Number.isFinite(movieId) || !ticket) {
        res.status(401).json({ error: 'Missing streaming authorization ticket.' });
        return;
      }

      const ticketCheck = verifyStreamTicketDetailed(ticket, movieId);
      if (!ticketCheck.ok) {
        if (ticketCheck.reason === 'expired') {
          res.status(401).json({
            code: 'STREAM_TICKET_EXPIRED',
            error: 'Streaming ticket expired. Renewing playback session...',
          });
          return;
        }
        res.status(403).json({
          code: 'INVALID_STREAM_TICKET',
          error: 'Invalid or expired streaming ticket.',
        });
        return;
      }
      const verified = ticketCheck.payload;

      const audioTrackIdx = Math.max(0, Number.parseInt(String(req.query.audioTrack ?? '0'), 10) || 0);
      const wantVideoCompat = req.query.videoCompat === 'h264';
      const wantAudioCompat =
        req.query.audioCompat === 'aac' || audioTrackIdx > 0 || wantVideoCompat;
      const compatStartSec = Math.max(0, Number.parseFloat(String(req.query.start ?? '0')) || 0);

      const proxyToTranscodeBackendIfNeeded = async (): Promise<boolean> => {
        if (!wantAudioCompat || resolveFfmpegBinary()) return false;
        const backendOrigin = (
          process.env.BACKEND_PUBLIC_URL || 'https://frameclub-backend.onrender.com'
        ).replace(/\/+$/, '');
        if (!backendOrigin || req.headers['x-fc-transcode-hop'] === '1') return false;
        try {
          const targetUrl = `${backendOrigin}/api/movies/${movieId}/stream?ticket=${encodeURIComponent(ticket)}&audioCompat=aac&audioTrack=${audioTrackIdx}&start=${compatStartSec}${wantVideoCompat ? '&videoCompat=h264' : ''}`;
          const upstream = await fetch(targetUrl, {
            headers: { 'x-fc-transcode-hop': '1' },
          });
          if (!upstream.ok || !upstream.body) return false;
          res.status(upstream.status);
          res.setHeader('Content-Type', upstream.headers.get('content-type') || 'video/mp4');
          res.setHeader('Cache-Control', 'private, no-store');
          res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
          const { Readable } = await import('node:stream');
          Readable.fromWeb(
            upstream.body as unknown as import('node:stream/web').ReadableStream
          ).pipe(res);
          return true;
        } catch {
          return false;
        }
      };

      const streamOpenOrFallback = async (id: number, slug: string) => {
        const remote =
          fallbackStore.customStreamUrls.get(id) ?? OPEN_CINEMA_STREAM_MAP.get(slug);
        if (wantAudioCompat) {
          if (await proxyToTranscodeBackendIfNeeded()) return;
          if (
            remote &&
            streamTranscodedAacStream(
              req,
              res,
              { type: 'remote', url: remote.url },
              compatStartSec,
              { movieId: id, roomId: verified.roomId, audioTrackIndex: audioTrackIdx }
            )
          ) {
            return;
          }
          const localPath = path.resolve(process.cwd(), 'public', 'media', 'cinema_reel.mp4');
          if (
            streamTranscodedAacStream(
              req,
              res,
              { type: 'local', filePath: localPath },
              compatStartSec,
              { movieId: id, roomId: verified.roomId, audioTrackIndex: audioTrackIdx }
            )
          ) {
            return;
          }
        }
        if (remote) {
          const ok = await proxyRemoteVideoStream(req, res, remote.url, remote.mimeType, {
            movieId: id,
            roomId: verified.roomId,
          });
          if (ok) return;
        }
        const localPath = path.resolve(process.cwd(), 'public', 'media', 'cinema_reel.mp4');
        streamLocalMediaFile(req, res, localPath, { movieId: id, roomId: verified.roomId });
      };

      const streamDriveTarget = async (
        ownerUserId: number,
        ownerUid: string | undefined,
        googleAccountId: number | null | undefined,
        driveFileId: string,
        mimeType: string
      ) => {
        if (wantAudioCompat && (await proxyToTranscodeBackendIfNeeded())) {
          return;
        }
        if (!fallbackStore.getUserById(ownerUserId) && ownerUid) {
          await hydrateUserFromSupabase(ownerUid);
        }
        const resolvedUser =
          fallbackStore.getUserById(ownerUserId) ??
          (ownerUid ? fallbackStore.usersByUid.get(ownerUid) : undefined);
        const memMovie = fallbackStore.movies.get(movieId);
        if (memMovie && fallbackStore.getMovieMediaSourceStatus(memMovie) === 'disconnected') {
          res.status(403).json({
            code: 'DRIVE_DISCONNECTED',
            error: 'Unable to reach the connected media source. Please reconnect your drive and try again.',
          });
          return;
        }
        let effectiveUserId = resolvedUser?.id ?? ownerUserId;
        let resolved = await resolveValidDriveAccessToken(effectiveUserId, googleAccountId);
        if (!resolved) {
          const pubFallback = await resolvePublicDriveTokenFallback(driveFileId);
          if (pubFallback) {
            effectiveUserId = pubFallback.ownerId;
            resolved = pubFallback.resolved;
          }
        }
        if (!resolved) {
          res.status(403).json({
            code: 'DRIVE_DISCONNECTED',
            error: 'Unable to reach the connected media source. Please reconnect your drive and try again.',
          });
          return;
        }
        if (wantAudioCompat) {
          const driveTranscodeSource: TranscodeSource = {
            type: 'drive',
            driveFileId,
            accessToken: resolved.accessToken,
            refreshAccessToken: async () => {
              const refreshed = await resolveValidDriveAccessToken(
                effectiveUserId,
                resolved.accountId,
                true
              );
              return refreshed?.accessToken ?? null;
            },
          };
          const cachedProbe =
            getCachedMediaProbe(`drive:${driveFileId}`) ??
            (await probeMediaStreams(driveTranscodeSource, `drive:${driveFileId}`));
          const chosenTrack = cachedProbe?.audioTracks[audioTrackIdx];
          const copyAudioIfCompatible = Boolean(
            chosenTrack && chosenTrack.codec === 'aac' && chosenTrack.channels <= 2
          );
          const transcodeVideo = wantVideoCompat || Boolean(cachedProbe?.needsVideoTranscode);
          if (
            streamTranscodedAacStream(
              req,
              res,
              driveTranscodeSource,
              compatStartSec,
              {
                movieId,
                roomId: verified.roomId,
                audioTrackIndex: audioTrackIdx,
                copyAudioIfCompatible,
                transcodeVideo,
              }
            )
          ) {
            return;
          }
        }
        await proxyGoogleDriveStream(req, res, resolved.accessToken, driveFileId, mimeType, {
          movieId,
          roomId: verified.roomId,
          refreshAccessToken: async () => {
            const refreshed = await resolveValidDriveAccessToken(
              effectiveUserId,
              resolved.accountId,
              true
            );
            return refreshed?.accessToken ?? null;
          },
        });
      };

      const serveFallbackStream = async () => {
        const movie = fallbackStore.movies.get(movieId);
        if (movie?.revokedAt) {
          res.status(404).json({ error: 'Movie not found or access revoked.' });
          return;
        }
        if (movie && movie.sourceType === 'drive' && movie.driveFileRecordId) {
          const dFile = fallbackStore.driveFiles.get(movie.driveFileRecordId);
          if (!dFile || !dFile.sharingAuthorized || !dFile.canDownload) {
            res.status(403).json({ error: 'This Google Drive file is not authorized for streaming.' });
            return;
          }
          await streamDriveTarget(
            dFile.ownerUserId,
            verified.ownerUid,
            dFile.googleAccountId,
            dFile.driveFileId,
            dFile.mimeType
          );
          return;
        }
        if (!movie && verified.driveFileId && verified.ownerUid) {
          await streamDriveTarget(
            0,
            verified.ownerUid,
            null,
            verified.driveFileId,
            verified.mimeType || 'video/mp4'
          );
          return;
        }
        if (!movie) {
          res.status(404).json({ error: 'Movie not found or access revoked.' });
          return;
        }
        await streamOpenOrFallback(movie.id, movie.slug);
      };

      if (isUsingFallbackStore()) {
        await serveFallbackStream();
        return;
      }

      try {
        const [movie] = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);
        if (!movie || movie.revokedAt) {
          res.status(404).json({ error: 'Movie not found or access revoked.' });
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

          const resolved = await resolveValidDriveAccessToken(
            dFile.ownerUserId,
            dFile.googleAccountId
          );
          const fallbackToken = resolved?.accessToken ??
            (await (async () => {
              const [ownerGoogle] = await db
                .select()
                .from(googleAccounts)
                .where(
                  dFile.googleAccountId
                    ? eq(googleAccounts.id, dFile.googleAccountId)
                    : eq(googleAccounts.userId, dFile.ownerUserId)
                )
                .limit(1);
              return ownerGoogle?.encryptedAccessToken
                ? decryptSecret(ownerGoogle.encryptedAccessToken)
                : null;
            })());

          if (!fallbackToken) {
            res.status(403).json({
              error: 'Publisher Google Drive session is offline. Reconnect Google Drive to stream.',
            });
            return;
          }

          if (
            wantAudioCompat &&
            ((await proxyToTranscodeBackendIfNeeded()) ||
              streamTranscodedAacStream(
                req,
                res,
                {
                  type: 'drive',
                  driveFileId: dFile.driveFileId,
                  accessToken: fallbackToken,
                  refreshAccessToken: async () => {
                    const refreshed = await resolveValidDriveAccessToken(
                      dFile.ownerUserId,
                      dFile.googleAccountId,
                      true
                    );
                    return refreshed?.accessToken ?? null;
                  },
                },
                compatStartSec,
                {
                  movieId: movie.id,
                  roomId: verified.roomId,
                  audioTrackIndex: audioTrackIdx,
                  transcodeVideo: wantVideoCompat,
                }
              ))
          ) {
            return;
          }

          await proxyGoogleDriveStream(req, res, fallbackToken, dFile.driveFileId, dFile.mimeType, {
            movieId: movie.id,
            roomId: verified.roomId,
            refreshAccessToken: async () => {
              const refreshed = await resolveValidDriveAccessToken(
                dFile.ownerUserId,
                dFile.googleAccountId,
                true
              );
              return refreshed?.accessToken ?? null;
            },
          });
          return;
        }

        await streamOpenOrFallback(movie.id, movie.slug);
      } catch (dbErr) {
        if (isDbConnectionError(dbErr)) {
          markDbFallbackActive();
          await serveFallbackStream();
          return;
        }
        throw dbErr;
      }
    } catch (error) {
      console.error('Stream proxy error:', error);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Streaming failed.' });
      }
    }
  });

  // Real preflight health check for compatibility/transcode streams (verifies FFmpeg, source access, and probe metadata)
  app.get('/api/movies/:id/stream-health', async (req, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      const ticket = typeof req.query.ticket === 'string' ? req.query.ticket : '';
      if (!Number.isFinite(movieId) || !ticket) {
        res.status(401).json({
          ok: false,
          code: 'MISSING_STREAM_TICKET',
          error: 'Missing streaming authorization ticket.',
        });
        return;
      }

      const ticketCheck = verifyStreamTicketDetailed(ticket, movieId);
      if (!ticketCheck.ok) {
        res.status(ticketCheck.reason === 'expired' ? 401 : 403).json({
          ok: false,
          code: ticketCheck.reason === 'expired' ? 'STREAM_TICKET_EXPIRED' : 'INVALID_STREAM_TICKET',
          error: 'Invalid or expired streaming ticket.',
        });
        return;
      }
      const verified = ticketCheck.payload;

      const ffmpegBin = resolveFfmpegBinary();
      if (!ffmpegBin) {
        const backendOrigin = (
          process.env.BACKEND_PUBLIC_URL || 'https://frameclub-backend.onrender.com'
        ).replace(/\/+$/, '');
        if (backendOrigin && req.headers['x-fc-transcode-hop'] !== '1') {
          try {
            const upstream = await fetch(
              `${backendOrigin}/api/movies/${movieId}/stream-health?ticket=${encodeURIComponent(ticket)}`,
              { headers: { 'x-fc-transcode-hop': '1' } }
            );
            const json = await upstream.json().catch(() => null);
            if (json) {
              res.status(upstream.status).json(json);
              return;
            }
          } catch {
            // fall through
          }
        }
        res.status(503).json({
          ok: false,
          ffmpegAvailable: false,
          code: 'FFMPEG_UNAVAILABLE',
          error: 'Media transcoder is unavailable on this host.',
        });
        return;
      }

      let source: TranscodeSource | null = null;
      let cacheKey = `movie:${movieId}`;
      const resolveDrive = async (
        ownerUserId: number,
        ownerUid: string | undefined,
        googleAccountId: number | null | undefined,
        driveFileId: string
      ): Promise<TranscodeSource | null> => {
        if (!fallbackStore.getUserById(ownerUserId) && ownerUid) {
          await hydrateUserFromSupabase(ownerUid);
        }
        const resolvedUser =
          fallbackStore.getUserById(ownerUserId) ??
          (ownerUid ? fallbackStore.usersByUid.get(ownerUid) : undefined);
        const memMovie = fallbackStore.movies.get(movieId);
        if (memMovie && fallbackStore.getMovieMediaSourceStatus(memMovie) === 'disconnected') {
          return null;
        }
        let effectiveUserId = resolvedUser?.id ?? ownerUserId;
        let resolved = await resolveValidDriveAccessToken(effectiveUserId, googleAccountId);
        if (!resolved) {
          const pubFallback = await resolvePublicDriveTokenFallback(driveFileId);
          if (pubFallback) {
            effectiveUserId = pubFallback.ownerId;
            resolved = pubFallback.resolved;
          }
        }
        if (!resolved) return null;
        cacheKey = `drive:${driveFileId}`;
        return {
          type: 'drive',
          driveFileId,
          accessToken: resolved.accessToken,
          refreshAccessToken: async () => {
            const refreshed = await resolveValidDriveAccessToken(
              effectiveUserId,
              resolved.accountId,
              true
            );
            return refreshed?.accessToken ?? null;
          },
        };
      };

      if (isUsingFallbackStore()) {
        const movie = fallbackStore.movies.get(movieId);
        if (movie?.revokedAt) {
          res.status(404).json({ ok: false, code: 'MOVIE_REVOKED', error: 'Movie not found.' });
          return;
        }
        if (movie && movie.sourceType === 'drive' && movie.driveFileRecordId) {
          const dFile = fallbackStore.driveFiles.get(movie.driveFileRecordId);
          if (dFile && dFile.sharingAuthorized && dFile.canDownload) {
            source = await resolveDrive(
              dFile.ownerUserId,
              verified.ownerUid,
              dFile.googleAccountId,
              dFile.driveFileId
            );
          }
        } else if (!movie && verified.driveFileId && verified.ownerUid) {
          source = await resolveDrive(0, verified.ownerUid, null, verified.driveFileId);
        } else if (movie) {
          const remote =
            fallbackStore.customStreamUrls.get(movie.id) ?? OPEN_CINEMA_STREAM_MAP.get(movie.slug);
          source = remote
            ? { type: 'remote', url: remote.url }
            : {
                type: 'local',
                filePath: path.resolve(process.cwd(), 'public', 'media', 'cinema_reel.mp4'),
              };
        }
      } else {
        const [movie] = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);
        if (!movie || movie.revokedAt) {
          res.status(404).json({ ok: false, code: 'MOVIE_REVOKED', error: 'Movie not found.' });
          return;
        }
        if (movie.sourceType === 'drive' && movie.driveFileRecordId) {
          const [dFile] = await db
            .select()
            .from(driveFiles)
            .where(eq(driveFiles.id, movie.driveFileRecordId))
            .limit(1);
          if (dFile && dFile.sharingAuthorized && dFile.canDownload) {
            source = await resolveDrive(
              dFile.ownerUserId,
              verified.ownerUid,
              dFile.googleAccountId,
              dFile.driveFileId
            );
          }
        } else {
          const remote =
            fallbackStore.customStreamUrls.get(movie.id) ?? OPEN_CINEMA_STREAM_MAP.get(movie.slug);
          source = remote
            ? { type: 'remote', url: remote.url }
            : {
                type: 'local',
                filePath: path.resolve(process.cwd(), 'public', 'media', 'cinema_reel.mp4'),
              };
        }
      }

      if (!source) {
        res.status(403).json({
          ok: false,
          ffmpegAvailable: true,
          sourceAvailable: false,
          code: 'DRIVE_DISCONNECTED',
          error: 'Unable to reach the connected media source. Please reconnect Google Drive.',
        });
        return;
      }

      const probe = getCachedMediaProbe(cacheKey) ?? (await probeMediaStreams(source, cacheKey));
      res.json({
        ok: Boolean(probe),
        ffmpegAvailable: true,
        sourceAvailable: true,
        metadataProbed: Boolean(probe),
        videoMode: probe?.needsVideoTranscode ? 'h264-8bit' : 'copy',
        needsVideoTranscode: Boolean(probe?.needsVideoTranscode),
        needsAudioTranscode: Boolean(probe?.needsAudioTranscode),
        audioTracksCount: probe?.audioTracks.length ?? 0,
        code: probe ? 'OK' : 'PROBE_FAILED',
      });
    } catch (error) {
      console.error('Stream health check error:', error);
      res.status(500).json({ ok: false, code: 'HEALTH_CHECK_ERROR', error: 'Health check failed.' });
    }
  });

  // On-demand 10s keyframe-aligned fMP4 segment endpoint (cached in 64MB LRU for instant random-access seeking)
  app.get('/api/movies/:id/segments/:index', async (req, res) => {
    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) ac.abort();
    });
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      const segIndex = Math.max(0, Number.parseInt(String(req.params.index), 10) || 0);
      const ticket = typeof req.query.ticket === 'string' ? req.query.ticket : '';
      if (!Number.isFinite(movieId) || !ticket) {
        res.status(401).json({ error: 'Missing streaming authorization ticket.' });
        return;
      }
      const ticketCheck = verifyStreamTicketDetailed(ticket, movieId);
      if (!ticketCheck.ok) {
        res.status(ticketCheck.reason === 'expired' ? 401 : 403).json({
          code: ticketCheck.reason === 'expired' ? 'STREAM_TICKET_EXPIRED' : 'INVALID_STREAM_TICKET',
          error: 'Invalid or expired streaming ticket.',
        });
        return;
      }
      const verified = ticketCheck.payload;
      const audioTrackIdx = Math.max(0, Number.parseInt(String(req.query.audioTrack ?? '0'), 10) || 0);
      const wantVideoCompat = req.query.videoCompat === 'h264';

      if (!resolveFfmpegBinary()) {
        const backendOrigin = (
          process.env.BACKEND_PUBLIC_URL || 'https://frameclub-backend.onrender.com'
        ).replace(/\/+$/, '');
        if (backendOrigin && req.headers['x-fc-transcode-hop'] !== '1') {
          try {
            const upstream = await fetch(
              `${backendOrigin}/api/movies/${movieId}/segments/${segIndex}?ticket=${encodeURIComponent(ticket)}&audioTrack=${audioTrackIdx}${wantVideoCompat ? '&videoCompat=h264' : ''}`,
              { headers: { 'x-fc-transcode-hop': '1' }, signal: ac.signal }
            );
            if (upstream.ok) {
              const ab = await upstream.arrayBuffer();
              res.status(200);
              res.setHeader('Content-Type', 'video/mp4');
              res.setHeader('Cache-Control', 'private, max-age=300');
              res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
              res.send(Buffer.from(ab));
              return;
            }
          } catch {
            // fall through
          }
        }
        res.status(503).json({ code: 'FFMPEG_UNAVAILABLE', error: 'Segment transcoder unavailable.' });
        return;
      }

      let source: TranscodeSource | null = null;
      let cachePrefix = `movie:${movieId}`;
      const resolveDrive = async (
        ownerUserId: number,
        ownerUid: string | undefined,
        googleAccountId: number | null | undefined,
        driveFileId: string
      ): Promise<TranscodeSource | null> => {
        if (!fallbackStore.getUserById(ownerUserId) && ownerUid) {
          await hydrateUserFromSupabase(ownerUid);
        }
        const resolvedUser =
          fallbackStore.getUserById(ownerUserId) ??
          (ownerUid ? fallbackStore.usersByUid.get(ownerUid) : undefined);
        let effectiveUserId = resolvedUser?.id ?? ownerUserId;
        let resolved = await resolveValidDriveAccessToken(effectiveUserId, googleAccountId);
        if (!resolved) {
          const pubFallback = await resolvePublicDriveTokenFallback(driveFileId);
          if (pubFallback) {
            effectiveUserId = pubFallback.ownerId;
            resolved = pubFallback.resolved;
          }
        }
        if (!resolved) return null;
        cachePrefix = `drive:${driveFileId}`;
        return {
          type: 'drive',
          driveFileId,
          accessToken: resolved.accessToken,
          refreshAccessToken: async () => {
            const refreshed = await resolveValidDriveAccessToken(
              effectiveUserId,
              resolved.accountId,
              true
            );
            return refreshed?.accessToken ?? null;
          },
        };
      };

      if (isUsingFallbackStore()) {
        const movie = fallbackStore.movies.get(movieId);
        if (movie && movie.sourceType === 'drive' && movie.driveFileRecordId) {
          const dFile = fallbackStore.driveFiles.get(movie.driveFileRecordId);
          if (dFile && dFile.sharingAuthorized && dFile.canDownload) {
            source = await resolveDrive(
              dFile.ownerUserId,
              verified.ownerUid,
              dFile.googleAccountId,
              dFile.driveFileId
            );
          }
        } else if (!movie && verified.driveFileId && verified.ownerUid) {
          source = await resolveDrive(0, verified.ownerUid, null, verified.driveFileId);
        } else if (movie) {
          const remote =
            fallbackStore.customStreamUrls.get(movie.id) ?? OPEN_CINEMA_STREAM_MAP.get(movie.slug);
          source = remote
            ? { type: 'remote', url: remote.url }
            : {
                type: 'local',
                filePath: path.resolve(process.cwd(), 'public', 'media', 'cinema_reel.mp4'),
              };
        }
      } else {
        const [movie] = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);
        if (movie && movie.sourceType === 'drive' && movie.driveFileRecordId) {
          const [dFile] = await db
            .select()
            .from(driveFiles)
            .where(eq(driveFiles.id, movie.driveFileRecordId))
            .limit(1);
          if (dFile && dFile.sharingAuthorized && dFile.canDownload) {
            source = await resolveDrive(
              dFile.ownerUserId,
              verified.ownerUid,
              dFile.googleAccountId,
              dFile.driveFileId
            );
          }
        } else if (movie) {
          const remote =
            fallbackStore.customStreamUrls.get(movie.id) ?? OPEN_CINEMA_STREAM_MAP.get(movie.slug);
          source = remote
            ? { type: 'remote', url: remote.url }
            : {
                type: 'local',
                filePath: path.resolve(process.cwd(), 'public', 'media', 'cinema_reel.mp4'),
              };
        }
      }

      if (!source) {
        res.status(404).json({ code: 'SOURCE_UNAVAILABLE', error: 'Segment source unavailable.' });
        return;
      }

      const cachedProbe = getCachedMediaProbe(cachePrefix) ?? (await probeMediaStreams(source, cachePrefix));
      const chosenTrack = cachedProbe?.audioTracks[audioTrackIdx];
      const copyAudioIfCompatible = Boolean(
        chosenTrack && chosenTrack.codec === 'aac' && chosenTrack.channels <= 2
      );
      const transcodeVideo = wantVideoCompat || Boolean(cachedProbe?.needsVideoTranscode);

      const result = await generateSegmentMp4(source, segIndex, {
        cachePrefix,
        audioTrackIndex: audioTrackIdx,
        copyAudioIfCompatible,
        transcodeVideo,
        signal: ac.signal,
      });

      if (ac.signal.aborted || res.writableEnded) return;
      if (!result.mp4) {
        res.status(502).json({ code: 'FFMPEG_SEGMENT_FAILED', error: 'Unable to generate segment.' });
        return;
      }
      res.status(200);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('X-FrameClub-Segment-Cache', result.cacheHit ? 'HIT' : 'MISS');
      res.setHeader('X-FrameClub-Video-Mode', transcodeVideo ? 'h264-8bit' : 'copy');
      res.send(result.mp4);
    } catch (error) {
      if (!res.headersSent) {
        res.status(500).json({ error: 'Segment generation failed.' });
      }
    }
  });

  // Low-resolution JPEG thumbnail preview at a quantized timestamp for seek-bar hover previews
  app.get('/api/movies/:id/preview-frame', async (req, res) => {
    try {
      const movieId = Number.parseInt(String(req.params.id), 10);
      const ticket = typeof req.query.ticket === 'string' ? req.query.ticket : '';
      if (!Number.isFinite(movieId) || !ticket) {
        res.status(401).json({ error: 'Missing streaming authorization ticket.' });
        return;
      }

      const ticketCheck = verifyStreamTicketDetailed(ticket, movieId);
      if (!ticketCheck.ok) {
        res.status(ticketCheck.reason === 'expired' ? 401 : 403).json({
          code: ticketCheck.reason === 'expired' ? 'STREAM_TICKET_EXPIRED' : 'INVALID_STREAM_TICKET',
          error: 'Invalid or expired streaming ticket.',
        });
        return;
      }
      const verified = ticketCheck.payload;
      const tSec = Math.max(0, Number.parseFloat(String(req.query.t ?? '0')) || 0);

      if (!resolveFfmpegBinary()) {
        const backendOrigin = (
          process.env.BACKEND_PUBLIC_URL || 'https://frameclub-backend.onrender.com'
        ).replace(/\/+$/, '');
        if (backendOrigin && req.headers['x-fc-transcode-hop'] !== '1') {
          try {
            const targetUrl = `${backendOrigin}/api/movies/${movieId}/preview-frame?ticket=${encodeURIComponent(ticket)}&t=${tSec}`;
            const upstream = await fetch(targetUrl, {
              headers: { 'x-fc-transcode-hop': '1' },
            });
            if (upstream.ok) {
              const ab = await upstream.arrayBuffer();
              res.status(200);
              res.setHeader('Content-Type', upstream.headers.get('content-type') || 'image/jpeg');
              res.setHeader('Cache-Control', 'private, max-age=300');
              res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
              res.send(Buffer.from(ab));
              return;
            }
          } catch {
            // fall through to 503
          }
        }
        res.status(503).json({ error: 'Preview frame extractor unavailable.' });
        return;
      }

      const resolvePreviewSource = async (): Promise<TranscodeSource | null> => {
        const resolveDriveSource = async (
          ownerUserId: number,
          ownerUid: string | undefined,
          googleAccountId: number | null | undefined,
          driveFileId: string
        ): Promise<TranscodeSource | null> => {
          if (!fallbackStore.getUserById(ownerUserId) && ownerUid) {
            await hydrateUserFromSupabase(ownerUid);
          }
          const resolvedUser =
            fallbackStore.getUserById(ownerUserId) ??
            (ownerUid ? fallbackStore.usersByUid.get(ownerUid) : undefined);
          const memMovie = fallbackStore.movies.get(movieId);
          if (memMovie && fallbackStore.getMovieMediaSourceStatus(memMovie) === 'disconnected') {
            return null;
          }
          let effectiveUserId = resolvedUser?.id ?? ownerUserId;
          let resolved = await resolveValidDriveAccessToken(effectiveUserId, googleAccountId);
          if (!resolved) {
            const pubFallback = await resolvePublicDriveTokenFallback(driveFileId);
            if (pubFallback) {
              effectiveUserId = pubFallback.ownerId;
              resolved = pubFallback.resolved;
            }
          }
          if (!resolved) return null;
          return {
            type: 'drive',
            driveFileId,
            accessToken: resolved.accessToken,
            refreshAccessToken: async () => {
              const refreshed = await resolveValidDriveAccessToken(
                effectiveUserId,
                resolved.accountId,
                true
              );
              return refreshed?.accessToken ?? null;
            },
          };
        };

        const resolveOpenOrLocal = (id: number, slug: string): TranscodeSource => {
          const remote =
            fallbackStore.customStreamUrls.get(id) ?? OPEN_CINEMA_STREAM_MAP.get(slug);
          if (remote) return { type: 'remote', url: remote.url };
          return {
            type: 'local',
            filePath: path.resolve(process.cwd(), 'public', 'media', 'cinema_reel.mp4'),
          };
        };

        if (isUsingFallbackStore()) {
          const movie = fallbackStore.movies.get(movieId);
          if (movie?.revokedAt) return null;
          if (movie && movie.sourceType === 'drive' && movie.driveFileRecordId) {
            const dFile = fallbackStore.driveFiles.get(movie.driveFileRecordId);
            if (!dFile || !dFile.sharingAuthorized || !dFile.canDownload) return null;
            return resolveDriveSource(
              dFile.ownerUserId,
              verified.ownerUid,
              dFile.googleAccountId,
              dFile.driveFileId
            );
          }
          if (!movie && verified.driveFileId && verified.ownerUid) {
            return resolveDriveSource(0, verified.ownerUid, null, verified.driveFileId);
          }
          if (!movie) return null;
          return resolveOpenOrLocal(movie.id, movie.slug);
        }

        const [movie] = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);
        if (!movie || movie.revokedAt) return null;
        if (movie.sourceType === 'drive' && movie.driveFileRecordId) {
          const [dFile] = await db
            .select()
            .from(driveFiles)
            .where(eq(driveFiles.id, movie.driveFileRecordId))
            .limit(1);
          if (!dFile || !dFile.sharingAuthorized || !dFile.canDownload) return null;
          return resolveDriveSource(
            dFile.ownerUserId,
            verified.ownerUid,
            dFile.googleAccountId,
            dFile.driveFileId
          );
        }
        return resolveOpenOrLocal(movie.id, movie.slug);
      };

      const source = await resolvePreviewSource();
      if (!source) {
        res.status(404).json({ error: 'Preview source unavailable.' });
        return;
      }

      const jpeg = await generatePreviewFrame(source, tSec, `movie:${movieId}`);
      if (!jpeg) {
        res.status(503).json({ error: 'Preview frame busy or unavailable.' });
        return;
      }
      res.status(200);
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=300');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.send(jpeg);
    } catch (error) {
      console.error('Preview frame error:', error);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Preview frame generation failed.' });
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
      const rawCustomCode =
        typeof req.body?.customCode === 'string' ? req.body.customCode.trim() : '';
      const customCode = rawCustomCode ? sanitizeCustomRoomCode(rawCustomCode) : '';
      const visibility = req.body?.visibility === 'private' ? 'private' : 'public';
      const accessMode =
        visibility === 'private'
          ? 'invite_only'
          : req.body?.accessMode === 'approval'
            ? 'approval'
            : 'open';
      const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
      const allowCallMembers = req.body?.allowCallMembers !== false;
      const allowedCallMemberIds = Array.isArray(req.body?.allowedCallMemberIds)
        ? req.body.allowedCallMemberIds
            .filter((v: unknown): v is string => typeof v === 'string' && v.trim().length > 0)
            .slice(0, 60)
        : [];
      const discordInstanceId =
        typeof req.body?.discordInstanceId === 'string' ? req.body.discordInstanceId.trim() : null;
      const discordChannelId =
        typeof req.body?.discordChannelId === 'string' ? req.body.discordChannelId.trim() : null;

      const headerRoomDriveToken =
        typeof req.headers['x-drive-access-token'] === 'string'
          ? req.headers['x-drive-access-token'].trim()
          : '';
      if (headerRoomDriveToken) {
        const existingPersisted = await resolveValidDriveAccessToken(user.id, null);
        if (!existingPersisted || existingPersisted.accessToken !== headerRoomDriveToken) {
          const email = user.email || `${user.uid}@drive.frameclub.app`;
          const encrypted = encryptSecret(headerRoomDriveToken);
          fallbackStore.upsertGoogleAccount(user.id, email, user.uid, encrypted);
          if (isSupabaseUsersConfigured()) {
            await sbUpsertGoogleAccount({
              uid: user.uid,
              username: user.username,
              displayName: user.displayName,
              email: user.email,
              avatarUrl: user.avatarUrl,
              driveEmail: email,
              googleSub: user.uid,
              encryptedAccessToken: encrypted,
            });
          }
        }
      }

      if (!Number.isFinite(movieId)) {
        res.status(400).json({ error: 'Please select a movie for the watch party.' });
        return;
      }

      if (rawCustomCode && !customCode) {
        res.status(400).json({
          error: 'Custom invite link code must be 3–24 letters, numbers, or dashes.',
        });
        return;
      }

      const createInFallback = async () => {
        const movie = await resolveOrRestoreFallbackMovie(movieId, req.body?.movieToken);
        if (!movie || movie.revokedAt) {
          res.status(404).json({
            code: 'MOVIE_UNAVAILABLE',
            error: 'This movie is no longer available to host a watch party.',
          });
          return;
        }
        if (movie.visibility === 'private' && movie.publisherUserId !== user.id) {
          res.status(403).json({
            code: 'MOVIE_UNAVAILABLE',
            error: 'You cannot host a room for someone else’s private movie.',
          });
          return;
        }
        if (movie.sourceType === 'drive' && fallbackStore.getMovieMediaSourceStatus(movie) === 'disconnected') {
          res.status(403).json({
            code: 'DRIVE_DISCONNECTED',
            error: 'Unable to reach the connected media source. Please reconnect your drive and try again.',
          });
          return;
        }
        if (!customCode) {
          const canonical = fallbackStore.findCanonicalActiveRoom(movie.id, user.id);
          if (canonical) {
            await syncRoomEmptyState(canonical.code, wsHub);
            const detail = fallbackStore.buildRoomDetail(canonical.code, user.id, wsHub);
            if (detail) {
              res.status(200).json({ room: detail, reusedCanonical: true });
              return;
            }
          }
        }
        const code = customCode || generateRoomCode();
        const existingRoom = fallbackStore.rooms.get(code);
        if (existingRoom && existingRoom.status === 'active') {
          res.status(409).json({
            error: `Invite link code "${code}" is already in use by an active room. Try another name.`,
          });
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
          allowCallMembers,
          allowedCallMemberIds,
          discordInstanceId,
          discordChannelId,
        });
        if (!created) {
          res.status(404).json({
            code: 'MOVIE_UNAVAILABLE',
            error: 'This movie is no longer available to host a watch party.',
          });
          return;
        }
        wsHub.broadcastLobbyRefresh();
        await syncRoomStateToSupabase(created.code);
        const detail = fallbackStore.buildRoomDetail(created.code, hostMem.id, wsHub);
        res.status(201).json({ room: detail });
      };

      if (isUsingFallbackStore()) {
        await createInFallback();
        return;
      }

      try {
        const [movie] = await db.select().from(movies).where(eq(movies.id, movieId)).limit(1);
        if (!movie || movie.revokedAt) {
          res.status(404).json({
            code: 'MOVIE_UNAVAILABLE',
            error: 'This movie is no longer available to host a watch party.',
          });
          return;
        }
        if (movie.visibility === 'private' && movie.publisherUserId !== user.id) {
          res.status(403).json({
            code: 'MOVIE_UNAVAILABLE',
            error: 'You cannot host a room for someone else’s private movie.',
          });
          return;
        }

        if (movie.sourceType === 'drive') {
          const accs = await db
            .select()
            .from(googleAccounts)
            .where(eq(googleAccounts.userId, movie.publisherUserId));
          if (accs.length > 0 && !accs.some((a) => a.driveConnected && a.status === 'connected')) {
            res.status(403).json({
              code: 'DRIVE_DISCONNECTED',
              error: 'Unable to reach the connected media source. Please reconnect your drive and try again.',
            });
            return;
          }
        }
        if (!customCode) {
          const canonical = fallbackStore.findCanonicalActiveRoom(movie.id, user.id);
          if (canonical) {
            await syncRoomEmptyState(canonical.code, wsHub);
            const detail = fallbackStore.buildRoomDetail(canonical.code, user.id, wsHub);
            if (detail) {
              res.status(200).json({ room: detail, reusedCanonical: true });
              return;
            }
          }
        }
        const code = customCode || generateRoomCode();
        if (customCode) {
          const [conflict] = await db
            .select({ id: watchRooms.id })
            .from(watchRooms)
            .where(eq(watchRooms.code, code))
            .limit(1);
          if (conflict) {
            res.status(409).json({
              error: `Invite link code "${code}" is already taken. Try a different custom link.`,
            });
            return;
          }
        }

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
            allowCallMembers,
            allowedCallMemberIdsJson: JSON.stringify(allowedCallMemberIds),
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

        await db.insert(watchHistory).values({
          userId: user.id,
          movieId: movie.id,
          roomId: room.id,
          roomCode: room.code,
          hostName: user.displayName,
          durationSec: movie.durationSec,
          terminationReason: 'active',
        });

        wsHub.broadcastLobbyRefresh();
        const detail = await buildRoomDetail(room.code, user.id, wsHub);
        res.status(201).json({ room: detail });
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          await createInFallback();
          return;
        }
        throw err;
      }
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
      const discordInstanceId =
        typeof req.body?.discordInstanceId === 'string' ? req.body.discordInstanceId.trim() : null;
      const discordUserId =
        typeof req.body?.discordUserId === 'string' ? req.body.discordUserId.trim() : null;

      if (isUsingFallbackStore()) {
        if (!fallbackStore.rooms.get(code)) {
          const sbRoom = await sbGetWatchRoom(code);
          if (sbRoom) {
            fallbackStore.hydrateWatchRoomRow(sbRoom, wsHub);
          }
        }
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
          discordInstanceId,
          discordUserId,
        });
        if (outcome.outcome === 'not_found') {
          res.status(404).json({ error: 'Watch room not found or has already ended.' });
          return;
        }
        if (outcome.outcome === 'pending') {
          await syncRoomStateToSupabase(code);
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
        await syncRoomStateToSupabase(outcome.room.code);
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

      let allowedCallIds: string[] = [];
      try {
        const parsed = JSON.parse(room.allowedCallMemberIdsJson || '[]');
        if (Array.isArray(parsed)) allowedCallIds = parsed.map(String);
      } catch {
        allowedCallIds = [];
      }

      const isDirectCallMemberAuthorized = Boolean(
        room.allowCallMembers &&
          ((room.discordInstanceId &&
            discordInstanceId &&
            room.discordInstanceId === discordInstanceId) ||
            (discordUserId && allowedCallIds.includes(discordUserId)))
      );

      const decision = evaluateRoomAccess({
        visibility: room.visibility === 'private' ? 'private' : 'public',
        accessMode: room.accessMode as 'open' | 'approval' | 'invite_only',
        isHost: room.hostUserId === user.id,
        existingStatus: existingPart?.status as 'joined' | 'pending' | 'kicked' | 'left' | undefined,
        hasValidInvite: Boolean(validInviteRow),
        hasPassword: Boolean(room.passwordHash),
        passwordValid,
        isDirectCallMemberAuthorized,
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
          res.status(202).json({
            status: 'pending',
            message: 'reason' in decision ? decision.reason : 'Join request pending host approval.',
            roomCode: room.code,
          });
          return;
        }

        res.status(403).json({
          error: 'reason' in decision ? decision.reason : 'Access denied.',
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
      const createFallbackInvite = () => {
        const room = fallbackStore.rooms.get(code);
        if (!room || room.status !== 'active') {
          res.status(404).json({ error: 'Room not found.' });
          return;
        }
        if (room.hostUserId !== userId && !room.allowMemberInvites) {
          res.status(403).json({ error: 'Only the host can generate invite links for this room.' });
          return;
        }
        const token = crypto.randomBytes(12).toString('base64url');
        const list = fallbackStore.invites.get(room.id) ?? [];
        list.push({
          id: list.length + 1,
          roomId: room.id,
          createdByUserId: userId,
          token,
          maxUses: 25,
          usesCount: 0,
          expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          createdAt: new Date(),
        });
        fallbackStore.invites.set(room.id, list);
        res.json({ inviteToken: token, roomCode: room.code });
      };

      if (isUsingFallbackStore()) {
        createFallbackInvite();
        return;
      }

      try {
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
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          createFallbackInvite();
          return;
        }
        throw err;
      }
    } catch (error) {
      console.error('Create invite failed:', error);
      res.status(500).json({ error: 'Failed to create room invitation.' });
    }
  });

  app.patch('/api/rooms/:code/settings', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const userId = req.authUser!.id;
      const updateFallbackSettings = async () => {
        const room = fallbackStore.rooms.get(code);
        if (!room || room.status !== 'active') {
          res.status(404).json({ error: 'Room not found.' });
          return;
        }
        if (room.hostUserId !== userId) {
          res.status(403).json({ error: 'Only the host can change room settings.' });
          return;
        }
        if (req.body?.visibility === 'public' || req.body?.visibility === 'private') {
          room.visibility = req.body.visibility;
        }
        if (
          req.body?.accessMode === 'open' ||
          req.body?.accessMode === 'approval' ||
          req.body?.accessMode === 'invite_only'
        ) {
          room.accessMode = req.body.accessMode;
        }
        if (typeof req.body?.allowMemberInvites === 'boolean') {
          room.allowMemberInvites = req.body.allowMemberInvites;
        }
        if (typeof req.body?.password === 'string') {
          const trimmed = req.body.password.trim();
          room.passwordHash = trimmed ? hashPassword(trimmed) : null;
        }
        await wsHub.notifyRoomSettingsUpdated(room.code, {
          visibility: room.visibility,
          accessMode: room.accessMode,
          allowMemberInvites: room.allowMemberInvites,
          hasPassword: Boolean(room.passwordHash),
        });
        await syncRoomStateToSupabase(room.code);
        const detail = fallbackStore.buildRoomDetail(room.code, userId, wsHub);
        res.json({ room: detail });
      };

      if (isUsingFallbackStore()) {
        await updateFallbackSettings();
        return;
      }

      try {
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
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          await updateFallbackSettings();
          return;
        }
        throw err;
      }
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
      const kickFallback = async () => {
        const room = fallbackStore.rooms.get(code);
        if (!room || room.status !== 'active') {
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
        const part = fallbackStore.participants.get(room.id)?.get(targetUserId);
        if (part) {
          part.status = 'kicked';
          part.lastSeenAt = new Date();
        }
        await wsHub.notifyParticipantRemoved(
          room.code,
          targetUserId,
          'You have been removed from the watch party by the host.'
        );
        res.json({ ok: true });
      };

      if (isUsingFallbackStore()) {
        await kickFallback();
        return;
      }

      try {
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
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          await kickFallback();
          return;
        }
        throw err;
      }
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
      const approveFallback = async () => {
        const room = fallbackStore.rooms.get(code);
        if (!room || room.status !== 'active' || room.hostUserId !== userId) {
          res.status(403).json({ error: 'Only the room host can approve join requests.' });
          return;
        }
        const part = fallbackStore.participants.get(room.id)?.get(targetUserId);
        if (part) {
          part.status = 'joined';
          part.lastSeenAt = new Date();
        }
        await wsHub.notifyJoinApproved(room.code, targetUserId);
        res.json({ ok: true });
      };

      if (isUsingFallbackStore()) {
        await approveFallback();
        return;
      }

      try {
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
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          await approveFallback();
          return;
        }
        throw err;
      }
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
      const transferFallback = async () => {
        const room = fallbackStore.rooms.get(code);
        if (!room || room.status !== 'active' || room.hostUserId !== userId) {
          res.status(403).json({ error: 'Only the current host can transfer host privileges.' });
          return;
        }
        const partMap = fallbackStore.participants.get(room.id);
        const targetPart = partMap?.get(targetUserId);
        if (!targetPart || targetPart.status !== 'joined') {
          res.status(404).json({ error: 'Target participant is not in this room.' });
          return;
        }
        room.hostUserId = targetUserId;
        for (const p of partMap?.values() ?? []) {
          p.role = p.userId === targetUserId ? 'host' : 'participant';
        }
        await wsHub.notifyHostChanged(room.code, targetUserId);
        res.json({ ok: true, hostUserId: targetUserId });
      };

      if (isUsingFallbackStore()) {
        await transferFallback();
        return;
      }

      try {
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
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          await transferFallback();
          return;
        }
        throw err;
      }
    } catch (error) {
      console.error('Transfer host failed:', error);
      res.status(500).json({ error: 'Failed to transfer host privileges.' });
    }
  });

  // HTTP sync & multiplayer fallback routes (used automatically when WebSockets are unavailable, e.g. Vercel serverless)
  const recentHttpReactions = new Map<string, { id: string; emoji: string; authorName: string; ts: number }[]>();
  const guildEmojiCache = new Map<
    string,
    { expiresAt: number; emojis: Array<{ id: string; name: string; animated: boolean; markup: string; url: string }> }
  >();

  // Fetch custom static & animated server emojis for the active Discord Activity guild
  app.get('/api/discord/emojis', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const botToken = process.env.DISCORD_BOT_TOKEN?.trim() || '';
      if (!botToken) {
        res.json({ emojis: [], source: 'bot_unconfigured', guildId: null });
        return;
      }

      let guildId =
        typeof req.query.guildId === 'string' && /^[0-9]{15,22}$/.test(req.query.guildId.trim())
          ? req.query.guildId.trim()
          : '';
      const roomCode =
        typeof req.query.roomCode === 'string' ? req.query.roomCode.trim().toUpperCase() : '';

      // If client didn't supply guildId, resolve guild_id from the room's Discord channel if available
      if (!guildId && roomCode) {
        const memRoom = fallbackStore.rooms.get(roomCode);
        const channelId = memRoom?.discordChannelId;
        if (channelId && /^[0-9]{15,22}$/.test(channelId)) {
          const chResp = await fetch(`https://discord.com/api/v10/channels/${channelId}`, {
            headers: { Authorization: `Bot ${botToken}` },
          }).catch(() => null);
          if (chResp?.ok) {
            const chJson = (await chResp.json().catch(() => ({}))) as { guild_id?: string };
            if (chJson.guild_id && /^[0-9]{15,22}$/.test(chJson.guild_id)) {
              guildId = chJson.guild_id;
            }
          }
        }
      }

      if (!guildId) {
        res.json({ emojis: [], source: 'no_guild_context', guildId: null });
        return;
      }

      const cached = guildEmojiCache.get(guildId);
      if (cached && cached.expiresAt > Date.now()) {
        res.json({ emojis: cached.emojis, source: 'discord_guild_cache', guildId });
        return;
      }

      const emojiResp = await fetch(`https://discord.com/api/v10/guilds/${guildId}/emojis`, {
        headers: { Authorization: `Bot ${botToken}` },
      });

      if (!emojiResp.ok) {
        // Respect missing guild membership / permissions cleanly without failing UI
        res.json({ emojis: [], source: `discord_http_${emojiResp.status}`, guildId });
        return;
      }

      const rawList = (await emojiResp.json()) as Array<{
        id?: string;
        name?: string;
        animated?: boolean;
        available?: boolean;
      }>;

      const emojis = (Array.isArray(rawList) ? rawList : [])
        .filter((e) => e.id && e.name && e.available !== false)
        .map((e) => {
          const id = String(e.id);
          const name = String(e.name);
          const animated = Boolean(e.animated);
          const ext = animated ? 'gif' : 'png';
          const cdnUrl = `https://cdn.discordapp.com/emojis/${id}.${ext}?size=96&quality=lossless`;
          return {
            id,
            name,
            animated,
            markup: animated ? `<a:${name}:${id}>` : `<:${name}:${id}>`,
            url: `/api/media/image?url=${encodeURIComponent(cdnUrl)}`,
          };
        });

      guildEmojiCache.set(guildId, {
        emojis,
        expiresAt: Date.now() + 5 * 60 * 1000,
      });

      res.json({ emojis, source: 'discord_guild', guildId });
    } catch (error) {
      console.error('GET /api/discord/emojis failed:', error);
      res.json({ emojis: [], source: 'error', guildId: null });
    }
  });

  app.get('/api/rooms/:code/sync', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const userId = req.authUser!.id;
      const detail = await buildRoomDetail(code, userId, wsHub);
      if (!detail) {
        const localRoom = fallbackStore.rooms.get(code);
        const sbRow = !localRoom ? await sbGetWatchRoom(code) : null;
        const isExplicitlyEnded =
          localRoom?.status === 'ended' || sbRow?.status === 'ended';
        if (isExplicitlyEnded) {
          res.status(410).json({
            roomEnded: true,
            closeReason: localRoom?.closeReason ?? sbRow?.close_reason ?? 'ended',
            error: 'Watch party session ended.',
          });
          return;
        }
        res.status(404).json({ error: 'Watch room sync temporarily unavailable.' });
        return;
      }
      const cutoff = Date.now() - 3500;
      const reactions = (recentHttpReactions.get(code) ?? []).filter((r) => r.ts >= cutoff);
      recentHttpReactions.set(code, reactions);
      res.json({
        roomCode: detail.code,
        status: detail.status,
        hostUserId: detail.hostUserId,
        visibility: detail.visibility,
        accessMode: detail.accessMode,
        allowMemberInvites: detail.allowMemberInvites,
        selectedLanguage: detail.selectedLanguage ?? null,
        playback: detail.playback,
        participants: detail.participants,
        messages: detail.messages,
        reactions,
      });
    } catch (error) {
      console.error('GET /api/rooms/:code/sync failed:', error);
      res.status(500).json({ error: 'Failed to synchronize room state.' });
    }
  });

  app.post('/api/rooms/:code/language', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const language =
        typeof req.body?.language === 'string' ? req.body.language.trim().slice(0, 48) : '';
      if (!language) {
        res.status(400).json({ error: 'Language label required.' });
        return;
      }
      if (isUsingFallbackStore()) {
        if (!fallbackStore.rooms.get(code)) {
          const sbRow = await sbGetWatchRoom(code);
          if (sbRow) fallbackStore.hydrateWatchRoomRow(sbRow, wsHub);
        }
        const room = fallbackStore.rooms.get(code);
        if (!room || room.status !== 'active') {
          res.status(404).json({ error: 'Room not found.' });
          return;
        }
        room.selectedLanguage = language;
        await syncRoomStateToSupabase(code);
      }
      res.json({ ok: true, selectedLanguage: language });
    } catch (error) {
      console.error('POST /api/rooms/:code/language failed:', error);
      res.status(500).json({ error: 'Failed to save room language.' });
    }
  });

  app.post('/api/rooms/:code/playback', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const user = req.authUser!;
      const action = typeof req.body?.action === 'string' ? req.body.action : '';
      if (action !== 'play' && action !== 'pause' && action !== 'seek' && action !== 'rate') {
        res.status(400).json({ error: 'Invalid playback action.' });
        return;
      }
      if (isUsingFallbackStore() && !fallbackStore.rooms.get(code)) {
        const sbRow = await sbGetWatchRoom(code);
        if (sbRow) fallbackStore.hydrateWatchRoomRow(sbRow, wsHub);
      }
      const positionSec = typeof req.body?.positionSec === 'number' ? req.body.positionSec : undefined;
      const playbackRate = typeof req.body?.playbackRate === 'number' ? req.body.playbackRate : undefined;
      const snapshot = await wsHub.applyHttpPlaybackCommand(
        code,
        user.id,
        user.displayName,
        action,
        { positionSec, playbackRate }
      );
      if (!snapshot) {
        res.status(403).json({ error: 'Only the room host can control synchronized playback.' });
        return;
      }
      if (isUsingFallbackStore()) {
        const memPb = fallbackStore.playback.get(fallbackStore.rooms.get(code)?.id ?? -1);
        if (memPb) {
          memPb.isPlaying = snapshot.isPlaying;
          memPb.positionSec = snapshot.positionSec;
          memPb.playbackRate = snapshot.playbackRate;
          memPb.lastSyncAt = new Date(snapshot.lastSyncAtMs);
        }
        await syncRoomStateToSupabase(code);
      }
      res.json({ playback: snapshot });
    } catch (error) {
      console.error('POST /api/rooms/:code/playback failed:', error);
      res.status(500).json({ error: 'Failed to update playback state.' });
    }
  });

  app.post('/api/rooms/:code/chat', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const user = req.authUser!;
      const rawContent = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
      if (!rawContent || rawContent.length > 500) {
        res.status(400).json({ error: 'Message must be between 1 and 500 characters.' });
        return;
      }

      const detail = await buildRoomDetail(code, user.id, wsHub);
      if (!detail || detail.myStatus !== 'joined') {
        res.status(403).json({ error: 'Join the room before sending chat messages.' });
        return;
      }

      if (isUsingFallbackStore()) {
        const saved = fallbackStore.addChatMessage({
          roomId: detail.id,
          userId: user.id,
          authorName: user.displayName,
          authorAvatar: user.avatarUrl,
          content: rawContent,
          messageType: 'text',
        });
        wsHub.notifyChatMessage(code, saved);
        await syncRoomStateToSupabase(code);
        res.status(201).json({ message: saved });
        return;
      }

      try {
        const [inserted] = await db
          .insert(chatMessages)
          .values({
            roomId: detail.id,
            userId: user.id,
            authorName: user.displayName,
            authorAvatar: user.avatarUrl,
            content: rawContent,
            messageType: 'text',
          })
          .returning();

        const msgItem = {
          id: inserted.id,
          roomId: inserted.roomId,
          userId: inserted.userId,
          authorName: inserted.authorName,
          authorAvatar: inserted.authorAvatar,
          content: inserted.content,
          messageType: 'text' as const,
          deletedAt: null,
          createdAt: inserted.createdAt.toISOString(),
        };
        wsHub.notifyChatMessage(code, msgItem);
        res.status(201).json({ message: msgItem });
      } catch (dbErr) {
        if (isDbConnectionError(dbErr)) {
          markDbFallbackActive();
          const saved = fallbackStore.addChatMessage({
            roomId: detail.id,
            userId: user.id,
            authorName: user.displayName,
            authorAvatar: user.avatarUrl,
            content: rawContent,
            messageType: 'text',
          });
          wsHub.notifyChatMessage(code, saved);
          res.status(201).json({ message: saved });
          return;
        }
        throw dbErr;
      }
    } catch (error) {
      console.error('POST /api/rooms/:code/chat failed:', error);
      res.status(500).json({ error: 'Failed to send chat message.' });
    }
  });

  app.delete('/api/rooms/:code/chat/:messageId', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const messageId = Number.parseInt(String(req.params.messageId), 10);
      const userId = req.authUser!.id;
      const detail = await buildRoomDetail(code, userId, wsHub);
      if (!detail || !Number.isFinite(messageId)) {
        res.status(404).json({ error: 'Room or message not found.' });
        return;
      }

      if (isUsingFallbackStore()) {
        const ok = fallbackStore.deleteChatMessage(detail.id, messageId, userId, detail.hostUserId);
        if (!ok) {
          res.status(403).json({ error: 'Unable to delete this message.' });
          return;
        }
        wsHub.notifyChatDeleted(code, messageId);
        res.json({ ok: true });
        return;
      }

      try {
        const [existing] = await db
          .select()
          .from(chatMessages)
          .where(and(eq(chatMessages.id, messageId), eq(chatMessages.roomId, detail.id)))
          .limit(1);
        if (!existing || (userId !== detail.hostUserId && userId !== existing.userId)) {
          res.status(403).json({ error: 'Unable to delete this message.' });
          return;
        }
        await db
          .update(chatMessages)
          .set({ deletedAt: new Date(), deletedByUserId: userId })
          .where(eq(chatMessages.id, messageId));
        wsHub.notifyChatDeleted(code, messageId);
        res.json({ ok: true });
      } catch (dbErr) {
        if (isDbConnectionError(dbErr)) {
          markDbFallbackActive();
          const ok = fallbackStore.deleteChatMessage(detail.id, messageId, userId, detail.hostUserId);
          if (!ok) {
            res.status(403).json({ error: 'Unable to delete this message.' });
            return;
          }
          wsHub.notifyChatDeleted(code, messageId);
          res.json({ ok: true });
          return;
        }
        throw dbErr;
      }
    } catch (error) {
      console.error('DELETE /api/rooms/:code/chat/:messageId failed:', error);
      res.status(500).json({ error: 'Failed to delete chat message.' });
    }
  });

  app.post('/api/rooms/:code/reactions', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const user = req.authUser!;
      const emoji = typeof req.body?.emoji === 'string' ? req.body.emoji.trim() : '';
      if (!isValidReactionEmoji(emoji)) {
        res.status(400).json({ error: 'Unsupported reaction emoji.' });
        return;
      }
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const list = recentHttpReactions.get(code) ?? [];
      list.push({ id, emoji, authorName: user.displayName, ts: Date.now() });
      recentHttpReactions.set(code, list.slice(-20));
      wsHub.notifyReaction(code, emoji, user.displayName, id);
      res.status(201).json({ ok: true, id, emoji, authorName: user.displayName });
    } catch (error) {
      console.error('POST /api/rooms/:code/reactions failed:', error);
      res.status(500).json({ error: 'Failed to send reaction.' });
    }
  });

  // Explicit Leave Session: removes leaving user, preserves room & playback, transfers host deterministically or randomly
  app.post('/api/rooms/:code/heartbeat', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const userId = req.authUser!.id;
      const rawSessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
      const sessionId =
        rawSessionId && /^[a-zA-Z0-9_-]{8,128}$/.test(rawSessionId)
          ? rawSessionId
          : `http_${userId}_${code}`;
      // Platform is derived strictly from the server-verified session token, never from client claims
      const platform = req.authUser!.platform === 'discord_activity' ? 'discord_activity' : 'website';

      const session = presenceRegistry.heartbeatSession({
        sessionId,
        userId,
        roomCode: code,
        platform,
      });
      await syncRoomEmptyState(code, wsHub);
      if (isUsingFallbackStore()) {
        const room = fallbackStore.rooms.get(code);
        const part = room ? fallbackStore.participants.get(room.id)?.get(userId) : undefined;
        if (part) part.lastSeenAt = new Date();
      }
      res.json({
        ok: true,
        sessionId: session.sessionId,
        platform: session.platform,
        viewerCount: wsHub.getOnlineCount(code),
      });
    } catch (error) {
      console.error('Presence heartbeat failed:', error);
      res.status(500).json({ error: 'Failed to update presence heartbeat.' });
    }
  });

  app.post('/api/rooms/:code/presence/disconnect', async (req, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const authHeader = req.headers.authorization;
      const bodyToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
      const rawToken =
        authHeader && authHeader.startsWith('Bearer ')
          ? authHeader.slice('Bearer '.length).trim()
          : bodyToken;
      if (!rawToken) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const user = await resolveBearerUser(rawToken);
      if (!user) {
        res.status(401).json({ error: 'Invalid or expired session token.' });
        return;
      }
      const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
      if (sessionId) {
        presenceRegistry.disconnectSession(sessionId);
      } else {
        presenceRegistry.disconnectUserFromRoom(code, user.id);
      }
      await syncRoomEmptyState(code, wsHub);
      await wsHub.broadcastParticipants(code).catch(() => {});
      wsHub.broadcastLobbyRefresh();
      res.json({ ok: true, viewerCount: wsHub.getOnlineCount(code) });
    } catch (error) {
      console.error('Presence disconnect failed:', error);
      res.status(500).json({ error: 'Failed to clear presence.' });
    }
  });

  app.post('/api/rooms/:code/leave', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const userId = req.authUser!.id;
      presenceRegistry.disconnectUserFromRoom(code, userId);
      const selectionMode = req.body?.mode === 'random' ? 'random' : 'deterministic';
      const livePb = wsHub.getLivePlaybackSnapshot(code);
      const livePos = livePb ? computeExpectedPosition(livePb, Date.now()) : 0;
      const wasPlaying = livePb?.isPlaying ?? false;
      const onlineIds = wsHub.getOnlineUserIds(code);

      if (isUsingFallbackStore()) {
        if (!fallbackStore.rooms.get(code)) {
          const sbRow = await sbGetWatchRoom(code);
          if (sbRow) fallbackStore.hydrateWatchRoomRow(sbRow, wsHub);
        }
        const roomBeforeLeave = fallbackStore.rooms.get(code);
        const outcome = fallbackStore.leaveRoom(
          code,
          userId,
          onlineIds,
          livePos,
          wasPlaying,
          'host_left',
          selectionMode
        );
        await wsHub.notifyParticipantLeft(code, userId);
        if (outcome.wasHost && outcome.newHostUserId) {
          await wsHub.notifyHostChanged(code, outcome.newHostUserId, outcome.systemMessage);
        }
        if (outcome.singleHostEnded && roomBeforeLeave) {
          cancelStreamsForRoom(roomBeforeLeave.id);
          revokeRoomStreamTickets(roomBeforeLeave.id);
        }
        await syncRoomStateToSupabase(code);
        wsHub.broadcastLobbyRefresh();
        res.json({
          ok: true,
          sessionPreserved: !outcome.singleHostEnded,
          singleHostEnded: outcome.singleHostEnded,
          transferredHostUserId: outcome.newHostUserId,
          transferredHostName: outcome.newHostName,
        });
        return;
      }

      try {
        const [room] = await db
          .select()
          .from(watchRooms)
          .where(and(eq(watchRooms.code, code), eq(watchRooms.status, 'active')))
          .limit(1);

        if (!room) {
          res.json({ ok: true, sessionPreserved: false, transferredHostUserId: null, transferredHostName: null });
          return;
        }

        await db
          .update(roomParticipants)
          .set({ status: 'left', role: 'participant', lastSeenAt: new Date() })
          .where(and(eq(roomParticipants.roomId, room.id), eq(roomParticipants.userId, userId)));

        await db
          .update(watchHistory)
          .set({
            leftAt: new Date(),
            lastPositionSec: livePos,
            terminationReason: 'left_session',
          })
          .where(and(eq(watchHistory.userId, userId), eq(watchHistory.roomCode, room.code)));

        await wsHub.notifyParticipantLeft(code, userId);

        let transferredHostUserId: number | null = null;
        let transferredHostName: string | null = null;

        if (room.hostUserId === userId) {
          const allParts = await db
            .select()
            .from(roomParticipants)
            .where(eq(roomParticipants.roomId, room.id));

          const strictlyOnline = allParts.map((p) => ({
            userId: p.userId,
            displayName: p.displayName,
            status: p.status as 'joined' | 'pending' | 'kicked' | 'left',
            online: onlineIds.has(p.userId),
            joinedAtMs: p.joinedAt.getTime(),
          }));
          const fallbackJoined = strictlyOnline.map((p) => ({
            ...p,
            online: p.online || p.status === 'joined',
          }));
          const pickHost =
            selectionMode === 'random'
              ? selectRandomEligibleReplacementHost
              : selectDeterministicReplacementHost;
          const replacement =
            pickHost(strictlyOnline, userId) ??
            pickHost(fallbackJoined, userId);

          if (replacement) {
            transferredHostUserId = replacement.userId;
            transferredHostName = replacement.displayName;
            await db
              .update(watchRooms)
              .set({ hostUserId: replacement.userId })
              .where(eq(watchRooms.id, room.id));
            await db
              .update(roomParticipants)
              .set({ role: 'host' })
              .where(
                and(
                  eq(roomParticipants.roomId, room.id),
                  eq(roomParticipants.userId, replacement.userId)
                )
              );
            await db.insert(hostTransfers).values({
              roomId: room.id,
              fromUserId: userId,
              toUserId: replacement.userId,
              reason: 'host_left',
              playbackPositionSec: livePos,
              wasPlaying,
            });
            const [sysMsg] = await db
              .insert(chatMessages)
              .values({
                roomId: room.id,
                userId: replacement.userId,
                authorName: 'Watch Party',
                content: `Host left the session. ${replacement.displayName} is now the session host — playback continues.`,
                messageType: 'system',
              })
              .returning();
            await wsHub.notifyHostChanged(
              room.code,
              replacement.userId,
              sysMsg
                ? {
                    id: sysMsg.id,
                    roomId: sysMsg.roomId,
                    userId: sysMsg.userId,
                    authorName: sysMsg.authorName,
                    authorAvatar: sysMsg.authorAvatar,
                    content: sysMsg.content,
                    messageType: 'system',
                    deletedAt: null,
                    createdAt: sysMsg.createdAt.toISOString(),
                  }
                : undefined
            );
          }
        }

        res.json({
          ok: true,
          sessionPreserved: true,
          transferredHostUserId,
          transferredHostName,
        });
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          const outcome = fallbackStore.leaveRoom(
            code,
            userId,
            onlineIds,
            livePos,
            wasPlaying,
            'host_left'
          );
          await wsHub.notifyParticipantLeft(code, userId);
          if (outcome.wasHost && outcome.newHostUserId) {
            await wsHub.notifyHostChanged(code, outcome.newHostUserId, outcome.systemMessage);
          }
          res.json({
            ok: true,
            sessionPreserved: true,
            transferredHostUserId: outcome.newHostUserId,
            transferredHostName: outcome.newHostName,
          });
          return;
        }
        throw err;
      }
    } catch (error) {
      console.error('Leave session failed:', error);
      res.status(500).json({ error: 'Failed to leave watch party.' });
    }
  });

  // Explicit Close Session (also aliased at /end): ends room for everyone, cancels streams, preserves movie & Drive
  const handleCloseRoom = async (req: AuthedRequest, res: express.Response) => {
    try {
      const code = String(req.params.code).trim().toUpperCase();
      const userId = req.authUser!.id;
      const livePb = wsHub.getLivePlaybackSnapshot(code);
      const livePos = livePb ? computeExpectedPosition(livePb, Date.now()) : 0;

      if (isUsingFallbackStore()) {
        if (!fallbackStore.rooms.get(code)) {
          const sbRow = await sbGetWatchRoom(code);
          if (sbRow) fallbackStore.hydrateWatchRoomRow(sbRow, wsHub);
        }
        const closed = fallbackStore.closeRoom(code, userId, livePos, 'closed_by_host');
        if (!closed) {
          res.status(403).json({ error: 'Only the host can close this session.' });
          return;
        }
        cancelStreamsForRoom(closed.id);
        await syncRoomStateToSupabase(closed.code);
        await wsHub.notifyRoomEnded(
          closed.code,
          'The host closed this watch party session. The movie remains available in the library.'
        );
        res.json({ ok: true, moviePreserved: true });
        return;
      }

      try {
        const [room] = await db
          .select()
          .from(watchRooms)
          .where(and(eq(watchRooms.code, code), eq(watchRooms.status, 'active')))
          .limit(1);

        if (!room || room.hostUserId !== userId) {
          res.status(403).json({ error: 'Only the host can close this session.' });
          return;
        }

        const [movie] = await db.select().from(movies).where(eq(movies.id, room.movieId)).limit(1);

        await db
          .update(watchRooms)
          .set({ status: 'ended', closeReason: 'closed_by_host', endedAt: new Date() })
          .where(eq(watchRooms.id, room.id));

        await db
          .update(watchHistory)
          .set({
            leftAt: new Date(),
            lastPositionSec: livePos,
            completed: isMovieCompleted(livePos, movie?.durationSec ?? 0),
            terminationReason: 'closed_by_host',
          })
          .where(eq(watchHistory.roomCode, room.code));

        cancelStreamsForRoom(room.id);
        presenceRegistry.clearRoom(room.code);
        await wsHub.notifyRoomEnded(
          room.code,
          'The host closed this watch party session. The movie remains available in the library.'
        );
        res.json({ ok: true, moviePreserved: true });
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          const closed = fallbackStore.closeRoom(code, userId, livePos, 'closed_by_host');
          if (!closed) {
            res.status(403).json({ error: 'Only the host can close this session.' });
            return;
          }
          cancelStreamsForRoom(closed.id);
          presenceRegistry.clearRoom(closed.code);
          await wsHub.notifyRoomEnded(
            closed.code,
            'The host closed this watch party session. The movie remains available in the library.'
          );
          res.json({ ok: true, moviePreserved: true });
          return;
        }
        throw err;
      }
    } catch (error) {
      console.error('Close session failed:', error);
      res.status(500).json({ error: 'Failed to close watch party.' });
    }
  };

  app.post('/api/rooms/:code/close', requireAuth, handleCloseRoom);
  app.post('/api/rooms/:code/end', requireAuth, handleCloseRoom);

  // Independent Watch History (persisted per user separately from published movies; cleaned up weekly)
  app.get('/api/history', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const userId = req.authUser!.id;
      if (isUsingFallbackStore()) {
        if (isSupabaseUsersConfigured()) {
          const sbHist = await sbListWatchHistory(req.authUser!.uid);
          if (sbHist.length > 0) {
            res.json({
              history: sbHist.map((h) => ({
                id: h.id,
                movieId: h.movie_id,
                movieTitle: h.movie_title,
                moviePosterUrl: h.movie_poster_url,
                movieGenre: h.movie_genre,
                roomId: null,
                roomCode: h.session_code,
                hostName: h.host_name,
                joinedAt: h.watched_at,
                leftAt: h.watch_status === 'watching' ? null : h.updated_at,
                lastPositionSec: h.last_playback_position,
                durationSec: h.duration_sec,
                completed: h.completed,
                terminationReason: h.watch_status,
              })),
            });
            return;
          }
        }
        res.json({ history: fallbackStore.listWatchHistory(userId) });
        return;
      }
      try {
        const rows = await db
          .select()
          .from(watchHistory)
          .where(eq(watchHistory.userId, userId))
          .orderBy(desc(watchHistory.createdAt))
          .limit(40);

        const movieRows = await db.select().from(movies);
        const movieMap = new Map(movieRows.map((m) => [m.id, m]));

        const history = rows.map((h) => {
          const m = movieMap.get(h.movieId);
          return {
            id: h.id,
            movieId: h.movieId,
            movieTitle: m?.title ?? 'Removed Movie',
            moviePosterUrl: m?.posterUrl ?? '',
            movieGenre: m?.genre ?? 'Cinema',
            roomId: h.roomId,
            roomCode: h.roomCode,
            hostName: h.hostName,
            joinedAt: h.joinedAt.toISOString(),
            leftAt: h.leftAt ? h.leftAt.toISOString() : null,
            lastPositionSec: h.lastPositionSec,
            durationSec: h.durationSec,
            completed: h.completed,
            terminationReason: h.terminationReason,
          };
        });
        res.json({ history });
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          res.json({ history: fallbackStore.listWatchHistory(userId) });
          return;
        }
        throw err;
      }
    } catch (error) {
      console.error('GET /api/history failed:', error);
      res.status(500).json({ error: 'Unable to load watch history.' });
    }
  });

  app.delete('/api/history/:id', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const historyId = Number.parseInt(String(req.params.id), 10);
      if (!Number.isFinite(historyId)) {
        res.status(400).json({ error: 'Invalid history ID.' });
        return;
      }
      const memDeleted = fallbackStore.deleteWatchHistoryItem(req.authUser!.id, historyId);
      const sbDeleted = isSupabaseUsersConfigured()
        ? await sbDeleteWatchHistoryItem(historyId, req.authUser!.uid)
        : false;
      if (!isUsingFallbackStore() && !memDeleted && !sbDeleted) {
        await db
          .delete(watchHistory)
          .where(and(eq(watchHistory.id, historyId), eq(watchHistory.userId, req.authUser!.id)));
      }
      res.json({ ok: true });
    } catch (error) {
      console.error('DELETE /api/history/:id failed:', error);
      res.status(500).json({ error: 'Unable to remove history entry.' });
    }
  });

  // Automatic Weekly Database Cleanup endpoint (triggered by Vercel Cron or scheduled runner)
  app.all('/api/cron/weekly-cleanup', async (req, res) => {
    const cronSecret = process.env.CRON_SECRET?.trim();
    const isVercelCron = req.headers['x-vercel-cron'] === '1';
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    if (cronSecret && authHeader !== `Bearer ${cronSecret}` && !isVercelCron) {
      res.status(401).json({ error: 'Unauthorized cleanup trigger.' });
      return;
    }
    const result = await runWeeklyCleanup();
    res.status(result.ok ? 200 : 500).json(result);
  });

  app.get('/api/notifications', requireAuth, async (req: AuthedRequest, res) => {
    try {
      if (isUsingFallbackStore()) {
        const list = fallbackStore.notifications.get(req.authUser!.id) ?? [];
        res.json({ notifications: list });
        return;
      }
      try {
        const list = await db
          .select()
          .from(notifications)
          .where(eq(notifications.userId, req.authUser!.id))
          .orderBy(desc(notifications.createdAt))
          .limit(20);
        res.json({ notifications: list });
      } catch (dbErr) {
        if (isDbConnectionError(dbErr)) {
          markDbFallbackActive();
          const list = fallbackStore.notifications.get(req.authUser!.id) ?? [];
          res.json({ notifications: list });
          return;
        }
        throw dbErr;
      }
    } catch (error) {
      console.error('Fetch notifications failed:', error);
      res.status(500).json({ error: 'Failed to load notifications.' });
    }
  });

  // ---------------------------------------------------------------------------
  // 6. FRONTEND SERVING (VITE MIDDLEWARE IN DEV / DIST IN PROD)
  // ---------------------------------------------------------------------------
  if (process.env.VERCEL) {
    return app;
  }

  if (!isProd) {
    const viteModule = 'vite';
    const { createServer: createViteServer } = await import(viteModule);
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
    if (isDiscordBotConfigured()) {
      void syncDiscordSlashCommands().then((r) => {
        if (!r.ok) {
          console.warn('Discord slash command sync skipped:', r.error);
        } else {
          console.log(`Discord bot registered ${r.count} slash commands.`);
        }
      });
    }
    // Reconcile active/empty rooms on startup & run 20-minute empty-room sweep every 30s
    void reconcileRoomsOnStartup(wsHub).catch(() => {});
    setInterval(() => {
      void sweepExpiredEmptyRooms(wsHub).catch(() => {});
    }, 30_000).unref();
    // Persistent Node weekly cleanup scheduler (every 7 days)
    setInterval(() => {
      void runWeeklyCleanup();
    }, 7 * 24 * 60 * 60 * 1000).unref();
  });
  return app;
}

if (process.env.VERCEL !== '1') {
  createApp().catch((err) => {
    console.error('Fatal server startup error:', err);
    process.exit(1);
  });
}
