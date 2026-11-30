import { useState } from 'react';
import { Film } from 'lucide-react';

interface MediaPosterProps {
  src: string | null | undefined;
  alt: string;
  title?: string;
  className?: string;
  loading?: 'lazy' | 'eager';
}

export function MediaPoster({
  src,
  alt,
  title,
  className = '',
  loading = 'lazy',
}: MediaPosterProps) {
  const [failed, setFailed] = useState(false);

  if (!src || failed) {
    return (
      <div
        className={`flex flex-col items-center justify-center bg-[#F3ECDE] p-4 text-center text-[#1C1917] ${className}`}
        role="img"
        aria-label={alt}
      >
        <Film className="mb-2 h-8 w-8 text-[#57534E]" aria-hidden="true" />
        {title && (
          <span className="line-clamp-2 font-display text-xs font-semibold text-[#1C1917]">
            {title}
          </span>
        )}
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={className}
      loading={loading}
    />
  );
}
