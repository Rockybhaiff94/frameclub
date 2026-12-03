import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js';
import { resolveProxiedPath } from './discord';

let clientPromise: Promise<SupabaseClient | null> | null = null;
let cachedClient: SupabaseClient | null = null;

export async function getSupabaseClient(): Promise<SupabaseClient | null> {
  if (cachedClient) return cachedClient;
  if (!clientPromise) {
    clientPromise = (async () => {
      let url = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.trim() || '';
      let key =
        (import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined)?.trim() || '';

      if (!url || !key) {
        try {
          const resp = await fetch(resolveProxiedPath('/api/supabase/config'));
          if (resp.ok) {
            const data = (await resp.json()) as {
              configured?: boolean;
              url?: string | null;
              publishableKey?: string | null;
            };
            url = data.url?.trim() || url;
            key = data.publishableKey?.trim() || key;
          }
        } catch {
          // Config fetch failed
        }
      }

      if (!url || !key) return null;
      cachedClient = createClient(url, key, {
        auth: {
          autoRefreshToken: true,
          persistSession: true,
          detectSessionInUrl: true,
        },
      });
      return cachedClient;
    })();
  }
  return clientPromise;
}

export async function signInWithSupabaseEmail(
  email: string,
  password: string
): Promise<{ session: Session | null; error?: string }> {
  const client = await getSupabaseClient();
  if (!client) {
    return { session: null, error: 'Supabase Auth is not configured on the server yet.' };
  }
  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error) {
    return { session: null, error: error.message };
  }
  return { session: data.session };
}

export async function signUpWithSupabaseEmail(
  email: string,
  password: string,
  displayName?: string
): Promise<{ session: Session | null; needsConfirmation: boolean; error?: string }> {
  const client = await getSupabaseClient();
  if (!client) {
    return {
      session: null,
      needsConfirmation: false,
      error: 'Supabase Auth is not configured on the server yet.',
    };
  }
  const { data, error } = await client.auth.signUp({
    email,
    password,
    options: displayName ? { data: { display_name: displayName } } : undefined,
  });
  if (error) {
    return { session: null, needsConfirmation: false, error: error.message };
  }
  return {
    session: data.session,
    needsConfirmation: !data.session,
  };
}

export async function signOutSupabase(): Promise<void> {
  const client = await getSupabaseClient();
  if (client) {
    await client.auth.signOut();
  }
}
