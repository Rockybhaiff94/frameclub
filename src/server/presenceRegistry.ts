import type { SessionPlatform } from '../lib/security.ts';

export type PresenceConnectionStatus = 'connected' | 'reconnecting' | 'disconnected';

export interface ActivePresenceSession {
  sessionId: string;
  userId: number;
  roomId: number | null;
  roomCode: string;
  platform: SessionPlatform;
  connectedAtMs: number;
  lastHeartbeatMs: number;
  connectionStatus: PresenceConnectionStatus;
}

export const DEFAULT_PRESENCE_TTL_MS = 30_000;

/**
 * Server-authoritative room presence registry.
 * Tracks individual connection sessions (`sessionId`) so:
 * - Multiple tabs/devices for the same user count as 1 unique viewer.
 * - Crashed tabs, closed Discord Activities, or network drops expire after TTL.
 * - Explicit leaves/unloads remove the session immediately.
 * - `platform` ('discord_activity' | 'website') is stored per-session, not per-account.
 */
export class PresenceRegistry {
  private sessionsById = new Map<string, ActivePresenceSession>();

  public heartbeatSession(input: {
    sessionId: string;
    userId: number;
    roomId?: number | null;
    roomCode: string;
    platform: SessionPlatform;
    nowMs?: number;
  }): ActivePresenceSession {
    const nowMs = input.nowMs ?? Date.now();
    const code = input.roomCode.trim().toUpperCase();
    const existing = this.sessionsById.get(input.sessionId);
    const session: ActivePresenceSession = existing && existing.roomCode === code
      ? {
          ...existing,
          userId: input.userId,
          roomId: input.roomId ?? existing.roomId,
          platform: input.platform,
          lastHeartbeatMs: nowMs,
          connectionStatus: 'connected',
        }
      : {
          sessionId: input.sessionId,
          userId: input.userId,
          roomId: input.roomId ?? null,
          roomCode: code,
          platform: input.platform,
          connectedAtMs: nowMs,
          lastHeartbeatMs: nowMs,
          connectionStatus: 'connected',
        };
    this.sessionsById.set(input.sessionId, session);
    return session;
  }

  public disconnectSession(sessionId: string): ActivePresenceSession | null {
    const existing = this.sessionsById.get(sessionId) ?? null;
    if (existing) {
      this.sessionsById.delete(sessionId);
    }
    return existing;
  }

  public disconnectUserFromRoom(roomCode: string, userId: number): number {
    const code = roomCode.trim().toUpperCase();
    let removed = 0;
    for (const [id, session] of this.sessionsById.entries()) {
      if (session.roomCode === code && session.userId === userId) {
        this.sessionsById.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  public clearRoom(roomCode: string): number {
    const code = roomCode.trim().toUpperCase();
    let removed = 0;
    for (const [id, session] of this.sessionsById.entries()) {
      if (session.roomCode === code) {
        this.sessionsById.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  public expireStaleSessions(nowMs = Date.now(), ttlMs = DEFAULT_PRESENCE_TTL_MS): number {
    let expired = 0;
    for (const [id, session] of this.sessionsById.entries()) {
      if (nowMs - session.lastHeartbeatMs > ttlMs) {
        this.sessionsById.delete(id);
        expired += 1;
      }
    }
    return expired;
  }

  public getActiveSessions(
    roomCode: string,
    nowMs = Date.now(),
    ttlMs = DEFAULT_PRESENCE_TTL_MS
  ): ActivePresenceSession[] {
    this.expireStaleSessions(nowMs, ttlMs);
    const code = roomCode.trim().toUpperCase();
    const out: ActivePresenceSession[] = [];
    for (const session of this.sessionsById.values()) {
      if (session.roomCode === code && session.connectionStatus === 'connected') {
        out.push(session);
      }
    }
    return out;
  }

  public getActiveUserIds(
    roomCode: string,
    nowMs = Date.now(),
    ttlMs = DEFAULT_PRESENCE_TTL_MS
  ): Set<number> {
    const sessions = this.getActiveSessions(roomCode, nowMs, ttlMs);
    const ids = new Set<number>();
    for (const s of sessions) ids.add(s.userId);
    return ids;
  }

  public getActiveViewerCount(
    roomCode: string,
    nowMs = Date.now(),
    ttlMs = DEFAULT_PRESENCE_TTL_MS
  ): number {
    return this.getActiveUserIds(roomCode, nowMs, ttlMs).size;
  }

  public clearAll(): void {
    this.sessionsById.clear();
  }
}

export const presenceRegistry = new PresenceRegistry();
