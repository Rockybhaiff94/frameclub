import crypto from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import { and, desc, eq } from 'drizzle-orm';
import { WebSocketServer, WebSocket } from 'ws';
import { db } from '../db/index.ts';
import {
  chatMessages,
  hostTransfers,
  movies,
  playbackStates,
  roomParticipants,
  watchRooms,
} from '../db/schema.ts';
import {
  applyHostPlaybackAction,
  computeExpectedPosition,
  type AuthoritativePlaybackState,
} from '../lib/syncEngine.ts';
import { selectDeterministicReplacementHost } from '../lib/sessionLifecycle.ts';
import { isValidReactionEmoji, SlidingWindowRateLimiter } from '../lib/security.ts';
import { resolveBearerUser } from './auth.ts';
import { presenceRegistry } from './presenceRegistry.ts';
import { syncRoomEmptyState } from './sessionLifecycleManager.ts';
import {
  fallbackStore,
  isDbConnectionError,
  isUsingFallbackStore,
  markDbFallbackActive,
} from './fallbackStore.ts';
import type { ChatMessageItem, PlaybackSnapshot, RoomParticipantInfo } from '../types.ts';

interface ConnectedClient {
  ws: WebSocket;
  sessionId: string;
  userId: number;
  uid: string;
  displayName: string;
  avatarUrl: string | null;
  platform: 'discord_activity' | 'website';
  roomCode: string | null;
  subscribedLobby: boolean;
  isAlive: boolean;
}

interface ActiveRoomRuntime {
  roomId: number;
  code: string;
  hostUserId: number;
  playback: AuthoritativePlaybackState;
  sockets: Set<ConnectedClient>;
  hostDisconnectTimer?: ReturnType<typeof setTimeout>;
}

export class WatchPartyWsHub {
  private wss: WebSocketServer;
  private clients = new Set<ConnectedClient>();
  private rooms = new Map<string, ActiveRoomRuntime>();
  private chatLimiter = new SlidingWindowRateLimiter(12, 10_000);
  private playbackLimiter = new SlidingWindowRateLimiter(30, 5_000);
  private heartbeatInterval: ReturnType<typeof setInterval>;
  private wsSweepInterval: ReturnType<typeof setInterval>;

  constructor(server: HttpServer) {
    this.wss = new WebSocketServer({ server, path: '/ws' });
    this.wss.on('connection', (ws) => this.handleConnection(ws));

    // Periodic server-authoritative sync heartbeat every 4 seconds for active playing rooms
    this.heartbeatInterval = setInterval(() => {
      const nowMs = Date.now();
      for (const runtime of this.rooms.values()) {
        if (runtime.sockets.size === 0) continue;
        // Loop showcase playback smoothly if an open room reaches end
        const livePos = computeExpectedPosition(runtime.playback, nowMs);
        if (
          runtime.playback.isPlaying &&
          runtime.playback.durationSec > 0 &&
          livePos >= runtime.playback.durationSec - 0.1
        ) {
          runtime.playback = {
            ...runtime.playback,
            positionSec: 0,
            lastSyncAtMs: nowMs,
          };
          void this.persistPlaybackState(runtime);
        }

        const snapshot: PlaybackSnapshot = {
          ...runtime.playback,
          serverNowMs: nowMs,
        };
        this.broadcastToRoom(runtime.code, {
          type: 'playback:heartbeat',
          roomCode: runtime.code,
          playback: snapshot,
        });
      }
    }, 4000);
    this.heartbeatInterval.unref?.();

    // Dead-socket & stale-presence sweep every 15 seconds (handles crashed browsers / network drops)
    this.wsSweepInterval = setInterval(() => {
      for (const client of Array.from(this.clients)) {
        if (!client.isAlive) {
          this.detachClientFromRoom(client);
          this.clients.delete(client);
          try {
            client.ws.terminate();
          } catch {
            // Ignore termination error
          }
          continue;
        }
        client.isAlive = false;
        try {
          client.ws.ping();
        } catch {
          // Ignore ping errors; next sweep or close event cleans up
        }
      }
      presenceRegistry.expireStaleSessions();
    }, 15_000);
    this.wsSweepInterval.unref?.();
  }

  public async applyHttpPlaybackCommand(
    roomCode: string,
    userId: number,
    displayName: string,
    action: 'play' | 'pause' | 'seek' | 'rate',
    extra?: { positionSec?: number; playbackRate?: number }
  ): Promise<PlaybackSnapshot | null> {
    const rt = await this.ensureRoomRuntime(roomCode);
    if (!rt) return null;
    if (rt.hostUserId !== userId) return null;

    const nowMs = Date.now();
    if (action === 'play') {
      rt.playback = applyHostPlaybackAction(rt.playback, { type: 'play', positionSec: extra?.positionSec }, nowMs);
    } else if (action === 'pause') {
      rt.playback = applyHostPlaybackAction(rt.playback, { type: 'pause', positionSec: extra?.positionSec }, nowMs);
    } else if (action === 'seek' && extra?.positionSec !== undefined) {
      rt.playback = applyHostPlaybackAction(rt.playback, { type: 'seek', positionSec: extra.positionSec }, nowMs);
    } else if (action === 'rate' && extra?.playbackRate !== undefined) {
      rt.playback = applyHostPlaybackAction(rt.playback, { type: 'rate', playbackRate: extra.playbackRate }, nowMs);
    } else {
      return null;
    }

    await this.persistPlaybackState(rt, userId);

    const snapshot: PlaybackSnapshot = {
      ...rt.playback,
      serverNowMs: nowMs,
    };
    this.broadcastToRoom(roomCode, {
      type: 'playback:update',
      roomCode,
      action,
      triggeredBy: displayName,
      playback: snapshot,
    });
    this.broadcastLobbyRefresh();
    return snapshot;
  }

  public notifyChatMessage(roomCode: string, message: ChatMessageItem): void {
    this.broadcastToRoom(roomCode, {
      type: 'chat:message',
      roomCode,
      message,
    });
  }

  public notifyChatDeleted(roomCode: string, messageId: number): void {
    this.broadcastToRoom(roomCode, {
      type: 'chat:deleted',
      roomCode,
      messageId,
    });
  }

  public notifyReaction(roomCode: string, emoji: string, authorName: string, id: string): void {
    this.broadcastToRoom(roomCode, {
      type: 'chat:reaction',
      roomCode,
      emoji,
      authorName,
      id,
    });
  }

  public getOnlineCount(roomCode: string): number {
    return this.getOnlineUserIds(roomCode).size;
  }

  public getOnlineUserIds(roomCode: string): Set<number> {
    const set = presenceRegistry.getActiveUserIds(roomCode);
    const rt = this.rooms.get(roomCode);
    if (rt) {
      for (const c of rt.sockets) set.add(c.userId);
    }
    return set;
  }

  public getLivePlaybackSnapshot(roomCode: string): PlaybackSnapshot | null {
    const rt = this.rooms.get(roomCode);
    if (!rt) return null;
    return {
      ...rt.playback,
      serverNowMs: Date.now(),
    };
  }

  public applyPlaybackSnapshot(
    roomCode: string,
    snap: {
      isPlaying: boolean;
      positionSec: number;
      playbackRate: number;
      lastSyncAtMs: number;
      durationSec: number;
    }
  ): void {
    const rt = this.rooms.get(roomCode);
    if (!rt) return;
    rt.playback = {
      movieId: rt.playback.movieId,
      isPlaying: snap.isPlaying,
      positionSec: snap.positionSec,
      playbackRate: snap.playbackRate,
      lastSyncAtMs: snap.lastSyncAtMs,
      durationSec: snap.durationSec,
    };
  }

  public broadcastLobbyRefresh(): void {
    const payload = JSON.stringify({ type: 'lobby:updated', serverNowMs: Date.now() });
    for (const client of this.clients) {
      if (client.subscribedLobby && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(payload);
      }
    }
  }

  public async notifyParticipantRemoved(roomCode: string, targetUserId: number, reason: string): Promise<void> {
    const rt = this.rooms.get(roomCode);
    if (rt) {
      for (const client of Array.from(rt.sockets)) {
        if (client.userId === targetUserId) {
          this.send(client.ws, {
            type: 'room:kicked',
            roomCode,
            reason,
          });
          rt.sockets.delete(client);
          client.roomCode = null;
        }
      }
      await this.broadcastParticipants(roomCode);
    }
    this.broadcastLobbyRefresh();
  }

  public async notifyHostChanged(
    roomCode: string,
    newHostUserId: number,
    systemMessage?: ChatMessageItem
  ): Promise<void> {
    const rt = this.rooms.get(roomCode);
    if (rt) {
      if (rt.hostDisconnectTimer) {
        clearTimeout(rt.hostDisconnectTimer);
        rt.hostDisconnectTimer = undefined;
      }
      rt.hostUserId = newHostUserId;
      this.broadcastToRoom(roomCode, {
        type: 'room:host_changed',
        roomCode,
        hostUserId: newHostUserId,
      });
      if (systemMessage) {
        this.broadcastToRoom(roomCode, {
          type: 'chat:message',
          roomCode,
          message: systemMessage,
        });
      }
      await this.broadcastParticipants(roomCode);
    }
    this.broadcastLobbyRefresh();
  }

  public async notifyParticipantLeft(roomCode: string, userId: number): Promise<void> {
    const rt = this.rooms.get(roomCode);
    if (rt) {
      for (const client of Array.from(rt.sockets)) {
        if (client.userId === userId) {
          rt.sockets.delete(client);
          client.roomCode = null;
        }
      }
      await this.broadcastParticipants(roomCode);
    }
    this.broadcastLobbyRefresh();
  }

  public async notifyRoomSettingsUpdated(roomCode: string, patch: Record<string, unknown>): Promise<void> {
    this.broadcastToRoom(roomCode, {
      type: 'room:settings_updated',
      roomCode,
      patch,
    });
    this.broadcastLobbyRefresh();
  }

  public notifyDriveDisconnected(movieId: number): void {
    for (const rt of this.rooms.values()) {
      if (rt.playback.movieId === movieId) {
        this.broadcastToRoom(rt.code, {
          type: 'media:drive_disconnected',
          roomCode: rt.code,
          movieId,
          title: 'Drive Disconnected',
          message: 'Unable to reach the connected media source. Please reconnect your drive and try again.',
        });
      }
    }
    this.broadcastLobbyRefresh();
  }

  public async notifyRoomEnded(
    roomCode: string,
    reason = 'The host closed this watch party session.'
  ): Promise<void> {
    this.broadcastToRoom(roomCode, {
      type: 'room:ended',
      roomCode,
      reason,
    });
    const rt = this.rooms.get(roomCode);
    if (rt) {
      if (rt.hostDisconnectTimer) clearTimeout(rt.hostDisconnectTimer);
      for (const client of rt.sockets) {
        client.roomCode = null;
      }
      this.rooms.delete(roomCode);
    }
    this.broadcastLobbyRefresh();
  }

  public async notifyMovieRevoked(movieId: number): Promise<void> {
    const affectedCodes: string[] = [];
    for (const [code, rt] of this.rooms.entries()) {
      if (rt.playback.movieId === movieId) {
        affectedCodes.push(code);
      }
    }
    for (const code of affectedCodes) {
      await this.notifyRoomEnded(
        code,
        'The movie owner revoked access or removed this film from their library.'
      );
    }
  }

  public async notifyJoinRequestPending(roomCode: string): Promise<void> {
    await this.broadcastParticipants(roomCode);
  }

  public async notifyJoinApproved(roomCode: string, userId: number): Promise<void> {
    for (const client of this.clients) {
      if (client.userId === userId) {
        this.send(client.ws, {
          type: 'room:approved',
          roomCode,
        });
      }
    }
    await this.broadcastParticipants(roomCode);
    this.broadcastLobbyRefresh();
  }

  private handleConnection(ws: WebSocket): void {
    let client: ConnectedClient | null = null;

    ws.on('message', async (raw) => {
      try {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        if (text.length > 16_384) return;
        const msg = JSON.parse(text) as Record<string, unknown>;
        const type = typeof msg.type === 'string' ? msg.type : '';

        if (type === 'auth') {
          const token = typeof msg.token === 'string' ? msg.token : '';
          const user = await resolveBearerUser(token);
          if (!user) {
            this.send(ws, { type: 'error', message: 'WebSocket authentication failed.' });
            return;
          }
          if (client) {
            this.detachClientFromRoom(client);
            this.clients.delete(client);
          }
          client = {
            ws,
            sessionId: `ws_${crypto.randomUUID()}`,
            userId: user.id,
            uid: user.uid,
            displayName: user.displayName,
            avatarUrl: user.avatarUrl,
            platform: user.platform === 'discord_activity' ? 'discord_activity' : 'website',
            roomCode: null,
            subscribedLobby: Boolean(msg.subscribeLobby ?? true),
            isAlive: true,
          };
          this.clients.add(client);
          this.send(ws, {
            type: 'auth:ok',
            userId: user.id,
            serverNowMs: Date.now(),
          });
          return;
        }

        if (type === 'ping') {
          if (client) {
            client.isAlive = true;
            if (client.roomCode) {
              presenceRegistry.heartbeatSession({
                sessionId: client.sessionId,
                userId: client.userId,
                roomCode: client.roomCode,
                platform: client.platform,
              });
            }
          }
          this.send(ws, {
            type: 'pong',
            clientSentAt: msg.clientSentAt,
            serverNowMs: Date.now(),
          });
          return;
        }

        if (!client) {
          this.send(ws, { type: 'error', message: 'Authenticate before sending room events.' });
          return;
        }

        if (type === 'lobby:subscribe') {
          client.subscribedLobby = true;
          return;
        }

        if (type === 'room:join') {
          const code = typeof msg.roomCode === 'string' ? msg.roomCode.trim().toUpperCase() : '';
          if (!code) return;
          await this.handleRoomJoin(client, code);
          return;
        }

        if (type === 'room:leave') {
          this.detachClientFromRoom(client);
          return;
        }

        if (type === 'playback:command') {
          await this.handlePlaybackCommand(client, msg);
          return;
        }

        if (type === 'chat:send') {
          await this.handleChatSend(client, msg);
          return;
        }

        if (type === 'chat:delete') {
          await this.handleChatDelete(client, msg);
          return;
        }

        if (type === 'chat:reaction') {
          await this.handleChatReaction(client, msg);
          return;
        }
      } catch (err) {
        console.error('WS message handling error:', err);
      }
    });

    ws.on('pong', () => {
      if (client) {
        client.isAlive = true;
        if (client.roomCode) {
          presenceRegistry.heartbeatSession({
            sessionId: client.sessionId,
            userId: client.userId,
            roomCode: client.roomCode,
            platform: client.platform,
          });
        }
      }
    });

    ws.on('close', () => {
      if (client) {
        this.detachClientFromRoom(client);
        this.clients.delete(client);
      }
    });
  }

  private async ensureRoomRuntime(roomCode: string): Promise<ActiveRoomRuntime | null> {
    const existing = this.rooms.get(roomCode);
    if (existing) return existing;

    const buildFromFallback = (): ActiveRoomRuntime | null => {
      const room = fallbackStore.rooms.get(roomCode);
      if (!room || (room.status !== 'active' && room.status !== 'empty')) return null;
      const movie = fallbackStore.movies.get(room.movieId);
      if (!movie || movie.revokedAt || movie.publicationStatus === 'unpublished' || movie.publicationStatus === 'deleted') {
        return null;
      }
      const pb = fallbackStore.playback.get(room.id);
      const rawPos = pb?.positionSec ?? 0;
      const rawLastSync = pb?.lastSyncAt ? pb.lastSyncAt.getTime() : Date.now();
      const duration = movie?.durationSec ?? 0;
      const isPlaying = pb?.isPlaying ?? false;
      const rate = pb?.playbackRate ?? 1.0;

      let normalizedPos = rawPos;
      let normalizedSyncMs = rawLastSync;
      if (isPlaying && duration > 0 && movie?.sourceType === 'open_cinema') {
        const elapsedSec = Math.max(0, (Date.now() - rawLastSync) / 1000) * rate;
        normalizedPos = (rawPos + elapsedSec) % duration;
        normalizedSyncMs = Date.now();
      }
      const runtime: ActiveRoomRuntime = {
        roomId: room.id,
        code: room.code,
        hostUserId: room.hostUserId,
        playback: {
          movieId: room.movieId,
          isPlaying,
          positionSec: normalizedPos,
          playbackRate: rate,
          lastSyncAtMs: normalizedSyncMs,
          durationSec: duration,
        },
        sockets: new Set(),
      };
      this.rooms.set(roomCode, runtime);
      return runtime;
    };

    if (isUsingFallbackStore()) {
      return buildFromFallback();
    }

    try {
      const [room] = await db
        .select()
        .from(watchRooms)
        .where(and(eq(watchRooms.code, roomCode), eq(watchRooms.status, 'active')))
        .limit(1);

      if (!room) return null;

      const [movie] = await db.select().from(movies).where(eq(movies.id, room.movieId)).limit(1);
      if (!movie || movie.revokedAt) return null;
      const [pb] = await db
        .select()
        .from(playbackStates)
        .where(eq(playbackStates.roomId, room.id))
        .limit(1);

      const rawPos = pb?.positionSec ?? 0;
      const rawLastSync = pb?.lastSyncAt ? pb.lastSyncAt.getTime() : Date.now();
      const duration = movie?.durationSec ?? 0;
      const isPlaying = pb?.isPlaying ?? false;
      const rate = pb?.playbackRate ?? 1.0;

      let normalizedPos = rawPos;
      let normalizedSyncMs = rawLastSync;
      if (isPlaying && duration > 0 && movie?.sourceType === 'open_cinema') {
        const elapsedSec = Math.max(0, (Date.now() - rawLastSync) / 1000) * rate;
        normalizedPos = (rawPos + elapsedSec) % duration;
        normalizedSyncMs = Date.now();
      }

      const runtime: ActiveRoomRuntime = {
        roomId: room.id,
        code: room.code,
        hostUserId: room.hostUserId,
        playback: {
          movieId: room.movieId,
          isPlaying,
          positionSec: normalizedPos,
          playbackRate: rate,
          lastSyncAtMs: normalizedSyncMs,
          durationSec: duration,
        },
        sockets: new Set(),
      };
      this.rooms.set(roomCode, runtime);
      return runtime;
    } catch (err) {
      if (isDbConnectionError(err)) {
        markDbFallbackActive();
        return buildFromFallback();
      }
      throw err;
    }
  }

  private async handleRoomJoin(client: ConnectedClient, roomCode: string): Promise<void> {
    if (client.roomCode && client.roomCode !== roomCode) {
      this.detachClientFromRoom(client);
    }

    const runtime = await this.ensureRoomRuntime(roomCode);
    if (!runtime) {
      this.send(client.ws, { type: 'error', message: 'Watch room not found or already ended.' });
      return;
    }

    let isJoined = false;
    if (isUsingFallbackStore()) {
      const part = fallbackStore.participants.get(runtime.roomId)?.get(client.userId);
      isJoined = Boolean(part && part.status === 'joined');
    } else {
      try {
        const [membership] = await db
          .select()
          .from(roomParticipants)
          .where(
            and(
              eq(roomParticipants.roomId, runtime.roomId),
              eq(roomParticipants.userId, client.userId)
            )
          )
          .limit(1);
        isJoined = Boolean(membership && membership.status === 'joined');
      } catch (err) {
        if (isDbConnectionError(err)) {
          markDbFallbackActive();
          const part = fallbackStore.participants.get(runtime.roomId)?.get(client.userId);
          isJoined = Boolean(part && part.status === 'joined');
        }
      }
    }

    if (!isJoined) {
      this.send(client.ws, {
        type: 'error',
        message: 'Join the room via API before connecting playback sync.',
      });
      return;
    }

    // Cancel pending host-disconnect transfer if host reconnected
    if (client.userId === runtime.hostUserId && runtime.hostDisconnectTimer) {
      clearTimeout(runtime.hostDisconnectTimer);
      runtime.hostDisconnectTimer = undefined;
    }

    client.roomCode = roomCode;
    runtime.sockets.add(client);
    presenceRegistry.heartbeatSession({
      sessionId: client.sessionId,
      userId: client.userId,
      roomId: runtime.roomId,
      roomCode,
      platform: client.platform,
    });
    void syncRoomEmptyState(roomCode, this).catch(() => {});

    const nowMs = Date.now();
    // Send authoritative state immediately so late joiner syncs to live timestamp
    this.send(client.ws, {
      type: 'room:sync',
      roomCode,
      hostUserId: runtime.hostUserId,
      playback: {
        ...runtime.playback,
        serverNowMs: nowMs,
      } satisfies PlaybackSnapshot,
    });

    await this.broadcastParticipants(roomCode);
    this.broadcastLobbyRefresh();
  }

  private detachClientFromRoom(client: ConnectedClient): void {
    const code = client.roomCode;
    if (!code) return;
    client.roomCode = null;
    presenceRegistry.disconnectSession(client.sessionId);
    const rt = this.rooms.get(code);
    if (!rt) {
      this.broadcastLobbyRefresh();
      return;
    }
    rt.sockets.delete(client);

    void this.broadcastParticipants(code);
    void syncRoomEmptyState(code, this).catch(() => {});
    this.broadcastLobbyRefresh();

    // If host disconnected and another participant is online, transfer host gracefully after 15s
    const hostStillConnected = Array.from(rt.sockets).some((c) => c.userId === rt.hostUserId);
    if (!hostStillConnected && rt.sockets.size > 0 && !rt.hostDisconnectTimer) {
      rt.hostDisconnectTimer = setTimeout(() => {
        void this.transferHostToNextOnlineParticipant(code);
      }, 15_000);
    }
  }

  private async transferHostToNextOnlineParticipant(roomCode: string): Promise<void> {
    const rt = this.rooms.get(roomCode);
    if (!rt) return;
    rt.hostDisconnectTimer = undefined;

    const hostStillConnected = Array.from(rt.sockets).some((c) => c.userId === rt.hostUserId);
    if (hostStillConnected) return;

    const onlineUserIds = this.getOnlineUserIds(roomCode);
    const livePos = computeExpectedPosition(rt.playback, Date.now());
    const previousHostId = rt.hostUserId;

    if (isUsingFallbackStore()) {
      const outcome = fallbackStore.leaveRoom(
        roomCode,
        previousHostId,
        onlineUserIds,
        livePos,
        rt.playback.isPlaying,
        'host_disconnected'
      );
      if (outcome.newHostUserId) {
        await this.notifyHostChanged(roomCode, outcome.newHostUserId, outcome.systemMessage);
      }
      return;
    }

    try {
      const rows = await db
        .select()
        .from(roomParticipants)
        .where(eq(roomParticipants.roomId, rt.roomId));

      const replacement = selectDeterministicReplacementHost(
        rows.map((p) => ({
          userId: p.userId,
          displayName: p.displayName,
          status: p.status as 'joined' | 'pending' | 'kicked' | 'left',
          online: onlineUserIds.has(p.userId),
          joinedAtMs: p.joinedAt.getTime(),
        })),
        previousHostId
      );
      if (!replacement) return;

      await db
        .update(watchRooms)
        .set({ hostUserId: replacement.userId })
        .where(eq(watchRooms.id, rt.roomId));

      await db
        .update(roomParticipants)
        .set({ role: 'participant' })
        .where(eq(roomParticipants.roomId, rt.roomId));

      await db
        .update(roomParticipants)
        .set({ role: 'host' })
        .where(
          and(
            eq(roomParticipants.roomId, rt.roomId),
            eq(roomParticipants.userId, replacement.userId)
          )
        );

      await db.insert(hostTransfers).values({
        roomId: rt.roomId,
        fromUserId: previousHostId,
        toUserId: replacement.userId,
        reason: 'host_disconnected',
        playbackPositionSec: livePos,
        wasPlaying: rt.playback.isPlaying,
      });

      const [sysMsg] = await db
        .insert(chatMessages)
        .values({
          roomId: rt.roomId,
          userId: replacement.userId,
          authorName: 'Watch Party',
          content: `Host disconnected. ${replacement.displayName} is now the session host — playback continues.`,
          messageType: 'system',
        })
        .returning();

      await this.notifyHostChanged(
        roomCode,
        replacement.userId,
        sysMsg ? this.formatChatRow(sysMsg) : undefined
      );
    } catch (err) {
      if (isDbConnectionError(err)) {
        markDbFallbackActive();
        const outcome = fallbackStore.leaveRoom(
          roomCode,
          previousHostId,
          onlineUserIds,
          livePos,
          rt.playback.isPlaying,
          'host_disconnected'
        );
        if (outcome.newHostUserId) {
          await this.notifyHostChanged(roomCode, outcome.newHostUserId, outcome.systemMessage);
        }
        return;
      }
      console.error('Automatic host transfer failed:', err);
    }
  }

  private async handlePlaybackCommand(
    client: ConnectedClient,
    msg: Record<string, unknown>
  ): Promise<void> {
    const roomCode = client.roomCode;
    if (!roomCode) return;
    const rt = this.rooms.get(roomCode);
    if (!rt) return;

    // Strictly enforce host-only authoritative playback control
    if (client.userId !== rt.hostUserId) {
      this.send(client.ws, {
        type: 'error',
        message: 'Only the room host can control synchronized playback.',
      });
      return;
    }

    if (!this.playbackLimiter.allow(`pb:${client.userId}`)) {
      return;
    }

    const action = typeof msg.action === 'string' ? msg.action : '';
    const positionSec = typeof msg.positionSec === 'number' ? msg.positionSec : undefined;
    const playbackRate = typeof msg.playbackRate === 'number' ? msg.playbackRate : undefined;
    const nowMs = Date.now();

    if (action === 'play') {
      rt.playback = applyHostPlaybackAction(rt.playback, { type: 'play', positionSec }, nowMs);
    } else if (action === 'pause') {
      rt.playback = applyHostPlaybackAction(rt.playback, { type: 'pause', positionSec }, nowMs);
    } else if (action === 'seek' && positionSec !== undefined) {
      rt.playback = applyHostPlaybackAction(rt.playback, { type: 'seek', positionSec }, nowMs);
    } else if (action === 'rate' && playbackRate !== undefined) {
      rt.playback = applyHostPlaybackAction(rt.playback, { type: 'rate', playbackRate }, nowMs);
    } else {
      return;
    }

    await this.persistPlaybackState(rt, client.userId);

    const snapshot: PlaybackSnapshot = {
      ...rt.playback,
      serverNowMs: nowMs,
    };

    this.broadcastToRoom(roomCode, {
      type: 'playback:update',
      roomCode,
      action,
      triggeredBy: client.displayName,
      playback: snapshot,
    });
    this.broadcastLobbyRefresh();
  }

  private async persistPlaybackState(rt: ActiveRoomRuntime, updatedByUserId?: number): Promise<void> {
    if (isUsingFallbackStore()) {
      fallbackStore.playback.set(rt.roomId, {
        roomId: rt.roomId,
        movieId: rt.playback.movieId,
        isPlaying: rt.playback.isPlaying,
        positionSec: rt.playback.positionSec,
        playbackRate: rt.playback.playbackRate,
        lastSyncAt: new Date(rt.playback.lastSyncAtMs),
        updatedByUserId: updatedByUserId ?? null,
      });
      return;
    }
    try {
      await db
        .insert(playbackStates)
        .values({
          roomId: rt.roomId,
          movieId: rt.playback.movieId,
          isPlaying: rt.playback.isPlaying,
          positionSec: rt.playback.positionSec,
          playbackRate: rt.playback.playbackRate,
          lastSyncAt: new Date(rt.playback.lastSyncAtMs),
          updatedByUserId: updatedByUserId ?? null,
        })
        .onConflictDoUpdate({
          target: playbackStates.roomId,
          set: {
            isPlaying: rt.playback.isPlaying,
            positionSec: rt.playback.positionSec,
            playbackRate: rt.playback.playbackRate,
            lastSyncAt: new Date(rt.playback.lastSyncAtMs),
            updatedByUserId: updatedByUserId ?? undefined,
          },
        });
    } catch (err) {
      if (isDbConnectionError(err)) {
        markDbFallbackActive();
        fallbackStore.playback.set(rt.roomId, {
          roomId: rt.roomId,
          movieId: rt.playback.movieId,
          isPlaying: rt.playback.isPlaying,
          positionSec: rt.playback.positionSec,
          playbackRate: rt.playback.playbackRate,
          lastSyncAt: new Date(rt.playback.lastSyncAtMs),
          updatedByUserId: updatedByUserId ?? null,
        });
        return;
      }
      console.error('Failed to persist playback state:', err);
    }
  }

  private async handleChatSend(
    client: ConnectedClient,
    msg: Record<string, unknown>
  ): Promise<void> {
    const roomCode = client.roomCode;
    if (!roomCode) return;
    const rt = this.rooms.get(roomCode);
    if (!rt) return;

    if (!this.chatLimiter.allow(`chat:${client.userId}`)) {
      this.send(client.ws, {
        type: 'error',
        message: 'You are sending messages too quickly. Please pause a moment.',
      });
      return;
    }

    const rawContent = typeof msg.content === 'string' ? msg.content.trim() : '';
    if (!rawContent || rawContent.length > 500) return;

    if (isUsingFallbackStore()) {
      const saved = fallbackStore.addChatMessage({
        roomId: rt.roomId,
        userId: client.userId,
        authorName: client.displayName,
        authorAvatar: client.avatarUrl,
        content: rawContent,
        messageType: 'text',
      });
      this.broadcastToRoom(roomCode, {
        type: 'chat:message',
        roomCode,
        message: saved,
      });
      return;
    }

    try {
      const [inserted] = await db
        .insert(chatMessages)
        .values({
          roomId: rt.roomId,
          userId: client.userId,
          authorName: client.displayName,
          authorAvatar: client.avatarUrl,
          content: rawContent,
          messageType: 'text',
        })
        .returning();

      if (inserted) {
        this.broadcastToRoom(roomCode, {
          type: 'chat:message',
          roomCode,
          message: this.formatChatRow(inserted),
        });
      }
    } catch (err) {
      if (isDbConnectionError(err)) {
        markDbFallbackActive();
        const saved = fallbackStore.addChatMessage({
          roomId: rt.roomId,
          userId: client.userId,
          authorName: client.displayName,
          authorAvatar: client.avatarUrl,
          content: rawContent,
          messageType: 'text',
        });
        this.broadcastToRoom(roomCode, {
          type: 'chat:message',
          roomCode,
          message: saved,
        });
        return;
      }
      console.error('Failed to save chat message:', err);
    }
  }

  private async handleChatReaction(
    client: ConnectedClient,
    msg: Record<string, unknown>
  ): Promise<void> {
    const roomCode = client.roomCode;
    if (!roomCode) return;
    const rt = this.rooms.get(roomCode);
    if (!rt) return;

    if (!this.chatLimiter.allow(`react:${client.userId}`)) return;

    const emoji = typeof msg.emoji === 'string' ? msg.emoji.trim() : '';
    if (!isValidReactionEmoji(emoji)) return;

    this.broadcastToRoom(roomCode, {
      type: 'chat:reaction',
      roomCode,
      emoji,
      authorName: client.displayName,
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    });
  }

  private async handleChatDelete(
    client: ConnectedClient,
    msg: Record<string, unknown>
  ): Promise<void> {
    const roomCode = client.roomCode;
    if (!roomCode) return;
    const rt = this.rooms.get(roomCode);
    if (!rt) return;

    const messageId = typeof msg.messageId === 'number' ? msg.messageId : 0;
    if (!messageId) return;

    if (isUsingFallbackStore()) {
      const deleted = fallbackStore.deleteChatMessage(rt.roomId, messageId, client.userId, rt.hostUserId);
      if (deleted) {
        this.broadcastToRoom(roomCode, { type: 'chat:deleted', roomCode, messageId });
      }
      return;
    }

    const [existing] = await db
      .select()
      .from(chatMessages)
      .where(and(eq(chatMessages.id, messageId), eq(chatMessages.roomId, rt.roomId)))
      .limit(1);

    if (!existing) return;
    // Allow host or message author to delete
    if (client.userId !== rt.hostUserId && client.userId !== existing.userId) {
      this.send(client.ws, {
        type: 'error',
        message: 'Only the host or message author can delete this message.',
      });
      return;
    }

    await db
      .update(chatMessages)
      .set({ deletedAt: new Date(), deletedByUserId: client.userId })
      .where(eq(chatMessages.id, messageId));

    this.broadcastToRoom(roomCode, {
      type: 'chat:deleted',
      roomCode,
      messageId,
    });
  }

  public async broadcastParticipants(roomCode: string): Promise<void> {
    const rt = this.rooms.get(roomCode);
    if (!rt) return;

    const broadcastFromFallback = () => {
      const onlineIds = this.getOnlineUserIds(roomCode);
      const list: RoomParticipantInfo[] = Array.from(
        fallbackStore.participants.get(rt.roomId)?.values() ?? []
      )
        .filter((r) => r.status === 'joined' || r.status === 'pending')
        .sort((a, b) => (a.role === 'host' ? -1 : b.role === 'host' ? 1 : a.joinedAt.getTime() - b.joinedAt.getTime()))
        .map((r) => ({
          userId: r.userId,
          displayName: r.displayName,
          avatarUrl: r.avatarUrl,
          role: r.role,
          status: r.status,
          online: onlineIds.has(r.userId) || r.userId === rt.hostUserId,
          joinedAt: r.joinedAt.toISOString(),
        }));
      this.broadcastToRoom(roomCode, {
        type: 'room:participants',
        roomCode,
        participants: list,
      });
    };

    if (isUsingFallbackStore()) {
      broadcastFromFallback();
      return;
    }

    try {
      const rows = await db
        .select()
        .from(roomParticipants)
        .where(eq(roomParticipants.roomId, rt.roomId))
        .orderBy(desc(roomParticipants.role), roomParticipants.joinedAt);

      const onlineIds = this.getOnlineUserIds(roomCode);
      const list: RoomParticipantInfo[] = rows
        .filter((r) => r.status === 'joined' || r.status === 'pending')
        .map((r) => ({
          userId: r.userId,
          displayName: r.displayName,
          avatarUrl: r.avatarUrl,
          role: r.role === 'host' ? 'host' : 'participant',
          status: r.status as RoomParticipantInfo['status'],
          online: onlineIds.has(r.userId),
          joinedAt: r.joinedAt.toISOString(),
        }));

      this.broadcastToRoom(roomCode, {
        type: 'room:participants',
        roomCode,
        participants: list,
      });
    } catch (err) {
      if (isDbConnectionError(err)) {
        markDbFallbackActive();
        broadcastFromFallback();
        return;
      }
      console.error('Failed to broadcast participants:', err);
    }
  }

  private formatChatRow(row: typeof chatMessages.$inferSelect): ChatMessageItem {
    return {
      id: row.id,
      roomId: row.roomId,
      userId: row.userId,
      authorName: row.authorName,
      authorAvatar: row.authorAvatar,
      content: row.deletedAt ? 'Message removed by moderator' : row.content,
      messageType: row.messageType as ChatMessageItem['messageType'],
      deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
    };
  }

  private broadcastToRoom(roomCode: string, payload: Record<string, unknown>): void {
    const rt = this.rooms.get(roomCode);
    if (!rt) return;
    const serialized = JSON.stringify(payload);
    for (const client of rt.sockets) {
      if (client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(serialized);
      }
    }
  }

  private send(ws: WebSocket, payload: Record<string, unknown>): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  public close(): void {
    clearInterval(this.heartbeatInterval);
    this.wss.close();
  }
}
