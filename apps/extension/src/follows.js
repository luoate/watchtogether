// Followed authors/channels across X and YouTube. Pure functions shared by the
// page (storage, panel) and the extension (feed fetch). A follow is only ever a
// handle/channelId plus the bookkeeping needed to tell "new since last check"
// apart from "seen before"; nothing here touches the room.

import { cleanFeedItem, isValidItemId } from './media.js';
export { cleanFeedItem };

export const FOLLOWS_LIMIT = 50;
// X's search parser accepts a handful of from: clauses per query. Four keeps
// the query short enough for the page's 500-character limit with long handles.
export const FOLLOW_QUERY_BATCH = 4;
export const FOLLOW_QUERY_MAX = 480;
// One refresh asks for this many authors; the rest wait for the next round.
export const FOLLOW_FETCH_MAX = 8;
// One author's refresh page: the newest ten, then ten older on the next click.
export const FOLLOW_PAGE_SIZE = 10;
// The extension walks at most this many SearchTimeline pages to fill a page.
export const FOLLOW_PAGE_MAX_PAGES = 4;
// Ids a paging request may exclude (several pages of previously shown videos).
export const FOLLOW_EXCLUDE_MAX = 40;
export const FOLLOW_CURSOR_MAX = 4000;
export const FOLLOW_ITEMS_PER_HANDLE = FOLLOW_PAGE_SIZE;

const HANDLE_RE = /^[A-Za-z0-9_]{1,30}$/;
const YT_CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{20,30}$/;
const YT_HANDLE_RE = /^[A-Za-z0-9_.-]{3,30}$/;
// First path segments that are site features, not accounts.
const RESERVED = new Set([
  'i', 'home', 'explore', 'search', 'settings', 'notifications', 'messages',
  'compose', 'login', 'logout', 'signup', 'tos', 'privacy', 'hashtag', 'intent',
  'share', 'about', 'jobs', 'download',
]);

// Accepts `@alice`, `alice`, `https://x.com/alice`, `x.com/alice/video/1`.
// Returns the handle with its original casing, or '' when it is not one.
export function normalizeHandle(value) {
  let text = String(value || '').trim().replace(/^@+/, '');
  if (!text) return '';
  if (/^(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com\//i.test(text)) {
    let url;
    try {
      url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    } catch {
      return '';
    }
    if (!/(^|\.)(x|twitter)\.com$/i.test(url.hostname)) return '';
    const first = url.pathname.split('/').filter(Boolean)[0] || '';
    text = first;
  }
  if (!HANDLE_RE.test(text)) return '';
  if (RESERVED.has(text.toLowerCase())) return '';
  return text;
}

export function normalizeYouTubeChannelId(value) {
  const text = String(value || '').trim();
  return YT_CHANNEL_ID_RE.test(text) ? text : '';
}

export function normalizeYouTubeHandle(value) {
  const text = String(value || '').trim().replace(/^@+/, '');
  return YT_HANDLE_RE.test(text) ? text : '';
}

// Parse user input or URL into `{ platform, handle, channelId }` or null.
export function parseFollowInput(value, { defaultPlatform = 'x' } = {}) {
  const raw = String(value || '').trim();
  if (!raw) return null;

  // Explicit YouTube URL: youtube.com/@Handle or youtube.com/channel/UC...
  if (/^(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\//i.test(raw)) {
    let url;
    try {
      url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    } catch {
      return null;
    }
    if (!/(^|\.)youtube\.com$/i.test(url.hostname)) return null;
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0]?.startsWith('@')) {
      const handle = normalizeYouTubeHandle(parts[0]);
      return handle ? { platform: 'youtube', handle, channelId: '' } : null;
    }
    if (parts[0] === 'channel' && parts[1]) {
      const channelId = normalizeYouTubeChannelId(parts[1]);
      return channelId ? { platform: 'youtube', handle: '', channelId } : null;
    }
    return null;
  }

  // Bare UC... channel ID.
  const bareChannelId = normalizeYouTubeChannelId(raw);
  if (bareChannelId) {
    return { platform: 'youtube', handle: '', channelId: bareChannelId };
  }

  // Explicit X/Twitter URL always resolves to X.
  if (/^(?:https?:\/\/)?(?:www\.)?(?:x|twitter)\.com\//i.test(raw)) {
    const handle = normalizeHandle(raw);
    return handle ? { platform: 'x', handle, channelId: '' } : null;
  }

  if (defaultPlatform === 'youtube') {
    const handle = normalizeYouTubeHandle(raw);
    return handle ? { platform: 'youtube', handle, channelId: '' } : null;
  }

  const handle = normalizeHandle(raw);
  return handle ? { platform: 'x', handle, channelId: '' } : null;
}

// Handles are case-insensitive on X; this is the dedupe key.
export function handleKey(value) {
  return normalizeHandle(value).toLowerCase();
}

// Cross-platform dedupe key: X keeps `handle.toLowerCase()`, YouTube uses `yt:<id|handle>`.
export function followKey(entry) {
  if (!entry) return '';
  if (typeof entry === 'string') {
    const lower = entry.trim().toLowerCase();
    if (lower.startsWith('yt:')) return lower.slice(3) ? lower : '';
    return handleKey(entry);
  }
  if (entry.platform === 'youtube' || normalizeYouTubeChannelId(entry.channelId)) {
    const id = (normalizeYouTubeChannelId(entry.channelId) || normalizeYouTubeHandle(entry.handle)).toLowerCase();
    return id ? `yt:${id}` : '';
  }
  return handleKey(entry.handle);
}

function cleanText(value, max) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, max);
}

function timestamp(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function itemId(value) {
  const id = String(value || '');
  return isValidItemId(id) ? id : '';
}

function cleanAvatar(value) {
  const avatar = String(value || '');
  if (/^https:\/\/pbs\.twimg\.com\//.test(avatar)) return avatar;
  if (/^https:\/\/yt3\.(?:ggpht|googleusercontent)\.com\//.test(avatar)) return avatar;
  return '';
}

export function cleanFollow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const channelId = normalizeYouTubeChannelId(raw.channelId);
  const isYouTube = raw.platform === 'youtube' || Boolean(channelId);
  if (isYouTube) {
    const handle = normalizeYouTubeHandle(raw.handle);
    if (!channelId && !handle) return null;
    return {
      platform: 'youtube',
      handle,
      channelId,
      name: cleanText(raw.name, 60),
      avatar: cleanAvatar(raw.avatar),
      addedAt: timestamp(raw.addedAt),
      lastCheckedAt: timestamp(raw.lastCheckedAt),
      lastItemId: itemId(raw.lastItemId),
      muted: raw.muted === true,
    };
  }
  const handle = normalizeHandle(raw.handle);
  if (!handle) return null;
  return {
    handle,
    name: cleanText(raw.name, 60),
    avatar: cleanAvatar(raw.avatar),
    addedAt: timestamp(raw.addedAt),
    lastCheckedAt: timestamp(raw.lastCheckedAt),
    lastItemId: itemId(raw.lastItemId),
    muted: raw.muted === true,
  };
}

export function cleanFollows(list, limit = FOLLOWS_LIMIT) {
  const cap = Math.min(200, Math.max(10, Math.floor(Number(limit) || FOLLOWS_LIMIT)));
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const entry = cleanFollow(raw);
    if (!entry) continue;
    const key = followKey(entry);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
    if (out.length >= cap) break;
  }
  return out;
}

function earlier(a, b) {
  const values = [a, b].filter((v) => v > 0);
  return values.length ? Math.min(...values) : 0;
}

// Merge used when the account library arrives from another device. The local
// order wins; per-handle progress takes the newer value from either device so a
// refresh on one device is not undone by another.
export function mergeFollows(primary, secondary) {
  const out = [];
  const index = new Map();
  for (const raw of [
    ...(Array.isArray(primary) ? primary : []),
    ...(Array.isArray(secondary) ? secondary : []),
  ]) {
    const entry = cleanFollow(raw);
    if (!entry) continue;
    const key = followKey(entry);
    const current = index.get(key);
    if (!current) {
      index.set(key, entry);
      out.push(entry);
      continue;
    }
    current.addedAt = earlier(current.addedAt, entry.addedAt);
    current.name = current.name || entry.name;
    current.handle = current.handle || entry.handle;
    if (entry.channelId && !current.channelId) current.channelId = entry.channelId;
    current.avatar = current.avatar || entry.avatar;
    current.muted = current.muted && entry.muted;
    if (entry.lastCheckedAt > current.lastCheckedAt) {
      current.lastCheckedAt = entry.lastCheckedAt;
      current.lastItemId = entry.lastItemId || current.lastItemId;
    } else if (entry.lastCheckedAt === current.lastCheckedAt
      && compareIds(entry.lastItemId, current.lastItemId) > 0) {
      current.lastItemId = entry.lastItemId;
    }
  }
  return out;
}

export function toggleFollow(follows, raw, limit = FOLLOWS_LIMIT) {
  const cap = Math.min(200, Math.max(10, Math.floor(Number(limit) || FOLLOWS_LIMIT)));
  const list = Array.isArray(follows) ? follows : [];
  const entry = cleanFollow({ ...raw, addedAt: raw?.addedAt || Date.now() });
  if (!entry) return { follows: list, added: false, changed: false, reason: 'invalid' };
  const key = followKey(entry);
  if (list.some((f) => followKey(f) === key)) {
    return {
      follows: list.filter((f) => followKey(f) !== key),
      added: false,
      changed: true,
    };
  }
  if (list.length >= cap) {
    return { follows: list, added: false, changed: false, reason: 'full' };
  }
  return { follows: [entry, ...list], added: true, changed: true };
}

export function removeFollow(follows, target) {
  const key = followKey(target);
  if (!key) return Array.isArray(follows) ? follows : [];
  return (Array.isArray(follows) ? follows : [])
    .filter((entry) => followKey(entry) !== key);
}

// Order-authoritative comparison for tweet ids (Twitter ids are snowflakes:
// more digits first, then lexicographic within the same length). Non-numeric
// ids (e.g. `yt:...`) compare equal so stable sorts preserve feed order.
export function compareIds(a, b) {
  const x = /^\d{5,25}$/.test(String(a || '')) ? String(a) : '';
  const y = /^\d{5,25}$/.test(String(b || '')) ? String(b) : '';
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  if (x.length !== y.length) return x.length - y.length;
  return x < y ? -1 : x > y ? 1 : 0;
}

export function followQuery(handles) {
  const list = (Array.isArray(handles) ? handles : [])
    .map(normalizeHandle)
    .filter(Boolean);
  if (!list.length) return '';
  if (list.length === 1) return `from:${list[0]} filter:videos`;
  return `(${list.map((h) => `from:${h}`).join(' OR ')}) filter:videos`;
}

// Splits the refresh batch into queries X will parse. Length is checked against
// the real query string so a few 30-character handles cannot silently truncate.
export function followQueryBatches(handles) {
  const batches = [];
  let current = [];
  for (const handle of (Array.isArray(handles) ? handles : []).map(normalizeHandle).filter(Boolean)) {
    const next = [...current, handle];
    const tooLong = current.length > 0
      && (next.length > FOLLOW_QUERY_BATCH || followQuery(next).length > FOLLOW_QUERY_MAX);
    if (tooLong) {
      batches.push(current);
      current = [handle];
    } else {
      current = next;
    }
  }
  if (current.length) batches.push(current);
  return batches;
}

// Groups raw search items by requested author, newest first, up to `perHandle`.
// Authors with no result keep an empty list so the panel can say so.
export function groupFollowItems(items, handles, perHandle = FOLLOW_ITEMS_PER_HANDLE) {
  const wanted = new Map();
  for (const raw of Array.isArray(handles) ? handles : []) {
    const handle = normalizeHandle(raw);
    if (handle) wanted.set(handle.toLowerCase(), handle);
  }
  const groups = new Map([...wanted.keys()].map((key) => [key, []]));
  for (const item of Array.isArray(items) ? items : []) {
    const key = handleKey(item?.screenName || item?.handle);
    if (!key || !groups.has(key)) continue;
    if (!itemId(item?.id)) continue;
    groups.get(key).push(item);
  }
  const out = [];
  for (const [key, list] of groups) {
    const seen = new Set();
    const picked = [];
    for (const item of list.sort((a, b) => compareIds(b.id, a.id))) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      picked.push(item);
      if (picked.length >= perHandle) break;
    }
    out.push({ handle: wanted.get(key), items: picked });
  }
  return out;
}

// One page for one author: the items the panel has not shown yet, newest first.
// `exclude` holds ids from earlier batches of the same session, so a paging
// request that has to refetch a page never repeats a card.
export function pageFollowItems(items, exclude, limit = FOLLOW_PAGE_SIZE) {
  const blocked = new Set();
  for (const raw of Array.isArray(exclude) ? exclude : []) {
    const id = itemId(raw);
    if (id) blocked.add(id);
  }
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(items) ? [...items] : []) {
    const id = itemId(item?.id);
    if (!id || blocked.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(item);
  }
  out.sort((a, b) => compareIds(b.id, a.id));
  return out.slice(0, limit);
}

// Where one author's next refresh starts. Only a finished pager (or none) goes
// back to the newest page; a pager that still has videos on its current page
// refetches that page and excludes the ids already shown. The cursor is empty
// exactly when the extension used up the current page's unseen videos, so it
// must not by itself mean "start over".
export function followPageRequest(pager) {
  if (!pager || pager.exhausted === true) return { restart: true, cursor: '', exclude: [] };
  const cursor = typeof pager.cursor === 'string' ? pager.cursor.slice(0, FOLLOW_CURSOR_MAX) : '';
  const exclude = [];
  const seen = new Set();
  for (const raw of Array.isArray(pager.shown) ? pager.shown : []) {
    const id = itemId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    exclude.push(id);
    if (exclude.length >= FOLLOW_EXCLUDE_MAX) break;
  }
  return { restart: false, cursor, exclude };
}

// ---------------------------------------------------------------------------
// Refresh cache. Only a device that runs the extension can ask X, so it writes
// the result here and every other device reads it from the encrypted account
// library. The cache is derived data: "new" is still measured per device
// against that device's own lastItemId.
// ---------------------------------------------------------------------------

export const FOLLOW_FEED_CACHE_VERSION = 1;

function cleanFollowTarget(raw) {
  const channelId = normalizeYouTubeChannelId(raw?.channelId);
  const isYouTube = raw?.platform === 'youtube' || Boolean(channelId);
  if (isYouTube) {
    const handle = normalizeYouTubeHandle(raw?.handle);
    if (!channelId && !handle) return null;
    return { platform: 'youtube', handle, channelId };
  }
  const handle = normalizeHandle(raw?.handle);
  if (!handle) return null;
  return { platform: 'x', handle, channelId: '' };
}

export function cleanFollowFeed(raw) {
  const groups = [];
  const seen = new Set();
  for (const group of Array.isArray(raw?.groups) ? raw.groups : []) {
    const target = cleanFollowTarget(group);
    if (!target) continue;
    const key = followKey(target);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const items = [];
    const ids = new Set();
    for (const candidate of Array.isArray(group.items) ? group.items : []) {
      const item = cleanFeedItem(candidate);
      if (!item || ids.has(item.id)) continue;
      ids.add(item.id);
      items.push(item);
      if (items.length >= FOLLOW_ITEMS_PER_HANDLE) break;
    }
    const base = target.platform === 'youtube'
      ? { platform: 'youtube', handle: target.handle, channelId: target.channelId }
      : { handle: target.handle };
    groups.push({ ...base, checkedAt: timestamp(group.checkedAt), items });
    if (groups.length >= FOLLOWS_LIMIT) break;
  }
  return {
    v: FOLLOW_FEED_CACHE_VERSION,
    updatedAt: timestamp(raw?.updatedAt),
    groups,
  };
}

// A new batch replaces the entries it covered and leaves the rest alone.
export function mergeFollowFeed(base, update) {
  const out = cleanFollowFeed(base);
  const incoming = cleanFollowFeed(update);
  const index = new Map(out.groups.map((group, at) => [followKey(group), at]));
  for (const group of incoming.groups) {
    const key = followKey(group);
    if (index.has(key)) {
      const at = index.get(key);
      if (group.checkedAt > out.groups[at].checkedAt) out.groups[at] = group;
    } else {
      index.set(key, out.groups.length);
      out.groups.push(group);
    }
  }
  out.updatedAt = Math.max(out.updatedAt, incoming.updatedAt);
  return out;
}

// ---------------------------------------------------------------------------
// Phone → computer refresh request. The request and its reply travel as room
// events, but only the sender's sealed payload carries handles; the room sees
// an opaque blob. These helpers validate the plaintext after decryption, so a
// malformed or replayed request cannot make the computer fetch anything else.
// ---------------------------------------------------------------------------

export const FOLLOW_REQUEST_VERSION = 1;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
// b64url of a 32-byte key: 43 characters, no padding.
const REPLY_KEY_RE = /^[A-Za-z0-9_-]{43}$/;

export function cleanFollowRequest(raw) {
  if (!raw || raw.v !== FOLLOW_REQUEST_VERSION) return null;
  const requestId = String(raw.requestId || '');
  if (!REQUEST_ID_RE.test(requestId)) return null;
  const replyKey = String(raw.replyKey || '');
  if (!REPLY_KEY_RE.test(replyKey)) return null;
  const handles = [];
  const seen = new Set();
  for (const candidate of Array.isArray(raw.handles) ? raw.handles : []) {
    const handle = normalizeHandle(candidate);
    if (!handle) continue;
    const key = handle.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    handles.push(handle);
    if (handles.length >= FOLLOW_FETCH_MAX) break;
  }
  const channels = [];
  const seenChannels = new Set();
  for (const candidate of Array.isArray(raw.channels) ? raw.channels : []) {
    const target = cleanFollowTarget(candidate);
    if (!target) continue;
    const key = followKey(target);
    if (!key || seenChannels.has(key)) continue;
    if (target.platform === 'x' && seen.has(key)) continue;
    seenChannels.add(key);
    channels.push(target);
    if (handles.length + channels.length >= FOLLOW_FETCH_MAX) break;
  }
  if (!handles.length && !channels.length) return null;

  // Paging fields. A request without them is the older "one batch" refresh.
  const cursor = typeof raw.cursor === 'string' ? raw.cursor.slice(0, FOLLOW_CURSOR_MAX) : '';
  const exclude = [];
  const excluded = new Set();
  for (const candidate of Array.isArray(raw.exclude) ? raw.exclude : []) {
    const id = itemId(candidate);
    if (!id || excluded.has(id)) continue;
    excluded.add(id);
    exclude.push(id);
    if (exclude.length >= FOLLOW_EXCLUDE_MAX) break;
  }
  const wanted = Math.floor(Number(raw.limit));
  const limit = Number.isFinite(wanted)
    ? Math.min(FOLLOW_PAGE_SIZE * 2, Math.max(1, wanted))
    : FOLLOW_PAGE_SIZE;
  return {
    v: FOLLOW_REQUEST_VERSION,
    requestId,
    handles,
    ...(channels.length ? { channels } : {}),
    replyKey,
    cursor,
    exclude,
    limit,
  };
}

// The decrypted reply as one page per author, including the cursor the next
// refresh continues from. A reply answering another request is discarded.
export function followPagingFromReply(raw, requestId) {
  if (!raw || raw.v !== FOLLOW_REQUEST_VERSION) return null;
  if (requestId && String(raw.requestId || '') !== requestId) return null;
  const fetchedAt = timestamp(raw.fetchedAt);
  if (!fetchedAt) return null;
  const groups = [];
  const seen = new Set();
  for (const group of Array.isArray(raw.groups) ? raw.groups : []) {
    const target = cleanFollowTarget(group);
    if (!target) continue;
    const key = followKey(target);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const items = [];
    const ids = new Set();
    for (const candidate of Array.isArray(group.items) ? group.items : []) {
      const item = cleanFeedItem(candidate);
      if (!item || ids.has(item.id)) continue;
      ids.add(item.id);
      items.push(item);
      if (items.length >= FOLLOW_PAGE_SIZE) break;
    }
    const base = target.platform === 'youtube'
      ? { platform: 'youtube', handle: target.handle, channelId: target.channelId }
      : { handle: target.handle };
    groups.push({
      ...base,
      items,
      cursor: typeof group.cursor === 'string' ? group.cursor.slice(0, FOLLOW_CURSOR_MAX) : '',
      exhausted: group.exhausted === true,
    });
    if (groups.length >= FOLLOWS_LIMIT) break;
  }
  return { fetchedAt, groups };
}

// The feed a device without the extension shows: the newest page stored in the
// account library by whichever device last fetched it.
export function feedStateFromCache(cache, follows) {
  const cleanedCache = cleanFollowFeed(cache);
  const byKey = new Map(
    cleanedCache.groups.map((group) => [followKey(group), group]),
  );
  const out = {};
  for (const entry of cleanFollows(follows)) {
    const key = followKey(entry);
    const group = byKey.get(key)
      || (entry.platform === 'youtube' && cleanedCache.groups.find((g) => g.platform === 'youtube'
        && ((entry.channelId && g.channelId === entry.channelId)
          || (entry.handle && g.handle.toLowerCase() === entry.handle.toLowerCase()))));
    if (!group) continue;
    out[key] = entry.platform === 'youtube'
      ? {
          platform: 'youtube',
          handle: entry.handle || group.handle,
          channelId: entry.channelId || group.channelId,
          items: group.items,
          checkedAt: group.checkedAt,
        }
      : {
          handle: entry.handle,
          items: group.items,
          checkedAt: group.checkedAt,
        };
  }
  return out;
}
