import { useState, type ReactNode } from 'react';
import { Loader2, Lock } from 'lucide-react';
import type { UserProfile } from '../types';

export function isVerifiedUser(user: UserProfile): boolean {
  return (
    user.provider === 'google' ||
    user.provider === 'discord' ||
    user.provider === 'firebase' ||
    user.provider === 'supabase'
  );
}

interface ProtectedRouteProps {
  currentUser: UserProfile;
  routeLabel: string;
  bypass?: boolean;
  children: ReactNode;
  onLoginWithGoogle: () => Promise<void>;
  onLoginWithDiscord: () => Promise<void>;
}

export function ProtectedRoute({
  currentUser,
  routeLabel,
  bypass = false,
  children,
  onLoginWithGoogle,
  onLoginWithDiscord,
}: ProtectedRouteProps) {
  const [loadingProvider, setLoadingProvider] = useState<'google' | 'discord' | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (bypass || isVerifiedUser(currentUser)) {
    return <>{children}</>;
  }

  const handleGoogleLogin = async () => {
    setError(null);
    setLoadingProvider('google');
    try {
      await onLoginWithGoogle();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in with Google right now.');
    } finally {
      setLoadingProvider(null);
    }
  };

  const handleDiscordLogin = async () => {
    setError(null);
    setLoadingProvider('discord');
    try {
      await onLoginWithDiscord();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in with Discord right now.');
    } finally {
      setLoadingProvider(null);
    }
  };

  return (
    <div className="mx-auto max-w-md px-4 py-10 sm:px-6">
      <div className="paper-panel rounded-2xl p-6 sm:p-7">
        <div className="inline-flex items-center gap-1.5 rounded-full border-2 border-[#1C1917] bg-[#F3ECDE] px-3 py-1 text-xs font-bold text-[#1C1917]">
          <Lock className="h-3.5 w-3.5 text-[#E04332]" aria-hidden="true" />
          <span>Sign In Required · {routeLabel}</span>
        </div>

        <h1 className="mt-3.5 font-display text-2xl font-extrabold tracking-tight text-[#1C1917]">
          Sign in to Frame Club
        </h1>
        <p className="mt-1.5 text-xs leading-relaxed text-[#57534E] sm:text-sm">
          Choose how you want to continue to access {routeLabel.toLowerCase()}, manage your library,
          and host synchronized watch parties.
        </p>

        <div className="mt-6 space-y-3">
          <button
            type="button"
            disabled={loadingProvider !== null}
            onClick={() => void handleGoogleLogin()}
            className="paper-btn-secondary inline-flex h-11 w-full items-center justify-center gap-3 rounded-xl px-4 text-sm font-bold disabled:opacity-60"
          >
            {loadingProvider === 'google' ? (
              <Loader2 className="h-4 w-4 animate-spin text-[#E04332]" aria-hidden="true" />
            ) : (
              <svg className="h-5 w-5 shrink-0" viewBox="0 0 48 48" aria-hidden="true">
                <path
                  fill="#EA4335"
                  d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                />
                <path
                  fill="#4285F4"
                  d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                />
                <path
                  fill="#FBBC05"
                  d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                />
                <path
                  fill="#34A853"
                  d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                />
              </svg>
            )}
            <span>
              {loadingProvider === 'google' ? 'Connecting to Google...' : 'Continue with Google'}
            </span>
          </button>

          <button
            type="button"
            disabled={loadingProvider !== null}
            onClick={() => void handleDiscordLogin()}
            className="paper-btn-primary inline-flex h-11 w-full items-center justify-center gap-3 rounded-xl px-4 text-sm font-bold disabled:opacity-60"
          >
            {loadingProvider === 'discord' ? (
              <Loader2 className="h-4 w-4 animate-spin text-[#FFFDF8]" aria-hidden="true" />
            ) : (
              <svg className="h-5 w-5 shrink-0 fill-current" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028 14.09 14.09 0 0 0 1.226-1.994.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.061 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.028Z" />
              </svg>
            )}
            <span>
              {loadingProvider === 'discord' ? 'Connecting to Discord...' : 'Continue with Discord'}
            </span>
          </button>
        </div>

        {error && (
          <p
            role="alert"
            className="mt-4 rounded-xl border-2 border-[#E04332] bg-[#E04332]/10 px-3 py-2.5 text-xs font-semibold text-[#991B1B]"
          >
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
