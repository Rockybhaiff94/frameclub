import type { NextFunction, Request, Response } from 'express';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import { discordAccounts, googleAccounts, users } from '../db/schema.ts';
import { adminAuth } from '../lib/firebase-admin.ts';
import { verifySessionToken } from '../lib/security.ts';
import type { UserProfile } from '../types.ts';
import {
  fallbackStore,
  isDbConnectionError,
  isUsingFallbackStore,
  markDbFallbackActive,
} from './fallbackStore.ts';
import {
  isSupabaseUsersConfigured,
  sbGetUserByDiscordId,
  sbGetUserByUid,
  sbUpsertUser,
} from './supabaseUsers.ts';

export interface AuthedRequest extends Request {
  authUser?: {
    id: number;
    uid: string;
    username: string;
    displayName: string;
    email: string | null;
    avatarUrl: string | null;
    provider: 'guest' | 'discord' | 'google' | 'firebase' | 'supabase';
    platform?: 'discord_activity' | 'website';
    appRole?: string;
  };
}

let cachedSupabaseAuthClient: SupabaseClient | null = null;

function getSupabaseAuthVerifier(): SupabaseClient | null {
  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
  const key = (
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.VITE_SUPABASE_PUBLISHABLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    ''
  ).trim();
  if (!url || !key) return null;
  if (!cachedSupabaseAuthClient) {
    cachedSupabaseAuthClient = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return cachedSupabaseAuthClient;
}

export async function hydrateUserFromSupabase(uid: string) {
  if (!isSupabaseUsersConfigured()) return null;
  const bundle = await sbGetUserByUid(uid);
  if (!bundle) return null;

  const localUser = fallbackStore.upsertUser({
    uid: bundle.user.uid,
    canonicalId: bundle.user.id,
    username: bundle.user.username,
    displayName: bundle.user.display_name,
    email: bundle.user.email,
    avatarUrl: bundle.user.avatar_url,
  });

  if (bundle.discordAccount) {
    fallbackStore.upsertDiscordAccount({
      userId: localUser.id,
      discordUserId: bundle.discordAccount.discord_user_id,
      username: bundle.discordAccount.username,
      globalName: bundle.discordAccount.global_name,
      avatarHash: bundle.discordAccount.avatar_hash,
      encryptedAccessToken: bundle.discordAccount.encrypted_access_token,
      expiresInSec: 3600,
      dmAuthorized: bundle.discordAccount.dm_authorized || bundle.user.dm_authorized,
    });
  }

  for (const gAcc of bundle.googleAccounts) {
    if (gAcc.drive_connected && gAcc.encrypted_access_token) {
      fallbackStore.upsertGoogleAccount(
        localUser.id,
        gAcc.email,
        gAcc.google_sub,
        gAcc.encrypted_access_token,
        gAcc.label,
        {
          encryptedRefreshToken: gAcc.encrypted_refresh_token,
          scope: gAcc.scope,
        }
      );
    } else if (gAcc.status === 'expired' || gAcc.status === 'disconnected') {
      fallbackStore.markGoogleAccountStatus(
        localUser.id,
        gAcc.email,
        gAcc.google_sub,
        gAcc.status,
        gAcc.label
      );
    }
  }
  return localUser;
}

export async function hydrateUserByDiscordIdFromSupabase(discordUserId: string) {
  if (!isSupabaseUsersConfigured()) return null;
  const bundle = await sbGetUserByDiscordId(discordUserId);
  if (!bundle) return null;
  return hydrateUserFromSupabase(bundle.user.uid);
}

export async function upsertUserRecord(input: {
  uid: string;
  authUserId?: string | null;
  username: string;
  displayName: string;
  email?: string | null;
  avatarUrl?: string | null;
}) {
  let sbCanonicalId: number | undefined;
  if (isSupabaseUsersConfigured()) {
    try {
      const sbUser = await sbUpsertUser(input);
      if (sbUser?.id) {
        sbCanonicalId = sbUser.id;
      }
    } catch {
      // Never block local session issuance on remote telemetry latency
    }
  }
  if (isUsingFallbackStore()) {
    return fallbackStore.upsertUser({
      ...input,
      canonicalId: sbCanonicalId,
    });
  }
  try {
    const [record] = await db
      .insert(users)
      .values({
        uid: input.uid,
        username: input.username,
        displayName: input.displayName,
        email: input.email ?? null,
        avatarUrl: input.avatarUrl ?? null,
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          displayName: input.displayName,
          email: input.email ?? undefined,
          avatarUrl: input.avatarUrl ?? undefined,
          updatedAt: new Date(),
        },
      })
      .returning();
    return record;
  } catch (error) {
    if (isDbConnectionError(error)) {
      markDbFallbackActive();
      return fallbackStore.upsertUser(input);
    }
    console.error('Database user upsert failed:', error);
    throw new Error('Unable to synchronize user account.', { cause: error });
  }
}

export async function buildUserProfile(
  userId: number,
  provider: 'guest' | 'discord' | 'google' | 'firebase' | 'supabase'
): Promise<UserProfile | null> {
  if (isUsingFallbackStore()) {
    return fallbackStore.buildUserProfile(userId, provider);
  }
  try {
    const [u] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!u) return null;

    const gAccounts = await db
      .select()
      .from(googleAccounts)
      .where(eq(googleAccounts.userId, userId));
    const [dAcc] = await db
      .select()
      .from(discordAccounts)
      .where(eq(discordAccounts.userId, userId))
      .limit(1);

    const driveAccounts = gAccounts.map((acc) => ({
      id: acc.id,
      email: acc.email,
      label: acc.label || 'Primary Drive',
      status: (acc.driveConnected && acc.encryptedAccessToken
        ? acc.status || 'connected'
        : 'disconnected') as 'connected' | 'expired' | 'disconnected',
      scope: acc.scope,
      driveConnected: Boolean(acc.driveConnected && acc.encryptedAccessToken),
      updatedAt: acc.updatedAt.toISOString(),
    }));
    const activeAcc = driveAccounts.find((a) => a.driveConnected) ?? null;
    const expiredAcc = driveAccounts.find((a) => a.status === 'expired') ?? null;
    const driveStatus: 'connected' | 'expired' | 'disconnected' = activeAcc
      ? 'connected'
      : expiredAcc
        ? 'expired'
        : 'disconnected';

    const safeAvatar =
      u.avatarUrl && u.avatarUrl.startsWith('https://')
        ? `/api/media/image?url=${encodeURIComponent(u.avatarUrl)}`
        : u.avatarUrl;
    return {
      id: u.id,
      uid: u.uid,
      username: u.username,
      displayName: u.displayName,
      email: u.email,
      avatarUrl: safeAvatar,
      provider,
      driveConnected: Boolean(activeAcc),
      driveStatus,
      driveEmail: activeAcc?.email ?? expiredAcc?.email ?? null,
      driveAccounts,
      discordConnected: Boolean(dAcc),
      discordUsername: dAcc?.globalName ?? dAcc?.username ?? null,
      discordUserId: dAcc?.discordUserId ?? null,
      dmAuthorized: Boolean((dAcc as { dmAuthorized?: boolean } | undefined)?.dmAuthorized),
    };
  } catch (error) {
    if (isDbConnectionError(error)) {
      markDbFallbackActive();
      return fallbackStore.buildUserProfile(userId, provider);
    }
    console.error('Failed to build user profile:', error);
    throw new Error('Failed to load user profile.', { cause: error });
  }
}

export async function resolveBearerUser(rawToken: string): Promise<AuthedRequest['authUser'] | null> {
  if (!rawToken) return null;

  // 1. Check Watch Party HMAC session token (Discord Activity / Guest Web Activity)
  const session = verifySessionToken(rawToken);
  if (session) {
    const hydrateFallback = async () => {
      let u = fallbackStore.getUserById(session.userId) ?? fallbackStore.usersByUid.get(session.uid) ?? null;
      if (!u && session.uid) {
        u = await hydrateUserFromSupabase(session.uid);
      }
      if (!u && session.uid) {
        u = fallbackStore.upsertUser({
          uid: session.uid,
          username: session.username || 'viewer',
          displayName: session.displayName || 'Viewer',
          avatarUrl: session.avatarUrl ?? null,
        });
      }
      if (!u) return null;
      return {
        id: u.id,
        uid: u.uid,
        username: u.username,
        displayName: u.displayName,
        email: u.email,
        avatarUrl: u.avatarUrl,
        provider: session.provider,
        platform:
          session.platform === 'discord_activity'
            ? ('discord_activity' as const)
            : ('website' as const),
      };
    };

    if (isUsingFallbackStore()) {
      return hydrateFallback();
    }
    try {
      const [u] = await db.select().from(users).where(eq(users.id, session.userId)).limit(1);
      if (!u) return hydrateFallback();
      return {
        id: u.id,
        uid: u.uid,
        username: u.username,
        displayName: u.displayName,
        email: u.email,
        avatarUrl: u.avatarUrl,
        provider: session.provider,
        platform:
          session.platform === 'discord_activity'
            ? ('discord_activity' as const)
            : ('website' as const),
      };
    } catch (error) {
      if (isDbConnectionError(error)) {
        markDbFallbackActive();
        return hydrateFallback();
      }
      return hydrateFallback();
    }
  }

  // 2. Check Supabase Auth JWT (verified via JWKS `getClaims()` with `getUser()` fallback)
  const sb = getSupabaseAuthVerifier();
  if (sb && rawToken.split('.').length === 3) {
    try {
      const { data: claimsData, error: claimsErr } = await sb.auth.getClaims(rawToken);
      const claims = claimsData?.claims as Record<string, unknown> | undefined;
      if (!claimsErr && claims && typeof claims.sub === 'string' && claims.sub) {
        const sub = claims.sub;
        const uid = `supabase:${sub}`;
        const email = typeof claims.email === 'string' ? claims.email : null;
        // Authorization claims come strictly from app_metadata, never user_metadata
        const appMeta =
          claims.app_metadata && typeof claims.app_metadata === 'object'
            ? (claims.app_metadata as Record<string, unknown>)
            : {};
        const appRole = typeof appMeta.role === 'string' ? appMeta.role : 'member';

        const hydrated = await hydrateUserFromSupabase(uid);
        const fallbackName = email ? email.split('@')[0] : `Member_${sub.slice(0, 6)}`;
        const username = fallbackName.toLowerCase().replace(/[^a-z0-9_]/g, '_') || 'member';

        const record = hydrated
          ? hydrated
          : await upsertUserRecord({
              uid,
              authUserId: sub,
              username,
              displayName: fallbackName,
              email,
            });

        return {
          id: record.id,
          uid: record.uid,
          username: record.username,
          displayName: record.displayName,
          email: record.email,
          avatarUrl: record.avatarUrl,
          provider: 'supabase',
          appRole,
        };
      }
    } catch {
      // Fall through to next verifier
    }
  }

  // 3. Check Firebase ID token
  try {
    const decoded = await adminAuth.verifyIdToken(rawToken);
    const email = decoded.email ?? null;
    const displayName =
      decoded.name ?? (email ? email.split('@')[0] : `Viewer_${decoded.uid.slice(0, 6)}`);
    const username = (email ? email.split('@')[0] : displayName)
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '_');

    const record = await upsertUserRecord({
      uid: decoded.uid,
      username,
      displayName,
      email,
      avatarUrl: decoded.picture ?? null,
    });

    return {
      id: record.id,
      uid: record.uid,
      username: record.username,
      displayName: record.displayName,
      email: record.email,
      avatarUrl: record.avatarUrl,
      provider: 'firebase',
    };
  } catch {
    return null;
  }
}

export async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  const token = header.slice('Bearer '.length).trim();
  const user = await resolveBearerUser(token);
  if (!user) {
    res.status(401).json({ error: 'Invalid or expired session token.' });
    return;
  }
  req.authUser = user;
  next();
}

/**
 * Protects sensitive routes: requires a verified Supabase Auth, Discord, or Firebase account
 * (rejects anonymous web guest sessions with 401 AUTH_REQUIRED).
 */
export async function requireVerifiedAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    res.status(401).json({ code: 'AUTH_REQUIRED', error: 'Authentication required.' });
    return;
  }
  const token = header.slice('Bearer '.length).trim();
  const user = await resolveBearerUser(token);
  if (!user) {
    res.status(401).json({ code: 'AUTH_REQUIRED', error: 'Invalid or expired session token.' });
    return;
  }
  if (user.provider === 'guest') {
    res.status(401).json({
      code: 'AUTH_REQUIRED',
      error: 'Sign in with Supabase Auth or Discord to access this protected route.',
    });
    return;
  }
  req.authUser = user;
  next();
}

export async function optionalAuth(req: AuthedRequest, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    const token = header.slice('Bearer '.length).trim();
    const user = await resolveBearerUser(token);
    if (user) {
      req.authUser = user;
    }
  }
  next();
}
