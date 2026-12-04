import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Loader2, Lock, Plus, X } from 'lucide-react';
import type {
  MovieItem,
  NavSection,
  UserProfile,
  WatchRoomDetail,
  WatchRoomSummary,
} from './types';
import {
  api,
  ApiError,
  getAuthToken,
  setAuthToken,
  setDriveAccessToken,
} from './lib/api';
import {
  getSavedDiscordSessionToken,
  initializeDiscordActivity,
  resolveProxiedPath,
  saveDiscordSessionToken,
  type DiscordActivityContext,
} from './lib/discord';
import {
  initFirebaseAuthListener,
  signOutGoogle,
} from './lib/firebase';
import { getSupabaseClient, signOutSupabase } from './lib/supabase';
import { CreateRoomModal } from './components/CreateRoomModal';
import { DiscoverView } from './components/DiscoverView';
import { DriveLibraryView, type DriveDmRequestResult } from './components/DriveLibraryView';
import { HomeView } from './components/HomeView';
import { LiveRoomsView } from './components/LiveRoomsView';
import { ProfileView } from './components/ProfileView';
import { ProtectedRoute } from './components/ProtectedRoute';
import { WatchPartyRoom } from './components/WatchPartyRoom';

const NAV_ITEMS: { id: NavSection; label: string; mobileLabel: string }[] = [
  { id: 'home', label: 'Home', mobileLabel: 'Home' },
  { id: 'live', label: 'Live View', mobileLabel: 'Live' },
  { id: 'discover', label: 'Discover', mobileLabel: 'Discover' },
  { id: 'library', label: 'My Library', mobileLabel: 'Library' },
  { id: 'profile', label: 'Profile', mobileLabel: 'Profile' },
];

export default function App() {
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(null);
  const [discord, setDiscord] = useState<DiscordActivityContext>({
    inDiscord: false,
    ready: false,
    sdkStatus: 'standalone',
    platform: 'web',
    instanceId: null,
    channelId: null,
    guildId: null,
    interactivePipSupported: true,
    interactivePipEnabled: false,
    layoutMode: 'focused',
    user: null,
    participants: [],
    error: null,
  });

  const [nav, setNav] = useState<NavSection>('home');
  const [movies, setMovies] = useState<MovieItem[]>([]);
  const [publishedMovies, setPublishedMovies] = useState<MovieItem[]>([]);
  const [publishedLoading, setPublishedLoading] = useState(false);
  const [publishedError, setPublishedError] = useState<string | null>(null);
  const [liveRooms, setLiveRooms] = useState<WatchRoomSummary[]>([]);
  const [activeRoom, setActiveRoom] = useState<WatchRoomDetail | null>(null);
  const [headerAvatarError, setHeaderAvatarError] = useState(false);
  const catalogSeqRef = useRef(0);
  const publishedSeqRef = useRef(0);
  const activeUserUidRef = useRef<string | null>(null);

  // Modals & notifications
  const [createModalMovieId, setCreateModalMovieId] = useState<number | null>(null);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [passwordPrompt, setPasswordPrompt] = useState<{
    roomCode: string;
    inviteToken?: string;
    error?: string;
  } | null>(null);
  const [passwordInput, setPasswordInput] = useState('');
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const notify = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 3800);
  }, []);

  const deduplicateUiMovies = useCallback((items: MovieItem[]): MovieItem[] => {
    const seenIds = new Set<number>();
    const seenOwnerFile = new Set<string>();
    const out: MovieItem[] = [];
    for (const item of items) {
      if (seenIds.has(item.id)) continue;
      if (item.sourceType === 'drive' && item.driveFileId) {
        const ownerKey = `${item.publisherUid ?? item.publisherUserId}::${item.driveFileId}`;
        if (seenOwnerFile.has(ownerKey)) continue;
        seenOwnerFile.add(ownerKey);
      }
      seenIds.add(item.id);
      out.push(item);
    }
    return out;
  }, []);

  const refreshPublishedMovies = useCallback(async () => {
    const uid = activeUserUidRef.current;
    if (!uid || uid.startsWith('guest:')) {
      return;
    }
    const seq = ++publishedSeqRef.current;
    setPublishedLoading(true);
    try {
      const res = await api.listPublishedMovies();
      // Ignore stale responses or user switches while preserving last valid list on mismatch
      if (seq !== publishedSeqRef.current || activeUserUidRef.current !== uid) {
        return;
      }
      setPublishedMovies(deduplicateUiMovies(res.movies));
      setPublishedError(null);
    } catch (err) {
      if (seq === publishedSeqRef.current && activeUserUidRef.current === uid) {
        setPublishedError(
          err instanceof Error
            ? err.message
            : 'Unable to refresh published movies right now.'
        );
      }
    } finally {
      if (seq === publishedSeqRef.current) {
        setPublishedLoading(false);
      }
    }
  }, [deduplicateUiMovies]);

  const refreshCatalogAndRooms = useCallback(async () => {
    const seq = ++catalogSeqRef.current;
    try {
      const [mRes, rRes] = await Promise.all([api.listMovies(), api.listLiveRooms()]);
      if (seq !== catalogSeqRef.current) return;
      setMovies(deduplicateUiMovies(mRes.movies));
      setLiveRooms(rRes.rooms);
    } catch (err) {
      console.error('Failed to refresh catalog/rooms:', err);
    }
  }, [deduplicateUiMovies]);

  useEffect(() => {
    const nextUid = currentUser?.uid ?? null;
    const prevUid = activeUserUidRef.current;
    activeUserUidRef.current = nextUid;
    if (!nextUid || currentUser?.provider === 'guest') {
      publishedSeqRef.current += 1;
      setPublishedMovies([]);
      setPublishedError(null);
      return;
    }
    if (prevUid !== nextUid) {
      setPublishedMovies([]);
      setPublishedError(null);
      void refreshPublishedMovies();
    }
  }, [currentUser?.uid, currentUser?.provider, refreshPublishedMovies]);

  const handleJoinRoom = useCallback(
    async (roomCode: string, password?: string, inviteToken?: string) => {
      try {
        const res = await api.joinRoom(roomCode, {
          password,
          inviteToken,
          discordInstanceId: discord.instanceId,
          discordUserId: discord.user?.id ?? null,
        });
        if (res.status === 'pending') {
          notify(res.message);
          return;
        }
        setPasswordPrompt(null);
        setPasswordInput('');
        setActiveRoom(res.room);
        window.scrollTo({ top: 0, behavior: 'instant' });
      } catch (err) {
        if (err instanceof ApiError && err.status === 403 && err.data?.requiresPassword) {
          setPasswordPrompt({
            roomCode,
            inviteToken,
            error: password ? err.message : undefined,
          });
          return;
        }
        notify(err instanceof Error ? err.message : 'Unable to join watch room.');
      }
    },
    [discord.instanceId, discord.user?.id, notify]
  );

  // Boot sequence: Discord Activity SDK + Session Auth + Deep-link invite check
  useEffect(() => {
    let mounted = true;

    const bootstrap = async () => {
      try {
        // Restore previously authorized website/Discord session immediately if saved (avoids re-prompting)
        let savedVerifiedUser: UserProfile | null = null;
        const savedToken = getSavedDiscordSessionToken();
        if (savedToken) {
          setAuthToken(savedToken);
          try {
            const me = await api.getMe();
            if (me.user && me.user.provider !== 'guest') {
              savedVerifiedUser = me.user;
              if (mounted) {
                setCurrentUser(me.user);
                setBooting(false);
              }
            } else {
              saveDiscordSessionToken(null);
            }
          } catch {
            saveDiscordSessionToken(null);
          }
        }

        if (savedVerifiedUser) {
          void refreshCatalogAndRooms();
          // Sync SDK PiP / participants in background without blocking or re-prompting
          void initializeDiscordActivity({
            silentOnly: true,
            onParticipantsUpdate: (participants) => {
              setDiscord((prev) => ({ ...prev, participants }));
            },
            onLayoutModeUpdate: (layoutMode) => {
              setDiscord((prev) => ({ ...prev, layoutMode }));
            },
          }).then(async (discordInit) => {
            if (!mounted) return;
            setDiscord(discordInit.context);
            if (discordInit.sessionToken) {
              saveDiscordSessionToken(discordInit.sessionToken);
              setAuthToken(discordInit.sessionToken);
              const me = await api.getMe();
              if (mounted) setCurrentUser(me.user);
            }
          });
        } else {
          const discordInit = await initializeDiscordActivity({
            onParticipantsUpdate: (participants) => {
              setDiscord((prev) => ({ ...prev, participants }));
            },
            onLayoutModeUpdate: (layoutMode) => {
              setDiscord((prev) => ({ ...prev, layoutMode }));
            },
          });

          if (!mounted) return;
          setDiscord(discordInit.context);

          if (discordInit.sessionToken) {
            saveDiscordSessionToken(discordInit.sessionToken);
            setAuthToken(discordInit.sessionToken);
            const me = await api.getMe();
            if (mounted) setCurrentUser(me.user);
          } else {
            let authenticated = false;
            try {
              const resumed = await api.resumeDiscordSession();
              if (resumed.token && resumed.user) {
                saveDiscordSessionToken(resumed.token);
                setAuthToken(resumed.token);
                if (mounted) setCurrentUser(resumed.user);
                authenticated = true;
              }
            } catch {
              // No Discord resume cookie
            }
            if (!authenticated) {
              const sbClient = await getSupabaseClient();
              if (sbClient) {
                const { data: sbSessionData } = await sbClient.auth.getSession();
                if (sbSessionData.session?.access_token) {
                  setAuthToken(sbSessionData.session.access_token);
                  try {
                    const me = await api.getProtectedAccount();
                    if (mounted) setCurrentUser(me.user);
                    authenticated = true;
                  } catch {
                    // Fall back to guest session if expired
                  }
                }
              }
            }
            if (!authenticated) {
              const guest = await api.createGuestSession();
              setAuthToken(guest.token);
              if (mounted) setCurrentUser(guest.user);
            }
          }

          // Run catalog fetch in parallel with boot completion so UI renders without waiting on extra queries
          void refreshCatalogAndRooms();
        }

        // Support deep-linking into a watch party via ?room=WP-XXXX&invite=...
        const params = new URLSearchParams(window.location.search);
        const deepRoom = params.get('room');
        const deepInvite = params.get('invite') ?? undefined;
        if (deepRoom && mounted) {
          await handleJoinRoom(deepRoom.toUpperCase(), undefined, deepInvite);
        }
      } catch (err) {
        if (mounted) {
          setBootError(err instanceof Error ? err.message : 'Failed to initialize Watch Party.');
        }
      } finally {
        if (mounted) setBooting(false);
      }
    };

    void bootstrap();

    // Listen for Firebase Auth state (when signed in with Google)
    const unsubscribeFirebase = initFirebaseAuthListener(async (fbUser, driveToken) => {
      if (!fbUser) return;
      try {
        const idToken = await fbUser.getIdToken();
        setAuthToken(idToken);
        if (driveToken) setDriveAccessToken(driveToken);
        const synced = await api.syncFirebaseAccount({
          driveAccessToken: driveToken,
          email: fbUser.email,
        });
        setCurrentUser(synced.user);
        await refreshCatalogAndRooms();
      } catch {
        // Ignore background refresh error
      }
    });

    // Listen for OAuth popup callback postMessage (Google Login, Discord Login, and Google Drive Connect)
    const onWindowMessage = async (event: MessageEvent) => {
      if (
        event.origin !== window.location.origin &&
        event.origin !== 'https://frameclub-ten.vercel.app' &&
        event.origin !== 'https://frameclub-backend.onrender.com' &&
        !event.origin.endsWith('.run.app') &&
        !event.origin.includes('localhost')
      ) {
        return;
      }
      if (
        (event.data?.type === 'FRAMECLUB_AUTH_SUCCESS' || event.data?.type === 'DISCORD_AUTH_SUCCESS') &&
        typeof event.data.token === 'string'
      ) {
        saveDiscordSessionToken(event.data.token);
        setAuthToken(event.data.token);
        try {
          const me = await api.getMe();
          setCurrentUser(me.user);
          setHeaderAvatarError(false);
          notify(
            event.data.provider === 'google'
              ? 'Signed in with Google.'
              : 'Discord account connected.'
          );
          // Run catalog fetch in parallel with boot completion so UI renders without waiting on extra queries
          void refreshCatalogAndRooms();
        } catch {
          notify('Unable to load user profile after sign-in.');
        }
      } else if (event.data?.type === 'FRAMECLUB_AUTH_ERROR' && typeof event.data.error === 'string') {
        notify(event.data.error);
      } else if (event.data?.type === 'DRIVE_AUTH_SUCCESS') {
        try {
          const me = await api.getMe();
          setCurrentUser(me.user);
          await Promise.all([refreshPublishedMovies(), refreshCatalogAndRooms()]);
          notify(`Google Drive connected (${typeof event.data.email === 'string' ? event.data.email : 'ready'}).`);
        } catch {
          notify('Google Drive connected. Click Refresh to load files.');
        }
      } else if (event.data?.type === 'DRIVE_AUTH_ERROR' && typeof event.data.error === 'string') {
        notify(event.data.error);
      }
    };
    window.addEventListener('message', onWindowMessage);

    return () => {
      mounted = false;
      unsubscribeFirebase();
      window.removeEventListener('message', onWindowMessage);
    };
  }, [handleJoinRoom, notify, refreshCatalogAndRooms]);

  // Real-time lobby WebSocket subscription (with polling fallback on serverless hosts)
  useEffect(() => {
    if (!currentUser || activeRoom) return;
    const token = getAuthToken();
    if (!token) return;

    let closed = false;
    let opened = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    const isVercelServerless =
      typeof window !== 'undefined' && window.location.hostname.endsWith('.vercel.app');

    let ws: WebSocket | null = null;
    if (isVercelServerless) {
      pollTimer = setInterval(() => {
        void refreshCatalogAndRooms();
      }, 10_000);
    } else {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${protocol}//${window.location.host}${resolveProxiedPath('/ws')}`);

      ws.onopen = () => {
        opened = true;
        ws?.send(JSON.stringify({ type: 'auth', token, subscribeLobby: true }));
      };
      ws.onmessage = (event) => {
        if (closed) return;
        try {
          const msg = JSON.parse(event.data as string) as { type?: string; roomCode?: string };
          if (msg.type === 'lobby:updated') {
            void api
              .listLiveRooms()
              .then((res) => setLiveRooms(res.rooms))
              .catch(() => {});
          } else if (msg.type === 'room:approved' && msg.roomCode) {
            notify(`Host approved your join request for ${msg.roomCode}. Entering room...`);
            void handleJoinRoom(msg.roomCode);
          }
        } catch {
          // Ignore
        }
      };
      ws.onclose = () => {
        if (!closed && !opened && !pollTimer) {
          pollTimer = setInterval(() => {
            void refreshCatalogAndRooms();
          }, 10_000);
        }
      };
    }

    const onVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        void refreshCatalogAndRooms();
      }
    };
    window.addEventListener('focus', onVisibilityOrFocus);
    document.addEventListener('visibilitychange', onVisibilityOrFocus);

    return () => {
      closed = true;
      if (pollTimer) clearInterval(pollTimer);
      window.removeEventListener('focus', onVisibilityOrFocus);
      document.removeEventListener('visibilitychange', onVisibilityOrFocus);
      ws?.close();
    };
  }, [activeRoom, currentUser, handleJoinRoom, notify, refreshCatalogAndRooms]);

  const handleLogout = async () => {
    try {
      await api.logout();
    } catch {
      // Proceed with local cleanup even if backend request failed
    }
    setDriveAccessToken(null);
    saveDiscordSessionToken(null);
    publishedSeqRef.current += 1;
    setPublishedMovies([]);
    setPublishedError(null);
    await signOutSupabase().catch(() => {});
    await signOutGoogle().catch(() => {});
    const guest = await api.createGuestSession();
    setAuthToken(guest.token);
    setCurrentUser(guest.user);
    setActiveRoom(null);
    setHeaderAvatarError(false);
    await refreshCatalogAndRooms();
    notify('Signed out of Frame Club.');
  };

  const handleRequestDriveSetupDm = async (): Promise<DriveDmRequestResult> => {
    try {
      const res = await api.requestDriveSetupDm();
      if (res.sent) {
        notify('Google Drive setup link sent to your Discord DMs.');
      } else {
        notify(res.error || 'Discord Bot DM authorization required.');
      }
      return res;
    } catch (err) {
      const maybeData =
        err && typeof err === 'object' && 'data' in err
          ? (err as { data?: Record<string, unknown> }).data
          : undefined;
      const fallbackResult: DriveDmRequestResult = {
        sent: false,
        dmAuthorized: false,
        setupUrl:
          typeof maybeData?.setupUrl === 'string'
            ? maybeData.setupUrl
            : `${window.location.origin}/drive-setup`,
        authorizeBotUrl:
          typeof maybeData?.authorizeBotUrl === 'string' ? maybeData.authorizeBotUrl : null,
        error: err instanceof Error ? err.message : 'Unable to reach Discord Bot DM service.',
      };
      notify(fallbackResult.error || 'Authorize Discord first to receive Bot DMs.');
      return fallbackResult;
    }
  };

  const openOAuthPopupAndWait = (url: string, name: string, targetTypes: string[], errTypes: string[]) =>
    new Promise<void>((resolve, reject) => {
      const popup = window.open(url, name, 'width=540,height=720');
      if (!popup) {
        reject(new Error('Please allow popups in your browser to continue sign-in.'));
        return;
      }
      let settled = false;
      const cleanup = () => {
        window.removeEventListener('message', onMsg);
        clearInterval(closedPoll);
      };
      const onMsg = (ev: MessageEvent) => {
        if (targetTypes.includes(ev.data?.type)) {
          settled = true;
          cleanup();
          resolve();
        } else if (errTypes.includes(ev.data?.type)) {
          settled = true;
          cleanup();
          reject(new Error(typeof ev.data?.error === 'string' ? ev.data.error : 'Authorization failed.'));
        }
      };
      window.addEventListener('message', onMsg);
      const closedPoll = setInterval(() => {
        if (popup.closed && !settled) {
          settled = true;
          cleanup();
          resolve();
        }
      }, 450);
    });

  const handleLoginWithGoogle = async () => {
    const { url } = await api.getGoogleLoginUrl();
    await openOAuthPopupAndWait(
      url,
      'frameclub_google_login',
      ['FRAMECLUB_AUTH_SUCCESS'],
      ['FRAMECLUB_AUTH_ERROR']
    );
  };

  const handleConnectGoogleDrive = async () => {
    if (discord.inDiscord) {
      const dmRes = await handleRequestDriveSetupDm();
      if (!dmRes.sent) {
        window.open(dmRes.setupUrl, '_blank', 'noopener,noreferrer');
      }
      return;
    }
    const oauth = await api.getGoogleAuthUrl('popup');
    if (oauth.googleOAuthConfigured) {
      await openOAuthPopupAndWait(
        oauth.url,
        'frameclub_google_drive',
        ['DRIVE_AUTH_SUCCESS'],
        ['DRIVE_AUTH_ERROR']
      );
      return;
    }
    window.open(oauth.setupUrl, '_blank', 'noopener,noreferrer');
    notify('Complete Google Drive connection in the opened window.');
  };

  // Disconnecting Google Drive NEVER logs out of Frame Club or replaces website authToken.
  const handleDisconnectGoogleDrive = async () => {
    const res = await api.disconnectDrive();
    setDriveAccessToken(null);
    if (res.user) {
      setCurrentUser(res.user);
    } else {
      const me = await api.getMe();
      setCurrentUser(me.user);
    }
    await Promise.all([refreshPublishedMovies(), refreshCatalogAndRooms()]);
    notify('Google Drive disconnected. Your Frame Club account remains signed in.');
  };

  const handleConnectDiscordPopup = async () => {
    const { url } = await api.getDiscordAuthUrl();
    await openOAuthPopupAndWait(
      url,
      'discord_oauth_popup',
      ['FRAMECLUB_AUTH_SUCCESS', 'DISCORD_AUTH_SUCCESS'],
      ['FRAMECLUB_AUTH_ERROR']
    );
  };

  const handleToggleLike = async (movieId: number) => {
    try {
      const res = await api.toggleLike(movieId);
      setMovies((prev) =>
        prev.map((m) =>
          m.id === movieId ? { ...m, isLiked: res.isLiked, likesCount: res.likesCount } : m
        )
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Unable to update like.');
    }
  };

  const handleToggleWatchlist = async (movieId: number) => {
    try {
      const res = await api.toggleWatchlist(movieId);
      setMovies((prev) =>
        prev.map((m) => (m.id === movieId ? { ...m, inWatchlist: res.inWatchlist } : m))
      );
      notify(res.inWatchlist ? 'Saved to Watchlist.' : 'Removed from Watchlist.');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Unable to update Watchlist.');
    }
  };

  const handleShareMovie = async (movie: MovieItem) => {
    const shareText = movie.activeRoomCode
      ? `${window.location.origin}/?room=${movie.activeRoomCode}`
      : `${window.location.origin}/#movie-${movie.slug}`;
    try {
      await navigator.clipboard.writeText(shareText);
      notify(`Copied share link for "${movie.title}".`);
    } catch {
      notify(`Share "${movie.title}": ${shareText}`);
    }
  };

  const handleOpenCreateModal = (movie?: MovieItem) => {
    setCreateModalMovieId(movie?.id ?? movies[0]?.id ?? null);
    setShowCreateModal(true);
  };

  const handleCreateRoom = async (payload: {
    movieId: number;
    movieToken?: string;
    name: string;
    customCode?: string;
    visibility: 'public' | 'private';
    accessMode: 'open' | 'approval' | 'invite_only';
    password: string;
    allowMemberInvites: boolean;
    allowCallMembers: boolean;
    allowedCallMemberIds: string[];
  }) => {
    const res = await api.createRoom({
      ...payload,
      discordInstanceId: discord.instanceId,
      discordChannelId: discord.channelId,
    });
    setShowCreateModal(false);
    setActiveRoom(res.room);
    window.scrollTo({ top: 0, behavior: 'instant' });
    await refreshCatalogAndRooms();
    notify(`Watch party ${res.room.code} is live.`);
  };

  const handleSubmitPassword = async (e: FormEvent) => {
    e.preventDefault();
    if (!passwordPrompt) return;
    await handleJoinRoom(passwordPrompt.roomCode, passwordInput.trim(), passwordPrompt.inviteToken);
  };

  const handleMoviePublished = useCallback(
    async (committedMovie?: MovieItem) => {
      if (committedMovie) {
        setPublishedMovies((prev) => deduplicateUiMovies([committedMovie, ...prev]));
        setMovies((prev) => deduplicateUiMovies([committedMovie, ...prev]));
      }
      await Promise.all([refreshPublishedMovies(), refreshCatalogAndRooms()]);
    },
    [deduplicateUiMovies, refreshCatalogAndRooms, refreshPublishedMovies]
  );

  const handleUnpublishMovie = useCallback(
    async (movieId: number) => {
      await api.unpublishMovie(movieId);
      setPublishedMovies((prev) => prev.filter((m) => m.id !== movieId));
      setMovies((prev) => prev.filter((m) => m.id !== movieId));
      setLiveRooms((prev) => prev.filter((r) => r.movieId !== movieId));
      await Promise.all([refreshPublishedMovies(), refreshCatalogAndRooms()]);
      notify('Movie unpublished from Watch Party. Your Google Drive file and library metadata were preserved.');
    },
    [notify, refreshCatalogAndRooms, refreshPublishedMovies]
  );

  const handleSyncDriveStatus = useCallback(
    (status: {
      driveConnected: boolean;
      driveStatus: 'connected' | 'expired' | 'disconnected';
      driveEmail: string | null;
      driveAccounts: UserProfile['driveAccounts'];
    }) => {
      setCurrentUser((prev) =>
        prev
          ? {
              ...prev,
              driveConnected: status.driveConnected,
              driveStatus: status.driveStatus,
              driveEmail: status.driveEmail,
              driveAccounts: status.driveAccounts,
            }
          : prev
      );
    },
    []
  );

  return (
    <div className="min-h-screen bg-[#FAF6EE] text-[#1C1917]">
      {/* Strict 3-Zone Top Bar Contract — Paper & Ink Edition (Persistent Shell Never Unmounts) */}
      <header className="sticky top-0 z-40 border-b-2 border-[#1C1917] bg-[#FAF6EE]/95 backdrop-blur-sm">
        <div className="mx-auto flex h-14 max-w-[1280px] items-center justify-between gap-4 px-3 sm:px-5 lg:px-6">
          {/* Zone 1: Single-line Hand-Inked Wordmark */}
          <button
            type="button"
            onClick={() => {
              setActiveRoom(null);
              setNav('home');
              window.scrollTo({ top: 0, behavior: 'instant' });
            }}
            className="font-display text-lg font-extrabold tracking-tight text-[#1C1917] underline decoration-[#E04332] decoration-[3px] underline-offset-4 whitespace-nowrap shrink-0 sm:text-xl"
          >
            Watch Party
          </button>

          {/* Zone 2: 5 Clean Single-Line Nav Links */}
          <nav
            aria-label="Primary navigation"
            className="hidden items-center gap-5 md:flex lg:gap-7"
          >
            {NAV_ITEMS.map((item) => {
              const isActive = !activeRoom && nav === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setActiveRoom(null);
                    setNav(item.id);
                    window.scrollTo({ top: 0, behavior: 'instant' });
                  }}
                  aria-current={isActive ? 'page' : undefined}
                  className={`relative py-1 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 lg:text-sm ${
                    isActive
                      ? 'text-[#1C1917]'
                      : 'text-[#57534E] hover:text-[#1C1917]'
                  }`}
                >
                  {item.label}
                  {isActive && (
                    <span className="absolute inset-x-0 -bottom-[17px] h-[3px] rounded-full bg-[#E04332]" />
                  )}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Host Party Action + Logged-in User Profile Image */}
          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              disabled={booting || !currentUser}
              onClick={() => handleOpenCreateModal()}
              className="paper-btn-primary inline-flex h-9 items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold whitespace-nowrap shrink-0 disabled:opacity-60"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Host Party</span>
            </button>

            {currentUser ? (
              <button
                type="button"
                onClick={() => {
                  setActiveRoom(null);
                  setNav('profile');
                  window.scrollTo({ top: 0, behavior: 'instant' });
                }}
                aria-label={`Open profile for ${currentUser.displayName}`}
                title={`${currentUser.displayName} (${
                  discord.inDiscord && discord.sdkStatus === 'connected'
                    ? 'Discord SDK'
                    : currentUser.provider
                })`}
                className={`inline-flex h-9 items-center gap-2 rounded-xl border-2 border-[#1C1917] bg-[#FFFDF8] p-1 pr-2.5 shadow-[2px_2px_0px_#1C1917] transition-colors hover:bg-[#F3ECDE] ${
                  !activeRoom && nav === 'profile' ? 'bg-[#F4B83A]/40' : ''
                }`}
              >
                {currentUser.avatarUrl && !headerAvatarError ? (
                  <img
                    src={resolveProxiedPath(currentUser.avatarUrl)}
                    alt={currentUser.displayName}
                    onError={() => setHeaderAvatarError(true)}
                    className="h-6 w-6 rounded-lg border border-[#1C1917] object-cover"
                  />
                ) : (
                  <span className="flex h-6 w-6 items-center justify-center rounded-lg border border-[#1C1917] bg-[#F4B83A] font-display text-xs font-extrabold text-[#1C1917]">
                    {currentUser.displayName.slice(0, 1).toUpperCase()}
                  </span>
                )}
                <span className="hidden max-w-[96px] truncate text-xs font-bold text-[#1C1917] sm:inline">
                  {currentUser.displayName}
                </span>
              </button>
            ) : (
              <div className="inline-flex h-9 items-center gap-2 rounded-xl border-2 border-[#1C1917] bg-[#FFFDF8] px-3 text-xs font-bold text-[#57534E]">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#E04332]" aria-hidden="true" />
                <span className="hidden sm:inline">Syncing...</span>
              </div>
            )}
          </div>
        </div>

        {/* Compact Mobile Navigation Row (5 items fit cleanly on 390px) */}
        <nav
          aria-label="Mobile navigation"
          className="flex items-center justify-between gap-2 border-t-2 border-[#1C1917]/15 bg-[#F3ECDE] px-4 py-1.5 md:hidden"
        >
          {NAV_ITEMS.map((item) => {
            const isActive = !activeRoom && nav === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveRoom(null);
                  setNav(item.id);
                  window.scrollTo({ top: 0, behavior: 'instant' });
                }}
                aria-label={item.label}
                aria-current={isActive ? 'page' : undefined}
                className={`text-xs font-bold whitespace-nowrap shrink-0 ${
                  isActive
                    ? 'text-[#E04332] underline decoration-2 underline-offset-4'
                    : 'text-[#57534E]'
                }`}
              >
                {item.mobileLabel}
              </button>
            );
          })}
        </nav>
      </header>

      {/* Main Content */}
      <main>
        {booting ? (
          <div className="flex min-h-[65vh] flex-col items-center justify-center px-6 text-center">
            <div className="paper-panel flex flex-col items-center rounded-2xl px-8 py-7">
              <Loader2 className="h-8 w-8 animate-spin text-[#E04332]" aria-hidden="true" />
              <p className="mt-4 font-display text-xl font-bold tracking-tight text-[#1C1917]">
                Watch Party
              </p>
              <p className="mt-1 text-xs text-[#57534E]">
                Sketching screening rooms and syncing your session...
              </p>
            </div>
          </div>
        ) : bootError || !currentUser ? (
          <div className="flex min-h-[65vh] flex-col items-center justify-center px-6 text-center">
            <div className="paper-panel max-w-md rounded-2xl p-8">
              <p className="font-display text-xl font-bold text-[#1C1917]">
                Unable to launch Watch Party
              </p>
              <p className="mt-2 text-sm text-[#57534E]">
                {bootError ?? 'Session initialization failed.'}
              </p>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="paper-btn-primary mt-5 rounded-xl px-5 py-2.5 text-sm font-bold"
              >
                Retry Connection
              </button>
            </div>
          </div>
        ) : activeRoom ? (
          <WatchPartyRoom
            key={activeRoom.code}
            initialRoom={activeRoom}
            currentUser={currentUser}
            discord={discord}
            onLeave={() => {
              setActiveRoom(null);
              void refreshCatalogAndRooms();
            }}
            onRoomClosed={(reason) => {
              setActiveRoom(null);
              void refreshCatalogAndRooms();
              if (reason) notify(reason);
            }}
            onNotify={notify}
          />
        ) : nav === 'home' ? (
          <HomeView
            movies={movies}
            liveRooms={liveRooms}
            onStartParty={(m) => handleOpenCreateModal(m)}
            onJoinRoom={(code) => void handleJoinRoom(code)}
            onToggleLike={(id) => void handleToggleLike(id)}
            onToggleWatchlist={(id) => void handleToggleWatchlist(id)}
            onShare={(m) => void handleShareMovie(m)}
            onNavigateLive={() => {
              setNav('live');
              window.scrollTo({ top: 0, behavior: 'instant' });
            }}
            onNavigateDiscover={() => {
              setNav('discover');
              window.scrollTo({ top: 0, behavior: 'instant' });
            }}
          />
        ) : nav === 'discover' ? (
          <DiscoverView
            key="discover-all"
            movies={movies}
            currentUser={currentUser}
            initialTab="trending"
            title="Discover Movies"
            onStartParty={(m) => handleOpenCreateModal(m)}
            onJoinRoom={(code) => void handleJoinRoom(code)}
            onToggleLike={(id) => void handleToggleLike(id)}
            onToggleWatchlist={(id) => void handleToggleWatchlist(id)}
            onShare={(m) => void handleShareMovie(m)}
          />
        ) : nav === 'live' ? (
          <LiveRoomsView
            rooms={liveRooms}
            onJoinRoom={(code, pass) => void handleJoinRoom(code, pass)}
            onOpenCreateRoom={() => handleOpenCreateModal()}
          />
        ) : nav === 'library' ? (
          <ProtectedRoute
            currentUser={currentUser}
            routeLabel="My Library (Google Drive)"
            onLoginWithGoogle={handleLoginWithGoogle}
            onLoginWithDiscord={handleConnectDiscordPopup}
          >
            <DriveLibraryView
              currentUser={currentUser}
              publishedMovies={publishedMovies}
              publishedLoading={publishedLoading}
              publishedError={publishedError}
              onConnectGoogleDrive={handleConnectGoogleDrive}
              onDisconnectGoogleDrive={handleDisconnectGoogleDrive}
              onRequestDriveSetupDm={handleRequestDriveSetupDm}
              onRefreshPublished={refreshPublishedMovies}
              onSyncDriveStatus={handleSyncDriveStatus}
              onMoviePublished={handleMoviePublished}
              onUnpublishMovie={handleUnpublishMovie}
              onStartParty={(m) => handleOpenCreateModal(m)}
              onNotify={notify}
            />
          </ProtectedRoute>
        ) : nav === 'watchlist' ? (
          <ProtectedRoute
            currentUser={currentUser}
            routeLabel="Your Watchlist"
            onLoginWithGoogle={handleLoginWithGoogle}
            onLoginWithDiscord={handleConnectDiscordPopup}
          >
            <DiscoverView
              key="discover-watchlist"
              movies={movies}
              currentUser={currentUser}
              initialTab="watchlist"
              title="Your Watchlist"
              onStartParty={(m) => handleOpenCreateModal(m)}
              onJoinRoom={(code) => void handleJoinRoom(code)}
              onToggleLike={(id) => void handleToggleLike(id)}
              onToggleWatchlist={(id) => void handleToggleWatchlist(id)}
              onShare={(m) => void handleShareMovie(m)}
            />
          </ProtectedRoute>
        ) : (
          <ProtectedRoute
            currentUser={currentUser}
            routeLabel="Profile & Accounts"
            bypass={discord.inDiscord}
            onLoginWithGoogle={handleLoginWithGoogle}
            onLoginWithDiscord={handleConnectDiscordPopup}
          >
            <ProfileView
              currentUser={currentUser}
              discord={discord}
              movies={movies}
              onProfileUpdated={(u) => setCurrentUser(u)}
              onConnectGoogleDrive={handleConnectGoogleDrive}
              onConnectDiscordPopup={handleConnectDiscordPopup}
              onRequestDriveSetupDm={handleRequestDriveSetupDm}
              onLogout={handleLogout}
              onStartParty={(m) => handleOpenCreateModal(m)}
              onOpenWatchlist={() => {
                setNav('watchlist');
                window.scrollTo({ top: 0, behavior: 'instant' });
              }}
              onNotify={notify}
            />
          </ProtectedRoute>
        )}
      </main>

      {/* Create Watch Party Modal */}
      {showCreateModal && currentUser && (
        <CreateRoomModal
          movies={movies}
          currentUser={currentUser}
          discord={discord}
          initialMovieId={createModalMovieId}
          onClose={() => setShowCreateModal(false)}
          onCreate={handleCreateRoom}
        />
      )}

      {/* Room Passcode Prompt Modal */}
      {passwordPrompt && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="passcode-dialog-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1917]/60 p-4 backdrop-blur-xs"
        >
          <div className="paper-panel w-full max-w-sm rounded-2xl p-6">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Lock className="h-4 w-4 text-[#E04332]" aria-hidden="true" />
                <h2 id="passcode-dialog-title" className="font-display text-lg font-bold text-[#1C1917]">
                  Enter Room Passcode
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setPasswordPrompt(null)}
                aria-label="Close passcode dialog"
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg border-2 border-transparent text-[#57534E] hover:border-[#1C1917] hover:bg-[#F3ECDE] hover:text-[#1C1917]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mt-2 text-xs text-[#57534E]">
              Room <span className="font-mono font-semibold text-[#1C1917]">{passwordPrompt.roomCode}</span>{' '}
              requires a passcode to join.
            </p>
            <form onSubmit={handleSubmitPassword} className="mt-4 space-y-3">
              <label htmlFor="modal-passcode-input" className="sr-only">
                Room passcode
              </label>
              <input
                id="modal-passcode-input"
                type="password"
                required
                value={passwordInput}
                onChange={(e) => setPasswordInput(e.target.value)}
                placeholder="Room passcode"
                className="paper-input w-full rounded-xl px-3 py-2 text-sm"
              />
              {passwordPrompt.error && (
                <p role="alert" className="text-xs font-semibold text-[#E04332]">
                  {passwordPrompt.error}
                </p>
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPasswordPrompt(null)}
                  className="paper-btn-secondary rounded-xl px-3.5 py-2 text-xs font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="paper-btn-primary rounded-xl px-4 py-2 text-xs font-bold"
                >
                  Unlock &amp; Join
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Toast Notification */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="paper-panel fixed bottom-5 left-5 z-50 max-w-sm rounded-xl bg-[#FFFDF8] px-4 py-3 text-xs font-semibold text-[#1C1917]"
        >
          {toast}
        </div>
      )}
    </div>
  );
}
