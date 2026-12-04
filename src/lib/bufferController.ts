/**
 * Adaptive background buffer & seek priority controller for WatchPartyRoom.
 * Runs completely headlessly (zero UI / timeline changes) to:
 *  - Measure real playable forward buffer from `video.buffered`
 *  - Estimate throughput & network stability (slow / medium / fast / unstable)
 *  - Dynamically adjust target forward buffer (min..max configurable)
 *  - Cancel obsolete speculative preloads immediately on seek
 *  - Pre-warm upcoming byte ranges for Range-seekable streams within strict limits
 */

export type NetworkTier = 'slow' | 'medium' | 'fast' | 'unstable';

export interface BufferControllerConfig {
  minBufferSec: number;
  maxBufferSec: number;
  targetBackwardSec: number;
  maxConcurrentPreloads: number;
}

export interface BufferMetricsSnapshot {
  networkTier: NetworkTier;
  estimatedMbps: number;
  forwardBufferedSec: number;
  backwardBufferedSec: number;
  targetBufferSec: number;
  targetBackwardSec: number;
  recentStalls: number;
  activePreloads: number;
  seekGeneration: number;
}

export interface TimeRangeLike {
  length: number;
  start(index: number): number;
  end(index: number): number;
}

export const DEFAULT_BUFFER_CONFIG: BufferControllerConfig = {
  minBufferSec: 12,
  maxBufferSec: 60,
  targetBackwardSec: 60,
  maxConcurrentPreloads: 1,
};

/**
 * Computes contiguous playable backward buffer duration (seconds) behind `currentTime`.
 */
export function getBackwardBufferedSec(
  buffered: TimeRangeLike | null | undefined,
  currentTime: number
): number {
  if (!buffered || buffered.length === 0 || !Number.isFinite(currentTime)) {
    return 0;
  }
  const t = Math.max(0, currentTime);
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (t >= start && t <= end + 0.25) {
      return Math.max(0, t - start);
    }
  }
  return 0;
}

/**
 * Computes contiguous playable forward buffer duration (seconds) starting at `currentTime`.
 * Never confuses raw downloaded bytes with playable media time.
 */
export function getForwardBufferedSec(
  buffered: TimeRangeLike | null | undefined,
  currentTime: number
): number {
  if (!buffered || buffered.length === 0 || !Number.isFinite(currentTime)) {
    return 0;
  }
  const t = Math.max(0, currentTime);
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (t >= start - 0.25 && t <= end) {
      return Math.max(0, end - t);
    }
  }
  return 0;
}

/**
 * Checks whether a target local timestamp is already covered by `video.buffered`
 * with at least `minLeadSec` of playable data so seeks can happen in-memory without
 * restarting the stream.
 */
export function isTimestampBuffered(
  buffered: TimeRangeLike | null | undefined,
  targetLocalSec: number,
  minLeadSec = 0.5
): boolean {
  if (!buffered || buffered.length === 0 || !Number.isFinite(targetLocalSec) || targetLocalSec < 0) {
    return false;
  }
  for (let i = 0; i < buffered.length; i++) {
    const start = buffered.start(i);
    const end = buffered.end(i);
    if (targetLocalSec >= start && targetLocalSec + minLeadSec <= end) {
      return true;
    }
  }
  return false;
}

export function classifyNetworkTier(
  estimatedMbps: number,
  recentStalls: number
): NetworkTier {
  if (recentStalls >= 2) return 'unstable';
  if (estimatedMbps < 1.5) return 'slow';
  if (estimatedMbps < 6) return 'medium';
  return 'fast';
}

export function computeTargetBufferSec(
  tier: NetworkTier,
  playbackRate: number,
  config: BufferControllerConfig = DEFAULT_BUFFER_CONFIG
): number {
  const rateScale = Math.min(2, Math.max(1, Number.isFinite(playbackRate) ? playbackRate : 1));
  let base: number;
  switch (tier) {
    case 'unstable':
      base = 16;
      break;
    case 'slow':
      base = 25;
      break;
    case 'medium':
      base = 45;
      break;
    case 'fast':
      base = 60;
      break;
  }
  return Math.min(config.maxBufferSec, Math.max(config.minBufferSec, Math.round(base * rateScale)));
}

export function computePreloadChunkBytes(tier: NetworkTier): number {
  switch (tier) {
    case 'unstable':
      return 256 * 1024;
    case 'slow':
      return 512 * 1024;
    case 'medium':
      return 1024 * 1024;
    case 'fast':
      return 2 * 1024 * 1024;
  }
}

export class AdaptiveBufferController {
  private readonly config: BufferControllerConfig;
  private estimatedMbps: number;
  private stallTimestampsMs: number[] = [];
  private seekGeneration = 0;
  private preloadAbortController: AbortController | null = null;
  private activePreloads = 0;
  private lastPreloadedOffset = -1;
  private lastForwardBufferedSec = 0;
  private lastPreloadAtMs = 0;

  constructor(
    config: Partial<BufferControllerConfig> = {},
    initialDownlinkMbps?: number
  ) {
    this.config = { ...DEFAULT_BUFFER_CONFIG, ...config };
    this.estimatedMbps =
      typeof initialDownlinkMbps === 'number' && Number.isFinite(initialDownlinkMbps) && initialDownlinkMbps > 0
        ? initialDownlinkMbps
        : 4.0;
  }

  public recordThroughputSample(bytes: number, durationMs: number): void {
    if (!Number.isFinite(bytes) || !Number.isFinite(durationMs) || bytes <= 0 || durationMs <= 0) {
      return;
    }
    const sampleMbps = (bytes * 8) / (durationMs / 1000) / 1_000_000;
    if (!Number.isFinite(sampleMbps) || sampleMbps <= 0) return;
    // EWMA smoothing (0.7 previous, 0.3 new) to avoid jittery oscillation
    this.estimatedMbps = Math.max(0.2, Math.min(200, this.estimatedMbps * 0.7 + sampleMbps * 0.3));
  }

  public recordStall(nowMs = Date.now()): void {
    this.stallTimestampsMs.push(nowMs);
    this.pruneStalls(nowMs);
  }

  private pruneStalls(nowMs: number): void {
    const cutoff = nowMs - 60_000;
    this.stallTimestampsMs = this.stallTimestampsMs.filter((t) => t >= cutoff);
  }

  /**
   * Priority 2: Immediately cancels any speculative background preload when a user
   * or host seek starts so obsolete requests never delay the new seek.
   */
  public onSeekStart(): number {
    this.seekGeneration += 1;
    this.cancelPreloads();
    this.lastPreloadedOffset = -1;
    return this.seekGeneration;
  }

  public cancelPreloads(): void {
    if (this.preloadAbortController) {
      this.preloadAbortController.abort();
      this.preloadAbortController = null;
    }
  }

  public getMetrics(
    buffered: TimeRangeLike | null | undefined,
    currentTime: number,
    playbackRate = 1,
    nowMs = Date.now()
  ): BufferMetricsSnapshot {
    this.pruneStalls(nowMs);
    const recentStalls = this.stallTimestampsMs.length;
    const networkTier = classifyNetworkTier(this.estimatedMbps, recentStalls);
    const forwardBufferedSec = getForwardBufferedSec(buffered, currentTime);
    const backwardBufferedSec = getBackwardBufferedSec(buffered, currentTime);
    this.lastForwardBufferedSec = forwardBufferedSec;
    const targetBufferSec = computeTargetBufferSec(networkTier, playbackRate, this.config);

    return {
      networkTier,
      estimatedMbps: Number(this.estimatedMbps.toFixed(2)),
      forwardBufferedSec: Number(forwardBufferedSec.toFixed(2)),
      backwardBufferedSec: Number(backwardBufferedSec.toFixed(2)),
      targetBufferSec,
      targetBackwardSec: this.config.targetBackwardSec,
      recentStalls,
      activePreloads: this.activePreloads,
      seekGeneration: this.seekGeneration,
    };
  }

  /**
   * Coordinates speculative Range pre-warming for Range-seekable streams (non-transcoded)
   * when forward buffer is below target. Never runs during active seeks, when target
   * buffer is already met, or on unstable networks with active stalls.
   */
  public async maybePreloadNextRange(params: {
    streamUrl: string;
    buffered: TimeRangeLike | null | undefined;
    currentTime: number;
    durationSec: number;
    playbackRate: number;
    isRangeSeekable: boolean;
    estimatedByteOffset?: number;
    nowMs?: number;
    fetchImpl?: typeof fetch;
  }): Promise<boolean> {
    const nowMs = params.nowMs ?? Date.now();
    if (!params.isRangeSeekable || !params.streamUrl) return false;
    if (this.activePreloads >= this.config.maxConcurrentPreloads) return false;
    if (nowMs - this.lastPreloadAtMs < 2500) return false;

    const metrics = this.getMetrics(
      params.buffered,
      params.currentTime,
      params.playbackRate,
      nowMs
    );
    if (metrics.forwardBufferedSec >= metrics.targetBufferSec) return false;
    if (metrics.networkTier === 'unstable' && metrics.forwardBufferedSec >= this.config.minBufferSec) {
      return false;
    }

    const chunkBytes = computePreloadChunkBytes(metrics.networkTier);
    const startByte = Math.max(0, Math.floor(params.estimatedByteOffset ?? 0));
    if (startByte === this.lastPreloadedOffset) return false;

    const genAtStart = this.seekGeneration;
    this.cancelPreloads();
    const controller = new AbortController();
    this.preloadAbortController = controller;
    this.activePreloads += 1;
    this.lastPreloadAtMs = nowMs;
    this.lastPreloadedOffset = startByte;

    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const doFetch = params.fetchImpl ?? fetch;
    try {
      const resp = await doFetch(params.streamUrl, {
        method: 'GET',
        headers: {
          Range: `bytes=${startByte}-${startByte + chunkBytes - 1}`,
        },
        signal: controller.signal,
      });
      if (genAtStart !== this.seekGeneration || controller.signal.aborted) {
        await resp.body?.cancel().catch(() => {});
        return false;
      }
      if (resp.ok || resp.status === 206) {
        const reader = resp.body?.getReader();
        let received = 0;
        if (reader) {
          while (true) {
            if (genAtStart !== this.seekGeneration || controller.signal.aborted) {
              await reader.cancel().catch(() => {});
              break;
            }
            const { done, value } = await reader.read();
            if (done || !value) break;
            received += value.length;
          }
        } else {
          const buf = await resp.arrayBuffer();
          received = buf.byteLength;
        }
        const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
        if (received > 0 && elapsed > 0) {
          this.recordThroughputSample(received, elapsed);
        }
        return received > 0;
      }
      return false;
    } catch {
      return false;
    } finally {
      this.activePreloads = Math.max(0, this.activePreloads - 1);
      if (this.preloadAbortController === controller) {
        this.preloadAbortController = null;
      }
    }
  }

  public destroy(): void {
    this.cancelPreloads();
  }
}
