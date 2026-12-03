import { DiscordSDK, Events } from '@discord/embedded-app-sdk';

export interface DiscordParticipant {
  id: string;
  username: string;
  globalName?: string | null;
  avatar?: string | null;
}

export type DiscordLayoutMode = 'focused' | 'pip' | 'grid';

export interface DiscordActivityContext {
  inDiscord: boolean;
  ready: boolean;
  sdkStatus: 'connected' | 'fallback' | 'standalone';
  platform: 'desktop' | 'mobile' | 'web';
  instanceId: string | null;
  channelId: string | null;
  guildId: string | null;
  interactivePipSupported: boolean;
  interactivePipEnabled: boolean;
  layoutMode: DiscordLayoutMode;
  user: {
    id: string;
    username: string;
    globalName?: string | null;
    avatarUrl?: string | null;
  } | null;
  participants: DiscordParticipant[];
  error: string | null;
}

let activeSdk: DiscordSDK | null = null;
let activeSdkReady = false;

const DISCORD_SESSION_STORAGE_KEY = 'wp_discord_session_token';

export function getSavedDiscordSessionToken(): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const val = window.localStorage.getItem(DISCORD_SESSION_STORAGE_KEY);
    return val && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

export function saveDiscordSessionToken(token: string | null): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (token && token.trim()) {
      window.localStorage.setItem(DISCORD_SESSION_STORAGE_KEY, token.trim());
    } else {
      window.localStorage.removeItem(DISCORD_SESSION_STORAGE_KEY);
    }
  } catch {
    // Ignore storage restriction inside sandboxed environments
  }
}

export function getDiscordProxyPrefix(): string {
  if (typeof window === 'undefined') return '';
  return window.location.pathname.startsWith('/.proxy') ? '/.proxy' : '';
}

export function resolveProxiedPath(path: string): string {
  if (!path.startsWith('/')) return path;
  const prefix = getDiscordProxyPrefix();
  if (!prefix || path.startsWith(`${prefix}/`) || path === prefix) return path;
  return `${prefix}${path}`;
}

export function detectDiscordEnvironment(): {
  inDiscord: boolean;
  platform: 'desktop' | 'mobile' | 'web';
  instanceId: string | null;
  channelId: string | null;
  hostnameClientId: string | null;
} {
  if (typeof window === 'undefined') {
    return {
      inDiscord: false,
      platform: 'web',
      instanceId: null,
      channelId: null,
      hostnameClientId: null,
    };
  }
  const params = new URLSearchParams(window.location.search);
  const frameId = params.get('frame_id');
  const instanceId = params.get('instance_id');
  const channelId = params.get('channel_id');
  const rawPlatform = params.get('platform');
  const hostMatch = window.location.hostname.match(/^(\d+)\.discordsays\.com$/);
  const hostnameClientId = hostMatch ? hostMatch[1] : null;
  const inDiscord = Boolean(frameId && (instanceId || hostnameClientId));
  const platform: 'desktop' | 'mobile' | 'web' =
    rawPlatform === 'mobile'
      ? 'mobile'
      : rawPlatform === 'desktop'
        ? 'desktop'
        : /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)
          ? 'mobile'
          : 'web';

  return { inDiscord, platform, instanceId, channelId, hostnameClientId };
}

export function buildDiscordAvatarUrl(userId: string, avatarHash?: string | null): string | null {
  if (!avatarHash) return null;
  return `https://cdn.discordapp.com/avatars/${userId}/${avatarHash}.png?size=128`;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function resolveDiscordClientId(hostnameClientId: string | null): Promise<string | undefined> {
  const buildClientId = (import.meta.env.VITE_DISCORD_CLIENT_ID as string | undefined)?.trim();
  if (buildClientId) return buildClientId;

  try {
    const resp = await withTimeout(
      fetch(resolveProxiedPath('/api/discord/config')),
      6000,
      'Discord config request timed out.'
    );
    if (resp.ok) {
      const data = (await resp.json()) as { clientId?: string | null };
      if (typeof data.clientId === 'string' && data.clientId.trim()) {
        return data.clientId.trim();
      }
    }
  } catch {
    // Fall back to hostname-derived client ID if config request fails
  }

  return hostnameClientId ?? undefined;
}

export async function initializeDiscordActivity(handlers: {
  onParticipantsUpdate?: (participants: DiscordParticipant[]) => void;
  onLayoutModeUpdate?: (mode: DiscordLayoutMode) => void;
  silentOnly?: boolean;
}): Promise<{
  context: DiscordActivityContext;
  sessionToken?: string;
}> {
  const env = detectDiscordEnvironment();

  if (!env.inDiscord) {
    return {
      context: {
        inDiscord: false,
        ready: true,
        sdkStatus: 'standalone',
        platform: env.platform,
        instanceId: null,
        channelId: null,
        guildId: null,
        interactivePipSupported: env.platform !== 'mobile',
        interactivePipEnabled: false,
        layoutMode: 'focused',
        user: null,
        participants: [],
        error: null,
      },
    };
  }

  const clientId = await resolveDiscordClientId(env.hostnameClientId);
  if (!clientId) {
    return {
      context: {
        inDiscord: true,
        ready: false,
        sdkStatus: 'fallback',
        platform: env.platform,
        instanceId: env.instanceId,
        channelId: env.channelId,
        guildId: null,
        interactivePipSupported: false,
        interactivePipEnabled: false,
        layoutMode: 'focused',
        user: null,
        participants: [],
        error: null,
      },
    };
  }

  let handshakeTimer: ReturnType<typeof setInterval> | null = null;
  try {
    const discordSdk = new DiscordSDK(clientId, { disableConsoleLogOverride: true });
    activeSdk = discordSdk;

    // Ensure targetOrigin is valid when referrer is missing or self-referential (e.g. reload)
    const sdkInternals = discordSdk as unknown as {
      sourceOrigin?: string;
      handshake?: () => void;
    };
    const ref = typeof document !== 'undefined' ? document.referrer : '';
    const isDiscordRef = /^https:\/\/([a-z0-9-]+\.)?discord(app)?\.com\//i.test(ref);
    if (!isDiscordRef) {
      sdkInternals.sourceOrigin = '*';
      sdkInternals.handshake?.();
      handshakeTimer = setInterval(() => {
        sdkInternals.handshake?.();
      }, 1000);
    }

    await withTimeout(
      discordSdk.ready(),
      10000,
      'Discord SDK handshake timed out.'
    );
    if (handshakeTimer) {
      clearInterval(handshakeTimer);
      handshakeTimer = null;
    }
    activeSdkReady = true;

    return await runDiscordSdkAuthFlow(discordSdk, clientId, env, handlers);
  } catch (err) {
    if (handshakeTimer) clearInterval(handshakeTimer);
    return {
      context: {
        inDiscord: true,
        ready: activeSdkReady,
        sdkStatus: 'fallback',
        platform: env.platform,
        instanceId: env.instanceId,
        channelId: env.channelId,
        guildId: null,
        interactivePipSupported: false,
        interactivePipEnabled: false,
        layoutMode: 'focused',
        user: null,
        participants: [],
        error: err instanceof Error ? err.message : 'Discord SDK unavailable.',
      },
    };
  }
}

async function runDiscordSdkAuthFlow(
  discordSdk: DiscordSDK,
  clientId: string,
  env: ReturnType<typeof detectDiscordEnvironment>,
  handlers: {
    onParticipantsUpdate?: (participants: DiscordParticipant[]) => void;
    onLayoutModeUpdate?: (mode: DiscordLayoutMode) => void;
    silentOnly?: boolean;
  }
): Promise<{
  context: DiscordActivityContext;
  sessionToken?: string;
}> {
  let sessionToken: string | undefined;
  let user: DiscordActivityContext['user'] = null;

  // When a verified session is already restored (`silentOnly`), never trigger Discord's OAuth authorize popup/RPC.
  if (!handlers.silentOnly) {
    let code = '';
    try {
      const firstRes = await withTimeout(
        discordSdk.commands.authorize({
          client_id: clientId,
          response_type: 'code',
          scope: ['identify', 'applications.commands'],
        }),
        45000,
        'Discord authorization timed out.'
      );
      code = firstRes.code;
    } catch (authErr) {
      const msg = authErr instanceof Error ? authErr.message : String(authErr ?? '');
      // Do not re-open an OAuth popup if the user explicitly closed/cancelled the authorization window
      if (/cancel|closed|denied/i.test(msg)) {
        throw authErr;
      }
      const fallbackRes = await withTimeout(
        discordSdk.commands.authorize({
          client_id: clientId,
          response_type: 'code',
          scope: ['identify'],
        }),
        45000,
        'Discord authorization timed out.'
      );
      code = fallbackRes.code;
    }

    const tokenRes = await withTimeout(
      fetch(resolveProxiedPath('/api/discord/token'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      }),
      15000,
      'Discord token exchange timed out.'
    );

    if (!tokenRes.ok) {
      const errData = (await tokenRes.json().catch(() => ({}))) as { error?: string };
      throw new Error(
        errData.error || 'Failed to authenticate Discord Activity session with backend.'
      );
    }

    const tokenData = (await tokenRes.json()) as {
      access_token: string;
      sessionToken?: string;
    };
    sessionToken = tokenData.sessionToken;

    const authResult = await withTimeout(
      discordSdk.commands.authenticate({
        access_token: tokenData.access_token,
      }),
      10000,
      'Discord SDK authenticate timed out.'
    );

    user = authResult.user
      ? {
          id: authResult.user.id,
          username: authResult.user.username,
          globalName: authResult.user.global_name ?? authResult.user.username,
          avatarUrl: buildDiscordAvatarUrl(authResult.user.id, authResult.user.avatar),
        }
      : null;
  }

  const interactivePipSupported = env.platform !== 'mobile';
  let interactivePipEnabled = false;
  if (interactivePipSupported) {
    try {
      await withTimeout(
        discordSdk.commands.setConfig({ use_interactive_pip: true }),
        3000,
        'setConfig timed out'
      );
      interactivePipEnabled = true;
    } catch (pipErr) {
      console.warn('Interactive PiP setConfig unsupported in this client:', pipErr);
    }
  }

  let initialParticipants: DiscordParticipant[] = [];
  try {
    const pRes = await withTimeout(
      discordSdk.commands.getInstanceConnectedParticipants(),
      3000,
      'Participants fetch timed out'
    );
    initialParticipants = (pRes.participants ?? []).map((p) => ({
      id: p.id,
      username: p.username,
      globalName: p.global_name,
      avatar: p.avatar,
    }));
  } catch {
    // Optional depending on client version
  }

  void discordSdk
    .subscribe(Events.ACTIVITY_INSTANCE_PARTICIPANTS_UPDATE, (payload) => {
      const list = (payload.participants ?? []).map((p) => ({
        id: p.id,
        username: p.username,
        globalName: p.global_name,
        avatar: p.avatar,
      }));
      handlers.onParticipantsUpdate?.(list);
    })
    .catch(() => {});

  void discordSdk
    .subscribe(Events.ACTIVITY_LAYOUT_MODE_UPDATE, (payload) => {
      const mode: DiscordLayoutMode =
        payload.layout_mode === 1 ? 'pip' : payload.layout_mode === 2 ? 'grid' : 'focused';
      handlers.onLayoutModeUpdate?.(mode);
    })
    .catch(() => {});

  return {
    sessionToken,
    context: {
      inDiscord: true,
      ready: true,
      sdkStatus: 'connected',
      platform: env.platform,
      instanceId: discordSdk.instanceId,
      channelId: discordSdk.channelId,
      guildId: discordSdk.guildId,
      interactivePipSupported,
      interactivePipEnabled,
      layoutMode: 'focused',
      user,
      participants: initialParticipants,
      error: null,
    },
  };
}

export async function openDiscordInviteDialog(): Promise<boolean> {
  if (!activeSdk) return false;
  try {
    await activeSdk.commands.openInviteDialog();
    return true;
  } catch {
    return false;
  }
}

/**
 * Prompts interactive Discord Activity authorization on the already-ready SDK instance
 * if initial boot fell back to guest mode, or re-runs full init if SDK isn't ready yet.
 */
export async function authorizeDiscordInActivity(handlers: {
  onParticipantsUpdate?: (participants: DiscordParticipant[]) => void;
  onLayoutModeUpdate?: (mode: DiscordLayoutMode) => void;
}): Promise<{
  context: DiscordActivityContext;
  sessionToken?: string;
}> {
  const env = detectDiscordEnvironment();
  if (!env.inDiscord) {
    return initializeDiscordActivity(handlers);
  }
  const clientId = await resolveDiscordClientId(env.hostnameClientId);
  if (activeSdk && activeSdkReady && clientId) {
    try {
      return await runDiscordSdkAuthFlow(activeSdk, clientId, env, handlers);
    } catch (err) {
      return {
        context: {
          inDiscord: true,
          ready: true,
          sdkStatus: 'fallback',
          platform: env.platform,
          instanceId: env.instanceId,
          channelId: env.channelId,
          guildId: null,
          interactivePipSupported: false,
          interactivePipEnabled: false,
          layoutMode: 'focused',
          user: null,
          participants: [],
          error: err instanceof Error ? err.message : 'Discord authorization failed.',
        },
      };
    }
  }
  return initializeDiscordActivity(handlers);
}
