import crypto from 'node:crypto';
import type { Request } from 'express';
import { eq } from 'drizzle-orm';
import firebaseConfig from '../../firebase-applet-config.json' with { type: 'json' };
import { db } from '../db/index.ts';
import { googleAccounts } from '../db/schema.ts';
import {
  decryptSecret,
  encryptSecret,
  isSafeMediaUrl,
  type DriveSetupTokenPayload,
} from '../lib/security.ts';
import { detectAudioLanguagesFromTitle } from '../lib/sessionLifecycle.ts';
import {
  fallbackStore,
  isDbConnectionError,
  isUsingFallbackStore,
  markDbFallbackActive,
} from './fallbackStore.ts';
import { fetchGoogleDriveFileMeta, type RawDriveFile } from './driveProxy.ts';
import { hydrateUserFromSupabase } from './auth.ts';
import {
  isSupabaseUsersConfigured,
  sbMarkGoogleAccountExpired,
  sbUpsertGoogleAccount,
} from './supabaseUsers.ts';

export const GOOGLE_LOGIN_SCOPES = ['openid', 'email', 'profile'];
export const GOOGLE_DRIVE_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/drive.readonly',
];

export function resolveGoogleOAuthConfig(): { clientId: string; clientSecret: string } | null {
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export function isGoogleOAuthConfigured(): boolean {
  return resolveGoogleOAuthConfig() !== null;
}

export function resolvePublicAppOrigin(req: Request): string {
  const configured = process.env.APP_URL?.trim();
  if (configured && configured !== 'MY_APP_URL') {
    return configured.replace(/\/$/, '');
  }
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL.trim()}`.replace(/\/$/, '');
  }
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000').split(',')[0].trim();
  return `${proto}://${host}`.replace(/\/$/, '');
}

export function buildGoogleWebsiteLoginUrl(appOrigin: string, stateToken: string): string | null {
  const cfg = resolveGoogleOAuthConfig();
  if (!cfg) return null;
  const redirectUri = `${appOrigin}/auth/google/callback`;
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_LOGIN_SCOPES.join(' '),
    prompt: 'select_account',
    state: stateToken,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export function buildGoogleOAuthAuthorizeUrl(appOrigin: string, stateToken: string): string | null {
  const cfg = resolveGoogleOAuthConfig();
  if (!cfg) return null;
  const redirectUri = `${appOrigin}/auth/google/callback`;
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_DRIVE_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state: stateToken,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export async function exchangeGoogleAuthCode(
  code: string,
  appOrigin: string
): Promise<{
  accessToken: string;
  refreshToken: string | null;
  expiresInSec: number;
  scope: string;
}> {
  const cfg = resolveGoogleOAuthConfig();
  if (!cfg) {
    throw new Error('Server Google OAuth client is not configured.');
  }

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: `${appOrigin}/auth/google/callback`,
      grant_type: 'authorization_code',
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Google token exchange failed (${resp.status}): ${errText.slice(0, 180)}`);
  }

  const data = (await resp.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
  };
  if (!data.access_token) {
    throw new Error('Google did not return an access token.');
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    expiresInSec: data.expires_in ?? 3500,
    scope: data.scope ?? GOOGLE_DRIVE_SCOPES[3],
  };
}

export type GoogleRefreshResult =
  | {
      ok: true;
      accessToken: string;
      refreshToken: string | null;
      expiresInSec: number;
    }
  | {
      ok: false;
      invalidGrant: boolean;
      status: number;
    };

export async function refreshGoogleAccessToken(refreshToken: string): Promise<GoogleRefreshResult> {
  const cfg = resolveGoogleOAuthConfig();
  if (!cfg || !refreshToken) {
    return { ok: false, invalidGrant: true, status: 400 };
  }

  try {
    const resp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
    });
    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      const invalidGrant =
        resp.status === 400 ||
        resp.status === 401 ||
        errBody.toLowerCase().includes('invalid_grant') ||
        errBody.toLowerCase().includes('invalid_token');
      return { ok: false, invalidGrant, status: resp.status };
    }
    const data = (await resp.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      return { ok: false, invalidGrant: false, status: 502 };
    }
    return {
      ok: true,
      accessToken: data.access_token,
      refreshToken: data.refresh_token || null,
      expiresInSec: data.expires_in ?? 3500,
    };
  } catch {
    return { ok: false, invalidGrant: false, status: 502 };
  }
}

export async function revokeGoogleTokenBestEffort(token: string | null | undefined): Promise<void> {
  if (!token || !token.trim()) return;
  try {
    await fetch('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: token.trim() }),
    });
  } catch {
    // Non-fatal: local credentials are always cleared regardless of network reachability
  }
}

export async function fetchGoogleUserInfo(accessToken: string): Promise<{
  sub: string;
  email: string;
  name?: string;
  picture?: string;
}> {
  const resp = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!resp.ok) {
    throw new Error('Unable to read Google profile details.');
  }
  const data = (await resp.json()) as {
    sub?: string;
    email?: string;
    name?: string;
    picture?: string;
  };
  if (!data.email) {
    throw new Error('Google account email permission was not granted.');
  }
  return {
    sub: data.sub || `google:${data.email}`,
    email: data.email.toLowerCase(),
    name: data.name,
    picture: data.picture,
  };
}

const inFlightDriveRefreshes = new Map<
  string,
  Promise<{ accessToken: string; accountId: number | null; email: string | null } | null>
>();

/**
 * Resolves a fresh, valid Google Drive OAuth access token for a user,
 * coalescing concurrent refresh requests, handling refresh-token rotation safely,
 * and marking the Drive connection as `expired` on `invalid_grant` without logging out of Frame Club.
 */
export async function resolveValidDriveAccessToken(
  userId: number,
  preferredAccountId?: number | null,
  forceRefresh = false
): Promise<{ accessToken: string; accountId: number | null; email: string | null } | null> {
  interface CandidateAccount {
    id: number;
    email: string;
    googleSub: string;
    label: string;
    scope: string;
    driveConnected: boolean;
    encryptedAccessToken: string | null;
    encryptedRefreshToken: string | null;
    tokenExpiresAt: Date | null;
    fromPostgres: boolean;
  }

  let user = fallbackStore.getUserById(userId);
  let picked: CandidateAccount | null = null;

  // 1. Check PostgreSQL when DB mode is active
  if (!isUsingFallbackStore()) {
    try {
      const accounts = await db
        .select()
        .from(googleAccounts)
        .where(eq(googleAccounts.userId, userId));
      const dbRow =
        (preferredAccountId ? accounts.find((a) => a.id === preferredAccountId) : null) ??
        accounts.find((a) => a.driveConnected && a.encryptedAccessToken) ??
        null;
      if (dbRow?.driveConnected && dbRow.encryptedAccessToken) {
        let fallbackRefresh: string | null = null;
        if (!dbRow.encryptedRefreshToken) {
          if ((fallbackStore.googleAccounts.get(userId)?.length ?? 0) === 0 && user?.uid && isSupabaseUsersConfigured()) {
            await hydrateUserFromSupabase(user.uid);
          }
          const memMatch = (fallbackStore.googleAccounts.get(userId) ?? []).find(
            (a) => a.email.toLowerCase() === dbRow.email.toLowerCase()
          );
          fallbackRefresh = memMatch?.encryptedRefreshToken ?? null;
        }
        picked = {
          id: dbRow.id,
          email: dbRow.email,
          googleSub: dbRow.googleSub,
          label: dbRow.label || 'Primary Drive',
          scope: dbRow.scope || GOOGLE_DRIVE_SCOPES[3],
          driveConnected: dbRow.driveConnected,
          encryptedAccessToken: dbRow.encryptedAccessToken,
          encryptedRefreshToken: dbRow.encryptedRefreshToken ?? fallbackRefresh,
          tokenExpiresAt: dbRow.tokenExpiresAt ?? null,
          fromPostgres: true,
        };
      }
    } catch (err) {
      if (isDbConnectionError(err)) {
        markDbFallbackActive();
      }
    }
  }

  // 2. Fallback / Supabase hydration if no connected PG account was found
  if (!picked) {
    let list = fallbackStore.googleAccounts.get(userId) ?? [];
    if (list.length === 0 && user?.uid && isSupabaseUsersConfigured()) {
      await hydrateUserFromSupabase(user.uid);
      user = fallbackStore.getUserById(userId);
      list = fallbackStore.googleAccounts.get(userId) ?? [];
    }
    const memRow =
      (preferredAccountId ? list.find((a) => a.id === preferredAccountId) : null) ??
      list.find((a) => a.driveConnected && a.encryptedAccessToken) ??
      null;
    if (memRow?.driveConnected && memRow.encryptedAccessToken) {
      picked = {
        id: memRow.id,
        email: memRow.email,
        googleSub: memRow.googleSub,
        label: memRow.label,
        scope: memRow.scope,
        driveConnected: memRow.driveConnected,
        encryptedAccessToken: memRow.encryptedAccessToken,
        encryptedRefreshToken: memRow.encryptedRefreshToken ?? null,
        tokenExpiresAt: memRow.tokenExpiresAt,
        fromPostgres: false,
      };
    }
  }

  if (!picked?.driveConnected || !picked.encryptedAccessToken) return null;

  const currentToken = decryptSecret(picked.encryptedAccessToken);
  const isNearExpiry =
    forceRefresh ||
    !currentToken ||
    !picked.tokenExpiresAt ||
    picked.tokenExpiresAt.getTime() < Date.now() + 120_000;

  const markExpiredEverywhere = async () => {
    if (picked!.fromPostgres && !isUsingFallbackStore()) {
      try {
        await db
          .update(googleAccounts)
          .set({
            driveConnected: false,
            status: 'expired',
            encryptedAccessToken: null,
            encryptedRefreshToken: null,
            updatedAt: new Date(),
          })
          .where(eq(googleAccounts.id, picked!.id));
      } catch (err) {
        if (isDbConnectionError(err)) markDbFallbackActive();
      }
    }
    fallbackStore.markGoogleAccountExpired(userId, picked!.id);
    if (user && isSupabaseUsersConfigured()) {
      await sbMarkGoogleAccountExpired(user.uid, picked!.email);
    }
  };

  if (isNearExpiry && picked.encryptedRefreshToken) {
    const refreshKey = `${userId}:${picked.email.toLowerCase()}`;
    const existingFlight = inFlightDriveRefreshes.get(refreshKey);
    if (existingFlight) {
      return existingFlight;
    }

    const refreshJob = (async () => {
      try {
        const refreshPlain = decryptSecret(picked!.encryptedRefreshToken!);
        if (!refreshPlain) {
          await markExpiredEverywhere();
          return null;
        }

        const refreshed = await refreshGoogleAccessToken(refreshPlain);
        if (refreshed.ok) {
          const encNew = encryptSecret(refreshed.accessToken);
          // Never overwrite a valid existing refresh token with null/empty if Google omits rotation
          const nextEncryptedRefresh = refreshed.refreshToken
            ? encryptSecret(refreshed.refreshToken)
            : picked!.encryptedRefreshToken;
          const nextExpiresAt = new Date(Date.now() + refreshed.expiresInSec * 1000);

          if (picked!.fromPostgres && !isUsingFallbackStore()) {
            try {
              await db
                .update(googleAccounts)
                .set({
                  encryptedAccessToken: encNew,
                  encryptedRefreshToken: nextEncryptedRefresh,
                  tokenExpiresAt: nextExpiresAt,
                  driveConnected: true,
                  status: 'connected',
                  updatedAt: new Date(),
                })
                .where(eq(googleAccounts.id, picked!.id));
            } catch (err) {
              if (isDbConnectionError(err)) markDbFallbackActive();
            }
          }

          fallbackStore.upsertGoogleAccount(
            userId,
            picked!.email,
            picked!.googleSub,
            encNew,
            picked!.label,
            {
              encryptedRefreshToken: nextEncryptedRefresh,
              expiresInSec: refreshed.expiresInSec,
              scope: picked!.scope,
            }
          );

          if (user && isSupabaseUsersConfigured()) {
            await sbUpsertGoogleAccount({
              uid: user.uid,
              username: user.username,
              displayName: user.displayName,
              email: user.email,
              avatarUrl: user.avatarUrl,
              driveEmail: picked!.email,
              googleSub: picked!.googleSub,
              label: picked!.label,
              scope: picked!.scope,
              encryptedAccessToken: encNew,
              encryptedRefreshToken: nextEncryptedRefresh,
              expiresInSec: refreshed.expiresInSec,
            });
          }
          return { accessToken: refreshed.accessToken, accountId: picked!.id, email: picked!.email };
        }

        if (!refreshed.ok && refreshed.invalidGrant) {
          console.warn(
            `Google Drive refresh token revoked/invalid for userId=${userId} accountId=${picked!.id} status=${refreshed.status}`
          );
          await markExpiredEverywhere();
          return null;
        }

        return currentToken && !forceRefresh
          ? { accessToken: currentToken, accountId: picked!.id, email: picked!.email }
          : null;
      } finally {
        inFlightDriveRefreshes.delete(refreshKey);
      }
    })();

    inFlightDriveRefreshes.set(refreshKey, refreshJob);
    return refreshJob;
  }

  if (forceRefresh && !picked.encryptedRefreshToken) {
    // Short-lived token expired without an offline refresh token -> mark expired so UI shows Reauthorize button
    await markExpiredEverywhere();
    return null;
  }

  if (!currentToken) return null;
  return { accessToken: currentToken, accountId: picked.id, email: picked.email };
}

export async function validateDriveSourceAccess(
  userId: number,
  preferredAccountId: number | null | undefined,
  driveFileId: string
): Promise<
  | {
      ok: true;
      status: 'connected';
      accessToken: string;
      accountId: number | null;
      email: string | null;
      meta: RawDriveFile;
    }
  | {
      ok: false;
      status: 'disconnected' | 'error';
      error: string;
    }
> {
  const resolved = await resolveValidDriveAccessToken(userId, preferredAccountId, false);
  if (!resolved) {
    return {
      ok: false,
      status: 'disconnected',
      error:
        'Unable to stream this Google Drive file. Please verify that the publisher\'s Google Drive is still connected.',
    };
  }
  try {
    const meta = await fetchGoogleDriveFileMeta(resolved.accessToken, driveFileId);
    if (meta.capabilities?.canDownload === false) {
      return {
        ok: false,
        status: 'error',
        error: 'Google Drive file permissions prevent downloading or streaming this file.',
      };
    }
    return {
      ok: true,
      status: 'connected',
      accessToken: resolved.accessToken,
      accountId: resolved.accountId,
      email: resolved.email,
      meta,
    };
  } catch {
    // Attempt a single forced token refresh in case the access token was revoked server-side
    const refreshed = await resolveValidDriveAccessToken(userId, resolved.accountId, true);
    if (!refreshed) {
      return {
        ok: false,
        status: 'disconnected',
        error:
          'Unable to stream this Google Drive file. Please verify that the publisher\'s Google Drive is still connected.',
      };
    }
    try {
      const meta = await fetchGoogleDriveFileMeta(refreshed.accessToken, driveFileId);
      if (meta.capabilities?.canDownload === false) {
        return {
          ok: false,
          status: 'error',
          error: 'Google Drive file permissions prevent downloading or streaming this file.',
        };
      }
      return {
        ok: true,
        status: 'connected',
        accessToken: refreshed.accessToken,
        accountId: refreshed.accountId,
        email: refreshed.email,
        meta,
      };
    } catch {
      return {
        ok: false,
        status: 'disconnected',
        error:
          'Unable to stream this Google Drive file. Please verify that the publisher\'s Google Drive is still connected.',
      };
    }
  }
}

export function publishDriveFileInStore(input: {
  meta: RawDriveFile;
  ownerUserId: number;
  publisherName: string;
  googleAccountId: number | null;
  title: string;
  description: string;
  genre?: string;
  visibility?: 'public' | 'unlisted' | 'private';
  customPosterUrl?: string | null;
  audioTracks?: string[];
}) {
  const durationSec = input.meta.videoMediaMetadata?.durationMillis
    ? Math.max(1, Math.round(Number(input.meta.videoMediaMetadata.durationMillis) / 1000))
    : 1800;
  const height = input.meta.videoMediaMetadata?.height ?? 0;
  const qualityLabel =
    height >= 2160 ? '4K UHD' : height >= 1080 ? '1080p HD' : height >= 720 ? '720p HD' : 'HD Stream';
  const mediaFormat = input.meta.mimeType
    ? input.meta.mimeType.replace('video/', '').toUpperCase()
    : 'MP4';

  const safePoster =
    (input.customPosterUrl && isSafeMediaUrl(input.customPosterUrl) ? input.customPosterUrl : null) ??
    (input.meta.thumbnailLink && isSafeMediaUrl(input.meta.thumbnailLink)
      ? `/api/media/image?url=${encodeURIComponent(input.meta.thumbnailLink)}`
      : null) ??
    '';

  const slugBase = input.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 48);
  const slug = `${slugBase || 'film'}-${crypto.randomBytes(3).toString('hex')}`;

  const driveRecord = fallbackStore.upsertDriveFile({
    ownerUserId: input.ownerUserId,
    googleAccountId: input.googleAccountId,
    driveFileId: input.meta.id,
    name: input.meta.name,
    mimeType: input.meta.mimeType,
    sizeBytes: input.meta.size ?? '0',
    durationSec,
    thumbnailUrl: input.meta.thumbnailLink ?? null,
    driveCreatedTime: input.meta.createdTime ?? null,
    canDownload: true,
    sharingAuthorized: true,
  });

  const movie = fallbackStore.publishDriveMovie({
    slug,
    title: input.title,
    description: input.description,
    genre: (input.genre || 'Independent').slice(0, 32),
    releaseYear: new Date().getFullYear(),
    durationSec,
    posterUrl: safePoster,
    backdropUrl: safePoster,
    sourceType: 'drive',
    driveFileRecordId: driveRecord.id,
    publisherUserId: input.ownerUserId,
    publisherName: input.publisherName,
    visibility: input.visibility ?? 'public',
    sharingConsentConfirmed: true,
    mediaFormat,
    qualityLabel,
    audioTracks:
      input.audioTracks && input.audioTracks.length > 0
        ? input.audioTracks
        : detectAudioLanguagesFromTitle(`${input.title} ${input.meta.name}`),
    subtitleTracks: [],
  });

  return fallbackStore.formatMovieItem(movie, input.ownerUserId);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Renders the external-browser Google Drive Setup & Publisher portal (`/drive-setup?token=...`)
 * sent to users via the Discord Bot Components V2 DM.
 */
export function renderDriveSetupHtml(input: {
  token: string;
  payload: DriveSetupTokenPayload;
  appOrigin: string;
  googleAuthorizeUrl: string | null;
  connectedEmails: string[];
  errorMessage?: string | null;
  connectedJustNow?: boolean;
}): string {
  const displayName = escapeHtml(input.payload.displayName || 'Watch Party Member');
  const connectedList = input.connectedEmails.length
    ? input.connectedEmails.map((e) => `<li><code>${escapeHtml(e)}</code></li>`).join('')
    : '<li>No Google Drive account connected yet.</li>';

  const primaryConnectHtml = input.googleAuthorizeUrl
    ? `<a href="${escapeHtml(input.googleAuthorizeUrl)}" class="btn btn-primary">Connect Google Drive (OAuth2)</a>`
    : `<button id="firebase-connect-btn" class="btn btn-primary" type="button">Connect Google Drive</button>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Watch Party — Google Drive Setup</title>
  <style>
    body { margin: 0; font-family: Inter, system-ui, sans-serif; background: #FBF7EE; color: #1C1917; padding: 24px 16px; }
    .wrap { max-width: 780px; margin: 0 auto; }
    .card { background: #FFFDF8; border: 2px solid #1C1917; border-radius: 18px; padding: 22px; box-shadow: 4px 4px 0 #1C1917; margin-bottom: 18px; }
    h1 { margin: 0 0 8px; font-size: 24px; }
    h2 { margin: 0 0 10px; font-size: 18px; }
    p { margin: 6px 0; line-height: 1.5; color: #57534E; font-size: 14px; }
    .badge { display: inline-block; background: #F3ECDE; border: 1.5px solid #1C1917; border-radius: 999px; padding: 4px 12px; font-size: 12px; font-weight: 700; margin-bottom: 12px; }
    .btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; border: 2px solid #1C1917; border-radius: 12px; padding: 10px 18px; font-weight: 700; font-size: 14px; cursor: pointer; text-decoration: none; color: #1C1917; background: #F3ECDE; box-shadow: 2px 2px 0 #1C1917; }
    .btn-primary { background: #E04332; color: #FFFDF8; }
    .btn-mustard { background: #F4B83A; color: #1C1917; }
    .row { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 14px; align-items: center; }
    .alert { background: #FEE2E2; border: 1.5px solid #B91C1C; color: #7F1D1D; border-radius: 12px; padding: 10px 14px; font-size: 13px; margin-top: 10px; }
    .ok { background: #DCFCE7; border: 1.5px solid #15803D; color: #14532D; border-radius: 12px; padding: 10px 14px; font-size: 13px; margin-top: 10px; }
    .files { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; margin-top: 14px; }
    .file-card { border: 1.5px solid #1C1917; border-radius: 12px; padding: 12px; background: #FBF7EE; }
    .file-title { font-weight: 700; font-size: 13px; margin-bottom: 4px; word-break: break-word; }
    .muted { font-size: 12px; color: #57534E; }
    input, select { width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 10px; border: 1.5px solid #1C1917; margin-top: 6px; font-size: 13px; background: #fff; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="badge">Discord User Setup · ${displayName}</div>
      <h1>Connect Google Drive for Watch Party</h1>
      <p>Authorize read-only Google Drive access in your browser so you can publish your Drive videos directly to Watch Party and your Discord Bot.</p>
      ${input.connectedJustNow ? '<div class="ok">Google Drive connected! Your encrypted session is saved to Supabase user storage and your Discord Bot DM has been updated.</div>' : ''}
      ${input.errorMessage ? `<div class="alert">${escapeHtml(input.errorMessage)}</div>` : ''}
      <p style="margin-top:12px;font-weight:700;color:#1C1917;">Connected Accounts:</p>
      <ul style="margin:6px 0 0 18px;padding:0;font-size:13px;">${connectedList}</ul>
      <div class="row">
        ${primaryConnectHtml}
        <button id="load-files-btn" class="btn btn-mustard" type="button">Load My Drive Videos</button>
        <a href="${escapeHtml(input.appOrigin)}" class="btn">Back to Watch Party</a>
      </div>
      <div id="status-msg" class="muted" style="margin-top:10px;"></div>
    </div>

    <div class="card" id="files-section" style="display:none;">
      <h2>Publish a Video from Google Drive</h2>
      <p>Select a video file from your connected Google Drive to make it available in Watch Party &amp; Discord Bot commands.</p>
      <div id="files-grid" class="files"></div>
    </div>
  </div>

  <script type="module">
    const setupToken = ${JSON.stringify(input.token)};
    const firebaseCfg = ${JSON.stringify({
      apiKey: firebaseConfig.apiKey,
      authDomain: firebaseConfig.authDomain,
      projectId: firebaseConfig.projectId,
      appId: firebaseConfig.appId,
    })};

    const statusEl = document.getElementById('status-msg');
    const filesSection = document.getElementById('files-section');
    const filesGrid = document.getElementById('files-grid');

    async function loadDriveFiles() {
      statusEl.textContent = 'Loading videos from Google Drive...';
      try {
        const resp = await fetch('/api/google/drive-setup/files?token=' + encodeURIComponent(setupToken));
        const data = await resp.json();
        if (!resp.ok) {
          statusEl.textContent = data.error || 'Connect your Google Drive account first.';
          return;
        }
        filesSection.style.display = 'block';
        if (!data.files || data.files.length === 0) {
          filesGrid.innerHTML = '<p class="muted">No video files found in this Google Drive.</p>';
          statusEl.textContent = 'Loaded 0 video files.';
          return;
        }
        statusEl.textContent = 'Loaded ' + data.files.length + ' Drive video(s).';
        filesGrid.innerHTML = '';
        for (const f of data.files) {
          const card = document.createElement('div');
          card.className = 'file-card';
          card.innerHTML =
            '<div class="file-title"></div>' +
            '<div class="muted">' + (f.mimeType || 'video') + '</div>' +
            '<div style="margin-top:8px;"></div>';
          card.querySelector('.file-title').textContent = f.name;
          const btn = document.createElement('button');
          btn.className = 'btn btn-primary';
          btn.style.width = '100%';
          btn.style.fontSize = '12px';
          btn.style.padding = '7px 10px';
          btn.textContent = f.publishedMovieId ? 'Already Published' : 'Publish to Watch Party';
          btn.disabled = Boolean(f.publishedMovieId);
          btn.onclick = async () => {
            btn.disabled = true;
            btn.textContent = 'Publishing...';
            const pubResp = await fetch('/api/google/drive-setup/publish', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                token: setupToken,
                driveFileId: f.driveFileId,
                title: f.name.replace(/\\.[^.]+$/, ''),
                genre: 'Independent',
                visibility: 'public'
              })
            });
            const pubData = await pubResp.json();
            if (!pubResp.ok) {
              btn.disabled = false;
              btn.textContent = 'Retry Publish';
              statusEl.textContent = pubData.error || 'Publish failed.';
              return;
            }
            btn.textContent = 'Published!';
            statusEl.textContent = 'Published "' + pubData.movie.title + '" and sent confirmation to your Discord DM.';
          };
          card.lastElementChild.appendChild(btn);
          filesGrid.appendChild(card);
        }
      } catch (err) {
        statusEl.textContent = 'Failed to fetch Drive files.';
      }
    }

    document.getElementById('load-files-btn')?.addEventListener('click', loadDriveFiles);

    const fbBtn = document.getElementById('firebase-connect-btn');
    if (fbBtn) {
      fbBtn.addEventListener('click', async () => {
        statusEl.textContent = 'Opening Google Drive authorization popup...';
        try {
          const [{ initializeApp, getApps }, { getAuth, GoogleAuthProvider, signInWithPopup }] = await Promise.all([
            import('https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js'),
            import('https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js'),
          ]);
          const app = getApps().length ? getApps()[0] : initializeApp(firebaseCfg);
          const auth = getAuth(app);
          const provider = new GoogleAuthProvider();
          provider.addScope('https://www.googleapis.com/auth/drive.readonly');
          provider.setCustomParameters({ prompt: 'select_account' });
          const res = await signInWithPopup(auth, provider);
          const cred = GoogleAuthProvider.credentialFromResult(res);
          const accessToken = cred && cred.accessToken;
          if (!accessToken) {
            statusEl.textContent = 'Google Drive permission was not granted.';
            return;
          }
          const saveResp = await fetch('/api/google/drive-setup/complete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              token: setupToken,
              driveAccessToken: accessToken,
              email: res.user.email,
              googleSub: res.user.uid
            })
          });
          const saveJson = await saveResp.json();
          if (!saveResp.ok) {
            statusEl.textContent = saveJson.error || 'Unable to save Google Drive session.';
            return;
          }
          statusEl.textContent = 'Google Drive connected! Loading your videos...';
          await loadDriveFiles();
        } catch (err) {
          statusEl.textContent = (err && err.message) ? err.message : 'Google sign-in popup was closed or blocked.';
        }
      });
    }

    if (${JSON.stringify(Boolean(input.connectedJustNow) || input.connectedEmails.length > 0)}) {
      void loadDriveFiles();
    }
  </script>
</body>
</html>`;
}
