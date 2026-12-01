import {
  SEEN_HISTORY_LIMIT,
  isValidItemId,
  rememberSeenKeys,
  seenKeysForItem,
} from '@wt/shared';

const STORAGE_PREFIX = 'wt:seen:v1:';

function cap(seen) {
  while (seen.size > SEEN_HISTORY_LIMIT) seen.delete(seen.values().next().value);
  return seen;
}

export function cleanSeenKeys(values) {
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    if (typeof value !== 'string' || (!isValidItemId(value) && !value.startsWith('m:'))) continue;
    seen.delete(value);
    seen.add(value);
  }
  return cap(seen);
}

export function mergeSeenKeys(primary, secondary) {
  return cleanSeenKeys([
    ...(Array.isArray(primary) ? primary : [...(primary || [])]),
    ...(Array.isArray(secondary) ? secondary : [...(secondary || [])]),
  ]);
}

export function loadUserSeen(userId, roomId) {
  const seen = new Set();
  const key = `${STORAGE_PREFIX}${userId}`;
  try {
    const stored = JSON.parse(localStorage.getItem(key) || '[]');
    if (Array.isArray(stored)) for (const value of cleanSeenKeys(stored)) seen.add(value);
  } catch { /* A broken value only means this device starts without history. */ }
  // Older builds kept a room-wide list in sessionStorage. Move it into this
  // user's history once so upgrading does not immediately repeat those videos.
  try {
    const legacyKey = `wt:discovery:${roomId}`;
    const legacy = JSON.parse(sessionStorage.getItem(legacyKey) || '[]');
    if (Array.isArray(legacy)) {
      let migrated = false;
      for (const id of legacy) {
        if (typeof id === 'string' && /^\d{5,25}$/.test(id)) {
          seen.add(id);
          migrated = true;
        }
      }
      if (migrated) sessionStorage.removeItem(legacyKey);
    }
  } catch { /* Ignore unavailable session storage. */ }
  return cap(seen);
}

export function persistUserSeen(userId, seen) {
  try {
    localStorage.setItem(`${STORAGE_PREFIX}${userId}`, JSON.stringify([...seen]));
  } catch { /* The in-memory history still prevents repeats this session. */ }
}

export function rememberItems(seen, items) {
  let changed = false;
  for (const item of items || []) {
    if (rememberSeenKeys(seen, seenKeysForItem(item), SEEN_HISTORY_LIMIT)) changed = true;
  }
  return changed;
}
