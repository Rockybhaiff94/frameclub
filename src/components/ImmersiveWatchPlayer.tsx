import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import {
  ArrowLeft,
  Captions,
  Check,
  Languages,
  Loader2,
  Maximize2,
  MessageSquare,
  Minimize2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Send,
  ShieldAlert,
  SmilePlus,
  Trash2,
  Users,
  Volume,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  ChatMessageItem,
  DiscordCustomEmoji,
  PlaybackSnapshot,
  RoomParticipantInfo,
  UserProfile,
  WatchRoomDetail,
} from '../types';
import { ALLOWED_PLAYBACK_RATES, formatTimecode } from '../lib/syncEngine';
import { resolveProxiedPath } from '../lib/discord';
import { buildPersonalizedReactionBar, type UserEmojiPrefs } from '../lib/emojiPrefs';
import { EmojiGlyph, RichEmojiText } from './RichEmojiText';
import { EmojiPickerPopover } from './EmojiPickerPopover';
import { MembersSidePanel } from './MembersSidePanel';
import { getVolumeIconTier } from '../lib/audioPrefs';
import { SeekPreviewTooltip, useSeekPreview } from './SeekPreviewTooltip';

export interface FloatingReactionItem {
  id: string;
  emoji: string;
  authorName: string;
  leftPct: number;
}

interface OverlayToastMessage {
  key: string;
  authorName: string;
  authorAvatar: string | null;
  content: string;
  fading: boolean;
}

interface ImmersiveWatchPlayerProps {
  room: WatchRoomDetail;
  currentUser: UserProfile;
  isHost: boolean;
  isDiscordActivity: boolean;
  isFullscreenActive: boolean;
  playback: PlaybackSnapshot;
  displayTime: number;
  videoDuration: number;
  volume: number;
  muted: boolean;
  needsUnmutePrompt: boolean;
  audioDiagnostic?: string | null;
  buffering: boolean;
  videoError: string | null;
  participants: RoomParticipantInfo[];
  messages: ChatMessageItem[];
  reactions: FloatingReactionItem[];
  nativeAudioTracks: { index: number; label: string; language: string; enabled: boolean }[];
  selectedLanguage: string;
  customSubtitles: { id: string; label: string; src: string; active: boolean }[];
  serverEmojis: DiscordCustomEmoji[];
  loadingServerEmojis: boolean;
  emojiPrefs: UserEmojiPrefs;
  chatSending?: boolean;
  chatError?: string | null;
  overlayDurationMs?: number;
  previewUrlBase?: string | null;
  videoNode?: ReactNode;
  onBack: () => void;
  onToggleFullscreen: () => void;
  onResync: () => void;
  onRetryStream: () => void;
  onPlayPause: () => void;
  onSeekRelative: (deltaSec: number) => void;
  onSeekTo: (targetSec: number) => void;
  onSpeedChange: (rate: number) => void;
  onVolumeChange: (nextVol: number) => void;
  onToggleMute: () => void;
  onSelectNativeAudioTrack: (index: number, label: string) => void;
  onSelectMovieAudioTrack: (langLabel: string) => void;
  onToggleSubtitle: (id: string | null) => void;
  onSubtitleUpload: (file: File | undefined) => void;
  onSendChat: (content: string) => Promise<void> | void;
  onDeleteMessage: (messageId: number) => void;
  onSendReaction: (emoji: string) => void;
  onToggleFavoriteEmoji: (emoji: string) => void;
  onRemoveReactionShortcut: (emoji: string) => void;
}

// Site-matching dark theater square-ish curved-round button & ink shadow tokens
const INK_BTN_BASE =
  'inline-flex h-10 items-center justify-center rounded-xl border-2 border-[#09090B] shadow-[2.5px_2.5px_0px_#09090B] transition-all duration-150 active:translate-x-[1px] active:translate-y-[1px] active:shadow-[1px_1px_0px_#09090B]';
const INK_BTN_DARK = `${INK_BTN_BASE} bg-[#18181F]/90 text-[#FFFDF8] hover:bg-[#24242E]`;
const INK_BTN_RED = `${INK_BTN_BASE} bg-[#E04332] text-[#FFFDF8] hover:bg-[#cb3727]`;

export function ImmersiveWatchPlayer({
  room,
  currentUser,
  isHost,
  isDiscordActivity,
  isFullscreenActive,
  playback,
  displayTime,
  videoDuration,
  previewUrlBase,
  volume,
  muted,
  needsUnmutePrompt,
  audioDiagnostic,
  buffering,
  videoError,
  participants,
  messages,
  reactions,
  nativeAudioTracks,
  selectedLanguage,
  customSubtitles,
  serverEmojis,
  loadingServerEmojis,
  emojiPrefs,
  chatSending = false,
  chatError = null,
  overlayDurationMs = 5000,
  videoNode,
  onBack,
  onToggleFullscreen,
  onResync,
  onRetryStream,
  onPlayPause,
  onSeekRelative,
  onSeekTo,
  onSpeedChange,
  onVolumeChange,
  onToggleMute,
  onSelectNativeAudioTrack,
  onSelectMovieAudioTrack,
  onToggleSubtitle,
  onSubtitleUpload,
  onSendChat,
  onDeleteMessage,
  onSendReaction,
  onToggleFavoriteEmoji,
  onRemoveReactionShortcut,
}: ImmersiveWatchPlayerProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const chatListRef = useRef<HTMLDivElement | null>(null);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSeenMsgIdRef = useRef<number>(
    messages.length > 0 ? messages[messages.length - 1].id : 0
  );
  const overlayTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>[]>>(new Map());

  const [controlsVisible, setControlsVisible] = useState(true);
  const [isChatOpen, setIsChatOpen] = useState(false);
  const [isMembersOpen, setIsMembersOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [isReactionBarOpen, setIsReactionBarOpen] = useState(false);
  const [isReactionPickerOpen, setIsReactionPickerOpen] = useState(false);
  const [isChatEmojiPickerOpen, setIsChatEmojiPickerOpen] = useState(false);
  const [showLanguageMenu, setShowLanguageMenu] = useState(false);
  const [chatDraft, setChatDraft] = useState('');
  const [overlayMessages, setOverlayMessages] = useState<OverlayToastMessage[]>([]);
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 1280, h: 720 });
  const [videoRatio, setVideoRatio] = useState<number>(16 / 9);
  const [isHoveringControls, setIsHoveringControls] = useState(false);

  const clampedOverlayMs = Math.min(5000, Math.max(3000, overlayDurationMs));
  const joinedCount = useMemo(
    () => participants.filter((p) => p.status === 'joined').length,
    [participants]
  );

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;

    const updateDims = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ w: rect.width, h: rect.height });
      }
      const video = el.parentElement?.querySelector('video') ?? el.querySelector('video');
      if (video && video.videoWidth > 0 && video.videoHeight > 0) {
        setVideoRatio(video.videoWidth / video.videoHeight);
      }
    };

    updateDims();
    const ro = new ResizeObserver(updateDims);
    ro.observe(el);

    const video = el.parentElement?.querySelector('video') ?? el.querySelector('video');
    video?.addEventListener('loadedmetadata', updateDims);
    video?.addEventListener('resize', updateDims);
    window.addEventListener('resize', updateDims);

    return () => {
      ro.disconnect();
      video?.removeEventListener('loadedmetadata', updateDims);
      video?.removeEventListener('resize', updateDims);
      window.removeEventListener('resize', updateDims);
    };
  }, []);

  const fittedFrameStyle = useMemo(() => {
    const { w, h } = stageSize;
    if (!w || !h || !Number.isFinite(videoRatio) || videoRatio <= 0) {
      return { width: '100%', height: '100%' };
    }
    const containerRatio = w / h;
    if (containerRatio > videoRatio) {
      const targetH = h;
      const targetW = Math.round(targetH * videoRatio);
      return { width: `${targetW}px`, height: `${targetH}px` };
    }
    const targetW = w;
    const targetH = Math.round(targetW / videoRatio);
    return { width: `${targetW}px`, height: `${targetH}px` };
  }, [stageSize, videoRatio]);

  const shouldKeepControlsVisible =
    isChatOpen ||
    isMembersOpen ||
    isReactionBarOpen ||
    isReactionPickerOpen ||
    isChatEmojiPickerOpen ||
    showLanguageMenu ||
    isHoveringControls ||
    !playback.isPlaying;

  const wakeControls = useCallback(() => {
    setControlsVisible(true);
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    if (!shouldKeepControlsVisible) {
      hideTimerRef.current = setTimeout(() => {
        setControlsVisible(false);
      }, 3500);
    }
  }, [shouldKeepControlsVisible]);

  useEffect(() => {
    wakeControls();
    return () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    };
  }, [wakeControls]);

  useEffect(() => {
    if (!isFullscreenActive && !isDiscordActivity) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isDiscordActivity, isFullscreenActive]);

  useEffect(() => {
    if (isChatOpen) {
      setUnreadCount(0);
      if (chatListRef.current) {
        chatListRef.current.scrollTop = chatListRef.current.scrollHeight;
      }
    }
  }, [isChatOpen, messages.length]);

  useEffect(() => {
    if (messages.length === 0) return;
    const newest = messages.filter((m) => m.id > lastSeenMsgIdRef.current && !m.deletedAt);
    if (newest.length === 0) return;
    lastSeenMsgIdRef.current = Math.max(...messages.map((m) => m.id));

    if (isChatOpen) {
      return;
    }

    setUnreadCount((c) => c + newest.length);

    for (const msg of newest.slice(-4)) {
      const key = `${msg.id}-${Date.now()}`;
      setOverlayMessages((prev) => [
        ...prev.slice(-4),
        {
          key,
          authorName: msg.authorName,
          authorAvatar: msg.authorAvatar,
          content: msg.content,
          fading: false,
        },
      ]);

      const fadeTimer = setTimeout(() => {
        setOverlayMessages((prev) =>
          prev.map((item) => (item.key === key ? { ...item, fading: true } : item))
        );
      }, Math.max(500, clampedOverlayMs - 450));

      const removeTimer = setTimeout(() => {
        setOverlayMessages((prev) => prev.filter((item) => item.key !== key));
        overlayTimersRef.current.delete(key);
      }, clampedOverlayMs);

      overlayTimersRef.current.set(key, [fadeTimer, removeTimer]);
    }
  }, [clampedOverlayMs, isChatOpen, messages]);

  useEffect(() => {
    const timersMap = overlayTimersRef.current;
    return () => {
      for (const timers of timersMap.values()) {
        for (const t of timers) clearTimeout(t);
      }
      timersMap.clear();
    };
  }, []);

  const personalizedShortcuts = useMemo(
    () => buildPersonalizedReactionBar(emojiPrefs, serverEmojis, 14),
    [emojiPrefs, serverEmojis]
  );

  const handleChatFormSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = chatDraft.trim();
    if (!trimmed || chatSending) return;
    setChatDraft('');
    setIsChatEmojiPickerOpen(false);
    await onSendChat(trimmed);
  };

  const progressMax = Math.max(videoDuration || room.movie.durationSec || 1, 1);
  const [scrubSec, setScrubSec] = useState<number | null>(null);
  const isPointerScrubbingRef = useRef<boolean>(false);
  const scrubSecRef = useRef<number | null>(null);
  const progressClamped = Math.min(
    progressMax,
    Math.max(0, scrubSec !== null ? scrubSec : displayTime)
  );
  const seekPreview = useSeekPreview(progressMax, previewUrlBase);

  const hostParticipant = useMemo(
    () => participants.find((p) => p.userId === room.hostUserId) ?? null,
    [participants, room.hostUserId]
  );

  return (
    <div
      ref={stageRef}
      onMouseMove={wakeControls}
      onTouchStart={wakeControls}
      onClick={() => {
        wakeControls();
        if (isReactionPickerOpen) setIsReactionPickerOpen(false);
        if (isChatEmojiPickerOpen) setIsChatEmojiPickerOpen(false);
        if (showLanguageMenu) setShowLanguageMenu(false);
      }}
      className={
        videoNode
          ? 'fixed inset-0 z-50 flex h-dvh w-screen select-none items-center justify-center overflow-hidden bg-black text-[#FFFDF8]'
          : 'pointer-events-auto absolute inset-0 z-20 select-none overflow-hidden text-[#FFFDF8]'
      }
    >
      {/* Centered Aspect-Ratio Preserved Video Frame (only when videoNode is passed directly) */}
      {videoNode ? (
        <div
          style={fittedFrameStyle}
          className="relative flex max-h-full max-w-full items-center justify-center bg-black"
          onDoubleClick={onToggleFullscreen}
        >
          {videoNode}
        </div>
      ) : (
        <div className="absolute inset-0" onDoubleClick={onToggleFullscreen} />
      )}

      {/* Floating Live Reactions */}
      <div className="pointer-events-none absolute inset-0 z-20 overflow-hidden" aria-hidden="true">
        {reactions.map((r) => (
          <div
            key={r.id}
            className="animate-reaction-float absolute bottom-20 flex flex-col items-center"
            style={{ left: `${r.leftPct}%` }}
          >
            <EmojiGlyph emoji={r.emoji} sizeClass="h-9 w-9 drop-shadow-lg" textClass="text-3xl drop-shadow-lg" />
            <span className="mt-1 rounded-lg border border-black/60 bg-black/75 px-2 py-0.5 text-[10px] font-bold text-[#FFFDF8]">
              {r.authorName}
            </span>
          </div>
        ))}
      </div>

      {/* Transparent Live Chat Overlay (Fullscreen / Immersive Only, Auto-Expires) */}
      {!isChatOpen && overlayMessages.length > 0 && (
        <div
          aria-live="polite"
          className={`pointer-events-none absolute left-4 z-20 flex max-w-[min(440px,80vw)] flex-col gap-1.5 transition-all duration-300 ${
            controlsVisible ? 'bottom-24' : 'bottom-6'
          }`}
        >
          {overlayMessages.map((item) => (
            <div
              key={item.key}
              className={`flex items-start gap-2 px-1 py-0.5 text-sm leading-snug text-white transition-opacity duration-500 ${
                item.fading ? 'opacity-0' : 'opacity-100'
              }`}
              style={{ textShadow: '0 1px 4px rgba(0,0,0,0.95), 0 0 10px rgba(0,0,0,0.85)' }}
            >
              {item.authorAvatar && (
                <img
                  src={resolveProxiedPath(item.authorAvatar)}
                  alt=""
                  className="mt-0.5 h-5 w-5 shrink-0 rounded-lg border border-white/25 object-cover"
                />
              )}
              <p className="min-w-0 break-words">
                <span className="mr-1.5 font-bold text-[#F4B83A]">[{item.authorName}]</span>
                <span className="text-white/95">
                  <RichEmojiText text={item.content} emojiSizeClass="h-5 w-5" />
                </span>
              </p>
            </div>
          ))}
        </div>
      )}

      {/* Buffering Overlay */}
      {buffering && !videoError && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-black/35">
          <div className="flex items-center gap-2.5 rounded-xl border-2 border-[#09090B] bg-[#18181F]/90 px-4 py-2 text-xs font-bold text-[#FFFDF8] shadow-[3px_3px_0px_#09090B] backdrop-blur-md">
            <Loader2 className="h-4 w-4 animate-spin text-[#E04332]" aria-hidden="true" />
            <span>Synchronizing...</span>
          </div>
        </div>
      )}

      {/* Unmute Prompt */}
      {needsUnmutePrompt && (
        <div className="absolute right-5 top-20 z-30">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggleMute();
            }}
            aria-label="Unmute movie audio"
            className={`${INK_BTN_RED} gap-1.5 px-3.5 text-xs font-bold`}
          >
            <Volume2 className="h-4 w-4" aria-hidden="true" />
            <span>Tap to Unmute Audio</span>
          </button>
        </div>
      )}

      {/* Runtime Audio Diagnostic / Transcode Status */}
      {audioDiagnostic && !videoError && (
        <div
          role="status"
          className="pointer-events-none absolute left-5 top-20 z-30 max-w-sm rounded-xl border-2 border-[#09090B] bg-[#F4B83A]/95 px-3 py-1.5 text-[11px] font-bold text-[#1C1917] shadow-[2.5px_2.5px_0px_#09090B]"
        >
          {audioDiagnostic}
        </div>
      )}

      {/* Video Error Overlay */}
      {videoError && (
        <div className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-black/85 p-6 text-center">
          <ShieldAlert className="h-9 w-9 text-[#F4B83A]" aria-hidden="true" />
          <p className="max-w-md text-sm text-[#FFFDF8]/90">{videoError}</p>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRetryStream();
            }}
            className={`${INK_BTN_RED} gap-2 px-4 text-xs font-bold`}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Retry</span>
          </button>
        </div>
      )}

      {/* Top Translucent Overlay (Icon-Forward Site Art Style; right controls tuck cleanly when Chat drawer is open) */}
      <div
        onClick={(e) => e.stopPropagation()}
        onMouseEnter={() => setIsHoveringControls(true)}
        onMouseLeave={() => setIsHoveringControls(false)}
        className={`absolute inset-x-0 top-0 z-30 flex items-center justify-between gap-3 bg-gradient-to-b from-black/85 via-black/45 to-transparent px-4 pb-8 pt-3.5 transition-opacity duration-300 ${
          controlsVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            onClick={onBack}
            title="Exit immersive view"
            aria-label="Exit immersive view"
            className={`${INK_BTN_DARK} w-10 shrink-0`}
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          </button>
          <div className="flex min-w-0 items-center gap-2.5">
            {hostParticipant?.avatarUrl ? (
              <img
                src={resolveProxiedPath(hostParticipant.avatarUrl)}
                alt={room.hostName}
                className="h-9 w-9 shrink-0 rounded-xl border-2 border-[#09090B] object-cover shadow-[2px_2px_0px_#09090B]"
              />
            ) : (
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border-2 border-[#09090B] bg-[#24242E] font-display text-xs font-bold text-[#F4B83A] shadow-[2px_2px_0px_#09090B]">
                {room.hostName.slice(0, 2).toUpperCase()}
              </div>
            )}
            <div className="min-w-0">
              <h1 className="truncate font-display text-sm font-bold text-[#FFFDF8] sm:text-base">
                {room.movie.title}{' '}
                {room.movie.releaseYear ? (
                  <span className="font-mono text-xs font-semibold text-white/65">
                    ({room.movie.releaseYear})
                  </span>
                ) : null}
              </h1>
              <p className="truncate text-[11px] text-white/70">
                Hosted by <span className="font-semibold text-[#F4B83A]">{room.hostName}</span> ·{' '}
                <span className="font-mono">{room.code}</span>
              </p>
            </div>
          </div>
        </div>

        {/* Hidden smoothly when Right Chat or Members Drawer slides over */}
        <div
          className={`flex shrink-0 items-center gap-2 transition-all duration-300 ${
            isChatOpen || isMembersOpen
              ? 'pointer-events-none translate-x-6 opacity-0'
              : 'translate-x-0 opacity-100'
          }`}
        >
          <button
            type="button"
            onClick={() => {
              setIsMembersOpen((v) => !v);
              setIsChatOpen(false);
            }}
            title={`${joinedCount} watching — View Members`}
            aria-label={`View ${joinedCount} members`}
            className={`${isMembersOpen ? INK_BTN_RED : INK_BTN_DARK} gap-1.5 px-3 text-xs font-bold`}
          >
            <Users className="h-3.5 w-3.5 text-[#E04332]" aria-hidden="true" />
            <span className="tabular-nums">{joinedCount}</span>
          </button>
          <button
            type="button"
            onClick={onResync}
            title="Resync stream"
            aria-label="Resync stream"
            className={`${INK_BTN_DARK} w-10`}
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onToggleFullscreen}
            title={isFullscreenActive ? 'Exit fullscreen' : 'Enter fullscreen'}
            aria-label={isFullscreenActive ? 'Exit fullscreen' : 'Enter fullscreen'}
            className={`${INK_BTN_DARK} w-10`}
          >
            {isFullscreenActive ? (
              <Minimize2 className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Maximize2 className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {/* Bottom Translucent Overlay (All Controls & Expandable Emoji Strip Inside Bottom Bar) */}
      <div
        onClick={(e) => e.stopPropagation()}
        onMouseEnter={() => setIsHoveringControls(true)}
        onMouseLeave={() => setIsHoveringControls(false)}
        className={`absolute inset-x-0 bottom-0 z-30 flex flex-col gap-2.5 bg-gradient-to-t from-black/92 via-black/60 to-transparent px-4 pb-3.5 pt-10 transition-all duration-300 ${
          controlsVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      >
        {/* Scrubber & Timestamps */}
        <div
          className={`flex items-center gap-3 transition-all duration-300 ${
            isChatOpen ? 'pr-[340px] max-sm:pr-0 max-sm:opacity-0' : ''
          }`}
        >
          <span className="w-12 text-right font-mono text-[11px] font-semibold text-[#FFFDF8]">
            {formatTimecode(progressClamped)}
          </span>
          <div
            className="relative flex flex-1 items-center"
            onMouseMove={seekPreview.handleMouseMove}
            onMouseLeave={seekPreview.handleMouseLeave}
          >
            <SeekPreviewTooltip
              hover={seekPreview.hover}
              imageUrl={seekPreview.previewImageUrl}
            />
            <input
              type="range"
              min={0}
              max={progressMax}
              step={1}
              value={progressClamped}
              disabled={!isHost}
              onPointerDown={() => {
                if (!isHost) return;
                isPointerScrubbingRef.current = true;
                scrubSecRef.current = progressClamped;
                setScrubSec(progressClamped);
              }}
              onTouchStart={() => {
                if (!isHost) return;
                isPointerScrubbingRef.current = true;
                scrubSecRef.current = progressClamped;
                setScrubSec(progressClamped);
              }}
              onChange={(e) => {
                const nextVal = Number(e.target.value);
                if (isPointerScrubbingRef.current) {
                  scrubSecRef.current = nextVal;
                  setScrubSec(nextVal);
                  seekPreview.updateHoverAtTime(nextVal, progressMax > 0 ? nextVal / progressMax : 0);
                } else {
                  onSeekTo(nextVal);
                }
              }}
              onPointerUp={(e) => {
                if (!isPointerScrubbingRef.current) return;
                isPointerScrubbingRef.current = false;
                const finalSec = scrubSecRef.current ?? Number(e.currentTarget.value);
                scrubSecRef.current = null;
                setScrubSec(null);
                onSeekTo(finalSec);
              }}
              onTouchEnd={(e) => {
                if (!isPointerScrubbingRef.current) return;
                isPointerScrubbingRef.current = false;
                const finalSec = scrubSecRef.current ?? Number(e.currentTarget.value);
                scrubSecRef.current = null;
                setScrubSec(null);
                onSeekTo(finalSec);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && isPointerScrubbingRef.current) {
                  isPointerScrubbingRef.current = false;
                  scrubSecRef.current = null;
                  setScrubSec(null);
                  seekPreview.handleMouseLeave();
                }
              }}
              aria-label="Playback progress"
              className="h-1.5 flex-1 cursor-pointer accent-[#E04332] disabled:cursor-default disabled:opacity-80"
            />
          </div>
          <span className="w-12 font-mono text-[11px] font-semibold text-white/75">
            {formatTimecode(progressMax)}
          </span>
        </div>

        {/* Bottom Controls Row — Square-ish Curved-Round Site Art Style */}
        <div className="flex items-center justify-between gap-2">
          {/* Left Playback & Volume Cluster (always accessible) */}
          <div className="flex shrink-0 items-center gap-2">
            {isHost ? (
              <>
                <button
                  type="button"
                  onClick={onPlayPause}
                  title={playback.isPlaying ? 'Pause' : 'Play'}
                  aria-label={playback.isPlaying ? 'Pause' : 'Play'}
                  className={`${INK_BTN_RED} w-10`}
                >
                  {playback.isPlaying ? (
                    <Pause className="h-4 w-4 fill-current" aria-hidden="true" />
                  ) : (
                    <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => onSeekRelative(-10)}
                  title="Rewind 10s"
                  aria-label="Rewind 10 seconds"
                  className={`${INK_BTN_DARK} w-10`}
                >
                  <RotateCcw className="h-4 w-4" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => onSeekRelative(10)}
                  title="Forward 10s"
                  aria-label="Forward 10 seconds"
                  className={`${INK_BTN_DARK} w-10`}
                >
                  <RotateCw className="h-4 w-4" aria-hidden="true" />
                </button>
              </>
            ) : (
              <span
                title={playback.isPlaying ? 'Playing (Host Sync)' : 'Paused by Host'}
                className={`${INK_BTN_DARK} w-10 cursor-default`}
              >
                {playback.isPlaying ? (
                  <Play className="h-4 w-4 fill-current text-[#E04332]" aria-hidden="true" />
                ) : (
                  <Pause className="h-4 w-4 text-[#F4B83A]" aria-hidden="true" />
                )}
              </span>
            )}

            {/* Volume Icon + Slider */}
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onToggleMute}
                title={muted || volume === 0 ? 'Unmute' : 'Mute'}
                aria-label={muted || volume === 0 ? 'Unmute' : 'Mute'}
                className={`${INK_BTN_DARK} w-10`}
              >
                {getVolumeIconTier(volume, muted) === 'muted' ? (
                  <VolumeX className="h-4 w-4" aria-hidden="true" />
                ) : getVolumeIconTier(volume, muted) === 'low' ? (
                  <Volume className="h-4 w-4" aria-hidden="true" />
                ) : getVolumeIconTier(volume, muted) === 'medium' ? (
                  <Volume1 className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Volume2 className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : volume}
                onChange={(e) => onVolumeChange(Number(e.target.value))}
                aria-label="Personal movie volume"
                className="h-1.5 w-16 cursor-pointer accent-[#E04332] sm:w-20"
              />
              <span className="hidden w-8 font-mono text-[11px] font-bold tabular-nums text-white/80 sm:inline">
                {Math.round((muted ? 0 : volume) * 100)}%
              </span>
            </div>
          </div>

          {/* Right Cluster: Smoothly hidden when Right-Side Chat Drawer is open */}
          <div
            className={`flex min-w-0 items-center justify-end gap-2 transition-all duration-300 ${
              isChatOpen
                ? 'pointer-events-none translate-x-8 opacity-0'
                : 'translate-x-0 opacity-100'
            }`}
          >
            {/* Speed & Language Pill — smoothly collapse when inline Emoji Strip expands */}
            {!isReactionBarOpen && (
              <div className="flex items-center gap-2">
                {isHost ? (
                  <select
                    value={playback.playbackRate}
                    onChange={(e) => onSpeedChange(Number(e.target.value))}
                    aria-label="Playback speed"
                    title="Playback speed"
                    className="h-10 cursor-pointer rounded-xl border-2 border-[#09090B] bg-[#18181F]/90 px-2.5 text-xs font-bold text-[#FFFDF8] shadow-[2.5px_2.5px_0px_#09090B] focus:border-[#E04332] focus:outline-none"
                  >
                    {ALLOWED_PLAYBACK_RATES.map((rate) => (
                      <option key={rate} value={rate} className="bg-[#18181F] text-white">
                        {rate}x
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className={`${INK_BTN_DARK} px-2.5 text-xs font-bold`}>
                    {playback.playbackRate}x
                  </span>
                )}

                {/* Language Selector Pill */}
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setShowLanguageMenu((v) => !v)}
                    aria-label="Audio language and subtitles"
                    title={`Language: ${selectedLanguage}`}
                    className="inline-flex h-10 items-center gap-1.5 rounded-full border-2 border-[#09090B] bg-[#18181F]/90 px-3.5 text-xs font-bold text-[#FFFDF8] shadow-[2.5px_2.5px_0px_#09090B] transition-colors hover:bg-[#24242E]"
                  >
                    <Languages className="h-3.5 w-3.5 text-[#E04332]" aria-hidden="true" />
                    <span className="hidden max-w-[96px] truncate sm:inline">
                      {selectedLanguage}
                    </span>
                  </button>

                  {showLanguageMenu && (
                    <div className="absolute bottom-12 right-0 z-50 w-60 rounded-2xl border-2 border-[#09090B] bg-[#16161C]/96 p-2 text-xs text-[#FFFDF8] shadow-[4px_4px_0px_#09090B] backdrop-blur-xl">
                      <p className="px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-white/50">
                        Audio Tracks
                      </p>
                      {nativeAudioTracks.length > 0 ? (
                        nativeAudioTracks.map((tr) => {
                          const label = tr.language ? `${tr.label} (${tr.language})` : tr.label;
                          const active = tr.enabled || selectedLanguage === tr.label;
                          return (
                            <button
                              key={tr.index}
                              type="button"
                              onClick={() => {
                                onSelectNativeAudioTrack(tr.index, label);
                                setShowLanguageMenu(false);
                              }}
                              className={`flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left ${
                                active ? 'bg-[#E04332] font-bold text-white' : 'hover:bg-white/10'
                              }`}
                            >
                              <span className="truncate">{label}</span>
                              {active && <Check className="h-3.5 w-3.5 shrink-0" />}
                            </button>
                          );
                        })
                      ) : (
                        (room.movie.audioTracks?.length
                          ? room.movie.audioTracks
                          : ['Original Stereo']
                        ).map((langLabel) => {
                          const active = selectedLanguage === langLabel;
                          return (
                            <button
                              key={langLabel}
                              type="button"
                              onClick={() => {
                                onSelectMovieAudioTrack(langLabel);
                                setShowLanguageMenu(false);
                              }}
                              className={`flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left ${
                                active ? 'bg-[#E04332] font-bold text-white' : 'hover:bg-white/10'
                              }`}
                            >
                              <span className="truncate">{langLabel}</span>
                              {active && <Check className="h-3.5 w-3.5 shrink-0" />}
                            </button>
                          );
                        })
                      )}

                      <div className="my-1.5 border-t border-white/10" />
                      <p className="px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-white/50">
                        Subtitles
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          onToggleSubtitle(null);
                          setShowLanguageMenu(false);
                        }}
                        className={`flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left ${
                          customSubtitles.every((s) => !s.active)
                            ? 'bg-white/15 font-semibold text-white'
                            : 'text-white/75 hover:bg-white/10'
                        }`}
                      >
                        <span>Off</span>
                      </button>
                      {customSubtitles.map((sub) => (
                        <button
                          key={sub.id}
                          type="button"
                          onClick={() => {
                            onToggleSubtitle(sub.id);
                            setShowLanguageMenu(false);
                          }}
                          className={`flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left ${
                            sub.active ? 'bg-[#E04332] font-bold text-white' : 'hover:bg-white/10'
                          }`}
                        >
                          <span className="truncate">{sub.label}</span>
                          {sub.active && <Check className="h-3.5 w-3.5 shrink-0" />}
                        </button>
                      ))}
                      <label className="mt-1 flex cursor-pointer items-center gap-1.5 rounded-xl px-2.5 py-1.5 font-semibold text-[#F4B83A] hover:bg-white/10">
                        <Captions className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Load .VTT / .SRT</span>
                        <input
                          type="file"
                          accept=".vtt,.srt,text/vtt"
                          className="hidden"
                          onChange={(e) => {
                            onSubtitleUpload(e.target.files?.[0]);
                            e.target.value = '';
                            setShowLanguageMenu(false);
                          }}
                        />
                      </label>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Inline Expanding Bottom Emoji Strip (pops inside bottom bar & replaces speed/language while open) */}
            {isReactionBarOpen && (
              <div className="relative flex items-center gap-1.5 rounded-xl border-2 border-[#09090B] bg-[#18181F]/95 px-2 py-1 shadow-[2.5px_2.5px_0px_#09090B]">
                <div className="no-scrollbar flex max-w-[44vw] items-center gap-1 overflow-x-auto sm:max-w-[340px]">
                  {personalizedShortcuts.map((item) => (
                    <div key={item.emoji} className="group relative flex shrink-0 items-center">
                      <button
                        type="button"
                        onClick={() => onSendReaction(item.emoji)}
                        title="Send live reaction"
                        className="flex h-7 w-7 items-center justify-center rounded-lg transition-transform hover:scale-110 hover:bg-white/10 active:scale-95"
                      >
                        <EmojiGlyph emoji={item.emoji} sizeClass="h-5 w-5" textClass="text-lg" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRemoveReactionShortcut(item.emoji);
                        }}
                        aria-label="Remove shortcut"
                        className="absolute -right-1 -top-1 hidden h-3.5 w-3.5 items-center justify-center rounded-full bg-black text-[9px] text-white/80 hover:text-[#E04332] group-hover:flex"
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>

                <button
                  type="button"
                  onClick={() => setIsReactionPickerOpen((v) => !v)}
                  aria-label="Open full reaction emoji picker"
                  title="More emojis & favorites"
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/15 bg-white/10 text-white transition-colors hover:bg-[#E04332]"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                </button>

                {isReactionPickerOpen && (
                  <div className="absolute bottom-12 right-0 z-50">
                    <EmojiPickerPopover
                      prefs={emojiPrefs}
                      serverEmojis={serverEmojis}
                      loadingServerEmojis={loadingServerEmojis}
                      title="Live Reactions"
                      onSelect={(emoji) => {
                        onSendReaction(emoji);
                        setIsReactionPickerOpen(false);
                      }}
                      onToggleFavorite={onToggleFavoriteEmoji}
                      onClose={() => setIsReactionPickerOpen(false)}
                    />
                  </div>
                )}
              </div>
            )}

            {/* Emoji Bar Toggle Icon Button (Square-ish, Icon Only) */}
            <button
              type="button"
              onClick={() => {
                setIsReactionBarOpen((v) => !v);
                setIsReactionPickerOpen(false);
                setShowLanguageMenu(false);
              }}
              aria-label="Toggle live reactions"
              title={isReactionBarOpen ? 'Collapse reactions' : 'Reactions'}
              className={`${isReactionBarOpen ? INK_BTN_RED : INK_BTN_DARK} w-10 shrink-0`}
            >
              <SmilePlus className="h-4 w-4" aria-hidden="true" />
            </button>

            {/* Members Panel Toggle Icon Button */}
            <button
              type="button"
              onClick={() => {
                setIsMembersOpen((v) => !v);
                setIsChatOpen(false);
                setIsReactionBarOpen(false);
                setIsReactionPickerOpen(false);
                setShowLanguageMenu(false);
              }}
              aria-label="Toggle watching members panel"
              title={`Watching Now (${joinedCount})`}
              className={`relative ${isMembersOpen ? INK_BTN_RED : INK_BTN_DARK} w-10 shrink-0`}
            >
              <Users className="h-4 w-4" aria-hidden="true" />
            </button>

            {/* Chat Drawer Toggle Icon Button (Square-ish, Icon Only) */}
            <button
              type="button"
              onClick={() => {
                setIsChatOpen((v) => !v);
                setIsMembersOpen(false);
                setIsReactionBarOpen(false);
                setIsReactionPickerOpen(false);
                setShowLanguageMenu(false);
              }}
              aria-label="Toggle live chat panel"
              title="Room Chat"
              className={`relative ${isChatOpen ? INK_BTN_RED : INK_BTN_DARK} w-10 shrink-0`}
            >
              <MessageSquare className="h-4 w-4" aria-hidden="true" />
              {unreadCount > 0 && !isChatOpen && (
                <span className="absolute -right-1.5 -top-1.5 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full border border-[#09090B] bg-[#F4B83A] px-1 text-[10px] font-extrabold text-[#1C1917]">
                  {unreadCount > 9 ? '9+' : unreadCount}
                </span>
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Right-Side Sliding Translucent Chat Drawer (Overlaps & Hides Right Controls Smoothly) */}
      <aside
        aria-label="Watch Party live chat"
        onClick={(e) => e.stopPropagation()}
        onMouseEnter={() => setIsHoveringControls(true)}
        onMouseLeave={() => setIsHoveringControls(false)}
        className={`absolute inset-y-0 right-0 z-40 flex w-[340px] max-w-[88vw] flex-col border-l-2 border-[#09090B] bg-[#121218]/86 shadow-[-6px_0_24px_rgba(0,0,0,0.65)] backdrop-blur-xl transition-transform duration-300 ease-out ${
          isChatOpen ? 'translate-x-0' : 'pointer-events-none translate-x-full'
        }`}
      >
        <div className="flex items-center justify-between border-b-2 border-[#09090B] bg-[#181820]/90 px-4 py-3">
          <div className="flex items-center gap-2">
            <MessageSquare className="h-4 w-4 text-[#E04332]" aria-hidden="true" />
            <div>
              <h2 className="font-display text-sm font-bold text-[#FFFDF8]">Room Chat</h2>
              <p className="text-[11px] text-white/60">
                {room.code} · {joinedCount} watching
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              setIsChatOpen(false);
              setIsChatEmojiPickerOpen(false);
            }}
            aria-label="Close chat panel"
            className="inline-flex h-8 w-8 items-center justify-center rounded-xl border-2 border-[#09090B] bg-[#24242E] text-white/80 shadow-[2px_2px_0px_#09090B] transition-colors hover:bg-[#E04332] hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div ref={chatListRef} className="flex-1 space-y-3 overflow-y-auto px-4 py-3">
          {messages.length === 0 ? (
            <p className="py-10 text-center text-xs text-white/50">
              No messages yet. Say hello to everyone in the room.
            </p>
          ) : (
            messages.map((msg) => {
              if (msg.messageType === 'system') {
                return (
                  <p key={msg.id} className="text-center text-[11px] italic text-white/50">
                    {msg.content}
                  </p>
                );
              }
              return (
                <div key={msg.id} className="group flex items-start gap-2.5 text-xs">
                  {msg.authorAvatar ? (
                    <img
                      src={resolveProxiedPath(msg.authorAvatar)}
                      alt=""
                      className="mt-0.5 h-6 w-6 shrink-0 rounded-lg border border-[#09090B] object-cover"
                    />
                  ) : (
                    <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-[#09090B] bg-[#F4B83A] font-display text-[10px] font-extrabold text-[#1C1917]">
                      {msg.authorName.slice(0, 1).toUpperCase()}
                    </span>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-[#F4B83A]">{msg.authorName}</span>
                      {(isHost || msg.userId === currentUser.id) && !msg.deletedAt && (
                        <button
                          type="button"
                          onClick={() => onDeleteMessage(msg.id)}
                          aria-label="Delete message"
                          className="text-white/40 opacity-0 transition-opacity hover:text-[#E04332] group-hover:opacity-100"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                    <p
                      className={`mt-0.5 break-words leading-relaxed ${
                        msg.deletedAt ? 'italic text-white/45' : 'text-white/95'
                      }`}
                    >
                      <RichEmojiText text={msg.content} emojiSizeClass="h-5 w-5" />
                    </p>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Chat Composer + Emoji Picker */}
        <div className="relative border-t-2 border-[#09090B] bg-[#181820]/90 p-3">
          {isChatEmojiPickerOpen && (
            <div className="absolute bottom-16 right-3 z-50">
              <EmojiPickerPopover
                prefs={emojiPrefs}
                serverEmojis={serverEmojis}
                loadingServerEmojis={loadingServerEmojis}
                title="Chat Emojis"
                onSelect={(emoji) => {
                  setChatDraft((prev) => (prev ? `${prev} ${emoji}` : emoji));
                }}
                onToggleFavorite={onToggleFavoriteEmoji}
                onClose={() => setIsChatEmojiPickerOpen(false)}
              />
            </div>
          )}

          {chatError && (
            <p className="mb-2 text-[11px] font-medium text-[#E04332]">{chatError}</p>
          )}

          <form onSubmit={handleChatFormSubmit} className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setIsChatEmojiPickerOpen((v) => !v)}
              aria-label="Open chat emoji picker"
              className={`${isChatEmojiPickerOpen ? INK_BTN_RED : INK_BTN_DARK} h-9 w-9 shrink-0`}
            >
              <SmilePlus className="h-4 w-4" aria-hidden="true" />
            </button>
            <input
              type="text"
              value={chatDraft}
              onChange={(e) => setChatDraft(e.target.value)}
              placeholder="Message..."
              maxLength={400}
              className="min-w-0 flex-1 rounded-xl border-2 border-[#09090B] bg-[#0F0F14] px-3 py-2 text-xs text-[#FFFDF8] placeholder:text-white/45 focus:border-[#E04332] focus:outline-none"
            />
            <button
              type="submit"
              disabled={!chatDraft.trim() || chatSending}
              aria-label="Send chat message"
              className={`${INK_BTN_RED} h-9 w-9 shrink-0 disabled:opacity-45`}
            >
              {chatSending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Send className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
          </form>
        </div>
      </aside>

      <MembersSidePanel
        open={isMembersOpen}
        onClose={() => setIsMembersOpen(false)}
        participants={participants}
        hostUserId={room.hostUserId}
        currentUserId={currentUser.id}
        isPlaying={playback.isPlaying}
        variant="dark"
      />
    </div>
  );
}
