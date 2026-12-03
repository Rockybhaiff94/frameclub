import { createDriveSetupToken, verifyDiscordSignature } from '../lib/security.ts';
import { fallbackStore } from './fallbackStore.ts';
import { hydrateUserByDiscordIdFromSupabase } from './auth.ts';
import { listGoogleDriveVideos, type RawDriveFile } from './driveProxy.ts';
import { publishDriveFileInStore, resolveValidDriveAccessToken } from './googleDriveOAuth.ts';
import { isSupabaseUsersConfigured, sbSetDiscordDmAuthorized } from './supabaseUsers.ts';

export const IS_COMPONENTS_V2 = 1 << 15; // 32768
export const EPHEMERAL_FLAG = 1 << 6; // 64
const DISCORD_API_BASE = 'https://discord.com/api/v10';

export interface BotUserSettings {
  defaultVisibility: 'public' | 'unlisted' | 'private';
  dmAlertsEnabled: boolean;
}

const botSettingsByDiscordId = new Map<string, BotUserSettings>();

export function getBotUserSettings(discordUserId: string): BotUserSettings {
  return (
    botSettingsByDiscordId.get(discordUserId) ?? {
      defaultVisibility: 'public',
      dmAlertsEnabled: true,
    }
  );
}

function setBotUserSettings(discordUserId: string, next: BotUserSettings): BotUserSettings {
  botSettingsByDiscordId.set(discordUserId, next);
  return next;
}

export function getDiscordBotToken(): string {
  return (process.env.DISCORD_BOT_TOKEN || '').trim();
}

export function getDiscordClientId(): string {
  return (process.env.DISCORD_CLIENT_ID || process.env.VITE_DISCORD_CLIENT_ID || '').trim();
}

export function getDiscordPublicKey(): string {
  return (process.env.DISCORD_PUBLIC_KEY || '').trim();
}

export function isDiscordBotConfigured(): boolean {
  return Boolean(getDiscordBotToken() && getDiscordClientId());
}

/**
 * Generates the Discord OAuth2 authorization URL allowing the user to authorize
 * bot messaging / shared guild permissions + identity verification for DMs.
 */
export function buildBotDmAuthorizeUrl(appOrigin: string, state?: string): string | null {
  const clientId = getDiscordClientId();
  if (!clientId) return null;
  const redirectUri = `${appOrigin.replace(/\/$/, '')}/auth/discord/bot-callback`;
  const params = new URLSearchParams({
    client_id: clientId,
    permissions: '2048', // Send Messages
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'identify bot applications.commands',
  });
  if (state) params.set('state', state);
  return `https://discord.com/oauth2/authorize?${params.toString()}`;
}

export function buildSignedSetupUrl(input: {
  appOrigin: string;
  uid: string;
  userId?: number;
  discordUserId: string;
  displayName: string;
}): string {
  const token = createDriveSetupToken({
    uid: input.uid,
    userId: input.userId,
    discordUserId: input.discordUserId,
    displayName: input.displayName,
  });
  return `${input.appOrigin.replace(/\/$/, '')}/drive-setup?token=${encodeURIComponent(token)}`;
}

async function discordBotFetch<T>(
  endpoint: string,
  init: RequestInit = {}
): Promise<{ ok: boolean; status: number; data?: T; errorCode?: number; errorMessage?: string }> {
  const botToken = getDiscordBotToken();
  if (!botToken) {
    return { ok: false, status: 503, errorMessage: 'DISCORD_BOT_TOKEN is not configured.' };
  }

  const resp = await fetch(`${DISCORD_API_BASE}${endpoint}`, {
    ...init,
    headers: {
      Authorization: `Bot ${botToken}`,
      'Content-Type': 'application/json',
      ...(init.headers as Record<string, string> | undefined),
    },
  });

  const text = await resp.text().catch(() => '');
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
  } catch {
    parsed = undefined;
  }

  if (!resp.ok) {
    return {
      ok: false,
      status: resp.status,
      errorCode: typeof parsed?.code === 'number' ? parsed.code : undefined,
      errorMessage:
        (typeof parsed?.message === 'string' && parsed.message) ||
        text.slice(0, 200) ||
        `Discord API error ${resp.status}`,
    };
  }

  return { ok: true, status: resp.status, data: parsed as T };
}

/**
 * Registers global Discord Slash Commands (`/connect-drive`, `/publish-drive`, `/bot-dm-auth`)
 * idempotently via Discord REST API.
 */
export async function syncDiscordSlashCommands(): Promise<{
  ok: boolean;
  count?: number;
  error?: string;
}> {
  const clientId = getDiscordClientId();
  const botToken = getDiscordBotToken();
  if (!clientId || !botToken) {
    return { ok: false, error: 'DISCORD_CLIENT_ID or DISCORD_BOT_TOKEN is not configured.' };
  }

  const commands = [
    {
      name: 'connect-drive',
      description: 'Send your Google Drive setup link and settings to your Discord DMs',
      type: 1,
      integration_types: [0, 1],
      contexts: [0, 1, 2],
    },
    {
      name: 'publish-drive',
      description: 'Browse your connected Google Drive videos and publish one to Watch Party',
      type: 1,
      integration_types: [0, 1],
      contexts: [0, 1, 2],
    },
    {
      name: 'bot-dm-auth',
      description: 'Verify or authorize Direct Messages from the Watch Party Bot',
      type: 1,
      integration_types: [0, 1],
      contexts: [0, 1, 2],
    },
  ];

  // Register via POST per command so Discord's Activity PRIMARY_ENTRY_POINT (type 4) stays intact.
  let synced = 0;
  for (const cmd of commands) {
    const res = await discordBotFetch<Record<string, unknown>>(
      `/applications/${clientId}/commands`,
      {
        method: 'POST',
        body: JSON.stringify(cmd),
      }
    );
    if (!res.ok) {
      return { ok: false, error: res.errorMessage };
    }
    synced += 1;
  }
  return { ok: true, count: synced };
}

/**
 * Builds a Discord Components V2 message (`IS_COMPONENTS_V2 = 32768`) containing:
 * - Container (`type: 17`) with Watch Party crimson accent color
 * - TextDisplay (`type: 10`) header, account status, & settings
 * - Separators (`type: 14`)
 * - ActionRows (`type: 1`) with Link & Interactive Buttons (`type: 2`)
 */
export function buildDriveSetupComponentsV2(input: {
  displayName: string;
  discordUserId: string;
  setupUrl: string;
  authorizeBotUrl: string | null;
  appOrigin: string;
  connectedEmails: string[];
  dmAuthorized: boolean;
  noticeText?: string;
}) {
  const settings = getBotUserSettings(input.discordUserId);
  const driveSummary = input.connectedEmails.length
    ? input.connectedEmails.map((email) => `\`${email}\``).join(', ')
    : '_Not connected yet — click **Connect Google Drive** below._';

  const containerChildren: unknown[] = [
    {
      type: 10,
      content:
        `# Watch Party · Google Drive Setup\n` +
        `Hi **${input.displayName}**, connect your Google Drive to stream and publish your own videos directly into Watch Party rooms.`,
    },
    {
      type: 14,
      divider: true,
      spacing: 1,
    },
    {
      type: 10,
      content:
        `**Account & Bot Settings**\n` +
        `• **Google Drive:** ${driveSummary}\n` +
        `• **Direct Messages:** ${input.dmAuthorized ? 'Authorized' : 'Action Required'}\n` +
        `• **Default Visibility:** \`${settings.defaultVisibility.toUpperCase()}\`\n` +
        `• **DM Notifications:** ${settings.dmAlertsEnabled ? 'Enabled' : 'Paused'}` +
        (input.noticeText ? `\n\n> ${input.noticeText}` : ''),
    },
    {
      type: 14,
      divider: false,
      spacing: 1,
    },
    {
      type: 1,
      components: [
        {
          type: 2,
          style: 5,
          label: input.connectedEmails.length ? 'Manage / Add Google Drive' : 'Connect Google Drive',
          url: input.setupUrl,
        },
        {
          type: 2,
          style: 5,
          label: 'Open Watch Party',
          url: input.appOrigin,
        },
        {
          type: 2,
          style: 1,
          custom_id: 'wp_drive_list_videos',
          label: 'My Drive Videos',
        },
      ],
    },
    {
      type: 1,
      components: [
        {
          type: 2,
          style: 2,
          custom_id: 'wp_drive_cycle_visibility',
          label: `Visibility: ${settings.defaultVisibility}`,
        },
        {
          type: 2,
          style: 2,
          custom_id: 'wp_drive_toggle_alerts',
          label: settings.dmAlertsEnabled ? 'DM Alerts: ON' : 'DM Alerts: OFF',
        },
        {
          type: 2,
          style: 2,
          custom_id: 'wp_drive_refresh_dm',
          label: 'Refresh Setup Link',
        },
        ...(input.authorizeBotUrl
          ? [
              {
                type: 2,
                style: 5,
                label: 'Bot DM Permissions',
                url: input.authorizeBotUrl,
              },
            ]
          : []),
      ],
    },
  ];

  return {
    flags: IS_COMPONENTS_V2,
    components: [
      {
        type: 17,
        accent_color: 0xe04332,
        components: containerChildren,
      },
    ],
  };
}

export function buildDriveVideosComponentsV2(input: {
  displayName: string;
  files: RawDriveFile[];
  setupUrl: string;
  appOrigin: string;
  noticeText?: string;
}) {
  const topFiles = input.files.slice(0, 5);
  const lines = topFiles.length
    ? topFiles
        .map((f, idx) => {
          const mb = f.size ? `${(Number(f.size) / (1024 * 1024)).toFixed(1)} MB` : 'Video';
          return `${idx + 1}. **${f.name}** (${mb})`;
        })
        .join('\n')
    : '_No video files found in your connected Google Drive._';

  const publishButtons = topFiles.slice(0, 4).map((f) => ({
    type: 2,
    style: 3,
    custom_id: `wp_drive_publish:${f.id}`,
    label: `Publish: ${f.name.slice(0, 22)}`,
  }));

  const componentsInside: unknown[] = [
    {
      type: 10,
      content: `# Your Google Drive Videos\nShowing the latest video files for **${input.displayName}**:\n\n${lines}${
        input.noticeText ? `\n\n> ${input.noticeText}` : ''
      }`,
    },
    {
      type: 14,
      divider: true,
      spacing: 1,
    },
  ];

  if (publishButtons.length > 0) {
    componentsInside.push({
      type: 1,
      components: publishButtons,
    });
  }

  componentsInside.push({
    type: 1,
    components: [
      {
        type: 2,
        style: 5,
        label: 'Open Full Drive Setup',
        url: input.setupUrl,
      },
      {
        type: 2,
        style: 5,
        label: 'Open Watch Party',
        url: input.appOrigin,
      },
      {
        type: 2,
        style: 2,
        custom_id: 'wp_drive_refresh_dm',
        label: 'Back to Settings',
      },
    ],
  });

  return {
    flags: IS_COMPONENTS_V2,
    components: [
      {
        type: 17,
        accent_color: 0xf4b83a,
        components: componentsInside,
      },
    ],
  };
}

/**
 * Opens a Discord DM channel with `discordUserId` and sends the Components V2 Setup message.
 * If Discord rejects the DM (e.g., error 50007 when user hasn't enabled DMs or authorized the bot),
 * returns `dmAuthorized: false` alongside `authorizeBotUrl` so the UI prompts authorization.
 */
export async function sendGoogleDriveSetupDm(input: {
  discordUserId: string;
  uid: string;
  userId?: number;
  displayName: string;
  appOrigin: string;
  noticeText?: string;
}): Promise<{
  sent: boolean;
  dmAuthorized: boolean;
  setupUrl: string;
  authorizeBotUrl: string | null;
  error?: string;
}> {
  const setupUrl = buildSignedSetupUrl({
    appOrigin: input.appOrigin,
    uid: input.uid,
    userId: input.userId,
    discordUserId: input.discordUserId,
    displayName: input.displayName,
  });
  const authorizeBotUrl = buildBotDmAuthorizeUrl(input.appOrigin);

  if (!isDiscordBotConfigured()) {
    return {
      sent: false,
      dmAuthorized: false,
      setupUrl,
      authorizeBotUrl,
      error: 'DISCORD_BOT_TOKEN is not configured on the server.',
    };
  }

  // Ensure local store has latest user & connected Drive emails
  let localUser =
    (input.userId ? fallbackStore.getUserById(input.userId) : null) ??
    fallbackStore.usersByUid.get(input.uid) ??
    (await hydrateUserByDiscordIdFromSupabase(input.discordUserId));

  const connectedEmails = localUser
    ? fallbackStore
        .listGoogleAccounts(localUser.id)
        .filter((a) => a.driveConnected)
        .map((a) => a.email)
    : [];

  const dmChannelResp = await discordBotFetch<{ id: string }>('/users/@me/channels', {
    method: 'POST',
    body: JSON.stringify({ recipient_id: input.discordUserId }),
  });

  if (!dmChannelResp.ok || !dmChannelResp.data?.id) {
    return {
      sent: false,
      dmAuthorized: false,
      setupUrl,
      authorizeBotUrl,
      error: dmChannelResp.errorMessage || 'Unable to open Discord DM channel.',
    };
  }

  const payload = buildDriveSetupComponentsV2({
    displayName: input.displayName,
    discordUserId: input.discordUserId,
    setupUrl,
    authorizeBotUrl,
    appOrigin: input.appOrigin,
    connectedEmails,
    dmAuthorized: true,
    noticeText: input.noticeText,
  });

  const msgResp = await discordBotFetch<{ id: string }>(
    `/channels/${dmChannelResp.data.id}/messages`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );

  if (!msgResp.ok) {
    const blockedByPrivacy = msgResp.status === 403 || msgResp.errorCode === 50007;
    if (localUser) fallbackStore.setDiscordDmAuthorized(localUser.id, false);
    if (isSupabaseUsersConfigured()) {
      void sbSetDiscordDmAuthorized(input.discordUserId, false);
    }
    return {
      sent: false,
      dmAuthorized: false,
      setupUrl,
      authorizeBotUrl,
      error: blockedByPrivacy
        ? 'Bot cannot DM you yet. Authorize the Watch Party Bot and enable DMs from server members in Discord, then try again.'
        : msgResp.errorMessage || 'Failed to deliver Discord DM.',
    };
  }

  if (localUser) fallbackStore.setDiscordDmAuthorized(localUser.id, true);
  if (isSupabaseUsersConfigured()) {
    void sbSetDiscordDmAuthorized(input.discordUserId, true);
  }

  return {
    sent: true,
    dmAuthorized: true,
    setupUrl,
    authorizeBotUrl,
  };
}

/**
 * Checks whether the Discord Bot can open a DM channel for `discordUserId`
 * automatically upon Activity join (without sending a message) and persists
 * the resulting `dmAuthorized` flag to Supabase + local store.
 */
export async function checkAndPersistBotDmAccess(
  discordUserId: string,
  localUserId?: number
): Promise<boolean> {
  if (!isDiscordBotConfigured() || !discordUserId) return false;
  try {
    const dmChannelResp = await discordBotFetch<{ id: string }>('/users/@me/channels', {
      method: 'POST',
      body: JSON.stringify({ recipient_id: discordUserId }),
    });
    const canOpenDm = Boolean(dmChannelResp.ok && dmChannelResp.data?.id);
    if (localUserId !== undefined) {
      fallbackStore.setDiscordDmAuthorized(localUserId, canOpenDm);
    }
    if (isSupabaseUsersConfigured()) {
      await sbSetDiscordDmAuthorized(discordUserId, canOpenDm);
    }
    return canOpenDm;
  } catch {
    return false;
  }
}

export function verifyInteractionRequest(
  rawBody: Buffer,
  signatureHex: string | undefined,
  timestamp: string | undefined
): boolean {
  const pubKey = getDiscordPublicKey();
  if (!pubKey || !signatureHex || !timestamp) return false;
  return verifyDiscordSignature(rawBody, signatureHex, timestamp, pubKey);
}

/**
 * Handles incoming Discord Slash Commands & Components V2 Button Interactions.
 */
export async function handleDiscordInteraction(
  interaction: Record<string, unknown>,
  appOrigin: string
): Promise<Record<string, unknown>> {
  const type = interaction.type;

  // PING
  if (type === 1) {
    return { type: 1 };
  }

  const rawUser =
    ((interaction.member as Record<string, unknown> | undefined)?.user as
      | Record<string, unknown>
      | undefined) ?? (interaction.user as Record<string, unknown> | undefined);

  const discordUserId = typeof rawUser?.id === 'string' ? rawUser.id : '';
  const username = typeof rawUser?.username === 'string' ? rawUser.username : 'discord_user';
  const globalName =
    typeof rawUser?.global_name === 'string' && rawUser.global_name
      ? rawUser.global_name
      : username;
  const avatarHash = typeof rawUser?.avatar === 'string' ? rawUser.avatar : null;

  if (!discordUserId) {
    return {
      type: 4,
      data: {
        flags: IS_COMPONENTS_V2 | EPHEMERAL_FLAG,
        components: [
          {
            type: 17,
            accent_color: 0xe04332,
            components: [
              { type: 10, content: 'Unable to identify your Discord account for this command.' },
            ],
          },
        ],
      },
    };
  }

  const uid = `discord:${discordUserId}`;
  let localUser =
    fallbackStore.usersByUid.get(uid) ??
    (await hydrateUserByDiscordIdFromSupabase(discordUserId));
  if (!localUser) {
    localUser = fallbackStore.upsertUser({
      uid,
      username,
      displayName: globalName,
      avatarUrl: avatarHash
        ? `https://cdn.discordapp.com/avatars/${discordUserId}/${avatarHash}.png?size=128`
        : null,
    });
    fallbackStore.upsertDiscordAccount({
      userId: localUser.id,
      discordUserId,
      username,
      globalName,
      avatarHash,
      encryptedAccessToken: null,
      expiresInSec: 3600,
    });
  }

  const setupUrl = buildSignedSetupUrl({
    appOrigin,
    uid,
    userId: localUser.id,
    discordUserId,
    displayName: localUser.displayName,
  });
  const authorizeBotUrl = buildBotDmAuthorizeUrl(appOrigin);

  const getConnectedEmails = () =>
    fallbackStore
      .listGoogleAccounts(localUser!.id)
      .filter((a) => a.driveConnected)
      .map((a) => a.email);

  // SLASH COMMANDS
  if (type === 2) {
    const dataObj = interaction.data as Record<string, unknown> | undefined;
    const commandName = typeof dataObj?.name === 'string' ? dataObj.name : '';

    if (commandName === 'bot-dm-auth') {
      const dmResult = await sendGoogleDriveSetupDm({
        discordUserId,
        uid,
        userId: localUser.id,
        displayName: localUser.displayName,
        appOrigin,
        noticeText: 'Direct Message authorization verified cleanly.',
      });

      return {
        type: 4,
        data: {
          flags: IS_COMPONENTS_V2 | EPHEMERAL_FLAG,
          components: [
            {
              type: 17,
              accent_color: dmResult.dmAuthorized ? 0x16a34a : 0xe04332,
              components: [
                {
                  type: 10,
                  content: dmResult.dmAuthorized
                    ? '# Bot DMs Authorized\nI sent your interactive **Google Drive Setup** panel directly to your Discord DMs.'
                    : `# Bot DM Authorization Needed\n${dmResult.error || 'Discord blocked the DM because bot authorization or DM privacy is not enabled yet.'}`,
                },
                {
                  type: 1,
                  components: [
                    ...(dmResult.authorizeBotUrl && !dmResult.dmAuthorized
                      ? [
                          {
                            type: 2,
                            style: 5,
                            label: 'Authorize Bot for DMs',
                            url: dmResult.authorizeBotUrl,
                          },
                        ]
                      : []),
                    {
                      type: 2,
                      style: 5,
                      label: 'Open Google Drive Setup',
                      url: dmResult.setupUrl,
                    },
                  ],
                },
              ],
            },
          ],
        },
      };
    }

    if (commandName === 'publish-drive') {
      const resolved = await resolveValidDriveAccessToken(localUser.id);
      if (!resolved) {
        const panel = buildDriveSetupComponentsV2({
          displayName: localUser.displayName,
          discordUserId,
          setupUrl,
          authorizeBotUrl,
          appOrigin,
          connectedEmails: getConnectedEmails(),
          dmAuthorized: Boolean(fallbackStore.discordAccounts.get(localUser.id)?.dmAuthorized),
          noticeText: 'Connect Google Drive first before browsing or publishing Drive videos.',
        });
        return { type: 4, data: { ...panel, flags: IS_COMPONENTS_V2 | EPHEMERAL_FLAG } };
      }

      const { files } = await listGoogleDriveVideos(resolved.accessToken, '');
      const videoPanel = buildDriveVideosComponentsV2({
        displayName: localUser.displayName,
        files,
        setupUrl,
        appOrigin,
      });
      return { type: 4, data: { ...videoPanel, flags: IS_COMPONENTS_V2 | EPHEMERAL_FLAG } };
    }

    // Default /connect-drive: dispatch full Components V2 DM and respond ephemerally
    const dmResult = await sendGoogleDriveSetupDm({
      discordUserId,
      uid,
      userId: localUser.id,
      displayName: localUser.displayName,
      appOrigin,
    });

    if (dmResult.sent) {
      return {
        type: 4,
        data: {
          flags: IS_COMPONENTS_V2 | EPHEMERAL_FLAG,
          components: [
            {
              type: 17,
              accent_color: 0x16a34a,
              components: [
                {
                  type: 10,
                  content:
                    '# Setup Link Sent to Your DMs\nCheck your Direct Messages from **FRAME CLUB** for your interactive Components V2 Google Drive Setup & settings panel.',
                },
                {
                  type: 1,
                  components: [
                    {
                      type: 2,
                      style: 5,
                      label: 'Or Open Setup Here',
                      url: dmResult.setupUrl,
                    },
                  ],
                },
              ],
            },
          ],
        },
      };
    }

    const panel = buildDriveSetupComponentsV2({
      displayName: localUser.displayName,
      discordUserId,
      setupUrl: dmResult.setupUrl,
      authorizeBotUrl: dmResult.authorizeBotUrl,
      appOrigin,
      connectedEmails: getConnectedEmails(),
      dmAuthorized: false,
      noticeText: dmResult.error,
    });
    return {
      type: 4,
      data: { ...panel, flags: IS_COMPONENTS_V2 | EPHEMERAL_FLAG },
    };
  }

  // MESSAGE COMPONENT BUTTON CLICKS (inside Components V2 DMs or commands)
  if (type === 3) {
    const dataObj = interaction.data as Record<string, unknown> | undefined;
    const customId = typeof dataObj?.custom_id === 'string' ? dataObj.custom_id : '';
    const current = getBotUserSettings(discordUserId);

    if (customId === 'wp_drive_cycle_visibility') {
      const order: Array<'public' | 'unlisted' | 'private'> = ['public', 'unlisted', 'private'];
      const nextVis = order[(order.indexOf(current.defaultVisibility) + 1) % order.length];
      setBotUserSettings(discordUserId, { ...current, defaultVisibility: nextVis });
      const updated = buildDriveSetupComponentsV2({
        displayName: localUser.displayName,
        discordUserId,
        setupUrl,
        authorizeBotUrl,
        appOrigin,
        connectedEmails: getConnectedEmails(),
        dmAuthorized: true,
        noticeText: `Updated default publish visibility to **${nextVis.toUpperCase()}**.`,
      });
      return { type: 7, data: updated };
    }

    if (customId === 'wp_drive_toggle_alerts') {
      const nextAlerts = !current.dmAlertsEnabled;
      setBotUserSettings(discordUserId, { ...current, dmAlertsEnabled: nextAlerts });
      const updated = buildDriveSetupComponentsV2({
        displayName: localUser.displayName,
        discordUserId,
        setupUrl,
        authorizeBotUrl,
        appOrigin,
        connectedEmails: getConnectedEmails(),
        dmAuthorized: true,
        noticeText: `Bot DM notifications ${nextAlerts ? 'enabled' : 'paused'}.`,
      });
      return { type: 7, data: updated };
    }

    if (customId === 'wp_drive_list_videos') {
      const resolved = await resolveValidDriveAccessToken(localUser.id);
      if (!resolved) {
        const updated = buildDriveSetupComponentsV2({
          displayName: localUser.displayName,
          discordUserId,
          setupUrl,
          authorizeBotUrl,
          appOrigin,
          connectedEmails: getConnectedEmails(),
          dmAuthorized: true,
          noticeText: 'Connect a Google Drive account first using the Connect Google Drive button.',
        });
        return { type: 7, data: updated };
      }
      const { files } = await listGoogleDriveVideos(resolved.accessToken, '');
      const videoPanel = buildDriveVideosComponentsV2({
        displayName: localUser.displayName,
        files,
        setupUrl,
        appOrigin,
      });
      return { type: 7, data: videoPanel };
    }

    if (customId.startsWith('wp_drive_publish:')) {
      const driveFileId = customId.slice('wp_drive_publish:'.length).trim();
      const resolved = await resolveValidDriveAccessToken(localUser.id);
      if (!resolved) {
        const updated = buildDriveSetupComponentsV2({
          displayName: localUser.displayName,
          discordUserId,
          setupUrl,
          authorizeBotUrl,
          appOrigin,
          connectedEmails: getConnectedEmails(),
          dmAuthorized: true,
          noticeText: 'Google Drive session expired. Click Connect Google Drive to reconnect.',
        });
        return { type: 7, data: updated };
      }

      const { files } = await listGoogleDriveVideos(resolved.accessToken, '');
      const targetFile = files.find((f) => f.id === driveFileId);
      if (!targetFile) {
        const videoPanel = buildDriveVideosComponentsV2({
          displayName: localUser.displayName,
          files,
          setupUrl,
          appOrigin,
          noticeText: 'Could not find that file in your Google Drive.',
        });
        return { type: 7, data: videoPanel };
      }

      const published = publishDriveFileInStore({
        meta: targetFile,
        ownerUserId: localUser.id,
        publisherName: localUser.displayName,
        googleAccountId: resolved.accountId,
        title: targetFile.name.replace(/\.[^.]+$/, '') || targetFile.name,
        description: `Published via Discord Bot from ${localUser.displayName}'s Google Drive.`,
        genre: 'Independent',
        visibility: current.defaultVisibility,
      });

      const videoPanel = buildDriveVideosComponentsV2({
        displayName: localUser.displayName,
        files,
        setupUrl,
        appOrigin,
        noticeText: `Published **${published.title}** (${current.defaultVisibility}) to Watch Party!`,
      });
      return { type: 7, data: videoPanel };
    }

    // Default / wp_drive_refresh_dm
    const updated = buildDriveSetupComponentsV2({
      displayName: localUser.displayName,
      discordUserId,
      setupUrl,
      authorizeBotUrl,
      appOrigin,
      connectedEmails: getConnectedEmails(),
      dmAuthorized: true,
      noticeText: 'Issued a fresh 30-minute Google Drive setup link.',
    });
    return { type: 7, data: updated };
  }

  return { type: 1 };
}
