export interface AuthoritativePlaybackState {
  movieId: number;
  isPlaying: boolean;
  /** Position in seconds recorded at `lastSyncAtMs` */
  positionSec: number;
  /** Playback speed multiplier (e.g. 0.5, 1.0, 1.25, 1.5, 2.0) */
  playbackRate: number;
  /** Server epoch milliseconds when `positionSec` was anchored */
  lastSyncAtMs: number;
  /** Duration of the movie in seconds (0 if unknown) */
  durationSec: number;
}

export type DriftAction =
  | { action: 'none'; targetSec: number; driftSec: number }
  | { action: 'soft_rate'; targetSec: number; driftSec: number; adjustedRate: number }
  | { action: 'hard_seek'; targetSec: number; driftSec: number };

export const ALLOWED_PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export function clampPlaybackRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1;
  return Math.min(2, Math.max(0.5, Math.round(rate * 100) / 100));
}

/**
 * Computes the authoritative playback timestamp at `nowMs`.
 * Guarantees late joiners land at the exact live position (never restarting at 00:00),
 * and paused rooms stay frozen at `positionSec`.
 */
export function computeExpectedPosition(
  state: AuthoritativePlaybackState,
  nowMs: number
): number {
  const basePos = Math.max(0, Number.isFinite(state.positionSec) ? state.positionSec : 0);
  const rate = clampPlaybackRate(state.playbackRate);
  let projected = basePos;

  if (state.isPlaying) {
    const elapsedSec = Math.max(0, (nowMs - state.lastSyncAtMs) / 1000);
    projected = basePos + elapsedSec * rate;
  }

  if (state.durationSec > 0) {
    return Math.min(state.durationSec, Math.max(0, projected));
  }
  return Math.max(0, projected);
}

/**
 * Computes the initial seek target for a late-joining participant, compensating
 * for the time taken between joining and finishing video buffer/metadata load.
 */
export function computeJoinPosition(
  state: AuthoritativePlaybackState,
  videoReadyAtMs: number,
  clockOffsetMs = 0
): number {
  const estimatedServerNowMs = videoReadyAtMs + clockOffsetMs;
  return computeExpectedPosition(state, estimatedServerNowMs);
}

/**
 * Evaluates playback drift between a participant's local `<video>.currentTime`
 * and the server's authoritative timeline.
 * - <= 0.6s drift: leave untouched to avoid audible stutter
 * - 0.6s .. 2.0s drift while playing: apply brief +/-5% playbackRate catch-up
 * - > 2.0s drift (or > 0.6s when paused): perform direct seek to targetSec
 */
export function evaluateDriftCorrection(
  localPositionSec: number,
  state: AuthoritativePlaybackState,
  nowMs: number,
  clockOffsetMs = 0
): DriftAction {
  const targetSec = computeExpectedPosition(state, nowMs + clockOffsetMs);
  const driftSec = targetSec - localPositionSec; // positive = local is behind
  const absDrift = Math.abs(driftSec);

  if (!state.isPlaying) {
    if (absDrift > 1.5) {
      return { action: 'hard_seek', targetSec, driftSec };
    }
    return { action: 'none', targetSec, driftSec };
  }

  if (absDrift <= 0.6) {
    return { action: 'none', targetSec, driftSec };
  }

  if (absDrift <= 2.0) {
    const baseRate = clampPlaybackRate(state.playbackRate);
    const adjustment = driftSec > 0 ? 1.05 : 0.95;
    const adjustedRate = Math.min(2.1, Math.max(0.45, Math.round(baseRate * adjustment * 100) / 100));
    return { action: 'soft_rate', targetSec, driftSec, adjustedRate };
  }

  return { action: 'hard_seek', targetSec, driftSec };
}

/**
 * Applies a host control transition (play, pause, seek, rate) atomically against server clock.
 */
export function applyHostPlaybackAction(
  current: AuthoritativePlaybackState,
  command:
    | { type: 'play'; positionSec?: number }
    | { type: 'pause'; positionSec?: number }
    | { type: 'seek'; positionSec: number }
    | { type: 'rate'; playbackRate: number },
  serverNowMs: number
): AuthoritativePlaybackState {
  const livePos = computeExpectedPosition(current, serverNowMs);
  const clampPos = (pos: number) => {
    const safe = Math.max(0, Number.isFinite(pos) ? pos : 0);
    return current.durationSec > 0 ? Math.min(current.durationSec, safe) : safe;
  };

  switch (command.type) {
    case 'play':
      return {
        ...current,
        isPlaying: true,
        positionSec: command.positionSec !== undefined ? clampPos(command.positionSec) : livePos,
        lastSyncAtMs: serverNowMs,
      };
    case 'pause':
      return {
        ...current,
        isPlaying: false,
        positionSec: command.positionSec !== undefined ? clampPos(command.positionSec) : livePos,
        lastSyncAtMs: serverNowMs,
      };
    case 'seek':
      return {
        ...current,
        positionSec: clampPos(command.positionSec),
        lastSyncAtMs: serverNowMs,
      };
    case 'rate':
      return {
        ...current,
        positionSec: livePos,
        playbackRate: clampPlaybackRate(command.playbackRate),
        lastSyncAtMs: serverNowMs,
      };
  }
}

export function formatTimecode(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
