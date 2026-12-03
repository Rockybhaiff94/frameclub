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
  videoNode: ReactNode;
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

export function ImmersiveWatchPlayer({
  room,
  currentUser,
  isHost,
  isDiscordActivity,
  isFullscreenActive,
  playback,
  displayTime,
  videoDuration,
  volume,
  muted,
  needsUnmutePrompt,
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

  // Track stage viewport dimensions + actual <video> intrinsic aspect ratio without stretching
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;

    const updateDims = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ w: rect.width, h: rect.height });
      }
      const video = el.querySelector('video');
      if (video && video.videoWidth > 0 && video.videoHeight > 0) {
        setVideoRatio(video.videoWidth / video.videoHeight);
      }
    };

    updateDims();
    const ro = new ResizeObserver(updateDims);
    ro.observe(el);

    const video = el.querySelector('video');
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

  // Auto-hide top & bottom overlays after 2.5s inactivity unless user is interacting with controls/menus
  const shouldKeepControlsVisible =
    isChatOpen ||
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
      }, 2500);
    }
  }, [shouldKeepControlsVisible]);

  useEffect(() => {
    wakeControls();
    return () => {
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    };
  }, [wakeControls]);

  // Lock body scroll when immersive overlay occupies full viewport
  useEffect(() => {
    if (!isFullscreenActive && !isDiscordActivity) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isDiscordActivity, isFullscreenActive]);

  // Scroll full chat drawer cleanly when opened or new messages arrive
  useEffect(() => {
    if (isChatOpen) {
      setUnreadCount(0);
      if (chatListRef.current) {
        chatListRef.current.scrollTop = chatListRef.current.scrollHeight;
      }
    }
  }, [isChatOpen, messages.length]);

  // Live transparent chat overlay: only surface NEW incoming non-deleted messages when sliding panel is closed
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
  const progressClamped = Math.min(progressMax, Math.max(0, displayTime));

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
      className="fixed inset-0 z-50 flex h-dvh w-screen select-none items-center justify-center overflow-hidden bg-black text-white"
    >
      {/* Centered Aspect-Ratio Preserved Video Frame */}
      <div
        style={fittedFrameStyle}
        className="relative flex max-h-full max-w-full items-center justify-center bg-black"
        onDoubleClick={onToggleFullscreen}
      >
        {videoNode}
      </div>

      {/* Floating Live Reactions (GPU-accelerated, non-blocking, shared across Web & Discord) */}
      <div className="pointer-events-none absolute inset-0 z-20 overflow-hidden" aria-hidden="true">
        {reactions.map((r) => (
          <div
            key={r.id}
            className="animate-reaction-float absolute bottom-20 flex flex-col items-center"
            style={{ left: `${r.leftPct}%` }}
          >
            <EmojiGlyph emoji={r.emoji} sizeClass="h-9 w-9 drop-shadow-lg" textClass="text-3xl drop-shadow-lg" />
            <span className="mt-1 rounded-full bg-black/65 px-2 py-0.5 text-[10px] font-semibold text-white/95 backdrop-blur-xs">
              {r.authorName}
            </span>
          </div>
        ))}
      </div>

      {/* Transparent Live-Stream Style Chat Overlay (Fullscreen / Immersive Only, Auto-Expires) */}
      {!isChatOpen && overlayMessages.length > 0 && (
        <div
          aria-live="polite"
          className={`pointer-events-none absolute left-4 z-20 flex max-w-[min(440px,82vw)] flex-col gap-1.5 transition-all duration-300 ${
            controlsVisible ? 'bottom-28' : 'bottom-6'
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
                  className="mt-0.5 h-5 w-5 shrink-0 rounded-full border border-white/25 object-cover"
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
          <div className="flex items-center gap-2.5 rounded-full border border-white/15 bg-black/75 px-4 py-2 text-xs font-semibold text-white backdrop-blur-md">
            <Loader2 className="h-4 w-4 animate-spin text-[#E04332]" aria-hidden="true" />
            <span>Synchronizing stream...</span>
          </div>
        </div>
      )}

      {/* Unmute Prompt if Browser Autoplay Muted */}
      {needsUnmutePrompt && (
        <div className="absolute right-5 top-20 z-30">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggleMute();
            }}
            className="inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-[#E04332] px-4 py-2 text-xs font-bold text-white shadow-lg transition-transform hover:scale-105"
          >
            <Volume2 className="h-4 w-4" aria-hidden="true" />
            <span>Click to Unmute</span>
          </button>
        </div>
      )}

      {/* Video Error Overlay */}
      {videoError && (
        <div className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-black/85 p-6 text-center">
          <ShieldAlert className="h-9 w-9 text-[#F4B83A]" aria-hidden="true" />
          <p className="max-w-md text-sm text-white/90">{videoError}</p>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRetryStream();
            }}
            className="inline-flex items-center gap-2 rounded-full bg-[#E04332] px-5 py-2 text-xs font-bold text-white transition-colors hover:bg-[#cb3727]"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Retry Stream</span>
          </button>
        </div>
      )}

      {/* Left-Side Sliding Translucent Chat Drawer */}
      <aside
        aria-label="Watch Party live chat"
        onClick={(e) => e.stopPropagation()}
        onMouseEnter={() => setIsHoveringControls(true)}
        onMouseLeave={() => setIsHoveringControls(false)}
        className={`absolute inset-y-0 left-0 z-40 flex w-[340px] max-w-[88vw] flex-col border-r border-white/10 bg-[#0B0B0F]/82 backdrop-blur-xl transition-transform duration-300 ease-out ${
          isChatOpen ? 'translate-x-0' : '-translate-x-full pointer-events-none'
        }`}
      >
        <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
          <div>
            <h2 className="text-sm font-bold text-white">Room Chat</h2>
            <p className="text-[11px] text-white/55">
              {room.code} · {joinedCount} watching
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setIsChatOpen(false);
              setIsChatEmojiPickerOpen(false);
            }}
            aria-label="Close chat panel"
            className="inline-flex h-8 w-8 items-center justify-center rounded-full text-white/70 transition-colors hover:bg-white/10 hover:text-white"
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
                      className="mt-0.5 h-6 w-6 shrink-0 rounded-full border border-white/15 object-cover"
                    />
                  ) : (
                    <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-white/15 text-[10px] font-bold text-white">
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
                        msg.deletedAt ? 'italic text-white/45' : 'text-white/90'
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
        <div className="relative border-t border-white/10 p-3">
          {isChatEmojiPickerOpen && (
            <div className="absolute bottom-16 left-3 z-50">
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
              className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border transition-colors ${
                isChatEmojiPickerOpen
                  ? 'border-[#E04332] bg-[#E04332]/25 text-white'
                  : 'border-white/15 bg-white/5 text-white/75 hover:bg-white/15 hover:text-white'
              }`}
            >
              <SmilePlus className="h-4 w-4" aria-hidden="true" />
            </button>
            <input
              type="text"
              value={chatDraft}
              onChange={(e) => setChatDraft(e.target.value)}
              placeholder="Message room..."
              maxLength={400}
              className="min-w-0 flex-1 rounded-xl border border-white/15 bg-white/10 px-3 py-2 text-xs text-white placeholder:text-white/45 focus:border-[#E04332] focus:outline-none"
            />
            <button
              type="submit"
              disabled={!chatDraft.trim() || chatSending}
              aria-label="Send chat message"
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#E04332] text-white transition-colors hover:bg-[#cb3727] disabled:opacity-45"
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

      {/* Top Translucent Overlay */}
      <div
        onClick={(e) => e.stopPropagation()}
        onMouseEnter={() => setIsHoveringControls(true)}
        onMouseLeave={() => setIsHoveringControls(false)}
        className={`absolute inset-x-0 top-0 z-30 flex items-center justify-between gap-3 bg-gradient-to-b from-black/85 via-black/45 to-transparent px-4 pb-8 pt-3.5 transition-opacity duration-300 ${
          controlsVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      >
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex h-9 items-center gap-1.5 rounded-full border border-white/15 bg-black/50 px-3.5 text-xs font-semibold text-white backdrop-blur-md transition-colors hover:bg-white/15"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{isDiscordActivity && !isFullscreenActive ? 'Leave' : 'Back'}</span>
          </button>
          <div className="min-w-0">
            <h1 className="truncate text-sm font-bold text-white sm:text-base">
              {room.movie.title}
            </h1>
            <p className="truncate text-[11px] text-white/70">
              Hosted by <span className="font-semibold text-white">{room.hostName}</span> · Room{' '}
              <span className="font-mono">{room.code}</span>
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="hidden items-center gap-1.5 rounded-full border border-white/15 bg-black/50 px-3 py-1.5 text-[11px] font-semibold text-white/90 backdrop-blur-md sm:inline-flex">
            <Users className="h-3.5 w-3.5 text-[#E04332]" aria-hidden="true" />
            <span>{joinedCount}</span>
          </span>
          <button
            type="button"
            onClick={onResync}
            title="Resync stream"
            className="inline-flex h-9 items-center gap-1.5 rounded-full border border-white/15 bg-black/50 px-3 text-xs font-semibold text-white/90 backdrop-blur-md transition-colors hover:bg-white/15"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Resync</span>
          </button>
          <button
            type="button"
            onClick={onToggleFullscreen}
            aria-label={isFullscreenActive ? 'Exit fullscreen' : 'Enter fullscreen'}
            className="inline-flex h-9 items-center gap-1.5 rounded-full border border-white/15 bg-black/50 px-3.5 text-xs font-semibold text-white backdrop-blur-md transition-colors hover:bg-white/15"
          >
            {isFullscreenActive ? (
              <>
                <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Exit Fullscreen</span>
              </>
            ) : (
              <>
                <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Fullscreen</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Bottom Translucent Overlay + Reaction Bar */}
      <div
        onClick={(e) => e.stopPropagation()}
        onMouseEnter={() => setIsHoveringControls(true)}
        onMouseLeave={() => setIsHoveringControls(false)}
        className={`absolute inset-x-0 bottom-0 z-30 flex flex-col gap-2.5 bg-gradient-to-t from-black/90 via-black/60 to-transparent px-4 pb-3.5 pt-10 transition-opacity duration-300 ${
          controlsVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
        }`}
      >
        {/* Dedicated Bottom Emoji Reaction Bar (Personalized Most-Used + Favorites + Server Emojis) */}
        {isReactionBarOpen && (
          <div className="relative flex items-center gap-1.5 self-end rounded-2xl border border-white/15 bg-[#121217]/88 px-2.5 py-1.5 backdrop-blur-xl">
            <div className="no-scrollbar flex max-w-[70vw] items-center gap-1 overflow-x-auto">
              {personalizedShortcuts.map((item) => (
                <div key={item.emoji} className="group relative flex shrink-0 items-center">
                  <button
                    type="button"
                    onClick={() => onSendReaction(item.emoji)}
                    title="Send live reaction"
                    className="flex h-9 w-9 items-center justify-center rounded-xl transition-transform hover:scale-110 hover:bg-white/10"
                  >
                    <EmojiGlyph emoji={item.emoji} sizeClass="h-6 w-6" textClass="text-xl" />
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRemoveReactionShortcut(item.emoji);
                    }}
                    aria-label="Remove shortcut"
                    className="absolute -right-1 -top-1 hidden h-4 w-4 items-center justify-center rounded-full bg-black/85 text-[9px] text-white/75 hover:text-[#E04332] group-hover:flex"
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
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-white/15 bg-white/10 text-white transition-colors hover:bg-[#E04332]"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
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

        {/* Scrubber & Timestamps */}
        <div className="flex items-center gap-3">
          <span className="w-14 text-right font-mono text-[11px] font-medium text-white/90">
            {formatTimecode(progressClamped)}
          </span>
          <input
            type="range"
            min={0}
            max={progressMax}
            step={1}
            value={progressClamped}
            disabled={!isHost}
            onChange={(e) => onSeekTo(Number(e.target.value))}
            aria-label="Playback progress"
            className="h-1.5 flex-1 cursor-pointer accent-[#E04332] disabled:cursor-default disabled:opacity-80"
          />
          <span className="w-14 font-mono text-[11px] font-medium text-white/70">
            {formatTimecode(progressMax)}
          </span>
        </div>

        {/* Controls Row */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 sm:gap-2">
            {isHost ? (
              <>
                <button
                  type="button"
                  onClick={onPlayPause}
                  aria-label={playback.isPlaying ? 'Pause' : 'Play'}
                  className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[#E04332] px-4 text-xs font-bold text-white transition-colors hover:bg-[#cb3727]"
                >
                  {playback.isPlaying ? (
                    <Pause className="h-4 w-4 fill-current" aria-hidden="true" />
                  ) : (
                    <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                  )}
                  <span className="hidden sm:inline">
                    {playback.isPlaying ? 'Pause' : 'Play'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => onSeekRelative(-10)}
                  aria-label="Rewind 10 seconds"
                  className="inline-flex h-9 items-center gap-1 rounded-full bg-white/10 px-2.5 text-xs font-semibold text-white transition-colors hover:bg-white/20"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>10s</span>
                </button>
                <button
                  type="button"
                  onClick={() => onSeekRelative(10)}
                  aria-label="Forward 10 seconds"
                  className="inline-flex h-9 items-center gap-1 rounded-full bg-white/10 px-2.5 text-xs font-semibold text-white transition-colors hover:bg-white/20"
                >
                  <span>10s</span>
                  <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </>
            ) : (
              <span className="inline-flex h-9 items-center gap-1.5 rounded-full border border-white/15 bg-white/10 px-3 text-[11px] font-semibold text-white/85">
                {playback.isPlaying ? (
                  <Play className="h-3.5 w-3.5 fill-current text-[#E04332]" />
                ) : (
                  <Pause className="h-3.5 w-3.5 text-[#F4B83A]" />
                )}
                <span>{playback.isPlaying ? 'Playing (Host Sync)' : 'Paused by Host'}</span>
              </span>
            )}

            {/* Volume & Mute */}
            <div className="flex items-center gap-1.5 pl-1">
              <button
                type="button"
                onClick={onToggleMute}
                aria-label={muted ? 'Unmute' : 'Mute'}
                className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20"
              >
                {muted || volume === 0 ? (
                  <VolumeX className="h-4 w-4" aria-hidden="true" />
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
                aria-label="Volume"
                className="hidden h-1.5 w-20 cursor-pointer accent-[#E04332] sm:block"
              />
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2">
            {/* Speed Selector */}
            {isHost ? (
              <select
                value={playback.playbackRate}
                onChange={(e) => onSpeedChange(Number(e.target.value))}
                aria-label="Playback speed"
                className="h-9 rounded-full border border-white/15 bg-black/70 px-3 text-xs font-semibold text-white focus:border-[#E04332] focus:outline-none"
              >
                {ALLOWED_PLAYBACK_RATES.map((rate) => (
                  <option key={rate} value={rate}>
                    {rate}x
                  </option>
                ))}
              </select>
            ) : (
              <span className="inline-flex h-9 items-center rounded-full border border-white/15 bg-black/50 px-3 text-xs font-semibold text-white/80">
                {playback.playbackRate}x
              </span>
            )}

            {/* Audio Language & Subtitles */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setShowLanguageMenu((v) => !v)}
                aria-label="Audio track and subtitles"
                className="inline-flex h-9 items-center gap-1.5 rounded-full border border-white/15 bg-black/60 px-3 text-xs font-semibold text-white transition-colors hover:bg-white/15"
              >
                <Languages className="h-3.5 w-3.5 text-[#E04332]" aria-hidden="true" />
                <span className="hidden max-w-[90px] truncate md:inline">{selectedLanguage}</span>
              </button>

              {showLanguageMenu && (
                <div className="absolute bottom-11 right-0 z-50 w-60 rounded-2xl border border-white/15 bg-[#121217]/95 p-2 text-xs text-white shadow-2xl backdrop-blur-xl">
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
                        : 'hover:bg-white/10 text-white/75'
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

            {/* Live Reactions Toggle */}
            <button
              type="button"
              onClick={() => setIsReactionBarOpen((v) => !v)}
              aria-label="Toggle live reactions"
              className={`inline-flex h-9 items-center gap-1.5 rounded-full border px-3 text-xs font-semibold transition-colors ${
                isReactionBarOpen
                  ? 'border-[#E04332] bg-[#E04332] text-white'
                  : 'border-white/15 bg-black/60 text-white hover:bg-white/15'
              }`}
            >
              <SmilePlus className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">React</span>
            </button>

            {/* Sliding Left Chat Panel Toggle */}
            <button
              type="button"
              onClick={() => setIsChatOpen((v) => !v)}
              aria-label="Toggle live chat panel"
              className={`relative inline-flex h-9 items-center gap-1.5 rounded-full border px-3.5 text-xs font-semibold transition-colors ${
                isChatOpen
                  ? 'border-[#E04332] bg-[#E04332] text-white'
                  : 'border-white/15 bg-black/60 text-white hover:bg-white/15'
              }`}
            >
              <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Chat</span>
              {unreadCount > 0 && !isChatOpen && (
                <span className="ml-0.5 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[#F4B83A] px-1 text-[10px] font-extrabold text-[#1C1917]">
                  {unreadCount > 9 ? '9+' : unreadCount}
                </span>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
