// Follows are private to an account. Unlike favorites they never enter a room:
// the list mirrors to this browser, syncs as encrypted account library
// ciphertext, and is read back through a page → extension channel.
//
// The pure parts live in @wt/shared so the extension's feed fetch and the
// Node checks exercise exactly the same normalization and merge rules.

import {
  FOLLOWS_LIMIT,
  cleanFollowFeed,
  cleanFollows,
  followKey,
  mergeFollows,
  removeFollow,
  toggleFollow,
} from '@wt/shared';

const STORAGE_PREFIX = 'wt:follows:v1:';
const FEED_PREFIX = 'wt:followfeed:v1:';

export { FOLLOWS_LIMIT, cleanFollows, mergeFollows, removeFollow, toggleFollow };

function storageKey(userId) {
  return `${STORAGE_PREFIX}${userId}`;
}

export function loadFollows(userId) {
  try {
    return cleanFollows(JSON.parse(localStorage.getItem(storageKey(userId)) || '[]'));
  } catch {
    return [];
  }
}

export function persistFollows(userId, follows) {
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(cleanFollows(follows)));
    return true;
  } catch {
    // Full or unavailable storage: the caller keeps the list in memory instead.
    return false;
  }
}

export function followHandleSet(follows) {
  return new Set((Array.isArray(follows) ? follows : []).map((entry) => followKey(entry)).filter(Boolean));
}

// The last refresh written by any device that runs the extension. Other devices
// (phones have no extension) read it from here and from the account library.
export function loadFollowFeedCache(userId) {
  try {
    return cleanFollowFeed(JSON.parse(localStorage.getItem(`${FEED_PREFIX}${userId}`) || 'null'));
  } catch {
    return cleanFollowFeed(null);
  }
}

export function persistFollowFeedCache(userId, cache) {
  try {
    localStorage.setItem(`${FEED_PREFIX}${userId}`, JSON.stringify(cleanFollowFeed(cache)));
    return true;
  } catch {
    return false;
  }
}

// Round-robin position survives a reload, so a refresh after reopening the tab
// continues where the last one stopped instead of always starting over.
export function loadFollowCursor(userId) {
  try {
    return Math.max(0, Number(localStorage.getItem(`wt:follows:cursor:${userId}`)) || 0);
  } catch {
    return 0;
  }
}

export function saveFollowCursor(userId, cursor) {
  try {
    localStorage.setItem(`wt:follows:cursor:${userId}`, String(Math.max(0, Number(cursor) || 0)));
  } catch {
    // Best effort; losing the cursor only changes which authors go first.
  }
}
