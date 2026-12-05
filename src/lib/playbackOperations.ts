/**
 * Centralized playback operation coordinator & streaming ticket expiry helpers
 * for WatchPartyRoom. Coordinates seek, audio_switch, and session_recover
 * operations with monotonic IDs so obsolete operations never override newer
 * user actions, while preserving exact play/pause intent.
 */

export type PlaybackOperationType =
  | 'seek'
  | 'audio_switch'
  | 'compat_switch'
  | 'session_recover';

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
  generation?: number;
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
    generation?: number;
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
      generation: input.generation,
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

  public complete(opId: number, currentGeneration?: number): PlaybackOperation | null {
    if (!this.activeOp || this.activeOp.opId !== opId || this.activeOp.status !== 'pending') {
      return null;
    }
    if (
      currentGeneration !== undefined &&
      this.activeOp.generation !== undefined &&
      this.activeOp.generation !== currentGeneration
    ) {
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

/**
 * Computes the user-visible movie clock without falsely ticking forward
 * while the video element is black / unready during buffering or recovery.
 */
export function computeDisplayedMovieTime(params: {
  videoReadyState: number;
  videoCurrentTime: number;
  hasDecodedFrame: boolean;
  compatMode: boolean;
  compatStartSec: number;
  lastRenderedFramePosSec: number;
  recoveryTargetPosSec: number | null;
}): number {
  if (params.hasDecodedFrame && params.videoReadyState >= 1 && Number.isFinite(params.videoCurrentTime)) {
    return Math.max(
      0,
      (params.compatMode ? params.compatStartSec : 0) + params.videoCurrentTime
    );
  }
  if (params.recoveryTargetPosSec !== null && Number.isFinite(params.recoveryTargetPosSec)) {
    return Math.max(0, params.recoveryTargetPosSec);
  }
  return Math.max(0, params.lastRenderedFramePosSec);
}

export type MediaErrorCategory =
  | 'aborted'
  | 'ticket_expired'
  | 'drive_disconnected'
  | 'ffmpeg_failed'
  | 'timeout'
  | 'network'
  | 'decode'
  | 'unsupported_format'
  | 'unknown';

export interface ClassifiedMediaError {
  category: MediaErrorCategory;
  message: string;
  canAutoRetryTicket: boolean;
  canAutoSwitchAudioCompat: boolean;
  canAutoSwitchVideoCompat: boolean;
}

export function classifyMediaError(input: {
  videoErrorCode?: number | null;
  httpStatus?: number | null;
  backendCode?: string | null;
  backendError?: string | null;
  networkFailed?: boolean;
  audioCompatMode: boolean;
  videoCompatMode: boolean;
  compatTried: boolean;
  videoCompatTried: boolean;
}): ClassifiedMediaError {
  const code = input.videoErrorCode ?? 0;
  const status = input.httpStatus ?? null;
  const bCode = input.backendCode ?? null;

  if (status === 401 || bCode === 'STREAM_TICKET_EXPIRED') {
    return {
      category: 'ticket_expired',
      message: 'Streaming authorization expired. Renewing playback session...',
      canAutoRetryTicket: true,
      canAutoSwitchAudioCompat: false,
      canAutoSwitchVideoCompat: false,
    };
  }
  if (bCode === 'DRIVE_DISCONNECTED') {
    return {
      category: 'drive_disconnected',
      message:
        input.backendError ||
        'Unable to stream this Google Drive file. Please verify that the publisher\'s Google Drive is still connected.',
      canAutoRetryTicket: false,
      canAutoSwitchAudioCompat: false,
      canAutoSwitchVideoCompat: false,
    };
  }
  if (status === 403) {
    return {
      category: 'drive_disconnected',
      message: input.backendError || 'Stream authorization could not be verified. Click Retry Stream.',
      canAutoRetryTicket: false,
      canAutoSwitchAudioCompat: false,
      canAutoSwitchVideoCompat: false,
    };
  }
  if (bCode === 'FFMPEG_TRANSCODE_TIMEOUT' || status === 504) {
    return {
      category: 'timeout',
      message:
        input.backendError ||
        'Media transcoding timed out before producing playable output. Click Retry Stream.',
      canAutoRetryTicket: false,
      canAutoSwitchAudioCompat: false,
      canAutoSwitchVideoCompat: false,
    };
  }
  if (bCode === 'FFMPEG_TRANSCODE_FAILED' || status === 502) {
    return {
      category: 'ffmpeg_failed',
      message: input.backendError || 'Media compatibility transcode failed. Click Retry Stream.',
      canAutoRetryTicket: false,
      canAutoSwitchAudioCompat: false,
      canAutoSwitchVideoCompat: false,
    };
  }
  if (input.networkFailed || code === 2) {
    return {
      category: 'network',
      message: 'Temporary network interruption while loading stream. Click Retry Stream to resume.',
      canAutoRetryTicket: false,
      canAutoSwitchAudioCompat: false,
      canAutoSwitchVideoCompat: false,
    };
  }
  if (status !== null && status >= 400) {
    return {
      category: 'network',
      message:
        input.backendError ||
        `Temporary streaming error (HTTP ${status}). Click Retry Stream to resume.`,
      canAutoRetryTicket: false,
      canAutoSwitchAudioCompat: false,
      canAutoSwitchVideoCompat: false,
    };
  }
  if (code === 1) {
    return {
      category: 'aborted',
      message: 'Media loading was interrupted. Click Retry Stream to resume.',
      canAutoRetryTicket: false,
      canAutoSwitchAudioCompat: false,
      canAutoSwitchVideoCompat: false,
    };
  }
  if (code === 3) {
    if (!input.videoCompatMode && !input.videoCompatTried) {
      return {
        category: 'decode',
        message: 'Video decode failed in browser; switching to 8-bit H.264 compatibility stream...',
        canAutoRetryTicket: false,
        canAutoSwitchAudioCompat: false,
        canAutoSwitchVideoCompat: true,
      };
    }
    return {
      category: 'decode',
      message: 'Browser failed to decode this video stream. Click Retry Stream.',
      canAutoRetryTicket: false,
      canAutoSwitchAudioCompat: false,
      canAutoSwitchVideoCompat: false,
    };
  }
  // code === 4 (MEDIA_ERR_SRC_NOT_SUPPORTED) or fallback when HTTP 200/206 returned
  if (!input.audioCompatMode && !input.compatTried) {
    return {
      category: 'unsupported_format',
      message: 'Switching to browser-compatible AAC/MP4 stream...',
      canAutoRetryTicket: false,
      canAutoSwitchAudioCompat: true,
      canAutoSwitchVideoCompat: false,
    };
  }
  if (!input.videoCompatMode && !input.videoCompatTried) {
    return {
      category: 'unsupported_format',
      message: 'Video codec or 10-bit pixel format is unsupported natively; switching to 8-bit H.264 transcode...',
      canAutoRetryTicket: false,
      canAutoSwitchAudioCompat: false,
      canAutoSwitchVideoCompat: true,
    };
  }
  return {
    category: 'unsupported_format',
    message: 'Media stream format is unsupported or transcode failed. Click Retry Stream.',
    canAutoRetryTicket: false,
    canAutoSwitchAudioCompat: false,
    canAutoSwitchVideoCompat: false,
  };
}
