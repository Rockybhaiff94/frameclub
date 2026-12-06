import { logPlaybackDiag } from './playbackOperations';

export const MSE_SEGMENT_DURATION_SEC = 5;

export function pickSupportedMseMime(): string | null {
  if (typeof window === 'undefined' || typeof MediaSource === 'undefined') {
    return null;
  }
  const candidates = [
    'video/mp4; codecs="avc1.640029, mp4a.40.2"',
    'video/mp4; codecs="avc1.4D401F, mp4a.40.2"',
    'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
  ];
  for (const mime of candidates) {
    try {
      if (MediaSource.isTypeSupported(mime)) return mime;
    } catch {
      // ignore
    }
  }
  return null;
}

export function buildSegmentUrl(
  segmentUrlBase: string,
  segmentIndex: number,
  audioTrackIdx: number,
  videoCompat: boolean
): string {
  const sep = segmentUrlBase.includes('?') ? '&' : '?';
  const baseWithIdx = segmentUrlBase.replace(/\/segments\/[^?]*/, `/segments/${Math.max(0, Math.floor(segmentIndex))}`);
  return `${baseWithIdx}${sep}audioTrack=${Math.max(0, Math.floor(audioTrackIdx))}${videoCompat ? '&videoCompat=h264' : ''}`;
}

export interface MseSegmentPlayerOptions {
  video: HTMLVideoElement;
  segmentUrlBase: string;
  durationSec: number;
  audioTrackIdx: number;
  videoCompat: boolean;
  initialPositionSec: number;
  movieId: number;
  roomId: number;
  onSegmentLoaded?: (info: { segmentIndex: number; cacheStatus: string | null; durationMs: number; bytes: number }) => void;
  onError?: (err: { status?: number; code?: string; message: string }) => void;
}

/**
 * Drives an HTMLVideoElement via MediaSource (MSE) using 10-second keyframe-aligned
 * fMP4 segments from `/api/movies/:id/segments/:index`. Supports instant cached-segment
 * seeks, AbortController cancellation on rapid seeks, and 1-segment-ahead prefetching.
 */
export class MseSegmentPlayer {
  private readonly opts: MseSegmentPlayerOptions;
  private mediaSource: MediaSource | null = null;
  private objectUrl: string | null = null;
  private sourceBuffer: SourceBuffer | null = null;
  private readonly loadedSegments = new Set<number>();
  private inFlightAbort: AbortController | null = null;
  private inFlightIndex: number | null = null;
  private disposed = false;
  private audioTrackIdx: number;
  private videoCompat: boolean;
  private segmentUrlBase: string;
  private appendQueue: Promise<void> = Promise.resolve();
  private generation = 0;

  constructor(opts: MseSegmentPlayerOptions) {
    this.opts = opts;
    this.audioTrackIdx = opts.audioTrackIdx;
    this.videoCompat = opts.videoCompat;
    this.segmentUrlBase = opts.segmentUrlBase;
  }

  public start(): boolean {
    const mime = pickSupportedMseMime();
    if (!mime) return false;

    const ms = new MediaSource();
    this.mediaSource = ms;
    this.objectUrl = URL.createObjectURL(ms);
    this.opts.video.src = this.objectUrl;

    ms.addEventListener(
      'sourceopen',
      () => {
        if (this.disposed || this.mediaSource !== ms) return;
        try {
          if (Number.isFinite(this.opts.durationSec) && this.opts.durationSec > 0) {
            ms.duration = this.opts.durationSec;
          }
          const sb = ms.addSourceBuffer(mime);
          sb.mode = 'segments';
          this.sourceBuffer = sb;
          const startSeg = Math.max(0, Math.floor(this.opts.initialPositionSec / MSE_SEGMENT_DURATION_SEC));
          if (this.opts.initialPositionSec > 0.5) {
            try {
              this.opts.video.currentTime = this.opts.initialPositionSec;
            } catch {
              // ignore before first segment
            }
          }
          void this.ensureSegmentForTime(this.opts.initialPositionSec, true);
          void startSeg;
        } catch (err) {
          this.opts.onError?.({
            message: err instanceof Error ? err.message : 'Unable to initialize MSE SourceBuffer.',
          });
        }
      },
      { once: true }
    );
    return true;
  }

  public updateConfig(next: {
    segmentUrlBase?: string;
    audioTrackIdx?: number;
    videoCompat?: boolean;
    seekToSec?: number;
  }): void {
    const changed =
      (next.segmentUrlBase !== undefined && next.segmentUrlBase !== this.segmentUrlBase) ||
      (next.audioTrackIdx !== undefined && next.audioTrackIdx !== this.audioTrackIdx) ||
      (next.videoCompat !== undefined && next.videoCompat !== this.videoCompat);

    if (next.segmentUrlBase !== undefined) this.segmentUrlBase = next.segmentUrlBase;
    if (next.audioTrackIdx !== undefined) this.audioTrackIdx = next.audioTrackIdx;
    if (next.videoCompat !== undefined) this.videoCompat = next.videoCompat;

    if (changed) {
      this.flushAndSeek(next.seekToSec ?? this.opts.video.currentTime ?? 0);
    } else if (next.seekToSec !== undefined) {
      void this.seekTo(next.seekToSec);
    }
  }

  public flushAndSeek(targetSec: number): void {
    if (this.disposed) return;
    this.generation += 1;
    this.inFlightAbort?.abort();
    this.inFlightAbort = null;
    this.inFlightIndex = null;
    this.loadedSegments.clear();
    const gen = this.generation;
    this.appendQueue = this.appendQueue
      .catch(() => {})
      .then(async () => {
        if (this.disposed || gen !== this.generation) return;
        const sb = this.sourceBuffer;
        if (sb && this.mediaSource?.readyState === 'open') {
          await this.waitForNotUpdating(sb);
          try {
            if (sb.updating) sb.abort();
            if (sb.buffered.length > 0) {
              sb.remove(0, Infinity);
              await this.waitForNotUpdating(sb);
            }
          } catch {
            // ignore remove errors during flush
          }
        }
      });
    void this.seekTo(targetSec);
  }

  public isSeeking(): boolean {
    return this.inFlightIndex !== null;
  }

  public async seekTo(targetSec: number): Promise<void> {
    if (this.disposed) return;
    const clamped = Math.max(0, Math.min(this.opts.durationSec || targetSec, targetSec));
    const targetSeg = Math.floor(clamped / MSE_SEGMENT_DURATION_SEC);
    if (this.inFlightIndex !== null && this.inFlightIndex !== targetSeg) {
      this.inFlightAbort?.abort();
      this.inFlightAbort = null;
      this.inFlightIndex = null;
    }
    try {
      this.opts.video.currentTime = clamped;
    } catch {
      // ignore if before sourceopen
    }
    await this.ensureSegmentForTime(clamped, true);
  }

  public async onTimeProgress(currentTimeSec: number): Promise<void> {
    if (this.disposed || !this.sourceBuffer) return;
    await this.ensureSegmentForTime(currentTimeSec, false);
    // Prefetch next segment when within 6s of the next 10s boundary
    const nextSegTime = (Math.floor(currentTimeSec / MSE_SEGMENT_DURATION_SEC) + 1) * MSE_SEGMENT_DURATION_SEC;
    if (
      nextSegTime < (this.opts.durationSec || Infinity) &&
      nextSegTime - currentTimeSec <= 7
    ) {
      await this.ensureSegmentForTime(nextSegTime, false);
    }
  }

  private async ensureSegmentForTime(timeSec: number, isPrioritySeek: boolean): Promise<void> {
    if (this.disposed || !this.sourceBuffer || this.mediaSource?.readyState !== 'open') return;
    const maxSeg = this.opts.durationSec > 0 ? Math.floor(Math.max(0, this.opts.durationSec - 0.1) / MSE_SEGMENT_DURATION_SEC) : Infinity;
    const segIdx = Math.min(maxSeg, Math.max(0, Math.floor(Math.max(0, timeSec) / MSE_SEGMENT_DURATION_SEC)));
    if (this.loadedSegments.has(segIdx)) return;
    if (this.inFlightIndex === segIdx) return;
    if (!isPrioritySeek && this.inFlightIndex !== null) return;

    this.inFlightAbort?.abort();
    const ac = new AbortController();
    this.inFlightAbort = ac;
    this.inFlightIndex = segIdx;
    const gen = this.generation;
    const url = buildSegmentUrl(this.segmentUrlBase, segIdx, this.audioTrackIdx, this.videoCompat);
    const t0 = performance.now();

    logPlaybackDiag('segment_request_started', {
      movieId: this.opts.movieId,
      roomId: this.opts.roomId,
      segmentIndex: segIdx,
      audioTrackIdx: this.audioTrackIdx,
      videoCompat: this.videoCompat,
      isPrioritySeek,
    });

    try {
      const resp = await fetch(url, { signal: ac.signal });
      if (this.disposed || gen !== this.generation || ac.signal.aborted) return;
      if (!resp.ok) {
        const payload = (await resp.json().catch(() => null)) as { code?: string; error?: string } | null;
        this.opts.onError?.({
          status: resp.status,
          code: payload?.code,
          message: payload?.error || `Segment ${segIdx} failed (HTTP ${resp.status}).`,
        });
        return;
      }
      const cacheStatus = resp.headers.get('x-frameclub-segment-cache');
      const ab = await resp.arrayBuffer();
      if (this.disposed || gen !== this.generation || ac.signal.aborted) return;

      const durationMs = Math.round(performance.now() - t0);
      this.opts.onSegmentLoaded?.({
        segmentIndex: segIdx,
        cacheStatus,
        durationMs,
        bytes: ab.byteLength,
      });
      logPlaybackDiag('segment_loaded', {
        movieId: this.opts.movieId,
        roomId: this.opts.roomId,
        segmentIndex: segIdx,
        cacheStatus,
        durationMs,
        bytes: ab.byteLength,
      });

      this.appendQueue = this.appendQueue
        .catch(() => {})
        .then(async () => {
          if (this.disposed || gen !== this.generation) return;
          const sb = this.sourceBuffer;
          const ms = this.mediaSource;
          if (!sb || !ms || ms.readyState !== 'open') return;
          await this.waitForNotUpdating(sb);
          if (this.disposed || gen !== this.generation || ms.readyState !== 'open') return;
          // Evict distant buffered ranges > 90s away to keep MSE memory bounded
          try {
            const cur = segIdx * MSE_SEGMENT_DURATION_SEC;
            for (let i = sb.buffered.length - 1; i >= 0; i--) {
              const bStart = sb.buffered.start(i);
              const bEnd = sb.buffered.end(i);
              if (bEnd < cur - 60 || bStart > cur + 120) {
                sb.remove(bStart, bEnd);
                await this.waitForNotUpdating(sb);
              }
            }
          } catch {
            // ignore eviction errors
          }
          if (this.disposed || gen !== this.generation || ms.readyState !== 'open') return;
          const segStartSec = segIdx * MSE_SEGMENT_DURATION_SEC;
          if (Math.abs(sb.timestampOffset - segStartSec) > 0.05) {
            sb.timestampOffset = segStartSec;
          }
          sb.appendBuffer(ab);
          await this.waitForNotUpdating(sb);
          this.loadedSegments.add(segIdx);
          if (isPrioritySeek && sb.buffered.length > 0) {
            // Compare against the requested target `timeSec` (not video.currentTime, which browser clamps before append)
            let inside = false;
            let nearestStart = sb.buffered.start(0);
            let bestDist = Math.abs(nearestStart - timeSec);
            for (let i = 0; i < sb.buffered.length; i++) {
              const s = sb.buffered.start(i);
              const e = sb.buffered.end(i);
              if (timeSec >= s - 0.1 && timeSec <= e) {
                inside = true;
                break;
              }
              const d = Math.abs(s - timeSec);
              if (d < bestDist) {
                bestDist = d;
                nearestStart = s;
              }
            }
            this.opts.video.currentTime = inside ? timeSec : nearestStart + 0.05;
          }
        });
      await this.appendQueue;
    } catch (err) {
      if ((err as Error)?.name === 'AbortError' || ac.signal.aborted) return;
      this.opts.onError?.({
        message: err instanceof Error ? err.message : `Segment ${segIdx} network failure.`,
      });
    } finally {
      if (this.inFlightIndex === segIdx) {
        this.inFlightIndex = null;
        this.inFlightAbort = null;
      }
    }
  }

  private waitForNotUpdating(sb: SourceBuffer): Promise<void> {
    if (!sb.updating) return Promise.resolve();
    return new Promise((resolve) => {
      const onDone = () => resolve();
      sb.addEventListener('updateend', onDone, { once: true });
    });
  }

  public dispose(): void {
    this.disposed = true;
    this.generation += 1;
    this.inFlightAbort?.abort();
    this.inFlightAbort = null;
    this.inFlightIndex = null;
    this.loadedSegments.clear();
    if (this.mediaSource && this.mediaSource.readyState === 'open') {
      try {
        if (this.sourceBuffer?.updating) this.sourceBuffer.abort();
        this.mediaSource.endOfStream();
      } catch {
        // ignore
      }
    }
    this.sourceBuffer = null;
    this.mediaSource = null;
    if (this.objectUrl) {
      try {
        URL.revokeObjectURL(this.objectUrl);
      } catch {
        // ignore
      }
      this.objectUrl = null;
    }
  }
}
