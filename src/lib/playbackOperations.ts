/**
 * Centralized playback operation coordinator & streaming ticket expiry helpers
 * for WatchPartyRoom. Coordinates seek, audio_switch, and session_recover
 * operations with monotonic IDs so obsolete operations never override newer
 * user actions, while preserving exact play/pause intent.
 */

export type PlaybackOperationType = 'seek' | 'audio_switch' | 'session_recover';

export type PlaybackMachineState =
  | 'IDLE'
  | 'INITIALIZING'
  | 'READY'
  | 'PLAYING'
  | 'PAUSED'
  | 'SEEKING'
  | 'BUFFERING'
  | 'RECOVERING'
  | 'ERROR';

export function logPlaybackDiag(
  event: string,
  details: Record<string, string | number | boolean | null | undefined>
): void {
  if (typeof window === 'undefined') return;
  const enabled =
    (window as Window & { __FRAMECLUB_DIAG__?: boolean }).__FRAMECLUB_DIAG__ === true ||
    window.location.search.includes('diag=1');
  if (!enabled) return;
  console.debug(`[PlaybackDiag] ${event}`, details);
}

export interface PlaybackOperation {
  opId: number;
  type: PlaybackOperationType;
  targetPositionSec: number;
  targetAudioTrackIdx: number;
  wasPlaying: boolean;
  label?: string;
  startedAtMs: number;
  status: 'pending' | 'completed' | 'cancelled';
}

export class PlaybackOperationCoordinator {
  private seq = 0;
  private activeOp: PlaybackOperation | null = null;
  private machineState: PlaybackMachineState = 'IDLE';

  public getState(): PlaybackMachineState {
    return this.machineState;
  }

  public transition(next: PlaybackMachineState, reason: string, extra?: Record<string, string | number | boolean | null | undefined>): void {
    const prev = this.machineState;
    if (prev === next) return;
    this.machineState = next;
    logPlaybackDiag('state_transition', { prev, next, reason, ...extra });
  }

  public start(input: {
    type: PlaybackOperationType;
    targetPositionSec: number;
    targetAudioTrackIdx: number;
    wasPlaying: boolean;
    label?: string;
    nowMs?: number;
  }): PlaybackOperation {
    if (this.activeOp && this.activeOp.status === 'pending') {
      this.activeOp.status = 'cancelled';
    }
    this.seq += 1;
    const op: PlaybackOperation = {
      opId: this.seq,
      type: input.type,
      targetPositionSec: Math.max(0, input.targetPositionSec),
      targetAudioTrackIdx: Math.max(0, input.targetAudioTrackIdx),
      wasPlaying: input.wasPlaying,
      label: input.label,
      startedAtMs: input.nowMs ?? Date.now(),
      status: 'pending',
    };
    this.activeOp = op;
    return op;
  }

  public getActive(): PlaybackOperation | null {
    return this.activeOp && this.activeOp.status === 'pending' ? this.activeOp : null;
  }

  public isCurrent(opId: number): boolean {
    return Boolean(this.activeOp && this.activeOp.opId === opId && this.activeOp.status === 'pending');
  }

  public complete(opId: number): PlaybackOperation | null {
    if (!this.activeOp || this.activeOp.opId !== opId || this.activeOp.status !== 'pending') {
      return null;
    }
    this.activeOp.status = 'completed';
    return this.activeOp;
  }

  public cancelActive(): void {
    if (this.activeOp && this.activeOp.status === 'pending') {
      this.activeOp.status = 'cancelled';
    }
  }
}

/**
 * Extracts `exp` (in milliseconds) from a signed `/api/movies/:id/stream?ticket=...` URL
 * without needing the HMAC secret on the client.
 */
export function parseStreamTicketExpMs(streamUrl: string | undefined | null): number | null {
  if (!streamUrl) return null;
  const qIdx = streamUrl.indexOf('ticket=');
  if (qIdx < 0) return null;
  const rawTicket = decodeURIComponent(streamUrl.slice(qIdx + 7).split('&')[0] || '');
  const dotIdx = rawTicket.indexOf('.');
  if (dotIdx <= 0) return null;
  try {
    const b64 = rawTicket.slice(0, dotIdx).replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const jsonStr =
      typeof atob === 'function'
        ? atob(b64 + pad)
        : Buffer.from(b64 + pad, 'base64').toString('utf8');
    const parsed = JSON.parse(jsonStr) as { exp?: number };
    return typeof parsed.exp === 'number' && Number.isFinite(parsed.exp) ? parsed.exp * 1000 : null;
  } catch {
    return null;
  }
}

export function isTicketExpiringSoon(
  streamUrl: string | undefined | null,
  nowMs = Date.now(),
  renewWindowSec = 180
): boolean {
  const expMs = parseStreamTicketExpMs(streamUrl);
  if (expMs === null) return false;
  return expMs - nowMs <= renewWindowSec * 1000;
}
