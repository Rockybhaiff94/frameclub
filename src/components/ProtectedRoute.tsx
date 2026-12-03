import { useState, type FormEvent, type ReactNode } from 'react';
import { Gamepad2, Lock, LogIn, ShieldCheck, UserPlus } from 'lucide-react';
import type { UserProfile } from '../types';
import { signInWithSupabaseEmail, signUpWithSupabaseEmail } from '../lib/supabase';

export function isVerifiedUser(user: UserProfile): boolean {
  return user.provider === 'supabase' || user.provider === 'discord' || user.provider === 'firebase';
}

interface ProtectedRouteProps {
  currentUser: UserProfile;
  routeLabel: string;
  bypass?: boolean;
  children: ReactNode;
  onSupabaseAuthenticated: (accessToken: string) => Promise<void>;
  onConnectDiscordPopup: () => Promise<void>;
  onNotify: (msg: string) => void;
}

export function ProtectedRoute({
  currentUser,
  routeLabel,
  bypass = false,
  children,
  onSupabaseAuthenticated,
  onConnectDiscordPopup,
  onNotify,
}: ProtectedRouteProps) {
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  if (bypass || isVerifiedUser(currentUser)) {
    return <>{children}</>;
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setNotice(null);

    try {
      if (mode === 'signin') {
        const res = await signInWithSupabaseEmail(email.trim(), password);
        if (res.error || !res.session?.access_token) {
          setError(res.error || 'Invalid email or password.');
          return;
        }
        await onSupabaseAuthenticated(res.session.access_token);
        onNotify('Signed in with Supabase Auth.');
      } else {
        const res = await signUpWithSupabaseEmail(
          email.trim(),
          password,
          displayName.trim() || undefined
        );
        if (res.error) {
          setError(res.error);
          return;
        }
        if (res.session?.access_token) {
          await onSupabaseAuthenticated(res.session.access_token);
          onNotify('Supabase account created and signed in.');
        } else if (res.needsConfirmation) {
          setNotice('Account created! Check your email inbox to confirm your address, then sign in.');
          setMode('signin');
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mx-auto max-w-lg px-4 py-8 sm:px-6">
      <div className="paper-panel rounded-2xl p-6">
        <div className="inline-flex items-center gap-1.5 rounded-full border-2 border-[#1C1917] bg-[#F3ECDE] px-3 py-1 text-xs font-bold text-[#1C1917]">
          <Lock className="h-3.5 w-3.5 text-[#E04332]" aria-hidden="true" />
          <span>Protected Route · {routeLabel}</span>
        </div>

        <h1 className="mt-3 font-display text-2xl font-extrabold tracking-tight text-[#1C1917]">
          Sign in to continue
        </h1>
        <p className="mt-1 text-xs leading-relaxed text-[#57534E] sm:text-sm">
          {routeLabel} requires a verified **Supabase Auth** or **Discord** account. Your profile
          and connected integrations are saved securely in Supabase.
        </p>

        {/* Auth mode tabs */}
        <div className="mt-5 grid grid-cols-2 gap-2 rounded-xl border-2 border-[#1C1917] bg-[#F3ECDE] p-1">
          <button
            type="button"
            onClick={() => {
              setMode('signin');
              setError(null);
            }}
            className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-bold transition ${
              mode === 'signin' ? 'bg-[#1C1917] text-[#FFFDF8]' : 'text-[#1C1917]'
            }`}
          >
            <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Sign In</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('signup');
              setError(null);
            }}
            className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-bold transition ${
              mode === 'signup' ? 'bg-[#1C1917] text-[#FFFDF8]' : 'text-[#1C1917]'
            }`}
          >
            <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Create Account</span>
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-3">
          {mode === 'signup' && (
            <div>
              <label htmlFor="sb-display-name" className="block text-xs font-bold text-[#1C1917]">
                Display Name
              </label>
              <input
                id="sb-display-name"
                type="text"
                minLength={2}
                maxLength={32}
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="How friends see you in watch rooms"
                className="paper-input mt-1 w-full rounded-xl px-3 py-2 text-sm"
              />
            </div>
          )}

          <div>
            <label htmlFor="sb-email" className="block text-xs font-bold text-[#1C1917]">
              Email Address
            </label>
            <input
              id="sb-email"
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className="paper-input mt-1 w-full rounded-xl px-3 py-2 text-sm"
            />
          </div>

          <div>
            <label htmlFor="sb-password" className="block text-xs font-bold text-[#1C1917]">
              Password
            </label>
            <input
              id="sb-password"
              type="password"
              required
              minLength={6}
              autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="At least 6 characters"
              className="paper-input mt-1 w-full rounded-xl px-3 py-2 text-sm"
            />
          </div>

          {error && (
            <p className="rounded-xl border border-[#B91C1C] bg-[#FEE2E2] px-3 py-2 text-xs font-semibold text-[#7F1D1D]">
              {error}
            </p>
          )}
          {notice && (
            <p className="rounded-xl border border-[#15803D] bg-[#DCFCE7] px-3 py-2 text-xs font-semibold text-[#14532D]">
              {notice}
            </p>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="paper-btn-primary inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl text-xs font-bold disabled:opacity-60"
          >
            <ShieldCheck className="h-4 w-4" aria-hidden="true" />
            <span>
              {submitting
                ? 'Authenticating...'
                : mode === 'signin'
                  ? 'Sign In with Supabase Auth'
                  : 'Create Supabase Account'}
            </span>
          </button>
        </form>

        <div className="mt-4 border-t border-dashed border-[#1C1917]/20 pt-4">
          <button
            type="button"
            onClick={() => void onConnectDiscordPopup()}
            className="paper-btn-secondary inline-flex h-9 w-full items-center justify-center gap-2 rounded-xl text-xs font-bold"
          >
            <Gamepad2 className="h-4 w-4 text-[#E04332]" aria-hidden="true" />
            <span>Or Sign In with Discord OAuth2</span>
          </button>
        </div>
      </div>
    </div>
  );
}
