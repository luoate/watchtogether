// Discovery follows this browser's preferred source. Queues can contain any supported site.
import { useCallback, useMemo, useState } from 'react';

import { SITE_NAMES } from '@wt/shared';

const STORAGE_KEY = 'wt:platform';
const PLATFORMS = new Set([...Object.keys(SITE_NAMES), 'mixed']);

function readStoredPlatform() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return PLATFORMS.has(stored) ? stored : 'mixed';
  } catch {
    return 'mixed';
  }
}

export function useRoomPlatform() {
  const [platform, setPlatform] = useState(readStoredPlatform);

  const selectPlatform = useCallback((next) => {
    const value = PLATFORMS.has(next) ? next : 'mixed';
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
