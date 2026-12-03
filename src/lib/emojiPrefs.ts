import type { DiscordCustomEmoji } from '../types';

export const DEFAULT_REACTION_SHORTCUTS = ['🔥', '👏', '😂', '😮', '❤️', '🍿', '🎬', '🙌'] as const;

export const UNICODE_EMOJI_GROUPS: { id: string; label: string; emojis: string[] }[] = [
  {
    id: 'reactions',
    label: 'Reactions',
    emojis: ['🔥', '👏', '😂', '😮', '❤️', '🍿', '🙌', '💯', '🤯', '😭', '😍', '🎉'],
  },
  {
    id: 'faces',
    label: 'Expressions',
    emojis: ['😀', '🤣', '😅', '😎', '🤩', '🥳', '🤔', '😱', '😢', '😡', '🫡', '🫶'],
  },
  {
    id: 'cinema',
    label: 'Cinema & Vibes',
    emojis: ['🎬', '🎥', '🎞️', '🎭', '✨', '⚡', '👀', '💀', '👑', '🚀', '🎶', '🥂'],
  },
];

export interface UserEmojiPrefs {
  usageCounts: Record<string, number>;
  favorites: string[];
  hiddenShortcuts: string[];
}

const EMPTY_PREFS: UserEmojiPrefs = {
  usageCounts: {},
  favorites: [],
  hiddenShortcuts: [],
};

function storageKey(userUid: string): string {
  return `wp_emoji_prefs_${userUid || 'anon'}`;
}

export function loadUserEmojiPrefs(userUid: string): UserEmojiPrefs {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return { ...EMPTY_PREFS };
    const raw = window.localStorage.getItem(storageKey(userUid));
    if (!raw) return { ...EMPTY_PREFS };
    const parsed = JSON.parse(raw) as Partial<UserEmojiPrefs>;
    return {
      usageCounts:
        parsed.usageCounts && typeof parsed.usageCounts === 'object' ? parsed.usageCounts : {},
      favorites: Array.isArray(parsed.favorites)
        ? parsed.favorites.filter((x): x is string => typeof x === 'string')
        : [],
      hiddenShortcuts: Array.isArray(parsed.hiddenShortcuts)
        ? parsed.hiddenShortcuts.filter((x): x is string => typeof x === 'string')
        : [],
    };
  } catch {
    return { ...EMPTY_PREFS };
  }
}

export function saveUserEmojiPrefs(userUid: string, prefs: UserEmojiPrefs): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(storageKey(userUid), JSON.stringify(prefs));
  } catch {
    // Ignore storage limits inside sandboxed iframes
  }
}

export function recordEmojiUsage(prefs: UserEmojiPrefs, emoji: string): UserEmojiPrefs {
  if (!emoji) return prefs;
  return {
    ...prefs,
    usageCounts: {
      ...prefs.usageCounts,
      [emoji]: (prefs.usageCounts[emoji] ?? 0) + 1,
    },
    hiddenShortcuts: prefs.hiddenShortcuts.filter((x) => x !== emoji),
  };
}

export function toggleFavoriteEmoji(prefs: UserEmojiPrefs, emoji: string): UserEmojiPrefs {
  if (!emoji) return prefs;
  const exists = prefs.favorites.includes(emoji);
  return {
    ...prefs,
    favorites: exists
      ? prefs.favorites.filter((x) => x !== emoji)
      : [emoji, ...prefs.favorites].slice(0, 24),
    hiddenShortcuts: exists ? prefs.hiddenShortcuts : prefs.hiddenShortcuts.filter((x) => x !== emoji),
  };
}

export function removeEmojiShortcut(prefs: UserEmojiPrefs, emoji: string): UserEmojiPrefs {
  if (!emoji) return prefs;
  return {
    ...prefs,
    favorites: prefs.favorites.filter((x) => x !== emoji),
    hiddenShortcuts: prefs.hiddenShortcuts.includes(emoji)
      ? prefs.hiddenShortcuts
      : [...prefs.hiddenShortcuts, emoji],
  };
}

/**
 * Returns personalized bottom reaction bar shortcuts:
 * 1. User favorites (in pinned order)
 * 2. Most-used emojis (both Unicode and server emojis)
 * 3. Active server emojis & remaining defaults (excluding user-removed shortcuts)
 */
export function buildPersonalizedReactionBar(
  prefs: UserEmojiPrefs,
  serverEmojis: DiscordCustomEmoji[],
  maxItems = 14
): { emoji: string; isFavorite: boolean; usageCount: number }[] {
  const hidden = new Set(prefs.hiddenShortcuts);
  const serverMarkups = serverEmojis.map((e) => e.markup);
  const pool = Array.from(
    new Set<string>([
      ...prefs.favorites,
      ...Object.keys(prefs.usageCounts),
      ...DEFAULT_REACTION_SHORTCUTS,
      ...serverMarkups.slice(0, 6),
    ])
  ).filter((item) => !hidden.has(item));

  pool.sort((a, b) => {
    const aFav = prefs.favorites.includes(a) ? 1 : 0;
    const bFav = prefs.favorites.includes(b) ? 1 : 0;
    if (aFav !== bFav) return bFav - aFav;
    if (aFav && bFav) {
      return prefs.favorites.indexOf(a) - prefs.favorites.indexOf(b);
    }
    const aUse = prefs.usageCounts[a] ?? 0;
    const bUse = prefs.usageCounts[b] ?? 0;
    if (aUse !== bUse) return bUse - aUse;
    return 0;
  });

  return pool.slice(0, maxItems).map((emoji) => ({
    emoji,
    isFavorite: prefs.favorites.includes(emoji),
    usageCount: prefs.usageCounts[emoji] ?? 0,
  }));
}
