/**
 * Supabase User-Only Persistence Layer
 *
 * Strictly persists ONLY user profiles, linked Discord accounts / DM authorization status,
 * and encrypted Google Drive OAuth credentials (`wp_users`, `wp_discord_accounts`, `wp_google_accounts`).
 * Movies, watch rooms, and chat messages are intentionally never written to Supabase.
 */

export interface SbUserRow {
  id: number;
  auth_user_id?: string | null;
  uid: string;
  username: string;
  display_name: string;
  email: string | null;
  avatar_url: string | null;
  role: string;
  dm_authorized: boolean;
  custom_music_preference?: string | null;
  last_seen_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface SbDiscordAccountRow {
  id: number;
  user_id: number;
  discord_user_id: string;
  username: string;
  global_name: string | null;
  avatar_hash: string | null;
  encrypted_access_token: string | null;
  token_expires_at: string | null;
  dm_authorized: boolean;
  updated_at: string;
}

export interface SbGoogleAccountRow {
  id: number;
  user_id: number;
  google_sub: string;
  email: string;
  label: string;
  scope: string;
  encrypted_access_token: string | null;
  encrypted_refresh_token: string | null;
  token_expires_at: string | null;
  drive_connected: boolean;
  status: 'connected' | 'expired' | 'disconnected';
  updated_at: string;
}

function getSupabaseConfig(): { url: string; secretKey: string } | null {
  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim().replace(/\/$/, '');
  const secretKey = (
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    ''
  ).trim();
  if (!url || !secretKey) return null;
  return { url, secretKey };
}

export function isSupabaseUsersConfigured(): boolean {
  return getSupabaseConfig() !== null;
}

export type SbDetailedResult<T> =
  | { ok: true; status: number; data: T | null }
  | { ok: false; status: number; code?: string; message: string };

export async function sbRequestDetailed<T>(
  pathWithQuery: string,
  init: RequestInit & { prefer?: string; suppressNotFoundLog?: boolean } = {}
): Promise<SbDetailedResult<T>> {
  const cfg = getSupabaseConfig();
  if (!cfg) {
    return { ok: false, status: 503, code: 'SUPABASE_NOT_CONFIGURED', message: 'Supabase configuration is missing.' };
  }

  const headers: Record<string, string> = {
    apikey: cfg.secretKey,
    Authorization: `Bearer ${cfg.secretKey}`,
    'Content-Type': 'application/json',
    ...(init.prefer ? { Prefer: init.prefer } : {}),
    ...(init.headers as Record<string, string> | undefined),
  };

  try {
    const resp = await fetch(`${cfg.url}/rest/v1/${pathWithQuery}`, {
      ...init,
      headers,
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      let parsedCode: string | undefined;
      try {
        const parsed = JSON.parse(errText) as { code?: string };
        parsedCode = parsed.code;
      } catch {
        // non-json error body
      }
      const suppressExpected =
        init.suppressNotFoundLog &&
        (resp.status === 404 || errText.includes('PGRST205') || errText.includes('PGRST204'));
      if (!suppressExpected) {
        console.error(`Supabase REST ${resp.status} (${pathWithQuery}): ${errText.slice(0, 260)}`);
      }
      return {
        ok: false,
        status: resp.status,
        code: parsedCode,
        message: errText.slice(0, 260) || `Supabase REST ${resp.status}`,
      };
    }
    const text = await resp.text();
    if (!text) return { ok: true, status: resp.status, data: null };
    return { ok: true, status: resp.status, data: JSON.parse(text) as T };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Supabase network failure';
    console.error(`Supabase request error (${pathWithQuery}):`, err);
    return { ok: false, status: 502, code: 'SUPABASE_NETWORK_ERROR', message };
  }
}

export async function sbRequest<T>(
  pathWithQuery: string,
  init: RequestInit & { prefer?: string; suppressNotFoundLog?: boolean } = {}
): Promise<T | null> {
  const res = await sbRequestDetailed<T>(pathWithQuery, init);
  return res.ok ? res.data : null;
}

export async function sbUpsertUser(input: {
  uid: string;
  authUserId?: string | null;
  username: string;
  displayName: string;
  email?: string | null;
  avatarUrl?: string | null;
  dmAuthorized?: boolean;
}): Promise<SbUserRow | null> {
  const nowIso = new Date().toISOString();
  const payload: Record<string, unknown> = {
    uid: input.uid,
    username: input.username,
    display_name: input.displayName,
    last_seen_at: nowIso,
    updated_at: nowIso,
  };
  if (input.authUserId !== undefined) payload.auth_user_id = input.authUserId;
  if (input.email !== undefined) payload.email = input.email;
  if (input.avatarUrl !== undefined) payload.avatar_url = input.avatarUrl;
  if (input.dmAuthorized !== undefined) payload.dm_authorized = input.dmAuthorized;

  let res = await sbRequestDetailed<SbUserRow[]>('wp_users?on_conflict=uid', {
    method: 'POST',
    prefer: 'resolution=merge-duplicates,return=representation',
    suppressNotFoundLog: true,
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    // Graceful fallback if last_seen_at column has not been migrated in Supabase yet
    delete payload.last_seen_at;
    res = await sbRequestDetailed<SbUserRow[]>('wp_users?on_conflict=uid', {
      method: 'POST',
      prefer: 'resolution=merge-duplicates,return=representation',
      body: JSON.stringify(payload),
    });
  }
  return res.ok ? (res.data?.[0] ?? null) : null;
}

const lastSeenTouchCache = new Map<string, number>();

export async function sbTouchUserLastSeen(uid: string): Promise<void> {
  if (!uid || !isSupabaseUsersConfigured()) return;
  const now = Date.now();
  const prev = lastSeenTouchCache.get(uid) ?? 0;
  if (now - prev < 10 * 60 * 1000) return;
  lastSeenTouchCache.set(uid, now);
  const nowIso = new Date(now).toISOString();
  await sbRequest(`wp_users?uid=eq.${encodeURIComponent(uid)}`, {
    method: 'PATCH',
    prefer: 'return=minimal',
    suppressNotFoundLog: true,
    body: JSON.stringify({
      last_seen_at: nowIso,
      updated_at: nowIso,
    }),
  });
}

export async function sbUpdateUserProfileFields(
  uid: string,
  fields: { displayName?: string; customMusicPreference?: string | null }
): Promise<void> {
  const payload: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };
  if (fields.displayName !== undefined) payload.display_name = fields.displayName;
  if (fields.customMusicPreference !== undefined) {
    payload.custom_music_preference = fields.customMusicPreference;
  }
  await sbRequest(`wp_users?uid=eq.${encodeURIComponent(uid)}`, {
    method: 'PATCH',
    prefer: 'return=minimal',
    suppressNotFoundLog: true,
    body: JSON.stringify(payload),
  });
}

export async function sbUpdateUserDisplayName(uid: string, displayName: string): Promise<void> {
  await sbRequest(`wp_users?uid=eq.${encodeURIComponent(uid)}`, {
    method: 'PATCH',
    prefer: 'return=minimal',
    body: JSON.stringify({
      display_name: displayName,
      updated_at: new Date().toISOString(),
    }),
  });
}

export async function sbGetUserByUid(uid: string): Promise<{
  user: SbUserRow;
  discordAccount: SbDiscordAccountRow | null;
  googleAccounts: SbGoogleAccountRow[];
} | null> {
  const users = await sbRequest<SbUserRow[]>(
    `wp_users?uid=eq.${encodeURIComponent(uid)}&limit=1`,
    { method: 'GET' }
  );
  const user = users?.[0];
  if (!user) return null;

  const [discordRows, googleRows] = await Promise.all([
    sbRequest<SbDiscordAccountRow[]>(
      `wp_discord_accounts?user_id=eq.${user.id}&limit=1`,
      { method: 'GET' }
    ),
    sbRequest<SbGoogleAccountRow[]>(
      `wp_google_accounts?user_id=eq.${user.id}&order=id.asc`,
      { method: 'GET' }
    ),
  ]);

  return {
    user,
    discordAccount: discordRows?.[0] ?? null,
    googleAccounts: googleRows ?? [],
  };
}

export async function sbGetUserByDiscordId(discordUserId: string): Promise<{
  user: SbUserRow;
  discordAccount: SbDiscordAccountRow;
  googleAccounts: SbGoogleAccountRow[];
} | null> {
  const discordRows = await sbRequest<SbDiscordAccountRow[]>(
    `wp_discord_accounts?discord_user_id=eq.${encodeURIComponent(discordUserId)}&limit=1`,
    { method: 'GET' }
  );
  const dAcc = discordRows?.[0];
  if (!dAcc) return null;

  const [users, googleRows] = await Promise.all([
    sbRequest<SbUserRow[]>(`wp_users?id=eq.${dAcc.user_id}&limit=1`, { method: 'GET' }),
    sbRequest<SbGoogleAccountRow[]>(
      `wp_google_accounts?user_id=eq.${dAcc.user_id}&order=id.asc`,
      { method: 'GET' }
    ),
  ]);
  const user = users?.[0];
  if (!user) return null;

  return {
    user,
    discordAccount: dAcc,
    googleAccounts: googleRows ?? [],
  };
}

export async function sbUpsertDiscordAccount(input: {
  uid: string;
  username: string;
  displayName: string;
  avatarUrl?: string | null;
  discordUserId: string;
  discordUsername: string;
  globalName: string | null;
  avatarHash: string | null;
  encryptedAccessToken?: string | null;
  expiresInSec?: number;
  dmAuthorized?: boolean;
}): Promise<SbDiscordAccountRow | null> {
  const sbUser = await sbUpsertUser({
    uid: input.uid,
    username: input.username,
    displayName: input.displayName,
    avatarUrl: input.avatarUrl,
    dmAuthorized: input.dmAuthorized,
  });
  if (!sbUser) return null;

  const payload: Record<string, unknown> = {
    user_id: sbUser.id,
    discord_user_id: input.discordUserId,
    username: input.discordUsername,
    global_name: input.globalName,
    avatar_hash: input.avatarHash,
    updated_at: new Date().toISOString(),
  };
  if (input.encryptedAccessToken !== undefined) {
    payload.encrypted_access_token = input.encryptedAccessToken;
  }
  if (input.expiresInSec !== undefined) {
    payload.token_expires_at = new Date(Date.now() + input.expiresInSec * 1000).toISOString();
  }
  if (input.dmAuthorized !== undefined) {
    payload.dm_authorized = input.dmAuthorized;
  }

  const rows = await sbRequest<SbDiscordAccountRow[]>(
    'wp_discord_accounts?on_conflict=discord_user_id',
    {
      method: 'POST',
      prefer: 'resolution=merge-duplicates,return=representation',
      body: JSON.stringify(payload),
    }
  );
  return rows?.[0] ?? null;
}

export async function sbSetDiscordDmAuthorized(
  discordUserId: string,
  authorized: boolean
): Promise<void> {
  const now = new Date().toISOString();
  await Promise.all([
    sbRequest(`wp_discord_accounts?discord_user_id=eq.${encodeURIComponent(discordUserId)}`, {
      method: 'PATCH',
      prefer: 'return=minimal',
      body: JSON.stringify({ dm_authorized: authorized, updated_at: now }),
    }),
    sbRequest(`wp_users?uid=eq.${encodeURIComponent(`discord:${discordUserId}`)}`, {
      method: 'PATCH',
      prefer: 'return=minimal',
      body: JSON.stringify({ dm_authorized: authorized, updated_at: now }),
    }),
  ]);
}

export async function sbUpsertGoogleAccount(input: {
  uid: string;
  username: string;
  displayName: string;
  email?: string | null;
  avatarUrl?: string | null;
  driveEmail: string;
  googleSub: string;
  label?: string;
  scope?: string;
  encryptedAccessToken: string;
  encryptedRefreshToken?: string | null;
  expiresInSec?: number;
}): Promise<SbGoogleAccountRow | null> {
  const sbUser = await sbUpsertUser({
    uid: input.uid,
    username: input.username,
    displayName: input.displayName,
    email: input.email,
    avatarUrl: input.avatarUrl,
  });
  if (!sbUser) return null;

  const payload: Record<string, unknown> = {
    user_id: sbUser.id,
    google_sub: input.googleSub,
    email: input.driveEmail.toLowerCase(),
    label: input.label || 'Primary Drive',
    scope: input.scope || 'https://www.googleapis.com/auth/drive.readonly',
    encrypted_access_token: input.encryptedAccessToken,
    token_expires_at: new Date(Date.now() + (input.expiresInSec ?? 3300) * 1000).toISOString(),
    drive_connected: true,
    status: 'connected',
    updated_at: new Date().toISOString(),
  };
  if (input.encryptedRefreshToken) {
    payload.encrypted_refresh_token = input.encryptedRefreshToken;
  }

  const rows = await sbRequest<SbGoogleAccountRow[]>(
    'wp_google_accounts?on_conflict=user_id,email',
    {
      method: 'POST',
      prefer: 'resolution=merge-duplicates,return=representation',
      body: JSON.stringify(payload),
    }
  );
  return rows?.[0] ?? null;
}

export async function sbDisconnectGoogleAccounts(
  uid: string,
  driveEmail?: string
): Promise<void> {
  const users = await sbRequest<SbUserRow[]>(
    `wp_users?uid=eq.${encodeURIComponent(uid)}&limit=1`,
    { method: 'GET' }
  );
  const sbUser = users?.[0];
  if (!sbUser) return;

  const filter = driveEmail
    ? `wp_google_accounts?user_id=eq.${sbUser.id}&email=eq.${encodeURIComponent(driveEmail.toLowerCase())}`
    : `wp_google_accounts?user_id=eq.${sbUser.id}`;

  await sbRequest(filter, {
    method: 'PATCH',
    prefer: 'return=minimal',
    body: JSON.stringify({
      drive_connected: false,
      status: 'disconnected',
      encrypted_access_token: null,
      encrypted_refresh_token: null,
      updated_at: new Date().toISOString(),
    }),
  });
}

export async function sbMarkGoogleAccountExpired(
  uid: string,
  driveEmail?: string
): Promise<void> {
  const users = await sbRequest<SbUserRow[]>(
    `wp_users?uid=eq.${encodeURIComponent(uid)}&limit=1`,
    { method: 'GET' }
  );
  const sbUser = users?.[0];
  if (!sbUser) return;

  const filter = driveEmail
    ? `wp_google_accounts?user_id=eq.${sbUser.id}&email=eq.${encodeURIComponent(driveEmail.toLowerCase())}`
    : `wp_google_accounts?user_id=eq.${sbUser.id}`;

  await sbRequest(filter, {
    method: 'PATCH',
    prefer: 'return=minimal',
    body: JSON.stringify({
      drive_connected: false,
      status: 'expired',
      encrypted_access_token: null,
      encrypted_refresh_token: null,
      updated_at: new Date().toISOString(),
    }),
  });
}

export async function sbListConnectedGoogleOwnerUids(): Promise<Set<string>> {
  const rows = await sbRequest<Array<{ user_id: number; drive_connected: boolean; status: string }>>(
    'wp_google_accounts?drive_connected=eq.true&status=eq.connected&select=user_id,drive_connected,status',
    { method: 'GET', suppressNotFoundLog: true }
  );
  if (!rows || rows.length === 0) return new Set();
  const ids = Array.from(new Set(rows.map((r) => r.user_id)));
  const userRows = await sbRequest<Array<{ id: number; uid: string }>>(
    `wp_users?id=in.(${ids.join(',')})&select=id,uid`,
    { method: 'GET', suppressNotFoundLog: true }
  );
  return new Set((userRows ?? []).map((u) => u.uid));
}
