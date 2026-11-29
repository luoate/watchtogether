// Room-wide playback-source preference ('x' | 'youtube' | 'mixed'). It only
// decides where discovery (search, topics, "随便看看", recommendations) and
// bare-id parsing look next; the queue itself stays mixed-platform. Persisted
// per browser like the other wt:* preferences.
import { useCallback, useMemo, useState } from 'react';

const STORAGE_KEY = 'wt:platform';
const PLATFORMS = new Set(['x', 'youtube', 'mixed']);

function readStoredPlatform() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return PLATFORMS.has(stored) ? stored : 'x';
  } catch {
    return 'x';
  }
}

export function useRoomPlatform() {
  const [platform, setPlatform] = useState(readStoredPlatform);

  const selectPlatform = useCallback((next) => {
    const value = PLATFORMS.has(next) ? next : 'x';
    setPlatform(value);
    try {
      localStorage.setItem(STORAGE_KEY, value);
    } catch {
      // Private browsing may refuse writes; the choice still holds for the
      // session.
    }
  }, []);

  return useMemo(() => ({
    platform,
    setPlatform: selectPlatform,
    isYouTube: platform === 'youtube',
    isMixed: platform === 'mixed',
  }), [platform, selectPlatform]);
}
