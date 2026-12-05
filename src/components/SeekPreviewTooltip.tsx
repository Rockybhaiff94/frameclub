import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { formatTimecode } from '../lib/syncEngine';

interface HoverPreviewState {
  timeSec: number;
  pct: number;
}

export function buildPreviewFrameUrl(
  previewUrlBase: string | null | undefined,
  timeSec: number
): string | null {
  if (!previewUrlBase) return null;
  const qSec = Math.floor(Math.max(0, timeSec) / 10) * 10;
  const sep = previewUrlBase.includes('?') ? '&' : '?';
  return `${previewUrlBase}${sep}t=${qSec}`;
}

export function useSeekPreview(duration: number, previewUrlBase?: string | null) {
  const [hover, setHover] = useState<HoverPreviewState | null>(null);
  const [debouncedUrl, setDebouncedUrl] = useState<string | null>(null);
  const [resolvedBlobUrl, setResolvedBlobUrl] = useState<string | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const blobCacheRef = useRef<Map<string, string>>(new Map());
  const latestRequestedUrlRef = useRef<string | null>(null);

  const revokeAllBlobs = useCallback(() => {
    for (const url of blobCacheRef.current.values()) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
    blobCacheRef.current.clear();
  }, []);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      abortRef.current?.abort();
      revokeAllBlobs();
    };
  }, [revokeAllBlobs]);

  const requestPreviewAtUrl = useCallback((nextUrl: string | null) => {
    latestRequestedUrlRef.current = nextUrl;
    if (!nextUrl) {
      abortRef.current?.abort();
      setDebouncedUrl(null);
      setResolvedBlobUrl(null);
      return;
    }

    const cached = blobCacheRef.current.get(nextUrl);
    if (cached) {
      setDebouncedUrl(nextUrl);
      setResolvedBlobUrl(cached);
      return;
    }

    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setDebouncedUrl(nextUrl);
    setResolvedBlobUrl(null);

    void fetch(nextUrl, { signal: ac.signal })
      .then(async (resp) => {
        if (!resp.ok) return null;
        const blob = await resp.blob();
        if (ac.signal.aborted || latestRequestedUrlRef.current !== nextUrl) return null;
        const objUrl = URL.createObjectURL(blob);
        // Bound client-side object URL cache to 40 entries
        if (blobCacheRef.current.size >= 40) {
          const oldestKey = blobCacheRef.current.keys().next().value;
          if (oldestKey) {
            const oldUrl = blobCacheRef.current.get(oldestKey);
            if (oldUrl) URL.revokeObjectURL(oldUrl);
            blobCacheRef.current.delete(oldestKey);
          }
        }
        blobCacheRef.current.set(nextUrl, objUrl);
        setResolvedBlobUrl(objUrl);
        return objUrl;
      })
      .catch(() => {
        // Aborted obsolete preview request or transient error; ignore cleanly
      });
  }, []);

  const updateHoverAtTime = useCallback(
    (timeSec: number, pct: number) => {
      const clampedPct = Math.min(1, Math.max(0, pct));
      const clampedTime = Math.max(0, Math.min(duration || 0, timeSec));
      setHover({ timeSec: clampedTime, pct: clampedPct });

      const nextUrl = buildPreviewFrameUrl(previewUrlBase, clampedTime);
      if (nextUrl && blobCacheRef.current.has(nextUrl)) {
        if (debounceTimerRef.current !== null) {
          window.clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        requestPreviewAtUrl(nextUrl);
        return;
      }

      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        requestPreviewAtUrl(nextUrl);
      }, 120);
    },
    [duration, previewUrlBase, requestPreviewAtUrl]
  );

  const handleMouseMove = useCallback(
    (e: MouseEvent<HTMLElement>) => {
      if (!Number.isFinite(duration) || duration <= 0) return;
      const rect = e.currentTarget.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      updateHoverAtTime(pct * duration, pct);
    },
    [duration, updateHoverAtTime]
  );

  const handleMouseLeave = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    abortRef.current?.abort();
    latestRequestedUrlRef.current = null;
    setHover(null);
    setDebouncedUrl(null);
    setResolvedBlobUrl(null);
  }, []);

  return {
    hover,
    previewImageUrl: resolvedBlobUrl || debouncedUrl,
    updateHoverAtTime,
    handleMouseMove,
    handleMouseLeave,
  };
}

interface SeekPreviewTooltipProps {
  hover: HoverPreviewState | null;
  imageUrl: string | null;
}

export function SeekPreviewTooltip({ hover, imageUrl }: SeekPreviewTooltipProps) {
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  if (!hover) return null;

  const leftPct = Math.min(92, Math.max(8, hover.pct * 100));
  const showImage = Boolean(imageUrl && failedUrl !== imageUrl);
  const isLoaded = Boolean(imageUrl && loadedUrl === imageUrl);

  return (
    <div
      data-testid="seek-preview-tooltip"
      style={{ left: `${leftPct}%` }}
      className="pointer-events-none absolute bottom-full z-40 mb-2.5 flex -translate-x-1/2 flex-col items-center gap-1"
    >
      {showImage && (
        <div className="relative h-[90px] w-[160px] overflow-hidden rounded-lg border-2 border-[#1C1917] bg-[#1C1917] shadow-[3px_3px_0px_#1C1917]">
          {!isLoaded && (
            <div className="absolute inset-0 animate-pulse bg-[#292524]" />
          )}
          <img
            src={imageUrl!}
            alt={`Preview at ${formatTimecode(hover.timeSec)}`}
            onLoad={() => setLoadedUrl(imageUrl)}
            onError={() => setFailedUrl(imageUrl)}
            className={`h-full w-full object-cover transition-opacity duration-150 ${
              isLoaded ? 'opacity-100' : 'opacity-0'
            }`}
          />
        </div>
      )}
      <span className="rounded-md border border-[#1C1917] bg-[#1C1917] px-2 py-0.5 font-mono text-[11px] font-bold tabular-nums text-[#FFFDF8] shadow-sm">
        {formatTimecode(hover.timeSec)}
      </span>
    </div>
  );
}
