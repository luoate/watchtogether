// Favorites are private to an account. They live in this browser as a cache
// and, when the account has a library key, also in the database as ciphertext
// shared by every room and device. Each entry is the already-sanitized queue
// item, so a favorite can be replayed or pushed into a room queue without
// contacting x.com again.

import { cleanFeedItem, parseItemId } from '@wt/shared';

const STORAGE_PREFIX = 'wt:favorites:v1:';
export const FAVORITES_LIMIT = 300;
// One encrypted room message is capped at 64 KiB. Leave room for the event
// wrapper and JSON punctuation. TextEncoder counts UTF-8 bytes, so Chinese
// text is measured by its real wire size instead of its character count.
const QUEUE_PAYLOAD_BYTES = 40_000;

const encoder = new TextEncoder();

function storageKey(userId) {
  return `${STORAGE_PREFIX}${userId}`;
}

function cleanItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '');
  const parsed = parseItemId(id);
  if (!parsed) return null;
  if (parsed.platform !== 'x') return cleanFeedItem({ ...raw, platform: parsed.platform });

  const seen = new Set();
  const variants = (Array.isArray(raw.variants) ? raw.variants : [])
    .filter((variant) => variant && typeof variant.url === 'string'
      && variant.url.startsWith('https://video.twimg.com/'))
    .filter((variant) => {
      if (seen.has(variant.url)) return false;
      seen.add(variant.url);
      return true;
    })
    .slice(0, 8)
    .map((variant) => ({
      url: variant.url,
      bitrate: Number(variant.bitrate) || 0,
      contentType: 'video/mp4',
    }))
    .sort((a, b) => b.bitrate - a.bitrate);
  if (!variants.length) return null;

  const poster = String(raw.poster || '');
  const aspect = Number(raw.aspect);
  return {
    id,
    handle: String(raw.handle || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 30),
    text: String(raw.text || '')
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .trim()
      .slice(0, 1000),
    poster: poster.startsWith('https://pbs.twimg.com/') ? poster : '',
    aspect: Number.isFinite(aspect) && aspect > 0 ? Math.min(3, Math.max(0.33, aspect)) : 0,
    variants,
  };
}

export function cleanFavorites(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const item = cleanItem(raw);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
    if (out.length >= FAVORITES_LIMIT) break;
  }
  return out;
}

// Merge used when the account library arrives from another device. Primary
// keeps its order and detail; entries only present in secondary are appended.
export function mergeFavorites(primary, secondary) {
  return cleanFavorites([
    ...(Array.isArray(primary) ? primary : []),
    ...(Array.isArray(secondary) ? secondary : []),
  ]);
}

export function loadFavorites(userId) {
  try {
    return cleanFavorites(JSON.parse(localStorage.getItem(storageKey(userId)) || '[]'));
  } catch {
    return [];
  }
}

export function persistFavorites(userId, favorites) {
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(cleanFavorites(favorites)));
    return true;
  } catch {
    // Full or unavailable storage: the caller keeps the list in memory instead.
    return false;
  }
}

export function favoriteIdSet(favorites) {
  return new Set((Array.isArray(favorites) ? favorites : []).map((item) => item.id));
}

// Adds or removes one item. The newest favorite takes the first slot so the
// list reads like a most-recently-saved shelf.
export function toggleFavorite(favorites, item) {
  const list = Array.isArray(favorites) ? favorites : [];
  const clean = cleanItem(item);
  if (!clean) return { favorites: list, added: false, changed: false };
  if (list.some((entry) => entry.id === clean.id)) {
    return {
      favorites: list.filter((entry) => entry.id !== clean.id),
      added: false,
      changed: true,
    };
  }
  return {
    favorites: [clean, ...list].slice(0, FAVORITES_LIMIT),
    added: true,
    changed: true,
  };
}

export function removeFavorite(favorites, id) {
  const list = Array.isArray(favorites) ? favorites : [];
  return list.filter((entry) => entry.id !== id);
}

// Packs favorites for one encrypted QUEUE_SET event. Stops before the
// ciphertext would exceed the room message limit; the caller reports how many
// were used. Items keep their order, so the shelf plays newest first.
export function favoriteQueueBatch(favorites, limit = 0) {
  const items = [];
  let bytes = 64;
  for (const item of Array.isArray(favorites) ? favorites : []) {
    if (!item) continue;
    const size = encoder.encode(JSON.stringify(item)).length + 1;
    if (bytes + size > QUEUE_PAYLOAD_BYTES) break;
    bytes += size;
    items.push(item);
    if (limit && items.length >= limit) break;
  }
  return items;
}
