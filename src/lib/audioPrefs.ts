export interface UserAudioPrefs {
  volume: number; // 0..1, default 1.0 (100%)
  muted: boolean; // default false
}

export type VolumeIconTier = 'muted' | 'low' | 'medium' | 'high';

const STORAGE_PREFIX = 'fc_audio_prefs:';
const ACTIVE_FALLBACK_KEY = 'fc_audio_prefs:active';

export function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.round(Math.min(1, Math.max(0, value)) * 100) / 100;
}

export function getVolumeIconTier(volume: number, muted: boolean): VolumeIconTier {
  const pct = Math.round(clampVolume(volume) * 100);
  if (muted || pct === 0) return 'muted';
  if (pct <= 30) return 'low';
  if (pct <= 70) return 'medium';
  return 'high';
}

export function loadUserAudioPrefs(uid: string): UserAudioPrefs {
  if (typeof window === 'undefined') {
    return { volume: 1, muted: false };
  }
  try {
    const raw =
      window.localStorage.getItem(`${STORAGE_PREFIX}${uid}`) ??
      window.localStorage.getItem(ACTIVE_FALLBACK_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<UserAudioPrefs>;
      const volume =
        typeof parsed.volume === 'number' ? clampVolume(parsed.volume) : 1;
      const muted = typeof parsed.muted === 'boolean' ? parsed.muted : false;
      return { volume, muted };
    }
    // Migrate legacy explicit preferences (ignore old hardcoded 0.85 default)
    const legacyVol = window.localStorage.getItem(`fc_user_volume:${uid}`);
    const legacyMuted = window.localStorage.getItem(`fc_user_muted:${uid}`);
    if ((legacyVol !== null && legacyVol !== '0.85') || legacyMuted === '1') {
      const volNum = legacyVol !== null && legacyVol !== '0.85' ? Number.parseFloat(legacyVol) : 1;
      return {
        volume: Number.isFinite(volNum) ? clampVolume(volNum) : 1,
        muted: legacyMuted === '1',
      };
    }
  } catch {
    // Ignore malformed storage entries
  }
  return { volume: 1, muted: false };
}

export function saveUserAudioPrefs(uid: string, prefs: UserAudioPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    const clean: UserAudioPrefs = {
      volume: clampVolume(prefs.volume),
      muted: Boolean(prefs.muted),
    };
    const serialized = JSON.stringify(clean);
    window.localStorage.setItem(`${STORAGE_PREFIX}${uid}`, serialized);
    window.localStorage.setItem(ACTIVE_FALLBACK_KEY, serialized);
  } catch {
    // Ignore storage quota errors
  }
}
