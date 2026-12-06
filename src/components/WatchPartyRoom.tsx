import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  Captions,
  Check,
  Copy,
  Crown,
  Languages,
  Loader2,
  Maximize2,
  MessageSquare,
  Minimize2,
  Pause,
  PictureInPicture2,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Send,
  Settings,
  ShieldAlert,
  Trash2,
  UserCheck,
  UserMinus,
  UserPlus,
  Users,
  Volume,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type {
  ChatMessageItem,
  DiscordCustomEmoji,
  PlaybackSnapshot,
  PlayerLifecycleState,
  ProbedAudioTrack,
  RoomParticipantInfo,
  UserProfile,
  WatchRoomDetail,
} from '../types';
import { api, ApiError, getAuthToken } from '../lib/api';
import { SeekPreviewTooltip, useSeekPreview } from './SeekPreviewTooltip';
import {
  loadUserEmojiPrefs,
  recordEmojiUsage,
  removeEmojiShortcut,
  saveUserEmojiPrefs,
  toggleFavoriteEmoji,
  type UserEmojiPrefs,
} from '../lib/emojiPrefs';
import { EmojiGlyph, RichEmojiText } from './RichEmojiText';
import { ImmersiveWatchPlayer } from './ImmersiveWatchPlayer';
import { MembersSidePanel } from './MembersSidePanel';
import {
  clampVolume,
  getVolumeIconTier,
  loadUserAudioPrefs,
  saveUserAudioPrefs,
} from '../lib/audioPrefs';
import {
  AdaptiveBufferController,
  isTimestampBuffered,
} from '../lib/bufferController';
import {
  classifyMediaError,
  computeDisplayedMovieTime,
  isTicketExpiringSoon,
  logPlaybackDiag,
  PlaybackOperationCoordinator,
} from '../lib/playbackOperations';
import { MseSegmentPlayer, pickSupportedMseMime } from '../lib/mseSegmentPlayer';
import {
  openDiscordInviteDialog,
  resolveProxiedPath,
  type DiscordActivityContext,
} from '../lib/discord';
import {
  ALLOWED_PLAYBACK_RATES,
  computeExpectedPosition,
  computeJoinPosition,
  evaluateDriftCorrection,
  formatTimecode,
} from '../lib/syncEngine';

interface WatchPartyRoomProps {
  initialRoom: WatchRoomDetail;
  currentUser: UserProfile;
  discord: DiscordActivityContext;
  onLeave: () => void;
  onRoomClosed: (reason?: string) => void;
  onNotify: (msg: string) => void;
}

interface FloatingReaction {
  id: string;
  emoji: string;
  authorName: string;
  leftPct: number;
}

const QUICK_REACTIONS = ['🔥', '👏', '😂', '😮', '❤️', '🍿'] as const;

export function WatchPartyRoom({
  initialRoom,
  currentUser,
  discord,
  onLeave,
  onRoomClosed,
  onNotify,
}: WatchPartyRoomProps) {
  const [room, setRoom] = useState<WatchRoomDetail>(initialRoom);
  const [playback, setPlayback] = useState<PlaybackSnapshot>(initialRoom.playback);
  const [participants, setParticipants] = useState<RoomParticipantInfo[]>(initialRoom.participants);
  const [messages, setMessages] = useState<ChatMessageItem[]>(initialRoom.messages);
  const [reactions, setReactions] = useState<FloatingReaction[]>([]);
  const [activeTab, setActiveTab] = useState<'chat' | 'viewers' | 'settings'>('chat');
  const [chatInput, setChatInput] = useState('');
  const [wsConnected, setWsConnected] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);

  // Video player UI state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const playerContainerRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const clockOffsetRef = useRef<number>(0);
  const playbackRef = useRef<PlaybackSnapshot>(initialRoom.playback);
  const initialSyncedRef = useRef<boolean>(false);
  const viewRecordedRef = useRef<boolean>(false);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const seenHttpReactionsRef = useRef<Set<string>>(new Set());

  const [displayTime, setDisplayTime] = useState<number>(() =>
    computeExpectedPosition(initialRoom.playback, Date.now())
  );
  const [videoDuration, setVideoDuration] = useState<number>(initialRoom.movie.durationSec || 0);
  const initialAudioPrefs = useMemo(
    () => loadUserAudioPrefs(currentUser.uid),
    [currentUser.uid]
  );
  const [volume, setVolume] = useState<number>(initialAudioPrefs.volume);
  const [muted, setMuted] = useState<boolean>(initialAudioPrefs.muted);
  const userExplicitlyMutedRef = useRef<boolean>(initialAudioPrefs.muted);
  const volumeRef = useRef<number>(initialAudioPrefs.volume);
  const [needsUnmutePrompt, setNeedsUnmutePrompt] = useState<boolean>(false);
  const [audioDiagnostic, setAudioDiagnostic] = useState<string | null>(null);
  const [audioCompatMode, setAudioCompatMode] = useState<boolean>(() =>
    /avi|flv/i.test(initialRoom.movie.mediaFormat || '')
  );
  const [videoCompatMode, setVideoCompatMode] = useState<boolean>(false);
  const [compatStartSec, setCompatStartSec] = useState<number>(0);
  const audioCompatModeRef = useRef<boolean>(audioCompatMode);
  const videoCompatModeRef = useRef<boolean>(false);
  const compatStartSecRef = useRef<number>(0);
  const compatTriedRef = useRef<boolean>(audioCompatMode);
  const videoCompatTriedRef = useRef<boolean>(false);
  const bufferControllerRef = useRef<AdaptiveBufferController | null>(null);
  if (!bufferControllerRef.current) {
    const navConn =
      typeof navigator !== 'undefined'
        ? (navigator as Navigator & { connection?: { downlink?: number } }).connection
        : undefined;
    bufferControllerRef.current = new AdaptiveBufferController({}, navConn?.downlink);
  }
  const rapidSeekTimerRef = useRef<number | null>(null);
  const lastCompatSeekAtRef = useRef<number>(0);
  const lastAppliedPlaybackTsRef = useRef<number>(0);
  const opCoordinatorRef = useRef<PlaybackOperationCoordinator | null>(null);
  if (!opCoordinatorRef.current) {
    opCoordinatorRef.current = new PlaybackOperationCoordinator();
  }
  const ticketRefreshPromiseRef = useRef<Promise<string | null> | null>(null);
  const ticketRecoveryTriedRef = useRef<boolean>(false);
  const localCommandGuardUntilRef = useRef<number>(0);
  const streamGenerationRef = useRef<number>(0);
  const lastRenderedFramePosRef = useRef<number>(initialRoom.playback.positionSec || 0);
  const recoveryTargetPosRef = useRef<number | null>(null);
  const hasDecodedFrameRef = useRef<boolean>(false);
  const retryCountRef = useRef<number>(0);
  const noProgressWatchdogRef = useRef<number | null>(null);
  const msePlayerRef = useRef<MseSegmentPlayer | null>(null);
  const [mseDisabledFallback, setMseDisabledFallback] = useState<boolean>(false);
  const [scrubSec, setScrubSec] = useState<number | null>(null);
  const isScrubbingRef = useRef<boolean>(false);
  const scrubTargetSecRef = useRef<number | null>(null);
  const scrubOriginalPlayingRef = useRef<boolean>(false);
  const hostSeekAnchorRef = useRef<{ targetSec: number; wasPlaying: boolean; opId: number } | null>(null);
  const [buffering, setBuffering] = useState<boolean>(true);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [hasDecodedFrame, setHasDecodedFrame] = useState<boolean>(false);
  const [playerState, setPlayerState] = useState<PlayerLifecycleState>('initializing');
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [immersiveMode, setImmersiveMode] = useState<boolean>(false);
  const [showNormalMembersPanel, setShowNormalMembersPanel] = useState<boolean>(false);
  const [pipPreviewMode, setPipPreviewMode] = useState<boolean>(false);
  const [driftLabel, setDriftLabel] = useState<string>('Synced');

  // Discord server emojis & personalized user emoji shortcuts
  const [serverEmojis, setServerEmojis] = useState<DiscordCustomEmoji[]>([]);
  const [loadingServerEmojis, setLoadingServerEmojis] = useState<boolean>(false);
  const [emojiPrefs, setEmojiPrefs] = useState<UserEmojiPrefs>(() =>
    loadUserEmojiPrefs(currentUser.uid)
  );
  const [chatSending, setChatSending] = useState<boolean>(false);
  const [chatError, setChatError] = useState<string | null>(null);

  // Language, audio track & subtitle selector state
  const [showLanguageMenu, setShowLanguageMenu] = useState<boolean>(false);
  const [nativeAudioTracks, setNativeAudioTracks] = useState<
    { index: number; label: string; language: string; enabled: boolean }[]
  >([]);
  const [probedAudioTracks, setProbedAudioTracks] = useState<ProbedAudioTrack[]>([]);
  const [selectedAudioTrackIdx, setSelectedAudioTrackIdx] = useState<number>(0);
  const selectedAudioTrackIdxRef = useRef<number>(0);
  const [selectedLanguage, setSelectedLanguage] = useState<string>(
    initialRoom.selectedLanguage || initialRoom.movie.audioTracks?.[0] || 'Original Stereo'
  );
  const [customSubtitles, setCustomSubtitles] = useState<
    { id: string; label: string; src: string; active: boolean }[]
  >([]);
  const [leavingRoom, setLeavingRoom] = useState<boolean>(false);
  const [showHostLeaveModal, setShowHostLeaveModal] = useState<boolean>(false);
  const [showSoloLeaveModal, setShowSoloLeaveModal] = useState<boolean>(false);
  const [selectedNextHostId, setSelectedNextHostId] = useState<number>(0);
  const [leaveError, setLeaveError] = useState<string | null>(null);
  const tabSessionIdRef = useRef<string>(
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `tab_${crypto.randomUUID()}`
      : `tab_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
  );

  // Invite & host settings UI state
  const [showInvitePanel, setShowInvitePanel] = useState<boolean>(false);
  const [inviteToken, setInviteToken] = useState<string | null>(initialRoom.inviteToken);
  const [copiedInvite, setCopiedInvite] = useState<boolean>(false);
  const [settingsVisibility, setSettingsVisibility] = useState<'public' | 'private'>(
    initialRoom.visibility
  );
  const [settingsAccessMode, setSettingsAccessMode] = useState<'open' | 'approval' | 'invite_only'>(
    initialRoom.accessMode
  );
  const [settingsAllowInvites, setSettingsAllowInvites] = useState<boolean>(
    initialRoom.allowMemberInvites
  );
  const [settingsPasscode, setSettingsPasscode] = useState<string>('');
  const [savingSettings, setSavingSettings] = useState<boolean>(false);
  const [confirmEndOpen, setConfirmEndOpen] = useState<boolean>(false);

  const isHost = room.hostUserId === currentUser.id;
  const isCompactPip = discord.layoutMode === 'pip' || pipPreviewMode;

  useEffect(() => {
    playbackRef.current = playback;
  }, [playback]);

  useEffect(() => {
    audioCompatModeRef.current = audioCompatMode;
  }, [audioCompatMode]);

  useEffect(() => {
    videoCompatModeRef.current = videoCompatMode;
  }, [videoCompatMode]);

  useEffect(() => {
    compatStartSecRef.current = compatStartSec;
  }, [compatStartSec]);

  useEffect(() => {
    selectedAudioTrackIdxRef.current = selectedAudioTrackIdx;
  }, [selectedAudioTrackIdx]);

  const clearNoProgressWatchdog = useCallback(() => {
    if (noProgressWatchdogRef.current !== null) {
      window.clearTimeout(noProgressWatchdogRef.current);
      noProgressWatchdogRef.current = null;
    }
  }, []);

  const markFrameDecoded = useCallback(
    (v: HTMLVideoElement) => {
      clearNoProgressWatchdog();
      retryCountRef.current = 0;
      const absPos =
        (msePlayerRef.current
          ? 0
          : audioCompatModeRef.current || videoCompatModeRef.current
            ? compatStartSecRef.current
            : 0) + (Number.isFinite(v.currentTime) ? v.currentTime : 0);
      lastRenderedFramePosRef.current = absPos;
      recoveryTargetPosRef.current = null;
      if (!hasDecodedFrameRef.current) {
        hasDecodedFrameRef.current = true;
        setHasDecodedFrame(true);
        if (isHost && playbackRef.current.isPlaying && !hostSeekAnchorRef.current) {
          const nowMs = Date.now();
          playbackRef.current = {
            ...playbackRef.current,
            positionSec: absPos,
            lastSyncAtMs: nowMs,
          };
          sendPlaybackCommand('play', { positionSec: absPos });
        }
        logPlaybackDiag('first_decoded_frame', {
          movieId: room.movieId,
          roomId: room.id,
          positionSec: Number(absPos.toFixed(2)),
          audioCompat: audioCompatModeRef.current,
          videoCompat: videoCompatModeRef.current,
          readyState: v.readyState,
        });
      }
      setBuffering(false);
    },
    [clearNoProgressWatchdog, room.id, room.movieId]
  );

  const switchStreamSource = useCallback(
    (opts: {
      opType: 'compat_switch' | 'audio_switch' | 'session_recover';
      audioCompat?: boolean;
      videoCompat?: boolean;
      audioTrackIdx?: number;
      languageLabel?: string;
      targetPosSec?: number;
      wasPlaying?: boolean;
      reason: string;
    }) => {
      const video = videoRef.current;
      const isCompatCurrently =
        !msePlayerRef.current && (audioCompatModeRef.current || videoCompatModeRef.current);
      const currentAbsPos =
        opts.targetPosSec !== undefined
          ? Math.max(0, opts.targetPosSec)
          : video && video.readyState >= 1 && Number.isFinite(video.currentTime)
            ? Math.max(0, (isCompatCurrently ? compatStartSecRef.current : 0) + video.currentTime)
            : Math.max(0, recoveryTargetPosRef.current ?? lastRenderedFramePosRef.current);
      const resumeAt = Math.max(0, Math.floor(currentAbsPos));
      const wasPlaying =
        opts.wasPlaying ??
        Boolean(playbackRef.current.isPlaying || (video && !video.paused));
      const nextTrackIdx = opts.audioTrackIdx ?? selectedAudioTrackIdxRef.current;

      if (video && !video.paused) {
        video.pause();
      }
      clearNoProgressWatchdog();
      bufferControllerRef.current?.onSeekStart();
      streamGenerationRef.current += 1;

      const op = opCoordinatorRef.current?.start({
        type: opts.opType,
        targetPositionSec: resumeAt,
        targetAudioTrackIdx: nextTrackIdx,
        wasPlaying,
        generation: streamGenerationRef.current,
        label: opts.languageLabel,
      });

      recoveryTargetPosRef.current = resumeAt;
      compatStartSecRef.current = resumeAt;
      lastCompatSeekAtRef.current = Date.now();
      initialSyncedRef.current = false;
      hasDecodedFrameRef.current = false;
      setHasDecodedFrame(false);
      setNeedsUnmutePrompt(false);
      setVideoError(null);
      setBuffering(true);
      setCompatStartSec(resumeAt);

      if (opts.audioCompat !== undefined) {
        audioCompatModeRef.current = opts.audioCompat;
        setAudioCompatMode(opts.audioCompat);
        if (opts.audioCompat) compatTriedRef.current = true;
      }
      if (opts.videoCompat !== undefined) {
        videoCompatModeRef.current = opts.videoCompat;
        setVideoCompatMode(opts.videoCompat);
        if (opts.videoCompat) videoCompatTriedRef.current = true;
      }
      if (opts.audioTrackIdx !== undefined) {
        selectedAudioTrackIdxRef.current = opts.audioTrackIdx;
        setSelectedAudioTrackIdx(opts.audioTrackIdx);
      }
      if (opts.languageLabel !== undefined) {
        setSelectedLanguage(opts.languageLabel);
      }
      setPlayerState(
        opts.opType === 'audio_switch'
          ? 'switching_audio'
          : opts.opType === 'compat_switch'
            ? 'switching_format'
            : 'recovering'
      );

      logPlaybackDiag('source_switch_started', {
        movieId: room.movieId,
        roomId: room.id,
        opId: op?.opId,
        opType: opts.opType,
        reason: opts.reason,
        resumeAt,
        wasPlaying,
        audioCompat: opts.audioCompat ?? audioCompatModeRef.current,
        videoCompat: opts.videoCompat ?? videoCompatModeRef.current,
        trackIdx: nextTrackIdx,
        generation: streamGenerationRef.current,
      });
    },
    [clearNoProgressWatchdog, room.id, room.movieId]
  );

  useEffect(() => {
    const prefs = loadUserAudioPrefs(currentUser.uid);
    userExplicitlyMutedRef.current = prefs.muted;
    volumeRef.current = prefs.volume;
    setVolume(prefs.volume);
    setMuted(prefs.muted);
  }, [currentUser.uid]);

  useEffect(() => {
    volumeRef.current = volume;
    saveUserAudioPrefs(currentUser.uid, { volume, muted });
    const video = videoRef.current;
    if (video) {
      video.volume = volume;
      video.muted = muted;
    }
  }, [volume, muted, currentUser.uid]);

  // Resume user-initiated unmuted playback on first interaction if browser blocked ungestured autoplay
  useEffect(() => {
    if (!needsUnmutePrompt) return;
    const unlockPlaybackWithAudio = () => {
      const video = videoRef.current;
      if (!video) return;
      video.volume = volumeRef.current;
      video.muted = userExplicitlyMutedRef.current;
      if (playbackRef.current.isPlaying && video.paused) {
        void video.play().catch(() => {});
      }
      setNeedsUnmutePrompt(false);
    };
    window.addEventListener('pointerdown', unlockPlaybackWithAudio, { once: true, capture: true });
    window.addEventListener('keydown', unlockPlaybackWithAudio, { once: true, capture: true });
    return () => {
      window.removeEventListener('pointerdown', unlockPlaybackWithAudio, { capture: true });
      window.removeEventListener('keydown', unlockPlaybackWithAudio, { capture: true });
    };
  }, [needsUnmutePrompt]);

  // Keyboard shortcuts for personal audio (M = mute/unmute, ArrowUp/ArrowDown = +/-5% volume)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === 'm' || e.key === 'M') {
        const video = videoRef.current;
        const nextMuted = !userExplicitlyMutedRef.current;
        userExplicitlyMutedRef.current = nextMuted;
        const restoredVol = !nextMuted && volumeRef.current === 0 ? 1 : volumeRef.current;
        if (!nextMuted && volumeRef.current === 0) setVolume(restoredVol);
        if (video) {
          video.volume = restoredVol;
          video.muted = nextMuted;
        }
        setMuted(nextMuted);
        if (!nextMuted) setNeedsUnmutePrompt(false);
      } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        const delta = e.key === 'ArrowUp' ? 0.05 : -0.05;
        const nextVol = clampVolume(volumeRef.current + delta);
        userExplicitlyMutedRef.current = nextVol === 0;
        setVolume(nextVol);
        setMuted(nextVol === 0);
        if (nextVol > 0) setNeedsUnmutePrompt(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [currentUser.uid]);

  // Synchronize <video> element with authoritative playback state
  const syncVideoElement = useCallback(
    (state: PlaybackSnapshot, forceSeek = false) => {
      const video = videoRef.current;
      if (!video) return;

      // Never fight an active audio-track switch, format switch, or session recovery; onCanPlay completes it
      const activeOpType = opCoordinatorRef.current?.getActive()?.type;
      if (
        activeOpType === 'audio_switch' ||
        activeOpType === 'compat_switch' ||
        activeOpType === 'session_recover'
      ) {
        return;
      }

      const nowMs = Date.now();
      const targetSec = computeJoinPosition(state, nowMs, clockOffsetRef.current);

      // If an explicit seek arrives while a previous audioCompat stream is still loading (readyState === 0),
      // preempt it immediately with the latest target timestamp instead of waiting for the obsolete stream.
      if (forceSeek && audioCompatModeRef.current && video.readyState === 0 && !msePlayerRef.current) {
        const nextStart = Math.max(0, Math.floor(targetSec));
        if (Math.abs(nextStart - compatStartSecRef.current) >= 1) {
          compatStartSecRef.current = nextStart;
          lastCompatSeekAtRef.current = nowMs;
          bufferControllerRef.current?.onSeekStart();
          setCompatStartSec(nextStart);
        }
        setDisplayTime(targetSec);
      }

      if (video.readyState >= 1) {
        const offset = msePlayerRef.current
          ? 0
          : audioCompatModeRef.current
            ? compatStartSecRef.current
            : 0;
        const currentMoviePos = offset + video.currentTime;
        if (forceSeek || !initialSyncedRef.current) {
          if (msePlayerRef.current) {
            const alreadyBufferedHere = isTimestampBuffered(video.buffered, video.currentTime, 0.5);
            const driftThreshold = alreadyBufferedHere ? 30 : 0.35;
            if (Math.abs(video.currentTime - targetSec) > driftThreshold) {
              void msePlayerRef.current.seekTo(targetSec);
              setDisplayTime(targetSec);
            } else {
              setDisplayTime(video.currentTime);
            }
          } else if (audioCompatModeRef.current) {
            const localTarget = Math.max(0, targetSec - offset);
            const alreadyBuffered = isTimestampBuffered(video.buffered, localTarget, 0.35);
            const withinPlayableRange =
              alreadyBuffered ||
              (targetSec >= offset - 0.5 &&
                Number.isFinite(video.duration) &&
                localTarget <= video.duration + 1.5);
            if (!withinPlayableRange) {
              if (forceSeek || nowMs - lastCompatSeekAtRef.current > 2000) {
                const nextStart = Math.max(0, Math.floor(targetSec));
                compatStartSecRef.current = nextStart;
                lastCompatSeekAtRef.current = nowMs;
                bufferControllerRef.current?.onSeekStart();
                setCompatStartSec(nextStart);
              }
            } else if (
              Math.abs(video.currentTime - localTarget) > 0.35 &&
              (alreadyBuffered || video.currentTime >= 0.5 || localTarget > 4.0)
            ) {
              video.currentTime = localTarget;
            }
            setDisplayTime(targetSec);
          } else {
            const clamped =
              Number.isFinite(video.duration) && video.duration > 0
                ? Math.min(video.duration - 0.1, Math.max(0, targetSec))
                : Math.max(0, targetSec);
            if (Math.abs(video.currentTime - clamped) > 0.35) {
              bufferControllerRef.current?.onSeekStart();
              video.currentTime = clamped;
            }
            setDisplayTime(clamped);
          }
          video.playbackRate = state.playbackRate;
          initialSyncedRef.current = true;
          setDriftLabel('Synced');
        } else {
          const decision = evaluateDriftCorrection(
            currentMoviePos,
            state,
            nowMs,
            clockOffsetRef.current
          );
          if (decision.action === 'hard_seek') {
            if (msePlayerRef.current) {
              // Do not abort an in-flight MSE segment on periodic drift ticks
              if (hasDecodedFrameRef.current && !msePlayerRef.current.isSeeking()) {
                void msePlayerRef.current.seekTo(decision.targetSec);
                setDisplayTime(decision.targetSec);
              }
            } else if (audioCompatModeRef.current) {
              const localTarget = Math.max(0, decision.targetSec - offset);
              const alreadyBuffered = isTimestampBuffered(video.buffered, localTarget, 0.35);
              if (!alreadyBuffered && decision.targetSec < offset - 1) {
                if (nowMs - lastCompatSeekAtRef.current > 2000) {
                  lastCompatSeekAtRef.current = nowMs;
                  bufferControllerRef.current?.onSeekStart();
                  setCompatStartSec(Math.floor(decision.targetSec));
                }
              } else {
                video.currentTime = localTarget;
              }
              setDisplayTime(decision.targetSec);
            } else {
              const clamped =
                Number.isFinite(video.duration) && video.duration > 0
                  ? Math.min(video.duration - 0.1, Math.max(0, decision.targetSec))
                  : Math.max(0, decision.targetSec);
              bufferControllerRef.current?.onSeekStart();
              video.currentTime = clamped;
              setDisplayTime(clamped);
            }
            video.playbackRate = state.playbackRate;
            setDriftLabel('Re-synced');
          } else if (decision.action === 'soft_rate') {
            video.playbackRate = decision.adjustedRate;
            setDriftLabel(`Catching up (${decision.driftSec > 0 ? '+' : ''}${decision.driftSec.toFixed(1)}s)`);
          } else {
            if (video.playbackRate !== state.playbackRate) {
              video.playbackRate = state.playbackRate;
            }
            setDriftLabel('Synced');
          }
        }
      }

      if (state.isPlaying) {
        const hasPendingSeek = opCoordinatorRef.current?.getActive()?.type === 'seek';
        if (video.readyState < 3 || hasPendingSeek) {
          // Keep video paused while initial load or target seek position is still buffering;
          // onCanPlay will automatically start/resume playback once readyState >= 3.
          if (!video.paused) {
            video.pause();
          }
          setBuffering(true);
        } else if (video.paused) {
          video.volume = volumeRef.current;
          video.muted = userExplicitlyMutedRef.current;
          video
            .play()
            .then(() => {
              setNeedsUnmutePrompt(false);
            })
            .catch(() => {
              // Browser autoplay policy blocked unmuted autoplay: keep user's audio unmuted
              // and prompt for user-initiated playback instead of muting as a workaround.
              setNeedsUnmutePrompt(true);
            });
        }
      } else {
        if (!video.paused) {
          video.pause();
        }
      }
    },
    []
  );

  // Connect WebSocket for authoritative room sync, chat, and presence,
  // with automatic HTTP polling fallback when running on serverless hosts (e.g. Vercel).
  useEffect(() => {
    let closedByCleanup = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let httpPollTimer: ReturnType<typeof setInterval> | null = null;
    let attempt = 0;
    let everOpened = false;

    const pushReaction = (id: string, emoji: string, authorName: string) => {
      if (!emoji || seenHttpReactionsRef.current.has(id)) return;
      seenHttpReactionsRef.current.add(id);
      const leftPct = 15 + Math.floor(Math.random() * 70);
      setReactions((prev) => [...prev.slice(-12), { id, emoji, authorName, leftPct }]);
      setTimeout(() => {
        setReactions((prev) => prev.filter((r) => r.id !== id));
      }, 2300);
    };

    const startHttpPolling = () => {
      if (httpPollTimer || closedByCleanup) return;
      const poll = async () => {
        if (closedByCleanup) return;
        try {
          const snap = await api.syncRoom(initialRoom.code);
          if (closedByCleanup) return;
          if (snap.status === 'ended') {
            onRoomClosed('This watch party session has ended.');
            return;
          }
          setWsConnected(true);
          setReconnecting(false);
          const nowMs = Date.now();
          const inLocalGuard = nowMs < localCommandGuardUntilRef.current;
          const isStalePoll = snap.playback.lastSyncAtMs < lastAppliedPlaybackTsRef.current;
          if (!inLocalGuard && !isStalePoll) {
            if (typeof snap.playback.serverNowMs === 'number') {
              clockOffsetRef.current = snap.playback.serverNowMs - nowMs;
            }
            lastAppliedPlaybackTsRef.current = snap.playback.lastSyncAtMs;
            setPlayback(snap.playback);
            syncVideoElement(snap.playback, false);
          }
          setParticipants(snap.participants);
          setMessages(snap.messages);
          if (snap.selectedLanguage) {
            setSelectedLanguage(snap.selectedLanguage);
          }
          setRoom((prev) => ({
            ...prev,
            hostUserId: snap.hostUserId,
            visibility: snap.visibility,
            accessMode: snap.accessMode,
            allowMemberInvites: snap.allowMemberInvites,
            selectedLanguage: snap.selectedLanguage ?? prev.selectedLanguage,
          }));
          for (const r of snap.reactions) {
            pushReaction(r.id, r.emoji, r.authorName);
          }
        } catch (err) {
          if (
            err instanceof ApiError &&
            (err.status === 410 || err.data?.roomEnded === true)
          ) {
            onRoomClosed('This watch party session has ended.');
          }
        }
      };
      void poll();
      httpPollTimer = setInterval(() => void poll(), 2000);
    };

    const isVercelServerless =
      !discord.inDiscord &&
      typeof window !== 'undefined' &&
      window.location.hostname.endsWith('.vercel.app');

    const connect = () => {
      if (closedByCleanup) return;
      if (isVercelServerless) {
        // Vercel serverless functions do not support WebSocket upgrades; use HTTP sync immediately
        startHttpPolling();
        return;
      }
      const token = getAuthToken();
      if (!token) return;

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}${resolveProxiedPath('/ws')}`;
      const socket = new WebSocket(wsUrl);
      wsRef.current = socket;

      socket.onopen = () => {
        everOpened = true;
        attempt = 0;
        if (httpPollTimer) {
          clearInterval(httpPollTimer);
          httpPollTimer = null;
        }
        setWsConnected(true);
        setReconnecting(false);
        socket.send(JSON.stringify({ type: 'auth', token, subscribeLobby: true }));
      };

      socket.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data as string) as Record<string, unknown>;
          const type = typeof data.type === 'string' ? data.type : '';

          if (type === 'auth:ok') {
            if (typeof data.serverNowMs === 'number') {
              clockOffsetRef.current = data.serverNowMs - Date.now();
            }
            socket.send(JSON.stringify({ type: 'ping', clientSentAt: Date.now() }));
            socket.send(JSON.stringify({ type: 'room:join', roomCode: initialRoom.code }));
            return;
          }

          if (type === 'pong') {
            const sent = typeof data.clientSentAt === 'number' ? data.clientSentAt : Date.now();
            const serverNow = typeof data.serverNowMs === 'number' ? data.serverNowMs : Date.now();
            const rtt = Math.max(0, Date.now() - sent);
            clockOffsetRef.current = serverNow - (Date.now() - rtt / 2);
            return;
          }

          if (type === 'room:sync' || type === 'playback:update' || type === 'playback:heartbeat') {
            const pb = data.playback as PlaybackSnapshot | undefined;
            if (pb) {
              if (typeof pb.serverNowMs === 'number') {
                clockOffsetRef.current = pb.serverNowMs - Date.now();
              }
              const isExplicitSeek = type === 'room:sync' || (type === 'playback:update' && data.action === 'seek');
              if (!isExplicitSeek && pb.lastSyncAtMs < lastAppliedPlaybackTsRef.current) {
                return;
              }
              lastAppliedPlaybackTsRef.current = Math.max(lastAppliedPlaybackTsRef.current, pb.lastSyncAtMs);
              setPlayback(pb);
              syncVideoElement(pb, isExplicitSeek);
            }
            if (type === 'room:sync' && typeof data.hostUserId === 'number') {
              setRoom((prev) => ({ ...prev, hostUserId: data.hostUserId as number }));
            }
            return;
          }

          if (type === 'room:participants') {
            const list = data.participants as RoomParticipantInfo[] | undefined;
            if (Array.isArray(list)) {
              setParticipants(list);
            }
            return;
          }

          if (type === 'chat:message') {
            const msg = data.message as ChatMessageItem | undefined;
            if (msg) {
              setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
            }
            return;
          }

          if (type === 'chat:deleted') {
            const id = typeof data.messageId === 'number' ? data.messageId : 0;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === id
                  ? { ...m, deletedAt: new Date().toISOString(), content: 'Message removed by moderator' }
                  : m
              )
            );
            return;
          }

          if (type === 'chat:reaction') {
            const emoji = typeof data.emoji === 'string' ? data.emoji : '';
            const authorName = typeof data.authorName === 'string' ? data.authorName : '';
            const id = typeof data.id === 'string' ? data.id : String(Date.now());
            pushReaction(id, emoji, authorName);
            return;
          }

          if (type === 'room:host_changed') {
            const newHostId = typeof data.hostUserId === 'number' ? data.hostUserId : 0;
            if (newHostId) {
              setRoom((prev) => ({ ...prev, hostUserId: newHostId }));
              if (newHostId === currentUser.id) {
                onNotify('Host privileges were transferred to you.');
              }
            }
            return;
          }

          if (type === 'room:settings_updated') {
            const patch = (data.patch ?? {}) as Partial<WatchRoomDetail>;
            setRoom((prev) => ({ ...prev, ...patch }));
            return;
          }

          if (type === 'media:drive_disconnected') {
            setBuffering(false);
            videoRef.current?.pause();
            setRoom((prev) => ({
              ...prev,
              movie: { ...prev.movie, mediaSourceStatus: 'disconnected' },
            }));
            setVideoError(
              'Drive Disconnected — Unable to reach the connected media source. Please reconnect your drive and try again.'
            );
            return;
          }

          if (type === 'room:kicked') {
            const reason =
              typeof data.reason === 'string'
                ? data.reason
                : 'You were removed from the watch party.';
            onRoomClosed(reason);
            return;
          }

          if (type === 'room:ended') {
            onRoomClosed('The host ended this watch party session.');
            return;
          }

          if (type === 'error' && typeof data.message === 'string') {
            onNotify(data.message);
          }
        } catch {
          // Ignore malformed frame
        }
      };

      socket.onclose = () => {
        if (closedByCleanup) return;
        attempt += 1;
        if (!everOpened && attempt >= 2) {
          // Serverless host (e.g. Vercel) without WebSocket upgrade: switch to HTTP polling
          startHttpPolling();
          return;
        }
        setWsConnected(false);
        setReconnecting(true);
        const delay = Math.min(8000, 1000 * Math.pow(1.5, attempt));
        reconnectTimer = setTimeout(connect, delay);
      };
    };

    connect();

    return () => {
      closedByCleanup = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (httpPollTimer) clearInterval(httpPollTimer);
      if (rapidSeekTimerRef.current !== null) {
        window.clearTimeout(rapidSeekTimerRef.current);
        rapidSeekTimerRef.current = null;
      }
      opCoordinatorRef.current?.cancelActive();
      bufferControllerRef.current?.destroy();
      wsRef.current?.close();
    };
  }, [currentUser.id, initialRoom.code, onNotify, onRoomClosed, syncVideoElement]);

  // Smooth UI timeline updater + drift check every 500ms
  useEffect(() => {
    const id = setInterval(() => {
      const video = videoRef.current;
      const pb = playbackRef.current;
      const isCompat =
        !msePlayerRef.current && (audioCompatModeRef.current || videoCompatModeRef.current);
      if (video && video.readyState >= 1) {
        const movieTime =
          (isCompat ? compatStartSecRef.current : 0) + video.currentTime;
        if (hasDecodedFrameRef.current) {
          lastRenderedFramePosRef.current = movieTime;
        }
        setDisplayTime(
          computeDisplayedMovieTime({
            videoReadyState: video.readyState,
            videoCurrentTime: video.currentTime,
            hasDecodedFrame: hasDecodedFrameRef.current,
            compatMode: isCompat,
            compatStartSec: compatStartSecRef.current,
            lastRenderedFramePosSec: lastRenderedFramePosRef.current,
            recoveryTargetPosSec: recoveryTargetPosRef.current,
          })
        );
        // Only run periodic drift correction while actively playing or out-of-sync with play state;
        // never re-sync or reload a locally paused player.
        if (pb.isPlaying || !video.paused) {
          syncVideoElement(pb, false);
        }

        // Runtime audio diagnostic check (missing track or unsupported codec -> auto-switch to AAC)
        const vExt = video as HTMLVideoElement & {
          audioTracks?: { length: number };
          mozHasAudio?: boolean;
          webkitAudioDecodedByteCount?: number;
        };
        if (video.readyState >= 2 && !video.paused && video.currentTime >= 2.0) {
          if (vExt.audioTracks && vExt.audioTracks.length === 0) {
            setAudioDiagnostic('No audio track detected in this video source.');
          } else if (vExt.mozHasAudio === false) {
            setAudioDiagnostic('No audio track detected in this video source.');
          } else if (
            !video.muted &&
            video.volume > 0 &&
            typeof vExt.webkitAudioDecodedByteCount === 'number' &&
            vExt.webkitAudioDecodedByteCount === 0
          ) {
            if (!compatTriedRef.current) {
              setAudioDiagnostic('Switching to browser-compatible AAC audio...');
              switchStreamSource({
                opType: 'compat_switch',
                audioCompat: true,
                reason: 'webkit_zero_audio_bytes',
              });
            } else {
              setAudioDiagnostic(
                'No decodable audio track found in this video source.'
              );
            }
          } else if (
            typeof vExt.webkitAudioDecodedByteCount === 'number' &&
            vExt.webkitAudioDecodedByteCount > 0
          ) {
            setAudioDiagnostic(null);
          }
        }
      } else {
        setDisplayTime(
          computeDisplayedMovieTime({
            videoReadyState: video?.readyState ?? 0,
            videoCurrentTime: video?.currentTime ?? 0,
            hasDecodedFrame: false,
            compatMode: isCompat,
            compatStartSec: compatStartSecRef.current,
            lastRenderedFramePosSec: lastRenderedFramePosRef.current,
            recoveryTargetPosSec: recoveryTargetPosRef.current,
          })
        );
      }
    }, 500);
    return () => clearInterval(id);
  }, [syncVideoElement, switchStreamSource]);

  // Record unique view when playback runs + save progress periodically
  useEffect(() => {
    if (playback.isPlaying && !viewRecordedRef.current) {
      viewRecordedRef.current = true;
      void api.recordView(room.movieId, displayTime).catch(() => {});
    }
  }, [displayTime, playback.isPlaying, room.movieId]);

  useEffect(() => {
    const el = chatScrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length]);

  useEffect(() => {
    setEmojiPrefs(loadUserEmojiPrefs(currentUser.uid));
  }, [currentUser.uid]);

  useEffect(() => {
    if (room.movie.mediaSourceStatus === 'disconnected') {
      setBuffering(false);
      videoRef.current?.pause();
      setVideoError(
        'Drive Disconnected — Unable to reach the connected media source. Please reconnect your drive and try again.'
      );
    }
  }, [room.movie.mediaSourceStatus]);

  // Server-authoritative HTTP presence heartbeat + unload beacon (handles Vercel serverless, browser close, & Discord Activity exit)
  useEffect(() => {
    const sessionId = tabSessionIdRef.current;
    const sendBeat = () => {
      void api.heartbeatRoom(room.code, sessionId).catch(() => {});
    };
    sendBeat();
    const timer = window.setInterval(sendBeat, 12_000);
    const onUnload = () => {
      api.disconnectPresence(room.code, sessionId);
    };
    window.addEventListener('pagehide', onUnload);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('pagehide', onUnload);
      window.removeEventListener('beforeunload', onUnload);
      api.disconnectPresence(room.code, sessionId);
    };
  }, [room.code]);

  // Probe real movie streams (container, video pixel format/10-bit, audio codecs, Hindi/English tracks)
  useEffect(() => {
    let active = true;
    const rawUrl = room.streamUrl || '';
    const qIdx = rawUrl.indexOf('ticket=');
    const ticket =
      qIdx >= 0 ? decodeURIComponent(rawUrl.slice(qIdx + 7).split('&')[0] || '') : undefined;
    const probeGen = streamGenerationRef.current;
    void api
      .getMovieMediaInfo(room.movieId, ticket)
      .then((info) => {
        if (!active || probeGen !== streamGenerationRef.current) return;
        const tracks = info.audioTracks || [];
        if (!tracks.length && info.container && info.container !== 'unknown') {
          setAudioDiagnostic('No audio track found in this video source.');
        }
        const preferredIdx = initialRoom.selectedLanguage
          ? tracks.findIndex(
              (t) =>
                t.label.toLowerCase().includes(initialRoom.selectedLanguage!.toLowerCase()) ||
                (t.language &&
                  initialRoom.selectedLanguage!
                    .toLowerCase()
                    .startsWith(t.language.toLowerCase()))
            )
          : 0;
        const resolvedIdx = tracks.length > 0 ? (preferredIdx >= 0 ? preferredIdx : 0) : 0;
        if (tracks.length > 0) {
          setProbedAudioTracks(tracks);
          setSelectedAudioTrackIdx(resolvedIdx);
          selectedAudioTrackIdxRef.current = resolvedIdx;
          setSelectedLanguage(tracks[resolvedIdx].label);
          setNativeAudioTracks(
            tracks.map((t) => ({
              index: t.index,
              label: t.label,
              language: t.language || '',
              enabled: t.index === resolvedIdx,
            }))
          );
        }

        const selectedTrackUnsupported =
          tracks.length > 0 && tracks[resolvedIdx]
            ? tracks[resolvedIdx].browserSupported === false
            : Boolean(info.needsAudioTranscode);
        const needsVideo = Boolean(info.needsVideoTranscode);
        const needsCompat = Boolean(
          needsVideo || selectedTrackUnsupported || info.needsContainerRemux || resolvedIdx > 0
        );
        if (
          needsCompat &&
          (!audioCompatModeRef.current || (needsVideo && !videoCompatModeRef.current))
        ) {
          switchStreamSource({
            opType: 'compat_switch',
            audioCompat: true,
            videoCompat: needsVideo,
            audioTrackIdx: resolvedIdx,
            languageLabel: tracks[resolvedIdx]?.label,
            reason: needsVideo ? 'media_info_video_10bit_or_codec' : 'media_info_audio_or_container',
          });
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [room.movieId, room.streamUrl, initialRoom.selectedLanguage, switchStreamSource]);

  useEffect(() => {
    let active = true;
    setLoadingServerEmojis(true);
    void api
      .listDiscordEmojis({ guildId: discord.guildId, roomCode: room.code })
      .then((res) => {
        if (active && Array.isArray(res.emojis)) {
          setServerEmojis(res.emojis);
        }
      })
      .catch(() => {
        if (active) setServerEmojis([]);
      })
      .finally(() => {
        if (active) setLoadingServerEmojis(false);
      });
    return () => {
      active = false;
    };
  }, [discord.guildId, room.code]);

  useEffect(() => {
    const onFsChange = () => {
      const nativeFs = Boolean(document.fullscreenElement);
      setIsFullscreen(nativeFs);
      if (!nativeFs && !discord.inDiscord) {
        setImmersiveMode(false);
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, [discord.inDiscord]);

  const sendPlaybackCommand = (
    action: 'play' | 'pause' | 'seek' | 'rate',
    extra?: { positionSec?: number; playbackRate?: number }
  ) => {
    if (!isHost) {
      onNotify('Only the room host controls playback.');
      return;
    }
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: 'playback:command',
          action,
          ...extra,
        })
      );
      return;
    }
    void api
      .sendPlaybackCommand(room.code, { action, ...extra })
      .then((res) => {
        setPlayback(res.playback);
        syncVideoElement(res.playback, action === 'seek');
      })
      .catch((err) => {
        onNotify(err instanceof Error ? err.message : 'Unable to update playback.');
      });
  };

  const handleTogglePlayPause = () => {
    const video = videoRef.current;
    const currentPos =
      video && video.readyState >= 1
        ? (!msePlayerRef.current && audioCompatModeRef.current ? compatStartSecRef.current : 0) +
          video.currentTime
        : displayTime;
    const currentlyPlaying = playbackRef.current.isPlaying || Boolean(video && !video.paused);
    const nowMs = Date.now();
    localCommandGuardUntilRef.current = nowMs + 2500;

    if (currentlyPlaying) {
      if (video && !video.paused) {
        video.pause();
      }
      const nextState: PlaybackSnapshot = {
        ...playbackRef.current,
        isPlaying: false,
        positionSec: currentPos,
        lastSyncAtMs: nowMs,
      };
      playbackRef.current = nextState;
      lastAppliedPlaybackTsRef.current = nowMs;
      setPlayback(nextState);
      setDisplayTime(currentPos);
      opCoordinatorRef.current?.transition('PAUSED', 'user_pause', { positionSec: currentPos });
      sendPlaybackCommand('pause', { positionSec: currentPos });
    } else {
      const nextState: PlaybackSnapshot = {
        ...playbackRef.current,
        isPlaying: true,
        positionSec: currentPos,
        lastSyncAtMs: nowMs,
      };
      playbackRef.current = nextState;
      lastAppliedPlaybackTsRef.current = nowMs;
      setPlayback(nextState);
      opCoordinatorRef.current?.transition('PLAYING', 'user_play', { positionSec: currentPos });
      if (video) {
        video.volume = volumeRef.current;
        video.muted = userExplicitlyMutedRef.current;
        if (video.paused) {
          // Trigger play() synchronously inside the user gesture so browser audio policy succeeds
          void video
            .play()
            .then(() => setNeedsUnmutePrompt(false))
            .catch(() => {});
        }
      }
      sendPlaybackCommand('play', { positionSec: currentPos });
    }
  };

  const ensureFreshStreamTicket = useCallback(
    async (force = false): Promise<string | null> => {
      const currentUrl = room.streamUrl;
      if (!force && currentUrl && !isTicketExpiringSoon(currentUrl)) {
        return currentUrl;
      }
      if (ticketRefreshPromiseRef.current) {
        return ticketRefreshPromiseRef.current;
      }
      const p = api
        .refreshStreamTicket(room.movieId, room.code)
        .then((res) => {
          if (res.streamUrl) {
            ticketRecoveryTriedRef.current = false;
            setRoom((prev) => ({ ...prev, streamUrl: res.streamUrl }));
            return res.streamUrl;
          }
          return null;
        })
        .catch(() => null)
        .finally(() => {
          ticketRefreshPromiseRef.current = null;
        });
      ticketRefreshPromiseRef.current = p;
      return p;
    },
    [room.movieId, room.code, room.streamUrl]
  );

  // Background tab / visibility recovery: renew approaching/expired ticket & recover stalled stream
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      void ensureFreshStreamTicket(false).then((freshUrl) => {
        const v = videoRef.current;
        if (!v) return;
        if (v.error || videoError) {
          switchStreamSource({
            opType: 'session_recover',
            wasPlaying: playbackRef.current.isPlaying,
            reason: 'visibility_recover',
          });
          if (freshUrl) {
            window.setTimeout(() => videoRef.current?.load(), 30);
          }
        }
      });
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [displayTime, ensureFreshStreamTicket, selectedAudioTrackIdx, videoError]);

  const handleSeek = (newPos: number, explicitWasPlaying?: boolean) => {
    const maxDur = videoDuration || playback.durationSec || 48;
    const clamped = Math.min(maxDur, Math.max(0, newPos));
    const nowMs = Date.now();
    localCommandGuardUntilRef.current = nowMs + 2500;
    const existingOp = opCoordinatorRef.current?.getActive();
    const video = videoRef.current;
    // Preserve original play intent across rapid consecutive seeks
    const wasPlaying =
      explicitWasPlaying !== undefined
        ? explicitWasPlaying
        : existingOp?.type === 'seek'
          ? existingOp.wasPlaying
          : Boolean(playbackRef.current.isPlaying || (video && !video.paused));

    if (video && !video.paused) {
      video.pause();
    }
    setBuffering(true);
    recoveryTargetPosRef.current = clamped;

    const nextState: PlaybackSnapshot = {
      ...playbackRef.current,
      isPlaying: wasPlaying,
      positionSec: clamped,
      lastSyncAtMs: nowMs,
    };
    playbackRef.current = nextState;
    lastAppliedPlaybackTsRef.current = nowMs;
    setDisplayTime(clamped);
    bufferControllerRef.current?.onSeekStart();
    const seekOp = opCoordinatorRef.current?.start({
      type: 'seek',
      targetPositionSec: clamped,
      targetAudioTrackIdx: selectedAudioTrackIdxRef.current,
      wasPlaying,
      generation: streamGenerationRef.current,
    });
    if (isHost && seekOp) {
      hostSeekAnchorRef.current = { targetSec: clamped, wasPlaying, opId: seekOp.opId };
    }
    if (msePlayerRef.current) {
      void msePlayerRef.current.seekTo(clamped);
    } else if (
      !audioCompatModeRef.current &&
      !videoCompatModeRef.current &&
      video &&
      video.readyState >= 1
    ) {
      const targetLocal =
        Number.isFinite(video.duration) && video.duration > 0
          ? Math.min(video.duration - 0.1, Math.max(0, clamped))
          : clamped;
      if (Math.abs(video.currentTime - targetLocal) > 0.25) {
        video.currentTime = targetLocal;
      }
    }
    opCoordinatorRef.current?.transition('SEEKING', 'user_seek', { targetSec: clamped });
    logPlaybackDiag('seek_started', {
      movieId: room.movieId,
      roomId: room.id,
      opId: seekOp?.opId,
      targetSec: clamped,
      wasPlaying,
      generation: streamGenerationRef.current,
    });
    startNoProgressWatchdog(
      'seek',
      videoCompatModeRef.current ? 45_000 : audioCompatModeRef.current ? 30_000 : 22_000
    );
    void ensureFreshStreamTicket(false);

    // Coalesce rapid consecutive seeks (e.g. 20:00 -> 35:00) so obsolete seeks are cancelled
    if (rapidSeekTimerRef.current !== null) {
      window.clearTimeout(rapidSeekTimerRef.current);
      rapidSeekTimerRef.current = null;
    }
    rapidSeekTimerRef.current = window.setTimeout(() => {
      rapidSeekTimerRef.current = null;
      sendPlaybackCommand('seek', { positionSec: clamped });
    }, 120);
  };

  const handleSkip = (deltaSec: number) => {
    handleSeek(displayTime + deltaSec);
  };

  const handleSpeedChange = (rate: number) => {
    sendPlaybackCommand('rate', { playbackRate: rate });
  };

  const handleVolumeChange = (nextVol: number) => {
    const clamped = clampVolume(nextVol);
    userExplicitlyMutedRef.current = clamped === 0;
    setVolume(clamped);
    const video = videoRef.current;
    if (video) {
      video.volume = clamped;
      video.muted = clamped === 0;
    }
    setMuted(clamped === 0);
    if (clamped > 0) setNeedsUnmutePrompt(false);
  };

  const handleToggleMute = () => {
    const video = videoRef.current;
    const nextMuted = !muted;
    userExplicitlyMutedRef.current = nextMuted;
    const restoredVol = !nextMuted && volume === 0 ? 1 : volume;
    if (!nextMuted && volume === 0) {
      setVolume(restoredVol);
    }
    if (video) {
      video.volume = restoredVol;
      video.muted = nextMuted;
      if (playbackRef.current.isPlaying && video.paused) {
        void video.play().catch(() => {});
      }
    }
    setMuted(nextMuted);
    if (!nextMuted) setNeedsUnmutePrompt(false);
  };

  const handleFullscreen = async () => {
    if (immersiveMode || document.fullscreenElement) {
      if (document.fullscreenElement) {
        await document.exitFullscreen().catch(() => {});
      }
      setIsFullscreen(false);
      setImmersiveMode(false);
      return;
    }

    setImmersiveMode(true);
    const targetEl = playerContainerRef.current ?? document.documentElement;
    if (typeof document !== 'undefined' && document.fullscreenEnabled && targetEl?.requestFullscreen) {
      try {
        await targetEl.requestFullscreen();
        setIsFullscreen(true);
      } catch {
        // Embedded Discord iframe restricts native fullscreen — viewport-immersive mode remains active seamlessly
      }
    }
  };

  const sendChatText = async (rawContent: string) => {
    const content = rawContent.trim();
    if (!content) return;
    setChatError(null);

    const emojiMatches = content.match(/<a?:[a-zA-Z0-9_]{1,64}:[0-9]{15,22}>|\p{Extended_Pictographic}/gu);
    if (emojiMatches) {
      setEmojiPrefs((prev) => {
        let next = prev;
        for (const em of emojiMatches) next = recordEmojiUsage(next, em);
        saveUserEmojiPrefs(currentUser.uid, next);
        return next;
      });
    }

    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'chat:send', content }));
      setChatInput('');
      return;
    }

    setChatSending(true);
    setChatInput('');
    try {
      const res = await api.sendRoomChat(room.code, content);
      setMessages((prev) =>
        prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message]
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to send chat message.';
      setChatError(msg);
      onNotify(msg);
    } finally {
      setChatSending(false);
    }
  };

  const handleSendChat = (e: FormEvent) => {
    e.preventDefault();
    void sendChatText(chatInput);
  };

  const handleReaction = (emoji: string) => {
    setEmojiPrefs((prev) => {
      const next = recordEmojiUsage(prev, emoji);
      saveUserEmojiPrefs(currentUser.uid, next);
      return next;
    });
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'chat:reaction', emoji }));
      return;
    }
    void api
      .sendRoomReaction(room.code, emoji)
      .then((res) => {
        if (!seenHttpReactionsRef.current.has(res.id)) {
          seenHttpReactionsRef.current.add(res.id);
          const leftPct = 15 + Math.floor(Math.random() * 70);
          setReactions((prev) => [
            ...prev.slice(-12),
            { id: res.id, emoji: res.emoji, authorName: res.authorName, leftPct },
          ]);
          setTimeout(() => {
            setReactions((prev) => prev.filter((r) => r.id !== res.id));
          }, 2300);
        }
      })
      .catch(() => {});
  };

  const handleToggleFavoriteEmoji = (emoji: string) => {
    setEmojiPrefs((prev) => {
      const next = toggleFavoriteEmoji(prev, emoji);
      saveUserEmojiPrefs(currentUser.uid, next);
      return next;
    });
  };

  const handleRemoveReactionShortcut = (emoji: string) => {
    setEmojiPrefs((prev) => {
      const next = removeEmojiShortcut(prev, emoji);
      saveUserEmojiPrefs(currentUser.uid, next);
      return next;
    });
  };

  const handleDeleteMessage = (messageId: number) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'chat:delete', messageId }));
      return;
    }
    void api
      .deleteRoomChat(room.code, messageId)
      .then(() => {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId
              ? { ...m, deletedAt: new Date().toISOString(), content: 'Message removed by moderator' }
              : m
          )
        );
      })
      .catch(() => {});
  };

  const handleInviteClick = async () => {
    if (discord.inDiscord) {
      const opened = await openDiscordInviteDialog();
      if (opened) return;
    }
    if (!inviteToken && (isHost || room.allowMemberInvites)) {
      try {
        const res = await api.createRoomInvite(room.code);
        setInviteToken(res.inviteToken);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Unable to generate invite link.');
      }
    }
    setShowInvitePanel((v) => !v);
  };

  const shareUrl = useMemo(() => {
    const url = new URL(window.location.href);
    for (const key of [
      'frame_id',
      'instance_id',
      'channel_id',
      'guild_id',
      'platform',
      'location_id',
      'custom_id',
      'referrer_id',
    ]) {
      url.searchParams.delete(key);
    }
    url.searchParams.set('room', room.code);
    if (inviteToken) url.searchParams.set('invite', inviteToken);
    return url.toString();
  }, [inviteToken, room.code]);

  const handleCopyInvite = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedInvite(true);
      onNotify('Room invite link copied to clipboard.');
      setTimeout(() => setCopiedInvite(false), 2000);
    } catch {
      onNotify(`Share code: ${room.code}`);
    }
  };

  const handleSaveSettings = async (e: FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    try {
      const res = await api.updateRoomSettings(room.code, {
        visibility: settingsVisibility,
        accessMode: settingsVisibility === 'private' ? 'invite_only' : settingsAccessMode,
        allowMemberInvites: settingsAllowInvites,
        ...(settingsPasscode.trim() ? { password: settingsPasscode.trim() } : {}),
      });
      setRoom(res.room);
      setSettingsPasscode('');
      onNotify('Room settings updated.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to update settings.');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleKick = async (targetUserId: number, displayName: string) => {
    try {
      await api.kickParticipant(room.code, targetUserId);
      onNotify(`Removed ${displayName} from the room.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to remove participant.');
    }
  };

  const handleApprove = async (targetUserId: number, displayName: string) => {
    try {
      await api.approveParticipant(room.code, targetUserId);
      onNotify(`Approved ${displayName} to join.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to approve participant.');
    }
  };

  const handleTransferHost = async (targetUserId: number, displayName: string) => {
    try {
      await api.transferHost(room.code, targetUserId);
      onNotify(`Transferred host privileges to ${displayName}.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to transfer host.');
    }
  };

  const handleEndSession = async () => {
    try {
      await api.endRoom(room.code);
      onRoomClosed('Watch party session ended.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to end session.');
    }
  };

  const confirmLeaveNow = async (
    options?: { transferToUserId?: number; mode?: 'deterministic' | 'random' }
  ) => {
    if (leavingRoom) return;
    setLeavingRoom(true);
    setLeaveError(null);
    try {
      if (options?.transferToUserId && isHost) {
        await api.transferHost(room.code, options.transferToUserId);
      }
      await api.leaveRoom(room.code, options?.mode ?? 'deterministic');
      setShowHostLeaveModal(false);
      setShowSoloLeaveModal(false);
      onLeave();
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Unable to transfer host and leave. Please try again.';
      setLeaveError(msg);
      onNotify(msg);
    } finally {
      setLeavingRoom(false);
    }
  };

  const handleLeaveRoomClick = async () => {
    const otherJoined = participants.filter(
      (p) => p.status === 'joined' && p.userId !== currentUser.id
    );
    if (isHost && otherJoined.length > 0) {
      const preferredOnline = otherJoined.find((p) => p.online) ?? otherJoined[0];
      setSelectedNextHostId(preferredOnline.userId);
      setLeaveError(null);
      setShowHostLeaveModal(true);
      return;
    }
    if (isHost && otherJoined.length === 0) {
      setLeaveError(null);
      setShowSoloLeaveModal(true);
      return;
    }
    await confirmLeaveNow();
  };

  const probedAudioTracksRef = useRef<ProbedAudioTrack[]>([]);
  useEffect(() => {
    probedAudioTracksRef.current = probedAudioTracks;
  }, [probedAudioTracks]);

  const inspectNativeAudioTracks = (v: HTMLVideoElement) => {
    const audioList = (
      v as HTMLVideoElement & {
        audioTracks?: {
          length: number;
          [index: number]: { label?: string; language?: string; enabled: boolean };
        };
      }
    ).audioTracks;
    if (!audioList || audioList.length === 0) {
      if (probedAudioTracksRef.current.length === 0) {
        setNativeAudioTracks([]);
      }
      return;
    }
    const items: { index: number; label: string; language: string; enabled: boolean }[] = [];
    let anyEnabled = false;
    for (let i = 0; i < audioList.length; i++) {
      if (audioList[i].enabled) anyEnabled = true;
    }
    if (!anyEnabled && audioList.length > 0) {
      audioList[0].enabled = true;
    }
    for (let i = 0; i < audioList.length; i++) {
      const tr = audioList[i];
      items.push({
        index: i,
        label: tr.label || tr.language || `Audio Track ${i + 1}`,
        language: tr.language || '',
        enabled: tr.enabled,
      });
    }
    setNativeAudioTracks(items);
  };

  const handleSelectAudioTrack = (label: string, trackIdx?: number) => {
    const video = videoRef.current as
      | (HTMLVideoElement & {
          audioTracks?: { length: number; [index: number]: { enabled: boolean } };
        })
      | null;

    if (probedAudioTracks.length > 0) {
      const matched =
        typeof trackIdx === 'number'
          ? probedAudioTracks[trackIdx]
          : probedAudioTracks.find(
              (t) =>
                t.label === label ||
                (t.language && label.toLowerCase().includes(t.language.toLowerCase()))
            );
      const nextIdx = matched ? matched.index : typeof trackIdx === 'number' ? trackIdx : 0;
      const nextLabel = matched?.label ?? label;
      void ensureFreshStreamTicket(false);
      setNativeAudioTracks(
        probedAudioTracks.map((t) => ({
          index: t.index,
          label: t.label,
          language: t.language || '',
          enabled: t.index === nextIdx,
        }))
      );
      switchStreamSource({
        opType: 'audio_switch',
        audioCompat: audioCompatModeRef.current || probedAudioTracks.length > 1,
        audioTrackIdx: nextIdx,
        languageLabel: nextLabel,
        reason: 'user_audio_switch',
      });
      setShowLanguageMenu(false);
      void api.setRoomLanguage(room.code, nextLabel).catch(() => {});
      return;
    }

    if (video?.audioTracks && typeof trackIdx === 'number' && video.audioTracks.length > trackIdx) {
      for (let i = 0; i < video.audioTracks.length; i++) {
        video.audioTracks[i].enabled = i === trackIdx;
      }
      inspectNativeAudioTracks(video);
      try {
        video.currentTime = video.currentTime;
      } catch {
        // Ignore seek nudge errors on unbuffered streams
      }
    } else if ((room.movie.audioTracks?.length ?? 0) > 1) {
      const idx = room.movie.audioTracks!.findIndex(
        (t) => t.toLowerCase() === label.toLowerCase()
      );
      if (idx >= 0) {
        void ensureFreshStreamTicket(false);
        switchStreamSource({
          opType: 'audio_switch',
          audioCompat: true,
          audioTrackIdx: idx,
          languageLabel: label,
          reason: 'fallback_audio_switch',
        });
        setShowLanguageMenu(false);
        void api.setRoomLanguage(room.code, label).catch(() => {});
        return;
      }
    }
    setSelectedLanguage(label);
    setShowLanguageMenu(false);
    void api.setRoomLanguage(room.code, label).catch(() => {});
    onNotify(`Language track set to ${label}.`);
  };

  const handleLoadSubtitleFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const rawText = await file.text();
      const vttText = rawText.trimStart().startsWith('WEBVTT')
        ? rawText
        : `WEBVTT\n\n${rawText.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')}`;
      const blob = new Blob([vttText], { type: 'text/vtt' });
      const blobUrl = URL.createObjectURL(blob);
      const id = `sub-${Date.now()}`;
      setCustomSubtitles((prev) => [
        ...prev.map((s) => ({ ...s, active: false })),
        { id, label: file.name.replace(/\.(srt|vtt)$/i, ''), src: blobUrl, active: true },
      ]);
      setShowLanguageMenu(false);
      onNotify(`Loaded subtitles: ${file.name}`);
    } catch {
      onNotify('Unable to read subtitle file.');
    }
  };

  const toggleSubtitleTrack = (targetId: string | null) => {
    setCustomSubtitles((prev) => prev.map((s) => ({ ...s, active: s.id === targetId })));
    const video = videoRef.current;
    if (video) {
      for (let i = 0; i < video.textTracks.length; i++) {
        const track = video.textTracks[i];
        track.mode = targetId && i === customSubtitles.findIndex((s) => s.id === targetId) ? 'showing' : 'hidden';
      }
    }
    setShowLanguageMenu(false);
  };

  const joinedParticipants = participants.filter((p) => p.status === 'joined');
  const pendingParticipants = participants.filter((p) => p.status === 'pending');
  const effectiveDuration = videoDuration || room.movie.durationSec || 48;

  const baseStreamPath = resolveProxiedPath(room.streamUrl);
  const effectiveStreamUrl = useMemo(() => {
    const needsCompat = audioCompatMode || videoCompatMode || selectedAudioTrackIdx > 0;
    if (!needsCompat) return baseStreamPath;
    // On Website production (*.vercel.app), stream transcoded MP4 directly from the persistent
    // Render media backend so multi-hour 1080p streams never hit Vercel's 4.5MB / timeout limits.
    const isVercelWebsite =
      typeof window !== 'undefined' &&
      !discord.inDiscord &&
      window.location.hostname.endsWith('.vercel.app');
    const streamTarget = isVercelWebsite
      ? `https://frameclub-backend.onrender.com${room.streamUrl}`
      : baseStreamPath;
    const sep = streamTarget.includes('?') ? '&' : '?';
    return `${streamTarget}${sep}audioCompat=aac&audioTrack=${selectedAudioTrackIdx}&start=${Math.max(0, Math.floor(compatStartSec))}${videoCompatMode ? '&videoCompat=h264' : ''}`;
  }, [
    baseStreamPath,
    room.streamUrl,
    discord.inDiscord,
    audioCompatMode,
    videoCompatMode,
    selectedAudioTrackIdx,
    compatStartSec,
  ]);

  const isSourceUnavailable =
    room.movie.mediaSourceStatus === 'disconnected' || !room.streamUrl;

  const mseSupported = useMemo(() => pickSupportedMseMime() !== null, []);
  const needsCompatMode = audioCompatMode || videoCompatMode || selectedAudioTrackIdx > 0;
  const useMseSegments =
    needsCompatMode && mseSupported && !mseDisabledFallback && !isSourceUnavailable && !videoError;

  const segmentUrlBase = useMemo(() => {
    if (isSourceUnavailable || !room.streamUrl) return null;
    const isVercelWebsite =
      typeof window !== 'undefined' &&
      !discord.inDiscord &&
      !window.location.pathname.startsWith('/.proxy') &&
      window.location.hostname.endsWith('.vercel.app');
    const target = isVercelWebsite
      ? `https://frameclub-backend.onrender.com${room.streamUrl}`
      : baseStreamPath;
    return target.replace(/\/stream(\?|$)/, '/segments/0$1');
  }, [baseStreamPath, discord.inDiscord, isSourceUnavailable, room.streamUrl]);

  // Drive compatibility streams via MSE 10s cached fMP4 segments (both Web & Discord /.proxy/)
  useEffect(() => {
    if (!useMseSegments || !segmentUrlBase) {
      if (msePlayerRef.current) {
        msePlayerRef.current.dispose();
        msePlayerRef.current = null;
      }
      return;
    }
    const video = videoRef.current;
    if (!video) return;

    if (msePlayerRef.current) {
      msePlayerRef.current.updateConfig({
        segmentUrlBase,
        audioTrackIdx: selectedAudioTrackIdx,
        videoCompat: videoCompatMode,
        seekToSec: recoveryTargetPosRef.current ?? lastRenderedFramePosRef.current,
      });
      return;
    }

    const player = new MseSegmentPlayer({
      video,
      segmentUrlBase,
      durationSec: effectiveDuration,
      audioTrackIdx: selectedAudioTrackIdx,
      videoCompat: videoCompatMode,
      initialPositionSec:
        recoveryTargetPosRef.current ?? lastRenderedFramePosRef.current ?? compatStartSecRef.current,
      movieId: room.movieId,
      roomId: room.id,
      onError: (err) => {
        if (err.status === 401 || err.code === 'STREAM_TICKET_EXPIRED') {
          void ensureFreshStreamTicket(true);
          return;
        }
        if (err.code === 'DRIVE_DISCONNECTED') {
          setBuffering(false);
          setPlayerState('disconnected');
          setVideoError(err.message);
          return;
        }
        // Fallback cleanly to continuous compat stream if MSE SourceBuffer hits an unsupported error
        logPlaybackDiag('mse_fallback_to_stream', {
          movieId: room.movieId,
          roomId: room.id,
          status: err.status,
          code: err.code,
        });
        msePlayerRef.current?.dispose();
        msePlayerRef.current = null;
        setMseDisabledFallback(true);
      },
    });
    const started = player.start();
    if (!started) {
      setMseDisabledFallback(true);
      return;
    }
    msePlayerRef.current = player;
  }, [
    useMseSegments,
    segmentUrlBase,
    effectiveDuration,
    selectedAudioTrackIdx,
    videoCompatMode,
    room.movieId,
    room.id,
    ensureFreshStreamTicket,
  ]);

  useEffect(() => {
    return () => {
      msePlayerRef.current?.dispose();
      msePlayerRef.current = null;
    };
  }, []);

  const previewUrlBase = useMemo(() => {
    if (isSourceUnavailable || !room.streamUrl) return null;
    const isVercelWebsite =
      typeof window !== 'undefined' &&
      !discord.inDiscord &&
      window.location.hostname.endsWith('.vercel.app');
    const target = isVercelWebsite
      ? `https://frameclub-backend.onrender.com${room.streamUrl}`
      : baseStreamPath;
    return target.replace(/\/stream(\?|$)/, '/preview-frame$1');
  }, [baseStreamPath, discord.inDiscord, isSourceUnavailable, room.streamUrl]);

  const seekPreview = useSeekPreview(effectiveDuration, previewUrlBase);

  const startNoProgressWatchdog = useCallback(
    (reason: string, timeoutMs = 20_000) => {
      clearNoProgressWatchdog();
      const gen = streamGenerationRef.current;
      noProgressWatchdogRef.current = window.setTimeout(() => {
        if (gen !== streamGenerationRef.current) return;
        const v = videoRef.current;
        if (hasDecodedFrameRef.current && v && !v.paused && v.readyState >= 3) {
          return;
        }
        logPlaybackDiag('no_progress_timeout', {
          movieId: room.movieId,
          roomId: room.id,
          reason,
          generation: gen,
          readyState: v?.readyState ?? 0,
          networkState: v?.networkState ?? 0,
          audioCompat: audioCompatModeRef.current,
          videoCompat: videoCompatModeRef.current,
        });
        if (!audioCompatModeRef.current && !compatTriedRef.current) {
          switchStreamSource({
            opType: 'compat_switch',
            audioCompat: true,
            reason: `watchdog_${reason}`,
          });
          return;
        }
        if (!videoCompatModeRef.current && !videoCompatTriedRef.current) {
          switchStreamSource({
            opType: 'compat_switch',
            audioCompat: true,
            videoCompat: true,
            reason: `watchdog_video_${reason}`,
          });
          return;
        }
        setBuffering(false);
        setNeedsUnmutePrompt(false);
        setPlayerState('failed');
        setVideoError(
          'Stream timed out before producing a video frame. Click Retry Stream to try again.'
        );
      }, timeoutMs);
    },
    [clearNoProgressWatchdog, room.id, room.movieId, switchStreamSource]
  );

  useEffect(() => {
    hasDecodedFrameRef.current = false;
    setHasDecodedFrame(false);
    if (!isSourceUnavailable) {
      setPlayerState('connecting');
      setBuffering(true);
      logPlaybackDiag('stream_request_started', {
        movieId: room.movieId,
        roomId: room.id,
        audioCompat: audioCompatModeRef.current,
        videoCompat: videoCompatModeRef.current,
        trackIdx: selectedAudioTrackIdxRef.current,
        compatStartSec: compatStartSecRef.current,
      });
      startNoProgressWatchdog(
        audioCompatModeRef.current || videoCompatModeRef.current ? 'compat_load' : 'initial_load',
        videoCompatModeRef.current ? 45_000 : audioCompatModeRef.current ? 30_000 : 18_000
      );
    } else {
      clearNoProgressWatchdog();
      setBuffering(false);
      setPlayerState('disconnected');
    }
    return () => {
      clearNoProgressWatchdog();
    };
  }, [
    effectiveStreamUrl,
    isSourceUnavailable,
    room.id,
    room.movieId,
    startNoProgressWatchdog,
    clearNoProgressWatchdog,
  ]);

  // Attach requestVideoFrameCallback where supported so buffering only clears after a real frame renders
  useEffect(() => {
    const v = videoRef.current as
      | (HTMLVideoElement & {
          requestVideoFrameCallback?: (cb: () => void) => number;
          cancelVideoFrameCallback?: (handle: number) => void;
        })
      | null;
    if (!v || typeof v.requestVideoFrameCallback !== 'function' || isSourceUnavailable) {
      return;
    }
    let cancelled = false;
    let handle = 0;
    const onFrame = () => {
      if (cancelled) return;
      if (v.videoWidth > 0 && v.readyState >= 2) {
        markFrameDecoded(v);
      } else {
        handle = v.requestVideoFrameCallback!(onFrame);
      }
    };
    handle = v.requestVideoFrameCallback(onFrame);
    return () => {
      cancelled = true;
      if (handle && typeof v.cancelVideoFrameCallback === 'function') {
        v.cancelVideoFrameCallback(handle);
      }
    };
  }, [effectiveStreamUrl, isSourceUnavailable, isCompactPip, markFrameDecoded]);

  const handleRetryStream = async () => {
    if (retryCountRef.current >= 4) {
      retryCountRef.current = 0;
    }
    retryCountRef.current += 1;
    const myGen = ++streamGenerationRef.current;
    const resumeAt = Math.max(
      0,
      Math.floor(recoveryTargetPosRef.current ?? lastRenderedFramePosRef.current ?? displayTime)
    );
    const wasPlaying = Boolean(playbackRef.current.isPlaying);

    clearNoProgressWatchdog();
    setVideoError(null);
    setAudioDiagnostic(null);
    setNeedsUnmutePrompt(false);
    hasDecodedFrameRef.current = false;
    setHasDecodedFrame(false);
    setBuffering(true);
    setPlayerState('recovering');
    recoveryTargetPosRef.current = resumeAt;
    logPlaybackDiag('retry_started', {
      movieId: room.movieId,
      roomId: room.id,
      attempt: retryCountRef.current,
      resumeAt,
      wasPlaying,
    });

    try {
      // Genuine backend source validation before attempting playback
      const validation = await api.validateMovieSource(room.movieId).catch((err) => ({
        ok: false as const,
        status: 'disconnected',
        error:
          err instanceof Error
            ? err.message
            : 'Unable to stream this Google Drive file. Please verify that the publisher\'s Google Drive is still connected.',
      }));
      if (myGen !== streamGenerationRef.current) return;
      if (!validation.ok) {
        setBuffering(false);
        setPlayerState('disconnected');
        setRoom((prev) => ({
          ...prev,
          movie: { ...prev.movie, mediaSourceStatus: 'disconnected' },
        }));
        setVideoError(
          validation.error ||
            'Drive Disconnected — Unable to stream this Google Drive file. Please verify that the publisher\'s Google Drive is still connected.'
        );
        return;
      }

      setPlayerState('source_validated');
      const fresh = await api.getRoom(room.code);
      if (myGen !== streamGenerationRef.current) return;
      setRoom(fresh.room);
      setPlayback(fresh.room.playback);
      setParticipants(fresh.room.participants);
      const rawUrl = fresh.room.streamUrl || '';
      const qIdx = rawUrl.indexOf('ticket=');
      const freshTicket =
        qIdx >= 0 ? decodeURIComponent(rawUrl.slice(qIdx + 7).split('&')[0] || '') : undefined;
      let nextAudioCompat = audioCompatModeRef.current;
      let nextVideoCompat = videoCompatModeRef.current;
      if (freshTicket) {
        const info = await api.getMovieMediaInfo(fresh.room.movieId, freshTicket).catch(() => null);
        if (myGen !== streamGenerationRef.current) return;
        if (info?.audioTracks?.length) {
          setProbedAudioTracks(info.audioTracks);
        }
        if (info?.needsVideoTranscode) {
          nextAudioCompat = true;
          nextVideoCompat = true;
        } else if (info?.needsAudioTranscode || info?.needsContainerRemux) {
          nextAudioCompat = true;
        }
      }

      switchStreamSource({
        opType: 'session_recover',
        audioCompat: nextAudioCompat,
        videoCompat: nextVideoCompat,
        targetPosSec: resumeAt,
        wasPlaying,
        reason: 'manual_retry',
      });
      startNoProgressWatchdog('manual_retry', 25_000);
      window.setTimeout(() => {
        const v = videoRef.current;
        if (v) {
          v.volume = volumeRef.current;
          v.muted = userExplicitlyMutedRef.current;
          v.load();
        }
      }, 40);
    } catch (err) {
      if (myGen !== streamGenerationRef.current) return;
      setBuffering(false);
      setPlayerState('failed');
      setVideoError(
        err instanceof Error
          ? err.message
          : 'Unable to refresh stream authorization. Please verify Google Drive connection.'
      );
    }
  };

  const sharedVideoNode = (
    <video
      ref={videoRef}
      data-player-state={playerState}
      data-has-decoded-frame={hasDecodedFrame ? 'true' : 'false'}
      src={
        useMseSegments || isSourceUnavailable || videoError ? undefined : effectiveStreamUrl
      }
      poster={
        !hasDecodedFrame && !isSourceUnavailable && !videoError
          ? resolveProxiedPath(room.movie.backdropUrl)
          : undefined
      }
      playsInline
      preload="auto"
      muted={muted}
      onLoadedMetadata={(e) => {
        const v = e.currentTarget;
        v.volume = volumeRef.current;
        v.muted = userExplicitlyMutedRef.current;
        if (!audioCompatMode && !videoCompatMode && Number.isFinite(v.duration) && v.duration > 0) {
          setVideoDuration(v.duration);
        }
        inspectNativeAudioTracks(v);
        setPlayerState(hasDecodedFrameRef.current ? 'ready' as PlayerLifecycleState : 'waiting_for_frame');
        // Do NOT clear buffering here — wait until a real decoded frame is confirmed
        setVideoError(null);
        logPlaybackDiag('metadata_loaded', {
          movieId: room.movieId,
          roomId: room.id,
          duration: Number.isFinite(v.duration) ? Math.round(v.duration) : null,
          readyState: v.readyState,
        });
        syncVideoElement(playbackRef.current, true);
      }}
      onCanPlay={(e) => {
        const v = e.currentTarget;
        if (hasDecodedFrameRef.current) {
          setBuffering(false);
        }
        const pendingOp = opCoordinatorRef.current?.getActive();
        if (pendingOp && pendingOp.type === 'seek') {
          const completed = opCoordinatorRef.current?.complete(
            pendingOp.opId,
            streamGenerationRef.current
          );
          if (!completed) {
            logPlaybackDiag('stale_event_rejected', {
              event: 'canplay_seek',
              opId: pendingOp.opId,
              opGen: pendingOp.generation,
              currentGen: streamGenerationRef.current,
            });
            return;
          }
          clearNoProgressWatchdog();
          logPlaybackDiag('seek_completed', {
            movieId: room.movieId,
            roomId: room.id,
            opId: completed.opId,
            targetSec: completed.targetPositionSec,
            wasPlaying: completed.wasPlaying,
          });
          if (!audioCompatModeRef.current && !videoCompatModeRef.current && Math.abs(v.currentTime - completed.targetPositionSec) > 0.5) {
            v.currentTime = completed.targetPositionSec;
          }
          const anchor = hostSeekAnchorRef.current;
          hostSeekAnchorRef.current = null;
          const shouldPlay = Boolean(completed.wasPlaying || anchor?.wasPlaying);
          if (shouldPlay && (playbackRef.current.isPlaying || anchor?.wasPlaying)) {
            playbackRef.current = {
              ...playbackRef.current,
              isPlaying: true,
              positionSec: completed.targetPositionSec,
              lastSyncAtMs: Date.now(),
            };
            if (isHost && anchor?.wasPlaying) {
              sendPlaybackCommand('play', { positionSec: completed.targetPositionSec });
            }
            if (v.paused) {
              v.volume = volumeRef.current;
              v.muted = userExplicitlyMutedRef.current;
              void v
                .play()
                .then(() => {
                  setNeedsUnmutePrompt(false);
                })
                .catch(() => {
                  if (!videoError && !isSourceUnavailable) setNeedsUnmutePrompt(true);
                });
            }
          } else if (!shouldPlay && !v.paused) {
            v.pause();
          }
          return;
        }
        if (
          pendingOp &&
          (pendingOp.type === 'audio_switch' ||
            pendingOp.type === 'compat_switch' ||
            pendingOp.type === 'session_recover')
        ) {
          if (pendingOp.targetAudioTrackIdx === selectedAudioTrackIdxRef.current) {
            const completed = opCoordinatorRef.current?.complete(
              pendingOp.opId,
              streamGenerationRef.current
            );
            if (!completed) {
              logPlaybackDiag('stale_event_rejected', {
                event: `canplay_${pendingOp.type}`,
                opId: pendingOp.opId,
                opGen: pendingOp.generation,
                currentGen: streamGenerationRef.current,
              });
              return;
            }
              if (!audioCompatModeRef.current && !videoCompatModeRef.current && Math.abs(v.currentTime - completed.targetPositionSec) > 0.5) {
                v.currentTime = completed.targetPositionSec;
              }
              if (completed.wasPlaying && v.paused) {
                v.volume = volumeRef.current;
                v.muted = userExplicitlyMutedRef.current;
                void v
                  .play()
                  .then(() => {
                    setNeedsUnmutePrompt(false);
                  })
                  .catch(() => {
                    if (!videoError && !isSourceUnavailable) setNeedsUnmutePrompt(true);
                  });
              } else if (!completed.wasPlaying && !v.paused) {
                v.pause();
              }
              if (completed.type === 'audio_switch' && completed.label) {
                onNotify(`Audio track switched to ${completed.label}.`);
              }
          }
          return;
        }
        // Automatically start/resume playback once initial buffering/sync finishes
        if (playbackRef.current.isPlaying && v.paused && !videoError && !isSourceUnavailable) {
          v.volume = volumeRef.current;
          v.muted = userExplicitlyMutedRef.current;
          void v
            .play()
            .then(() => {
              setNeedsUnmutePrompt(false);
            })
            .catch(() => {
              if (!videoError && !isSourceUnavailable) setNeedsUnmutePrompt(true);
            });
        }
      }}
      onSeeked={(e) => {
        const v = e.currentTarget;
        const pendingOp = opCoordinatorRef.current?.getActive();
        if (pendingOp && pendingOp.type === 'seek' && v.readyState >= 3) {
          const completed = opCoordinatorRef.current?.complete(
            pendingOp.opId,
            streamGenerationRef.current
          );
          if (!completed) {
            logPlaybackDiag('stale_event_rejected', {
              event: 'seeked',
              opId: pendingOp.opId,
              opGen: pendingOp.generation,
              currentGen: streamGenerationRef.current,
            });
            return;
          }
          clearNoProgressWatchdog();
          setBuffering(false);
          const anchor = hostSeekAnchorRef.current;
          hostSeekAnchorRef.current = null;
          const shouldPlay = Boolean(completed.wasPlaying || anchor?.wasPlaying);
          if (shouldPlay && (playbackRef.current.isPlaying || anchor?.wasPlaying)) {
            playbackRef.current = {
              ...playbackRef.current,
              isPlaying: true,
              positionSec: completed.targetPositionSec,
              lastSyncAtMs: Date.now(),
            };
            if (isHost && anchor?.wasPlaying) {
              sendPlaybackCommand('play', { positionSec: completed.targetPositionSec });
            }
            if (v.paused) {
              v.volume = volumeRef.current;
              v.muted = userExplicitlyMutedRef.current;
              void v
                .play()
                .then(() => {
                  setNeedsUnmutePrompt(false);
                })
                .catch(() => {
                  if (!videoError && !isSourceUnavailable) setNeedsUnmutePrompt(true);
                });
            }
          }
        }
      }}
      onLoadedData={(e) => {
        const v = e.currentTarget as HTMLVideoElement & {
          requestVideoFrameCallback?: (cb: () => void) => number;
        };
        if (
          v.videoWidth > 0 &&
          v.readyState >= 2 &&
          typeof v.requestVideoFrameCallback !== 'function'
        ) {
          markFrameDecoded(v);
        }
      }}
      onPlaying={(e) => {
        const v = e.currentTarget;
        if (v.videoWidth > 0 && v.readyState >= 2) {
          markFrameDecoded(v);
          setPlayerState('playing');
          logPlaybackDiag('playback_started', {
            movieId: room.movieId,
            roomId: room.id,
            positionSec: Number(
              (
                (audioCompatModeRef.current || videoCompatModeRef.current
                  ? compatStartSecRef.current
                  : 0) + v.currentTime
              ).toFixed(2)
            ),
          });
        }
      }}
      onPause={() => {
        // Never clear a seek watchdog merely because the video paused during seek buffering
        if (opCoordinatorRef.current?.getActive()?.type !== 'seek') {
          clearNoProgressWatchdog();
        }
        if (!videoError && !isSourceUnavailable) setPlayerState('paused');
      }}
      onEnded={() => {
        clearNoProgressWatchdog();
        setPlayerState('ended');
      }}
      onTimeUpdate={(e) => {
        const v = e.currentTarget;
        const isCompat =
          !msePlayerRef.current && (audioCompatModeRef.current || videoCompatModeRef.current);
        const absPos = (isCompat ? compatStartSecRef.current : 0) + v.currentTime;
        if (v.videoWidth > 0 && v.readyState >= 2 && v.currentTime > 0 && !v.paused) {
          markFrameDecoded(v);
        }
        if (msePlayerRef.current) {
          void msePlayerRef.current.onTimeProgress(v.currentTime);
        }
        setDisplayTime(
          computeDisplayedMovieTime({
            videoReadyState: v.readyState,
            videoCurrentTime: v.currentTime,
            hasDecodedFrame: hasDecodedFrameRef.current,
            compatMode: isCompat,
            compatStartSec: compatStartSecRef.current,
            lastRenderedFramePosSec: lastRenderedFramePosRef.current,
            recoveryTargetPosSec: recoveryTargetPosRef.current,
          })
        );
      }}
      onWaiting={() => {
        setBuffering(true);
        bufferControllerRef.current?.recordStall();
        if (playbackRef.current.isPlaying) {
          startNoProgressWatchdog('waiting', 22_000);
        }
      }}
      onStalled={() => {
        setBuffering(true);
        bufferControllerRef.current?.recordStall();
        if (playbackRef.current.isPlaying) {
          startNoProgressWatchdog('stalled', 22_000);
        }
      }}
      onProgress={(e) => {
        const v = e.currentTarget;
        if (
          !audioCompatModeRef.current &&
          effectiveStreamUrl &&
          Number.isFinite(v.duration) &&
          v.duration > 0
        ) {
          let bufferedEnd = v.currentTime;
          for (let i = 0; i < v.buffered.length; i++) {
            if (v.currentTime >= v.buffered.start(i) - 0.25 && v.currentTime <= v.buffered.end(i)) {
              bufferedEnd = v.buffered.end(i);
              break;
            }
          }
          const estTotalBytes = Math.max(10_000_000, v.duration * 450_000);
          const estOffset = Math.floor((bufferedEnd / v.duration) * estTotalBytes);
          void bufferControllerRef.current?.maybePreloadNextRange({
            streamUrl: effectiveStreamUrl,
            buffered: v.buffered,
            currentTime: v.currentTime,
            durationSec: v.duration,
            playbackRate: v.playbackRate || 1,
            isRangeSeekable: true,
            estimatedByteOffset: estOffset,
          });
        }
      }}
      onError={(e) => {
        const v = e.currentTarget;
        const myGen = streamGenerationRef.current;
        const videoErrCode = v.error?.code ?? 0;
        clearNoProgressWatchdog();
        setBuffering(false);
        setNeedsUnmutePrompt(false);
        hasDecodedFrameRef.current = false;
        setHasDecodedFrame(false);
        setPlayerState('failed');
        setVideoError('Temporary stream interruption. Checking playback authorization...');

        logPlaybackDiag('video_element_error', {
          movieId: room.movieId,
          roomId: room.id,
          videoErrorCode: videoErrCode,
          networkState: v.networkState,
          readyState: v.readyState,
          audioCompat: audioCompatModeRef.current,
          videoCompat: videoCompatModeRef.current,
          generation: myGen,
        });

        if (!effectiveStreamUrl) return;
        const isCompatStream = audioCompatModeRef.current || videoCompatModeRef.current;
        const healthUrl = effectiveStreamUrl
          .replace(/\/stream(\?|$)/, '/stream-health$1')
          .replace(/&(?:audioCompat|videoCompat|audioTrack|start)=[^&]*/g, '');
        const probeReq = isCompatStream
          ? fetch(healthUrl)
          : fetch(effectiveStreamUrl, { headers: { Range: 'bytes=0-0' } });
        void probeReq
          .then(async (resp) => {
            if (myGen !== streamGenerationRef.current) {
              await resp.body?.cancel().catch(() => {});
              return;
            }
            let backendCode: string | null = null;
            let backendError: string | null = null;
            const ct = resp.headers.get('content-type') || '';
            if ((!resp.ok && resp.status !== 206) || ct.includes('application/json')) {
              const payload = (await resp.json().catch(() => null)) as
                | { ok?: boolean; error?: string; code?: string }
                | null;
              if (payload && payload.ok === false) {
                backendCode = payload.code ?? null;
                backendError = payload.error ?? null;
              } else if (!resp.ok && resp.status !== 206) {
                backendCode = payload?.code ?? null;
                backendError = payload?.error ?? null;
              }
            } else {
              await resp.body?.cancel().catch(() => {});
            }

            const classified = classifyMediaError({
              videoErrorCode: videoErrCode,
              httpStatus: resp.status,
              backendCode,
              backendError,
              audioCompatMode: audioCompatModeRef.current,
              videoCompatMode: videoCompatModeRef.current,
              compatTried: compatTriedRef.current,
              videoCompatTried: videoCompatTriedRef.current,
            });

            if (classified.canAutoRetryTicket && !ticketRecoveryTriedRef.current) {
              ticketRecoveryTriedRef.current = true;
              const renewed = await ensureFreshStreamTicket(true);
              if (myGen !== streamGenerationRef.current) return;
              if (renewed) {
                switchStreamSource({
                  opType: 'session_recover',
                  wasPlaying: playbackRef.current.isPlaying,
                  reason: 'auto_ticket_renew',
                });
                window.setTimeout(() => videoRef.current?.load(), 30);
                return;
              }
            }
            if (classified.canAutoSwitchAudioCompat) {
              switchStreamSource({
                opType: 'compat_switch',
                audioCompat: true,
                reason: 'error_fallback_audio_compat',
              });
              return;
            }
            if (classified.canAutoSwitchVideoCompat) {
              switchStreamSource({
                opType: 'compat_switch',
                audioCompat: true,
                videoCompat: true,
                reason: 'error_fallback_video_compat',
              });
              return;
            }
            if (classified.category === 'drive_disconnected') {
              setPlayerState('disconnected');
            } else {
              setPlayerState('failed');
            }
            setVideoError(classified.message);
          })
          .catch(() => {
            if (myGen !== streamGenerationRef.current) return;
            const classified = classifyMediaError({
              videoErrorCode: videoErrCode,
              networkFailed: true,
              audioCompatMode: audioCompatModeRef.current,
              videoCompatMode: videoCompatModeRef.current,
              compatTried: compatTriedRef.current,
              videoCompatTried: videoCompatTriedRef.current,
            });
            setPlayerState('failed');
            setVideoError(classified.message);
          });
      }}
      className="h-full w-full object-contain"
    >
      {customSubtitles.map((sub) => (
        <track
          key={sub.id}
          kind="subtitles"
          label={sub.label}
          src={sub.src}
          default={sub.active}
        />
      ))}
    </video>
  );

  const eligibleHostCandidates = participants.filter(
    (p) => p.status === 'joined' && p.userId !== currentUser.id
  );

  const hostLeaveModal = showHostLeaveModal ? (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="host-leave-transfer-title"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[#1C1917]/75 p-4 backdrop-blur-xs"
    >
      <div className="paper-panel w-full max-w-md rounded-2xl p-6 text-[#1C1917]">
        <h2
          id="host-leave-transfer-title"
          className="font-display text-xl font-bold text-[#1C1917]"
        >
          Leave Watch Party?
        </h2>
        <p className="mt-2 text-xs leading-relaxed text-[#57534E]">
          Other viewers are still watching. Choose how you want to exit so playback continues
          uninterrupted.
        </p>

        <div className="mt-4">
          <p className="mb-2 text-[11px] font-bold uppercase tracking-wider text-[#57534E]">
            Choose New Host
          </p>
          <div className="max-h-52 space-y-2 overflow-y-auto pr-1">
            {eligibleHostCandidates.map((p) => (
              <label
                key={p.userId}
                className={`flex cursor-pointer items-center justify-between gap-2 rounded-xl border-2 px-3 py-2 text-xs font-bold ${
                  selectedNextHostId === p.userId
                    ? 'border-[#1C1917] bg-[#F4B83A]/40 text-[#1C1917]'
                    : 'border-[#1C1917]/20 bg-[#FAF6EE] text-[#1C1917]'
                }`}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  {p.avatarUrl ? (
                    <img
                      src={resolveProxiedPath(p.avatarUrl)}
                      alt={p.displayName}
                      className="h-7 w-7 shrink-0 rounded-lg border border-[#1C1917] object-cover"
                    />
                  ) : (
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[#1C1917] bg-[#F3ECDE] font-mono text-[10px] font-bold">
                      {p.displayName.slice(0, 2).toUpperCase()}
                    </span>
                  )}
                  <div className="min-w-0">
                    <p className="truncate font-bold">{p.displayName}</p>
                    <p className="text-[10px] font-semibold text-[#57534E]">
                      {p.online ? 'Connected' : 'Reconnecting'}
                    </p>
                  </div>
                </div>
                <input
                  type="radio"
                  name="next-host"
                  checked={selectedNextHostId === p.userId}
                  onChange={() => setSelectedNextHostId(p.userId)}
                  className="accent-[#E04332]"
                />
              </label>
            ))}
          </div>
        </div>

        {leaveError && (
          <p className="mt-3 rounded-lg border border-[#E04332]/40 bg-[#E04332]/10 px-3 py-2 text-xs font-semibold text-[#B91C1C]">
            {leaveError}
          </p>
        )}

        <div className="mt-5 flex flex-col gap-2">
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={leavingRoom}
              onClick={() => setShowHostLeaveModal(false)}
              className="paper-btn-secondary flex-1 rounded-xl px-3 py-2 text-xs font-semibold disabled:opacity-60"
            >
              Continue Watching
            </button>
            <button
              type="button"
              disabled={leavingRoom || !selectedNextHostId}
              onClick={() => void confirmLeaveNow({ transferToUserId: selectedNextHostId })}
              className="paper-btn-primary flex-1 rounded-xl px-3 py-2 text-xs font-bold disabled:opacity-60"
            >
              {leavingRoom ? 'Transferring...' : 'Transfer & Leave'}
            </button>
          </div>
          <button
            type="button"
            disabled={leavingRoom}
            onClick={() => void confirmLeaveNow({ mode: 'random' })}
            className="paper-btn-mustard w-full rounded-xl px-4 py-2 text-xs font-bold disabled:opacity-60"
          >
            {leavingRoom ? 'Transferring...' : 'Leave Instantly (Assign Random Host)'}
          </button>
        </div>
      </div>
    </div>
  ) : showSoloLeaveModal ? (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="solo-host-leave-title"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[#1C1917]/75 p-4 backdrop-blur-xs"
    >
      <div className="paper-panel w-full max-w-md rounded-2xl p-6 text-[#1C1917]">
        <h2 id="solo-host-leave-title" className="font-display text-xl font-bold text-[#1C1917]">
          Leave Session?
        </h2>
        <p className="mt-2 text-xs leading-relaxed text-[#57534E]">
          You are the only viewer in this room. Leaving will close the room, save your 7-day watch
          checkpoint, and expire temporary room stream tokens while keeping your Frame Club account
          and Google Drive connected.
        </p>

        {leaveError && (
          <p className="mt-3 rounded-lg border border-[#E04332]/40 bg-[#E04332]/10 px-3 py-2 text-xs font-semibold text-[#B91C1C]">
            {leaveError}
          </p>
        )}

        <div className="mt-5 flex flex-wrap justify-end gap-2.5">
          <button
            type="button"
            disabled={leavingRoom}
            onClick={() => setShowSoloLeaveModal(false)}
            className="paper-btn-secondary rounded-xl px-4 py-2 text-xs font-semibold"
          >
            Continue Watching
          </button>
          <button
            type="button"
            disabled={leavingRoom}
            onClick={() => void confirmLeaveNow()}
            className="paper-btn-primary rounded-xl px-4 py-2 text-xs font-bold disabled:opacity-60"
          >
            {leavingRoom ? 'Leaving...' : 'Leave Session'}
          </button>
        </div>
      </div>
    </div>
  ) : null;

  // Compact Interactive Picture-in-Picture layout (Discord Desktop `use_interactive_pip: true` or PiP preview)
  if (isCompactPip) {
    return (
      <div className="px-4 py-6">
        <section
          aria-label="Interactive Picture-in-Picture player"
          className="paper-panel mx-auto flex max-w-md flex-col overflow-hidden rounded-2xl"
        >
          <div className="relative aspect-video w-full bg-[#1C1917]">
            {sharedVideoNode}
            <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-[#1C1917]/95 via-[#1C1917]/45 to-transparent p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate font-display text-xs font-bold text-[#FFFDF8]">
                    {room.movie.title}
                  </p>
                  <p className="font-mono text-[11px] tabular-nums text-[#F3ECDE]">
                    {playback.isPlaying ? 'Playing' : 'Paused'} · {formatTimecode(displayTime)} /{' '}
                    {formatTimecode(effectiveDuration)}
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  {isHost && (
                    <button
                      type="button"
                      onClick={handleTogglePlayPause}
                      aria-label={playback.isPlaying ? 'Pause movie' : 'Play movie'}
                      className="paper-btn-primary inline-flex h-9 w-9 items-center justify-center rounded-lg"
                    >
                      {playback.isPlaying ? (
                        <Pause className="h-4 w-4" />
                      ) : (
                        <Play className="h-4 w-4 fill-current" />
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setPipPreviewMode(false)}
                    aria-label="Return to full Watch Party"
                    className="paper-btn-secondary inline-flex h-9 items-center gap-1 rounded-lg px-2.5 text-xs font-bold"
                  >
                    <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Expand</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-[1280px] px-3 py-4 sm:px-5 lg:px-6">
      {/* Room Header Bar */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3 border-b-2 border-[#1C1917] pb-3">
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            onClick={() => void handleLeaveRoomClick()}
            disabled={leavingRoom}
            aria-label="Leave watch party room"
            className="paper-btn-secondary inline-flex h-10 items-center gap-1.5 rounded-xl px-3 text-xs font-bold whitespace-nowrap disabled:opacity-60"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            <span>{leavingRoom ? 'Leaving...' : 'Leave Room'}</span>
          </button>

          <div className="min-w-0">
            <h1 className="truncate font-display text-xl font-extrabold tracking-tight text-[#1C1917] sm:text-2xl">
              {room.name}
            </h1>
            <p className="truncate text-xs text-[#57534E]">
              {room.movie.title} · Code{' '}
              <span className="font-mono font-bold text-[#1C1917]">{room.code}</span> ·{' '}
              {room.visibility === 'private' ? 'Private' : 'Public'} · Host:{' '}
              {participants.find((p) => p.role === 'host')?.displayName ?? room.hostName}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {discord.interactivePipSupported ? (
            <button
              type="button"
              onClick={() => setPipPreviewMode(true)}
              aria-label="Switch to Interactive Picture-in-Picture view"
              className="paper-btn-secondary inline-flex h-10 items-center gap-1.5 rounded-xl px-3 text-xs font-bold whitespace-nowrap"
            >
              <PictureInPicture2 className="h-4 w-4" aria-hidden="true" />
              <span>Interactive PiP</span>
            </button>
          ) : (
            <span className="text-xs text-[#57534E]">
              Mobile fallback active (Interactive PiP unavailable on mobile)
            </span>
          )}

          {(isHost || room.allowMemberInvites) && (
            <button
              type="button"
              onClick={handleInviteClick}
              className="paper-btn-primary inline-flex h-10 items-center gap-1.5 rounded-xl px-4 text-xs font-bold whitespace-nowrap"
            >
              <UserPlus className="h-4 w-4" aria-hidden="true" />
              <span>Invite Friends</span>
            </button>
          )}
        </div>
      </div>

      {/* Invite Share Drawer */}
      {showInvitePanel && (
        <div className="paper-card mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[#F4B83A]/25 px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-bold text-[#1C1917]">
              Shareable Room Invitation · Code {room.code}
            </p>
            <p className="mt-0.5 truncate font-mono text-xs text-[#57534E]">{shareUrl}</p>
          </div>
          <button
            type="button"
            onClick={handleCopyInvite}
            className="paper-btn-primary inline-flex h-9 items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold whitespace-nowrap"
          >
            {copiedInvite ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            <span>{copiedInvite ? 'Copied' : 'Copy Link'}</span>
          </button>
        </div>
      )}

      {/* Main Theater Split: Video Player (left) + Paper Notebook Sidebar (right) */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Video Theater Column */}
        <div className="flex flex-col gap-4 lg:col-span-8">
          <div
            ref={playerContainerRef}
            className={
              immersiveMode
                ? 'fixed inset-0 z-50 flex h-dvh w-screen select-none items-center justify-center overflow-hidden bg-black text-[#FFFDF8]'
                : 'paper-panel relative overflow-hidden rounded-2xl bg-[#1C1917]'
            }
          >
            <div
              className={
                immersiveMode
                  ? 'relative flex h-full w-full items-center justify-center bg-black'
                  : 'relative aspect-video w-full bg-[#1C1917]'
              }
              onDoubleClick={() => void handleFullscreen()}
            >
              {sharedVideoNode}

              {/* Immersive Theater Overlay (preserves the exact same <video> instance underneath) */}
              {immersiveMode && (
                <ImmersiveWatchPlayer
                  room={room}
                  currentUser={currentUser}
                  isHost={isHost}
                  isDiscordActivity={discord.inDiscord}
                  isFullscreenActive={immersiveMode}
                  playback={playback}
                  displayTime={displayTime}
                  videoDuration={effectiveDuration}
                  volume={volume}
                  muted={muted}
                  needsUnmutePrompt={needsUnmutePrompt}
                  audioDiagnostic={audioDiagnostic}
                  buffering={buffering}
                  videoError={videoError}
                  previewUrlBase={previewUrlBase}
                  participants={participants}
                  messages={messages}
                  reactions={reactions}
                  nativeAudioTracks={nativeAudioTracks}
                  selectedLanguage={selectedLanguage}
                  customSubtitles={customSubtitles}
                  serverEmojis={serverEmojis}
                  loadingServerEmojis={loadingServerEmojis}
                  emojiPrefs={emojiPrefs}
                  chatSending={chatSending}
                  chatError={chatError}
                  onBack={() => void handleFullscreen()}
                  onToggleFullscreen={() => void handleFullscreen()}
                  onResync={() => {
                    initialSyncedRef.current = false;
                    syncVideoElement(playbackRef.current, true);
                    onNotify('Resynchronized player to room timeline.');
                  }}
                  onRetryStream={() => {
                    void handleRetryStream();
                  }}
                  onPlayPause={handleTogglePlayPause}
                  onSeekRelative={handleSkip}
                  onSeekTo={handleSeek}
                  onSpeedChange={handleSpeedChange}
                  onVolumeChange={handleVolumeChange}
                  onToggleMute={handleToggleMute}
                  onSelectNativeAudioTrack={(idx, label) => handleSelectAudioTrack(label, idx)}
                  onSelectMovieAudioTrack={(label) => handleSelectAudioTrack(label)}
                  onToggleSubtitle={toggleSubtitleTrack}
                  onSubtitleUpload={(f) => void handleLoadSubtitleFile(f)}
                  onSendChat={sendChatText}
                  onDeleteMessage={handleDeleteMessage}
                  onSendReaction={handleReaction}
                  onToggleFavoriteEmoji={handleToggleFavoriteEmoji}
                  onRemoveReactionShortcut={handleRemoveReactionShortcut}
                />
              )}

              {/* Normal Mode Overlays */}
              {!immersiveMode && (
                <>
                  {/* Floating Emoji Reactions */}
                  <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
                    {reactions.map((r) => (
                      <div
                        key={r.id}
                        className="animate-reaction-float absolute bottom-16 flex flex-col items-center"
                        style={{ left: `${r.leftPct}%` }}
                      >
                        <EmojiGlyph emoji={r.emoji} sizeClass="h-8 w-8 drop-shadow" textClass="text-2xl drop-shadow" />
                        <span className="mt-0.5 rounded bg-[#1C1917]/80 px-1.5 py-0.5 text-[10px] font-semibold text-[#FFFDF8]">
                          {r.authorName}
                        </span>
                      </div>
                    ))}
                  </div>

                  {/* Buffering Overlay */}
                  {buffering && !videoError && (
                    <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#1C1917]/45">
                      <div className="flex items-center gap-2 rounded-xl border-2 border-[#1C1917] bg-[#FFFDF8] px-4 py-2 text-xs font-bold text-[#1C1917] shadow-[3px_3px_0px_#1C1917]">
                        <Loader2 className="h-4 w-4 animate-spin text-[#E04332]" aria-hidden="true" />
                        <span>Synchronizing stream...</span>
                      </div>
                    </div>
                  )}

                  {/* User-initiated playback prompt when browser blocks ungestured autoplay with audio */}
                  {needsUnmutePrompt && !videoError && !isSourceUnavailable && hasDecodedFrame && (
                    <div className="absolute right-4 top-4 z-20">
                      <button
                        type="button"
                        onClick={() => {
                          const v = videoRef.current;
                          if (v) {
                            v.volume = volumeRef.current;
                            v.muted = userExplicitlyMutedRef.current;
                            void v.play().catch(() => {});
                          }
                          setNeedsUnmutePrompt(false);
                        }}
                        className="paper-btn-mustard inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-bold"
                      >
                        <Volume2 className="h-4 w-4" aria-hidden="true" />
                        <span>Click to Play with Audio</span>
                      </button>
                    </div>
                  )}

                  {/* Runtime Audio Diagnostic Banner (missing track / unsupported codec) */}
                  {audioDiagnostic && !videoError && (
                    <div
                      role="status"
                      className="pointer-events-none absolute left-4 top-4 z-20 max-w-sm rounded-xl border-2 border-[#1C1917] bg-[#F4B83A]/95 px-3 py-1.5 text-[11px] font-bold text-[#1C1917] shadow-[2px_2px_0px_#1C1917]"
                    >
                      {audioDiagnostic}
                    </div>
                  )}

                  {/* Video Error Overlay */}
                  {videoError && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[#1C1917]/88 p-6 text-center">
                      <ShieldAlert className="h-8 w-8 text-[#F4B83A]" aria-hidden="true" />
                      <p className="max-w-md text-sm text-[#FFFDF8]">{videoError}</p>
                      <button
                        type="button"
                        onClick={() => {
                          void handleRetryStream();
                        }}
                        className="paper-btn-primary rounded-xl px-4 py-2 text-xs font-bold"
                      >
                        Retry Stream
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Paper-Inked Player Controls Bar (Normal Watch Party View) */}
            {!immersiveMode && (
            <div className="border-t-2 border-[#1C1917] bg-[#FFFDF8] px-4 py-3 text-[#1C1917]">
              {/* Timeline Scrubber */}
              <div className="mb-3 flex items-center gap-3">
                <span className="w-12 font-mono text-xs font-semibold tabular-nums text-[#1C1917]">
                  {formatTimecode(scrubSec !== null ? scrubSec : displayTime)}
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
                    max={effectiveDuration}
                    step={0.5}
                    value={Math.min(effectiveDuration, scrubSec !== null ? scrubSec : displayTime)}
                    disabled={!isHost}
                    onPointerDown={() => {
                      if (!isHost) return;
                      const v = videoRef.current;
                      isScrubbingRef.current = true;
                      scrubOriginalPlayingRef.current = Boolean(
                        playbackRef.current.isPlaying || (v && !v.paused)
                      );
                      scrubTargetSecRef.current = displayTime;
                      setScrubSec(displayTime);
                      logPlaybackDiag('scrub_started', {
                        movieId: room.movieId,
                        roomId: room.id,
                        fromSec: Number(displayTime.toFixed(2)),
                        wasPlaying: scrubOriginalPlayingRef.current,
                      });
                    }}
                    onTouchStart={() => {
                      if (!isHost) return;
                      const v = videoRef.current;
                      isScrubbingRef.current = true;
                      scrubOriginalPlayingRef.current = Boolean(
                        playbackRef.current.isPlaying || (v && !v.paused)
                      );
                      scrubTargetSecRef.current = displayTime;
                      setScrubSec(displayTime);
                    }}
                    onChange={(e) => {
                      const nextVal = Number(e.target.value);
                      if (isScrubbingRef.current) {
                        scrubTargetSecRef.current = nextVal;
                        setScrubSec(nextVal);
                        seekPreview.updateHoverAtTime(
                          nextVal,
                          effectiveDuration > 0 ? nextVal / effectiveDuration : 0
                        );
                      } else {
                        handleSeek(nextVal);
                      }
                    }}
                    onPointerUp={(e) => {
                      if (!isScrubbingRef.current) return;
                      isScrubbingRef.current = false;
                      const finalSec = scrubTargetSecRef.current ?? Number(e.currentTarget.value);
                      scrubTargetSecRef.current = null;
                      setScrubSec(null);
                      logPlaybackDiag('scrub_committed', {
                        movieId: room.movieId,
                        roomId: room.id,
                        targetSec: finalSec,
                        wasPlaying: scrubOriginalPlayingRef.current,
                      });
                      handleSeek(finalSec, scrubOriginalPlayingRef.current);
                    }}
                    onTouchEnd={(e) => {
                      if (!isScrubbingRef.current) return;
                      isScrubbingRef.current = false;
                      const finalSec = scrubTargetSecRef.current ?? Number(e.currentTarget.value);
                      scrubTargetSecRef.current = null;
                      setScrubSec(null);
                      handleSeek(finalSec, scrubOriginalPlayingRef.current);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape' && isScrubbingRef.current) {
                        isScrubbingRef.current = false;
                        scrubTargetSecRef.current = null;
                        setScrubSec(null);
                        seekPreview.handleMouseLeave();
                        logPlaybackDiag('seek_cancelled', { movieId: room.movieId, roomId: room.id });
                      }
                    }}
                    aria-label="Movie playback timeline"
                    className="cinema-range flex-1 cursor-pointer disabled:cursor-not-allowed disabled:opacity-60"
                  />
                </div>
                <span className="w-12 text-right font-mono text-xs tabular-nums text-[#57534E]">
                  {formatTimecode(effectiveDuration)}
                </span>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                {/* Left Transport Controls */}
                <div className="flex items-center gap-2">
                  {isHost ? (
                    <>
                      <button
                        type="button"
                        onClick={handleTogglePlayPause}
                        aria-label={
                          playback.isPlaying ? 'Pause movie for everyone' : 'Play movie for everyone'
                        }
                        className="paper-btn-primary inline-flex h-10 w-10 items-center justify-center rounded-xl"
                      >
                        {playback.isPlaying ? (
                          <Pause className="h-4 w-4" />
                        ) : (
                          <Play className="h-4 w-4 fill-current" />
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => handleSkip(-10)}
                        aria-label="Skip back 10 seconds"
                        className="paper-btn-secondary inline-flex h-9 items-center gap-1 rounded-xl px-2.5 text-xs font-bold"
                      >
                        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>10s</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleSkip(10)}
                        aria-label="Skip forward 10 seconds"
                        className="paper-btn-secondary inline-flex h-9 items-center gap-1 rounded-xl px-2.5 text-xs font-bold"
                      >
                        <span>10s</span>
                        <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => syncVideoElement(playbackRef.current, true)}
                      aria-label="Resynchronize video with host"
                      className="paper-btn-mustard inline-flex h-9 items-center gap-1.5 rounded-xl px-3 text-xs font-bold"
                    >
                      <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Resync to Host</span>
                    </button>
                  )}

                  {/* Volume */}
                  <div className="ml-1 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleToggleMute}
                      aria-label={muted || volume === 0 ? 'Unmute audio' : 'Mute audio'}
                      className="inline-flex h-9 w-9 items-center justify-center rounded-lg border-2 border-transparent text-[#1C1917] hover:border-[#1C1917] hover:bg-[#F3ECDE]"
                    >
                      {getVolumeIconTier(volume, muted) === 'muted' ? (
                        <VolumeX className="h-4 w-4" />
                      ) : getVolumeIconTier(volume, muted) === 'low' ? (
                        <Volume className="h-4 w-4" />
                      ) : getVolumeIconTier(volume, muted) === 'medium' ? (
                        <Volume1 className="h-4 w-4" />
                      ) : (
                        <Volume2 className="h-4 w-4" />
                      )}
                    </button>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={muted ? 0 : volume}
                      onChange={(e) => handleVolumeChange(Number(e.target.value))}
                      aria-label="Personal movie volume"
                      className="cinema-range w-16 sm:w-24"
                    />
                    <span className="w-8 font-mono text-[11px] font-semibold tabular-nums text-[#57534E]">
                      {Math.round((muted ? 0 : volume) * 100)}%
                    </span>
                  </div>
                </div>

                {/* Right Sync & Speed Controls */}
                <div className="flex items-center gap-3">
                  <span className="font-mono text-xs font-medium text-[#57534E]">
                    {reconnecting
                      ? 'Reconnecting...'
                      : wsConnected
                        ? `${playback.isPlaying ? 'Playing' : 'Paused'} · ${driftLabel}`
                        : 'Connecting...'}
                  </span>

                  {isHost ? (
                    <label className="flex items-center gap-1.5 text-xs text-[#57534E]">
                      <span className="sr-only">Playback speed</span>
                      <select
                        value={playback.playbackRate}
                        onChange={(e) => handleSpeedChange(Number(e.target.value))}
                        aria-label="Playback speed"
                        className="paper-input rounded-lg px-2 py-1.5 font-mono text-xs font-semibold"
                      >
                        {ALLOWED_PLAYBACK_RATES.map((rate) => (
                          <option key={rate} value={rate}>
                            {rate}x
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : (
                    <span className="font-mono text-xs font-semibold text-[#57534E]">
                      {playback.playbackRate}x
                    </span>
                  )}

                  {/* Audio Language & Subtitles Selector */}
                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => setShowLanguageMenu((prev) => !prev)}
                      aria-label="Change audio language or subtitles"
                      aria-expanded={showLanguageMenu}
                      className="inline-flex h-9 items-center gap-1.5 rounded-lg border-2 border-[#1C1917]/25 bg-[#FAF6EE] px-2.5 text-xs font-bold text-[#1C1917] transition-colors hover:border-[#1C1917] hover:bg-[#F3ECDE]"
                    >
                      <Languages className="h-3.5 w-3.5 text-[#E04332]" aria-hidden="true" />
                      <span className="max-w-[84px] truncate">{selectedLanguage}</span>
                    </button>

                    {showLanguageMenu && (
                      <div className="paper-panel absolute bottom-11 right-0 z-30 w-64 rounded-xl p-3 text-left text-xs shadow-[4px_4px_0px_#1C1917]">
                        <p className="font-bold uppercase tracking-wider text-[#57534E]">
                          Audio Language
                        </p>
                        <div className="mt-1.5 space-y-1">
                          {nativeAudioTracks.length > 0
                            ? nativeAudioTracks.map((tr) => {
                                const trackLabel = tr.language
                                  ? `${tr.label} (${tr.language})`
                                  : tr.label;
                                const active = tr.enabled || selectedLanguage === tr.label;
                                return (
                                  <button
                                    key={tr.index}
                                    type="button"
                                    onClick={() => handleSelectAudioTrack(tr.label, tr.index)}
                                    className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 font-semibold ${
                                      active
                                        ? 'bg-[#F4B83A] text-[#1C1917]'
                                        : 'hover:bg-[#F3ECDE] text-[#1C1917]'
                                    }`}
                                  >
                                    <span className="truncate">{trackLabel}</span>
                                    {active && <Check className="h-3.5 w-3.5 shrink-0" />}
                                  </button>
                                );
                              })
                            : (room.movie.audioTracks?.length
                                ? room.movie.audioTracks
                                : ['Original Stereo']
                              ).map((langLabel) => {
                                const active = selectedLanguage === langLabel;
                                return (
                                  <button
                                    key={langLabel}
                                    type="button"
                                    onClick={() => handleSelectAudioTrack(langLabel)}
                                    className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 font-semibold ${
                                      active
                                        ? 'bg-[#F4B83A] text-[#1C1917]'
                                        : 'hover:bg-[#F3ECDE] text-[#1C1917]'
                                    }`}
                                  >
                                    <span className="truncate">{langLabel}</span>
                                    {active && <Check className="h-3.5 w-3.5 shrink-0" />}
                                  </button>
                                );
                              })}
                          {nativeAudioTracks.length <= 1 &&
                            (room.movie.audioTracks?.length ?? 0) > 1 && (
                              <p className="pt-1 text-[11px] leading-snug text-[#57534E]">
                                Note: Your browser exposed 1 native audio track for this stream;
                                multi-track MKV switching depends on browser codec support.
                              </p>
                            )}
                        </div>

                        <div className="mt-3 border-t border-[#1C1917]/15 pt-2.5">
                          <p className="flex items-center gap-1 font-bold uppercase tracking-wider text-[#57534E]">
                            <Captions className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Subtitles (.srt / .vtt)</span>
                          </p>
                          <div className="mt-1.5 space-y-1">
                            <button
                              type="button"
                              onClick={() => toggleSubtitleTrack(null)}
                              className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1 font-semibold ${
                                customSubtitles.every((s) => !s.active)
                                  ? 'bg-[#F3ECDE] text-[#1C1917]'
                                  : 'hover:bg-[#F3ECDE] text-[#57534E]'
                              }`}
                            >
                              <span>Off</span>
                            </button>
                            {customSubtitles.map((sub) => (
                              <button
                                key={sub.id}
                                type="button"
                                onClick={() => toggleSubtitleTrack(sub.id)}
                                className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1 font-semibold ${
                                  sub.active
                                    ? 'bg-[#F4B83A] text-[#1C1917]'
                                    : 'hover:bg-[#F3ECDE] text-[#1C1917]'
                                }`}
                              >
                                <span className="truncate">{sub.label}</span>
                                {sub.active && <Check className="h-3.5 w-3.5 shrink-0" />}
                              </button>
                            ))}
                            <label className="paper-btn-secondary mt-1.5 flex w-full cursor-pointer items-center justify-center rounded-lg px-2.5 py-1.5 text-center font-bold">
                              <span>Load Subtitle File</span>
                              <input
                                type="file"
                                accept=".vtt,.srt,text/vtt"
                                onChange={(e) => {
                                  const f = e.target.files?.[0];
                                  void handleLoadSubtitleFile(f);
                                  e.currentTarget.value = '';
                                }}
                                className="sr-only"
                              />
                            </label>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => setShowNormalMembersPanel((v) => !v)}
                    aria-label="Toggle watching members panel"
                    title="Watching Now"
                    className={`inline-flex h-9 items-center gap-1.5 rounded-lg border-2 px-2.5 text-xs font-bold transition-colors ${
                      showNormalMembersPanel
                        ? 'border-[#1C1917] bg-[#F4B83A] text-[#1C1917]'
                        : 'border-[#1C1917]/25 bg-[#FAF6EE] text-[#1C1917] hover:border-[#1C1917] hover:bg-[#F3ECDE]'
                    }`}
                  >
                    <Users className="h-3.5 w-3.5 text-[#E04332]" aria-hidden="true" />
                    <span className="hidden sm:inline">Members</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleFullscreen}
                    aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
                    className="inline-flex h-9 w-9 items-center justify-center rounded-lg border-2 border-transparent text-[#1C1917] hover:border-[#1C1917] hover:bg-[#F3ECDE]"
                  >
                    <Maximize2 className="h-4 w-4" />
                  </button>
                </div>
              </div>
            </div>
            )}
          </div>

          {/* Movie Synopsis & Quick Reactions Bar */}
          <div className="paper-card flex flex-col justify-between gap-4 rounded-2xl p-5 sm:flex-row sm:items-center">
            <div className="min-w-0">
              <h2 className="font-display text-lg font-bold text-[#1C1917]">{room.movie.title}</h2>
              <p className="mt-1 line-clamp-2 text-sm text-[#57534E]">{room.movie.description}</p>
              <p className="mt-2 text-xs text-[#57534E]">
                Published by {room.movie.publisherName} · {room.movie.genre} ·{' '}
                {room.movie.sourceType === 'drive'
                  ? 'Google Drive Secure Proxy'
                  : 'Open Cinema Stream'}
              </p>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {QUICK_REACTIONS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  onClick={() => handleReaction(emoji)}
                  aria-label={`Send ${emoji} reaction`}
                  className="paper-btn-secondary inline-flex h-10 w-10 items-center justify-center rounded-xl text-base"
                >
                  {emoji}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Right Sidebar: Paper Notebook Chat / Viewers / Host Settings */}
        <aside className="paper-panel flex h-[440px] flex-col overflow-hidden rounded-2xl lg:col-span-4 lg:h-[520px]">
          <div
            role="tablist"
            aria-label="Watch party panel tabs"
            className="grid grid-cols-3 border-b-2 border-[#1C1917] bg-[#F3ECDE]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'chat'}
              onClick={() => setActiveTab('chat')}
              className={`flex items-center justify-center gap-1.5 py-3 text-xs font-bold transition-colors whitespace-nowrap ${
                activeTab === 'chat'
                  ? 'border-b-4 border-[#E04332] bg-[#FFFDF8] text-[#1C1917]'
                  : 'text-[#57534E] hover:text-[#1C1917]'
              }`}
            >
              <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Chat</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'viewers'}
              onClick={() => setActiveTab('viewers')}
              className={`flex items-center justify-center gap-1.5 py-3 text-xs font-bold transition-colors whitespace-nowrap ${
                activeTab === 'viewers'
                  ? 'border-b-4 border-[#E04332] bg-[#FFFDF8] text-[#1C1917]'
                  : 'text-[#57534E] hover:text-[#1C1917]'
              }`}
            >
              <Users className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="tabular-nums">
                Viewers ({joinedParticipants.length}
                {pendingParticipants.length > 0 ? `+${pendingParticipants.length}` : ''})
              </span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'settings'}
              onClick={() => setActiveTab('settings')}
              className={`flex items-center justify-center gap-1.5 py-3 text-xs font-bold transition-colors whitespace-nowrap ${
                activeTab === 'settings'
                  ? 'border-b-4 border-[#E04332] bg-[#FFFDF8] text-[#1C1917]'
                  : 'text-[#57534E] hover:text-[#1C1917]'
              }`}
            >
              <Settings className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Room</span>
            </button>
          </div>

          {/* CHAT TAB */}
          {activeTab === 'chat' && (
            <>
              <div ref={chatScrollRef} className="flex-1 space-y-3 overflow-y-auto bg-[#FFFDF8] p-4">
                {messages.length === 0 ? (
                  <p className="py-10 text-center text-xs text-[#57534E]">
                    No messages yet. Say hello to everyone in the theater.
                  </p>
                ) : (
                  messages.map((msg) => {
                    const canDelete =
                      !msg.deletedAt &&
                      msg.messageType !== 'system' &&
                      (isHost || msg.userId === currentUser.id);
                    return (
                      <div key={msg.id} className="group flex items-start gap-2.5">
                        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border-2 border-[#1C1917] bg-[#F4B83A] font-display text-xs font-bold text-[#1C1917]">
                          {msg.authorName.slice(0, 1).toUpperCase()}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline justify-between gap-2">
                            <span
                              className={`truncate text-xs font-bold ${
                                msg.messageType === 'system' ? 'text-[#E04332]' : 'text-[#1C1917]'
                              }`}
                            >
                              {msg.authorName}
                            </span>
                            <div className="flex items-center gap-1.5">
                              <time className="font-mono text-[10px] tabular-nums text-[#57534E]">
                                {new Date(msg.createdAt).toLocaleTimeString([], {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}
                              </time>
                              {canDelete && (
                                <button
                                  type="button"
                                  onClick={() => handleDeleteMessage(msg.id)}
                                  aria-label={`Delete message from ${msg.authorName}`}
                                  className="text-[#57534E] opacity-0 transition-opacity hover:text-[#E04332] group-hover:opacity-100 focus-visible:opacity-100"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </div>
                          <p
                            className={`mt-0.5 break-words text-sm ${
                              msg.deletedAt
                                ? 'italic text-[#78716C]'
                                : msg.messageType === 'system'
                                  ? 'text-xs text-[#57534E]'
                                  : 'text-[#1C1917]'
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

              <form
                onSubmit={handleSendChat}
                className="flex items-center gap-2 border-t-2 border-[#1C1917] bg-[#F3ECDE] p-3"
              >
                <label htmlFor="room-chat-input" className="sr-only">
                  Chat message
                </label>
                <input
                  id="room-chat-input"
                  type="text"
                  maxLength={500}
                  value={chatInput}
                  onChange={(e) => setChatInput(e.target.value)}
                  placeholder="Write a note to the room..."
                  className="paper-input flex-1 rounded-xl px-3 py-2 text-sm placeholder:text-[#78716C]"
                />
                <button
                  type="submit"
                  aria-label="Send chat message"
                  className="paper-btn-primary inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
                >
                  <Send className="h-4 w-4" />
                </button>
              </form>
            </>
          )}

          {/* VIEWERS TAB */}
          {activeTab === 'viewers' && (
            <div className="flex-1 space-y-5 overflow-y-auto bg-[#FFFDF8] p-4">
              {isHost && pendingParticipants.length > 0 && (
                <div>
                  <h3 className="mb-2 text-xs font-bold text-[#E04332]">
                    Pending Join Requests ({pendingParticipants.length})
                  </h3>
                  <ul className="space-y-2">
                    {pendingParticipants.map((p) => (
                      <li
                        key={p.userId}
                        className="flex items-center justify-between gap-2 rounded-xl border-2 border-[#1C1917] bg-[#F4B83A]/20 px-3 py-2"
                      >
                        <span className="truncate text-sm font-bold text-[#1C1917]">
                          {p.displayName}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleApprove(p.userId, p.displayName)}
                            aria-label={`Approve ${p.displayName}`}
                            className="paper-btn-primary inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-xs font-bold"
                          >
                            <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Approve</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleKick(p.userId, p.displayName)}
                            aria-label={`Decline ${p.displayName}`}
                            className="paper-btn-secondary inline-flex h-8 items-center rounded-lg px-2 text-xs font-bold text-[#B91C1C]"
                          >
                            Deny
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div>
                <h3 className="mb-2 text-xs font-bold text-[#57534E]">
                  In Theater ({joinedParticipants.length})
                </h3>
                <ul className="space-y-2">
                  {joinedParticipants.map((p) => (
                    <li
                      key={p.userId}
                      className="flex items-center justify-between gap-2 rounded-xl border-2 border-[#1C1917]/20 bg-[#FAF6EE] px-3 py-2.5"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border-2 border-[#1C1917] bg-[#F4B83A] font-display text-xs font-bold text-[#1C1917]">
                          {p.displayName.slice(0, 1).toUpperCase()}
                        </div>
                        <div className="min-w-0">
                          <p className="truncate text-sm font-bold text-[#1C1917]">
                            {p.displayName}
                            {p.userId === currentUser.id ? ' (You)' : ''}
                          </p>
                          <p className="text-xs text-[#57534E]">
                            {p.role === 'host' ? 'Host' : 'Viewer'} ·{' '}
                            {p.online ? 'Connected' : 'Away'}
                          </p>
                        </div>
                      </div>

                      {isHost && p.userId !== currentUser.id && (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleTransferHost(p.userId, p.displayName)}
                            aria-label={`Make ${p.displayName} host`}
                            title="Transfer host privileges"
                            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border-2 border-transparent text-[#57534E] hover:border-[#1C1917] hover:bg-[#F4B83A] hover:text-[#1C1917]"
                          >
                            <Crown className="h-4 w-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleKick(p.userId, p.displayName)}
                            aria-label={`Remove ${p.displayName} from room`}
                            title="Remove participant"
                            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border-2 border-transparent text-[#57534E] hover:border-[#1C1917] hover:bg-[#E04332] hover:text-[#FFFDF8]"
                          >
                            <UserMinus className="h-4 w-4" />
                          </button>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          {/* ROOM SETTINGS TAB */}
          {activeTab === 'settings' && (
            <div className="flex-1 overflow-y-auto bg-[#FFFDF8] p-4">
              {isHost ? (
                <form onSubmit={handleSaveSettings} className="space-y-4">
                  <div>
                    <label htmlFor="settings-visibility" className="block text-xs font-bold text-[#1C1917]">
                      Room Visibility
                    </label>
                    <select
                      id="settings-visibility"
                      value={settingsVisibility}
                      onChange={(e) => setSettingsVisibility(e.target.value as 'public' | 'private')}
                      className="paper-input mt-1.5 w-full rounded-xl px-3 py-2 text-sm"
                    >
                      <option value="public">Public — Listed in Live View</option>
                      <option value="private">Private — Invite link or passcode only</option>
                    </select>
                  </div>

                  {settingsVisibility === 'public' && (
                    <div>
                      <label htmlFor="settings-access" className="block text-xs font-bold text-[#1C1917]">
                        Join Policy
                      </label>
                      <select
                        id="settings-access"
                        value={settingsAccessMode}
                        onChange={(e) =>
                          setSettingsAccessMode(e.target.value as 'open' | 'approval')
                        }
                        className="paper-input mt-1.5 w-full rounded-xl px-3 py-2 text-sm"
                      >
                        <option value="open">Open Access</option>
                        <option value="approval">Require Host Approval</option>
                      </select>
                    </div>
                  )}

                  <div>
                    <label htmlFor="settings-passcode" className="block text-xs font-bold text-[#1C1917]">
                      Update Room Passcode (optional)
                    </label>
                    <input
                      id="settings-passcode"
                      type="password"
                      value={settingsPasscode}
                      onChange={(e) => setSettingsPasscode(e.target.value)}
                      placeholder="Enter new passcode"
                      className="paper-input mt-1.5 w-full rounded-xl px-3 py-2 text-sm placeholder:text-[#78716C]"
                    />
                  </div>

                  <label className="flex items-center gap-2 text-xs font-medium text-[#1C1917]">
                    <input
                      type="checkbox"
                      checked={settingsAllowInvites}
                      onChange={(e) => setSettingsAllowInvites(e.target.checked)}
                      className="h-4 w-4 accent-[#E04332]"
                    />
                    <span>Allow viewers to share invite links</span>
                  </label>

                  <button
                    type="submit"
                    disabled={savingSettings}
                    className="paper-btn-mustard w-full rounded-xl px-4 py-2.5 text-xs font-bold disabled:opacity-50"
                  >
                    {savingSettings ? 'Saving...' : 'Save Room Settings'}
                  </button>

                  <div className="border-t-2 border-dashed border-[#1C1917]/20 pt-4">
                    {!confirmEndOpen ? (
                      <button
                        type="button"
                        onClick={() => setConfirmEndOpen(true)}
                        className="paper-btn-secondary w-full rounded-xl px-4 py-2.5 text-xs font-bold text-[#B91C1C]"
                      >
                        End Watch Party for Everyone
                      </button>
                    ) : (
                      <div className="space-y-2 rounded-xl border-2 border-[#E04332] bg-[#E04332]/10 p-3">
                        <p className="text-xs font-semibold text-[#991B1B]">
                          End this session and disconnect all participants?
                        </p>
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={handleEndSession}
                            className="paper-btn-primary flex-1 rounded-lg py-1.5 text-xs font-bold"
                          >
                            Confirm End
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmEndOpen(false)}
                            className="paper-btn-secondary flex-1 rounded-lg py-1.5 text-xs font-semibold"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </form>
              ) : (
                <div className="space-y-3 text-sm text-[#57534E]">
                  <p className="font-display font-bold text-[#1C1917]">Synchronized Viewer Mode</p>
                  <p>
                    Playback timeline, play/pause, and speed are managed by the room host so
                    everyone watches the exact same moment together.
                  </p>
                  <p className="font-mono text-xs text-[#57534E]">
                    Room Code: {room.code} · Visibility: {room.visibility}
                  </p>
                </div>
              )}
            </div>
          )}
        </aside>
      </div>

      {/* Normal Watch Party Members Side Panel */}
      {!immersiveMode && (
        <MembersSidePanel
          open={showNormalMembersPanel}
          onClose={() => setShowNormalMembersPanel(false)}
          participants={participants}
          hostUserId={room.hostUserId}
          currentUserId={currentUser.id}
          isPlaying={playback.isPlaying}
          variant="light"
        />
      )}

      {/* Host Transfer Before Leaving Dialog */}
      {hostLeaveModal}
    </div>
  );
}
