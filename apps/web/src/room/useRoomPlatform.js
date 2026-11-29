// Room-wide playback-source preference ('x' | 'youtube'). It only decides
// where discovery (search, topics, "随便看看", recommendations) and bare-id
// parsing look next; the queue itself stays mixed-platform. Persisted per
// browser like the other wt:* preferences.
import { useCallback, useMemo, useState } from 'react';

const STORAGE_KEY = 'wt:platform';

function readStoredPlatform() {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'youtube' ? 'youtube' : 'x';
  } catch {
    return 'x';
  }
}

export function useRoomPlatform() {
  const [platform, setPlatform] = useState(readStoredPlatform);

  const selectPlatform = useCallback((next) => {
    const value = next === 'youtube' ? 'youtube' : 'x';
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
  }), [platform, selectPlatform]);
}
