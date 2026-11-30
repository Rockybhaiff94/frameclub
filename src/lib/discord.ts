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

export function detectDiscordEnvironment(): {
  inDiscord: boolean;
  platform: 'desktop' | 'mobile' | 'web';
  instanceId: string | null;
  channelId: string | null;
} {
  if (typeof window === 'undefined') {
    return { inDiscord: false, platform: 'web', instanceId: null, channelId: null };
  }
  const params = new URLSearchParams(window.location.search);
  const frameId = params.get('frame_id');
  const instanceId = params.get('instance_id');
  const channelId = params.get('channel_id');
  const rawPlatform = params.get('platform');
  const inDiscord = Boolean(frameId && instanceId);
  const platform: 'desktop' | 'mobile' | 'web' =
    rawPlatform === 'mobile'
      ? 'mobile'
      : rawPlatform === 'desktop'
        ? 'desktop'
        : /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)
          ? 'mobile'
          : 'web';

  return { inDiscord, platform, instanceId, channelId };
}

export function buildDiscordAvatarUrl(userId: string, avatarHash?: string | null): string | null {
  if (!avatarHash) return null;
  return `https://cdn.discordapp.com/avatars/${userId}/${avatarHash}.png?size=128`;
}

export async function initializeDiscordActivity(handlers: {
  onParticipantsUpdate?: (participants: DiscordParticipant[]) => void;
  onLayoutModeUpdate?: (mode: DiscordLayoutMode) => void;
}): Promise<{
  context: DiscordActivityContext;
  sessionToken?: string;
}> {
  const env = detectDiscordEnvironment();
  const clientId = import.meta.env.VITE_DISCORD_CLIENT_ID as string | undefined;

  if (!env.inDiscord) {
    return {
      context: {
        inDiscord: false,
        ready: true,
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

  if (!clientId) {
    return {
      context: {
        inDiscord: true,
        ready: false,
        platform: env.platform,
        instanceId: env.instanceId,
        channelId: env.channelId,
        guildId: null,
        interactivePipSupported: false,
        interactivePipEnabled: false,
        layoutMode: 'focused',
        user: null,
        participants: [],
        error: 'VITE_DISCORD_CLIENT_ID is not configured for this Discord Activity.',
      },
    };
  }

  try {
    const discordSdk = new DiscordSDK(clientId);
    activeSdk = discordSdk;
    await discordSdk.ready();

    // Interactive PiP is supported on Discord Desktop; mobile requires explicit fallback.
    const interactivePipSupported = env.platform !== 'mobile';
    let interactivePipEnabled = false;
    if (interactivePipSupported) {
      try {
        await discordSdk.commands.setConfig({ use_interactive_pip: true });
        interactivePipEnabled = true;
      } catch (pipErr) {
        console.warn('Interactive PiP setConfig unsupported in this client:', pipErr);
      }
    }

    // Authorize through Discord Embedded App SDK -> exchange code securely on server
    const { code } = await discordSdk.commands.authorize({
      client_id: clientId,
      response_type: 'code',
      state: '',
      prompt: 'none',
      scope: ['identify', 'guilds'],
    });

    const tokenRes = await fetch('/api/discord/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });

    if (!tokenRes.ok) {
      throw new Error('Failed to authenticate Discord Activity session with backend.');
    }

    const tokenData = (await tokenRes.json()) as {
      access_token: string;
      sessionToken?: string;
    };

    const authResult = await discordSdk.commands.authenticate({
      access_token: tokenData.access_token,
    });

    const user = authResult.user
      ? {
          id: authResult.user.id,
          username: authResult.user.username,
          globalName: authResult.user.global_name ?? authResult.user.username,
          avatarUrl: buildDiscordAvatarUrl(authResult.user.id, authResult.user.avatar),
        }
      : null;

    let initialParticipants: DiscordParticipant[] = [];
    try {
      const pRes = await discordSdk.commands.getInstanceConnectedParticipants();
      initialParticipants = (pRes.participants ?? []).map((p) => ({
        id: p.id,
        username: p.username,
        globalName: p.global_name,
        avatar: p.avatar,
      }));
    } catch {
      // Optional depending on client version
    }

    try {
      await discordSdk.subscribe(Events.ACTIVITY_INSTANCE_PARTICIPANTS_UPDATE, (payload) => {
        const list = (payload.participants ?? []).map((p) => ({
          id: p.id,
          username: p.username,
          globalName: p.global_name,
          avatar: p.avatar,
        }));
        handlers.onParticipantsUpdate?.(list);
      });
    } catch {
      // Subscription unavailable on older clients
    }

    try {
      await discordSdk.subscribe(Events.ACTIVITY_LAYOUT_MODE_UPDATE, (payload) => {
        // Discord LayoutModeType: 0 = FOCUSED, 1 = PIP, 2 = GRID
        const mode: DiscordLayoutMode =
          payload.layout_mode === 1 ? 'pip' : payload.layout_mode === 2 ? 'grid' : 'focused';
        handlers.onLayoutModeUpdate?.(mode);
      });
    } catch {
      // Layout mode event optional
    }

    return {
      sessionToken: tokenData.sessionToken,
      context: {
        inDiscord: true,
        ready: true,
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
  } catch (err) {
    return {
      context: {
        inDiscord: true,
        ready: false,
        platform: env.platform,
        instanceId: env.instanceId,
        channelId: env.channelId,
        guildId: null,
        interactivePipSupported: false,
        interactivePipEnabled: false,
        layoutMode: 'focused',
        user: null,
        participants: [],
        error: err instanceof Error ? err.message : 'Unable to connect to Discord Activity SDK.',
      },
    };
  }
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
