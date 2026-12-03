import { Fragment } from 'react';
import { resolveProxiedPath } from '../lib/discord';

const DISCORD_EMOJI_TOKEN_RE = /<(a?):([a-zA-Z0-9_]{1,64}):([0-9]{15,22})>/g;

export function buildDiscordEmojiProxyUrl(id: string, animated: boolean, size = 64): string {
  const ext = animated ? 'gif' : 'png';
  const cdn = `https://cdn.discordapp.com/emojis/${id}.${ext}?size=${size}&quality=lossless`;
  return resolveProxiedPath(`/api/media/image?url=${encodeURIComponent(cdn)}`);
}

export function parseCustomEmojiToken(
  token: string
): { id: string; name: string; animated: boolean; url: string } | null {
  const m = token.trim().match(/^<(a?):([a-zA-Z0-9_]{1,64}):([0-9]{15,22})>$/);
  if (!m) return null;
  const animated = m[1] === 'a';
  const name = m[2];
  const id = m[3];
  return {
    id,
    name,
    animated,
    url: buildDiscordEmojiProxyUrl(id, animated, 96),
  };
}

export function EmojiGlyph({
  emoji,
  sizeClass = 'h-5 w-5',
  textClass = 'text-lg leading-none',
}: {
  emoji: string;
  sizeClass?: string;
  textClass?: string;
}) {
  const custom = parseCustomEmojiToken(emoji);
  if (custom) {
    return (
      <img
        src={custom.url}
        alt={`:${custom.name}:`}
        title={`:${custom.name}:`}
        draggable={false}
        className={`inline-block shrink-0 object-contain align-middle ${sizeClass}`}
      />
    );
  }
  return <span className={`inline-block leading-none select-none ${textClass}`}>{emoji}</span>;
}

export function RichEmojiText({
  text,
  emojiSizeClass = 'h-5 w-5',
}: {
  text: string;
  emojiSizeClass?: string;
}) {
  const parts: Array<{ type: 'text'; value: string } | { type: 'emoji'; id: string; name: string; animated: boolean }> = [];
  let lastIndex = 0;
  DISCORD_EMOJI_TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = DISCORD_EMOJI_TOKEN_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ type: 'text', value: text.slice(lastIndex, match.index) });
    }
    parts.push({
      type: 'emoji',
      animated: match[1] === 'a',
      name: match[2],
      id: match[3],
    });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    parts.push({ type: 'text', value: text.slice(lastIndex) });
  }

  if (parts.length === 0) {
    return <>{text}</>;
  }

  return (
    <>
      {parts.map((part, idx) =>
        part.type === 'text' ? (
          <Fragment key={idx}>{part.value}</Fragment>
        ) : (
          <img
            key={`${part.id}-${idx}`}
            src={buildDiscordEmojiProxyUrl(part.id, part.animated, 64)}
            alt={`:${part.name}:`}
            title={`:${part.name}:`}
            loading="lazy"
            draggable={false}
            className={`mx-0.5 inline-block object-contain align-text-bottom ${emojiSizeClass}`}
          />
        )
      )}
    </>
  );
}
