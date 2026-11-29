// Per-user "already recommended" memory shared by the web app, the extension
// and the room protocol. A Bloom filter is compact enough to broadcast to the
// other viewers in a room, while the local set keeps the most recent 1000
// entries in exact form for the user's own exclusions.
//
// Keys are platform-aware item ids ("189…" for X, "yt:<videoId>" for YouTube —
// see media.js). Media-URL keys only exist for X CDN paths; a YouTube id is
// unique across every surface it appears on, so it needs no secondary key.
import { isValidItemId, parseItemId } from './media.js';

export const SEEN_HISTORY_LIMIT = 1000;
export const SEEN_ID_LIMIT = 2500;
export const SEEN_BLOOM_BITS = 16384;
export const SEEN_BLOOM_HASHES = 7;
const SEEN_BLOOM_BYTES = Math.ceil(SEEN_BLOOM_BITS / 8);

export function mediaKey(item) {
  try {
    const url = new URL(item?.variants?.[0]?.url || '');
    const match = url.pathname.match(/\/(?:ext_tw_video|amplify_video|tweet_video)\/([^/]+)/);
    return match ? `media:${match[1]}` : `${url.hostname}${url.pathname}`;
  } catch { return ''; }
}

export function seenKeysForItem(item) {
  const keys = [];
  const id = String(item?.id ?? '');
  if (isValidItemId(id)) keys.push(id);
  const media = mediaKey(item);
  if (media) keys.push(`m:${media}`);
  return keys;
}

// Re-adding an existing key refreshes its position, so truncation drops the
// least recently recommended video instead of an arbitrary old one.
export function rememberSeenKeys(seen, keys, limit = SEEN_HISTORY_LIMIT) {
  let changed = false;
  for (const key of keys) {
    if (!key) continue;
    if (seen.has(key)) {
      seen.delete(key);
      seen.add(key);
    } else {
      seen.add(key);
      changed = true;
    }
  }
  while (seen.size > limit) {
    seen.delete(seen.values().next().value);
    changed = true;
  }
  return changed;
}

function hash32(value, seed) {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function bloomPositions(value, bits, hashes) {
  const first = hash32(value, 0x811c9dc5);
  const second = hash32(value, 0x9e3779b1) | 1;
  const positions = new Array(hashes);
  for (let index = 0; index < hashes; index += 1) {
    positions[index] = ((first + Math.imul(index, second)) >>> 0) % bits;
  }
  return positions;
}

export class BloomFilter {
  constructor(bytes = new Uint8Array(SEEN_BLOOM_BYTES), bits = SEEN_BLOOM_BITS, hashes = SEEN_BLOOM_HASHES) {
    this.bytes = bytes;
    this.bits = bits;
    this.hashes = hashes;
  }

  add(value) {
    const key = String(value ?? '');
    if (!key) return this;
    for (const position of bloomPositions(key, this.bits, this.hashes)) {
      this.bytes[position >> 3] |= 1 << (position & 7);
    }
    return this;
  }

  has(value) {
    const key = String(value ?? '');
    if (!key) return false;
    for (const position of bloomPositions(key, this.bits, this.hashes)) {
      if (!(this.bytes[position >> 3] & (1 << (position & 7)))) return false;
    }
    return true;
  }

  toBase64() {
    return bytesToBase64Url(this.bytes);
  }

  static fromBase64(value) {
    const bytes = base64UrlToBytes(value);
    if (!bytes || bytes.length !== SEEN_BLOOM_BYTES) return null;
    return new BloomFilter(bytes);
  }
}

export function buildSeenBloom(values) {
  const filter = new BloomFilter();
  for (const value of values || []) filter.add(value);
  return filter;
}

export function seenExclusionIds(values, extra = [], { platform = null } = {}) {
  const ids = [];
  for (const value of values || []) {
    if (typeof value !== 'string') continue;
    const parsed = parseItemId(value);
    if (!parsed) continue;
    if (platform && parsed.platform !== platform) continue;
    ids.push(value);
  }
  for (const value of extra || []) {
    if (typeof value !== 'string') continue;
    const parsed = parseItemId(value);
    if (!parsed) continue;
    if (platform && parsed.platform !== platform) continue;
    ids.push(value);
  }
  return [...new Set(ids)].slice(-SEEN_ID_LIMIT);
}

export function bytesToBase64Url(bytes) {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  if (typeof btoa === 'function') {
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  return Buffer.from(bytes).toString('base64url');
}

export function base64UrlToBytes(value) {
  const text = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
  if (!text || text.length > 4096) return null;
  const padded = text + '='.repeat((4 - (text.length % 4)) % 4);
  try {
    if (typeof atob === 'function') {
      const binary = atob(padded);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      return bytes;
    }
    return new Uint8Array(Buffer.from(padded, 'base64'));
  } catch {
    return null;
  }
}
