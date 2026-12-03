import { useMemo, useState } from 'react';
import { Search, Sparkles, Star, X } from 'lucide-react';
import type { DiscordCustomEmoji } from '../types';
import { UNICODE_EMOJI_GROUPS, type UserEmojiPrefs } from '../lib/emojiPrefs';
import { EmojiGlyph } from './RichEmojiText';
import { resolveProxiedPath } from '../lib/discord';

interface EmojiPickerPopoverProps {
  prefs: UserEmojiPrefs;
  serverEmojis: DiscordCustomEmoji[];
  loadingServerEmojis?: boolean;
  onSelect: (emojiMarkup: string) => void;
  onToggleFavorite: (emojiMarkup: string) => void;
  onClose: () => void;
  title?: string;
}

export function EmojiPickerPopover({
  prefs,
  serverEmojis,
  loadingServerEmojis = false,
  onSelect,
  onToggleFavorite,
  onClose,
  title = 'Emojis & Server Stickers',
}: EmojiPickerPopoverProps) {
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<'top' | 'server' | 'unicode'>(
    serverEmojis.length > 0 ? 'server' : 'top'
  );

  const frequentList = useMemo(() => {
    const combined = Array.from(
      new Set<string>([...prefs.favorites, ...Object.keys(prefs.usageCounts)])
    );
    combined.sort((a, b) => {
      const aFav = prefs.favorites.includes(a) ? 1 : 0;
      const bFav = prefs.favorites.includes(b) ? 1 : 0;
      if (aFav !== bFav) return bFav - aFav;
      return (prefs.usageCounts[b] ?? 0) - (prefs.usageCounts[a] ?? 0);
    });
    return combined.slice(0, 24);
  }, [prefs.favorites, prefs.usageCounts]);

  const normalizedQuery = query.trim().toLowerCase();

  const filteredServerEmojis = useMemo(() => {
    if (!normalizedQuery) return serverEmojis;
    return serverEmojis.filter((e) => e.name.toLowerCase().includes(normalizedQuery));
  }, [normalizedQuery, serverEmojis]);

  const filteredUnicode = useMemo(() => {
    if (!normalizedQuery) return UNICODE_EMOJI_GROUPS;
    return UNICODE_EMOJI_GROUPS.map((g) => ({
      ...g,
      emojis: g.emojis.filter((em) => em.includes(normalizedQuery) || g.label.toLowerCase().includes(normalizedQuery)),
    })).filter((g) => g.emojis.length > 0);
  }, [normalizedQuery]);

  return (
    <div
      role="dialog"
      aria-label={title}
      onClick={(e) => e.stopPropagation()}
      className="w-[310px] max-w-[92vw] overflow-hidden rounded-2xl border-2 border-[#09090B] bg-[#16161C]/96 text-[#FFFDF8] shadow-[4px_4px_0px_#09090B] backdrop-blur-xl"
    >
      {/* Header */}
      <div className="flex items-center justify-between border-b border-white/10 px-3 py-2">
        <div className="flex items-center gap-1.5">
          <Sparkles className="h-3.5 w-3.5 text-[#E04332]" aria-hidden="true" />
          <span className="text-xs font-bold tracking-wide text-white/95">{title}</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close emoji picker"
          className="inline-flex h-6 w-6 items-center justify-center rounded-lg text-white/60 transition-colors hover:bg-white/10 hover:text-white"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Search */}
      <div className="border-b border-white/10 px-3 py-2">
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-white/45" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search emojis..."
            className="w-full rounded-lg border border-white/10 bg-white/5 py-1.5 pl-8 pr-3 text-xs text-white placeholder:text-white/40 focus:border-[#E04332] focus:outline-none"
          />
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-1 border-b border-white/10 px-2 py-1.5 text-[11px] font-semibold">
        <button
          type="button"
          onClick={() => setTab('top')}
          className={`rounded-lg px-2.5 py-1 transition-colors ${
            tab === 'top' ? 'bg-[#E04332] text-white' : 'text-white/65 hover:bg-white/10 hover:text-white'
          }`}
        >
          Favorites & Top
        </button>
        <button
          type="button"
          onClick={() => setTab('server')}
          className={`rounded-lg px-2.5 py-1 transition-colors ${
            tab === 'server' ? 'bg-[#E04332] text-white' : 'text-white/65 hover:bg-white/10 hover:text-white'
          }`}
        >
          Server ({serverEmojis.length})
        </button>
        <button
          type="button"
          onClick={() => setTab('unicode')}
          className={`rounded-lg px-2.5 py-1 transition-colors ${
            tab === 'unicode' ? 'bg-[#E04332] text-white' : 'text-white/65 hover:bg-white/10 hover:text-white'
          }`}
        >
          Standard
        </button>
      </div>

      {/* Body */}
      <div className="max-h-56 overflow-y-auto p-3">
        {tab === 'top' && (
          <div>
            {frequentList.length === 0 ? (
              <p className="py-5 text-center text-xs text-white/55">
                Star emojis or send reactions to build your personalized shortcut list.
              </p>
            ) : (
              <div className="grid grid-cols-6 gap-1.5">
                {frequentList.map((em) => {
                  const isFav = prefs.favorites.includes(em);
                  return (
                    <div key={em} className="group relative flex items-center justify-center">
                      <button
                        type="button"
                        onClick={() => onSelect(em)}
                        className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/5 transition-colors hover:bg-white/15"
                      >
                        <EmojiGlyph emoji={em} sizeClass="h-6 w-6" textClass="text-xl" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleFavorite(em);
                        }}
                        aria-label={isFav ? 'Remove from favorites' : 'Add to favorites'}
                        className={`absolute -right-0.5 -top-0.5 rounded-full bg-[#121217] p-0.5 transition-opacity ${
                          isFav ? 'opacity-100 text-[#F4B83A]' : 'opacity-0 text-white/50 group-hover:opacity-100'
                        }`}
                      >
                        <Star className={`h-2.5 w-2.5 ${isFav ? 'fill-current' : ''}`} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {tab === 'server' && (
          <div>
            {loadingServerEmojis ? (
              <p className="py-6 text-center text-xs text-white/60">Loading Discord server emojis...</p>
            ) : filteredServerEmojis.length === 0 ? (
              <p className="py-6 text-center text-xs leading-relaxed text-white/55">
                {serverEmojis.length === 0
                  ? 'No custom Discord server emojis available in this room context.'
                  : 'No matching server emojis found.'}
              </p>
            ) : (
              <div className="grid grid-cols-5 gap-1.5">
                {filteredServerEmojis.map((em) => {
                  const isFav = prefs.favorites.includes(em.markup);
                  return (
                    <div key={em.id} className="group relative flex items-center justify-center">
                      <button
                        type="button"
                        title={`:${em.name}:${em.animated ? ' (animated)' : ''}`}
                        onClick={() => onSelect(em.markup)}
                        className="flex h-11 w-11 items-center justify-center rounded-xl bg-white/5 transition-colors hover:bg-white/15"
                      >
                        <img
                          src={resolveProxiedPath(em.url)}
                          alt={`:${em.name}:`}
                          loading="lazy"
                          className="h-7 w-7 object-contain"
                        />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleFavorite(em.markup);
                        }}
                        aria-label={isFav ? `Unpin ${em.name}` : `Favorite ${em.name}`}
                        className={`absolute -right-0.5 -top-0.5 rounded-full bg-[#121217] p-0.5 transition-opacity ${
                          isFav ? 'opacity-100 text-[#F4B83A]' : 'opacity-0 text-white/50 group-hover:opacity-100'
                        }`}
                      >
                        <Star className={`h-2.5 w-2.5 ${isFav ? 'fill-current' : ''}`} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {tab === 'unicode' && (
          <div className="space-y-3">
            {filteredUnicode.map((group) => (
              <div key={group.id}>
                <p className="mb-1.5 text-[10px] font-bold uppercase tracking-wider text-white/45">
                  {group.label}
                </p>
                <div className="grid grid-cols-6 gap-1.5">
                  {group.emojis.map((em) => {
                    const isFav = prefs.favorites.includes(em);
                    return (
                      <div key={em} className="group relative flex items-center justify-center">
                        <button
                          type="button"
                          onClick={() => onSelect(em)}
                          className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/5 text-xl transition-colors hover:bg-white/15"
                        >
                          {em}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleFavorite(em);
                          }}
                          aria-label={isFav ? 'Unpin emoji' : 'Favorite emoji'}
                          className={`absolute -right-0.5 -top-0.5 rounded-full bg-[#121217] p-0.5 transition-opacity ${
                            isFav ? 'opacity-100 text-[#F4B83A]' : 'opacity-0 text-white/50 group-hover:opacity-100'
                          }`}
                        >
                          <Star className={`h-2.5 w-2.5 ${isFav ? 'fill-current' : ''}`} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
