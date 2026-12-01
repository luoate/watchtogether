// Input sanitization helpers extracted from App.jsx.
// All functions are pure and fully testable without a browser or React.

import { MAX_FEED_BATCH, MAX_QUEUE_ITEMS, cleanFeedItem } from '@wt/shared';

import {
  MAX_SEARCH_QUERY,
  PREFETCH_TARGET_SECONDS,
  PREFETCH_MIN_START_SECONDS,
} from './constants.js';

export { MAX_SEARCH_QUERY, PREFETCH_TARGET_SECONDS, PREFETCH_MIN_START_SECONDS };

/** Feed items arrive inside encrypted room messages, but the sender is still an
 *  untrusted room member. This sanitizer validates a raw video item and strips
 *  it down to the fields the room protocol uses.
 *
 *  Returns null when the item has no playable video variants or an invalid ID.
 *  Only direct X CDN video URLs and pbs.twimg.com posters are accepted —
 *  cleanFeedItem is the shared implementation of that allowlist.
 *
 *  @param {*} raw  Any value from a decrypted envelope
 *  @returns {object|null} */
export function sanitizeItem(raw) {
  return cleanFeedItem(raw);
}

/** Apply sanitizeItem to each element of an array.
 *  Duplicates (by ID) are dropped; output is capped at `limit`. */
export function sanitizeItems(list, limit = MAX_FEED_BATCH) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const item = sanitizeItem(raw);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

/** Recommendation results go through the same item sanitizer as feed/search
 *  results, plus a source-tag cleanup. The source kind label is validated
 *  against an allowlist so it can never become markup. */
export function sanitizeRecommendationItems(list, limit) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const item = sanitizeItem(raw);
    if (!item || seen.has(item.id)) continue;
    const kind = ['interest', 'related', 'explore', 'account'].includes(raw?.recommendSource?.kind)
      ? raw.recommendSource.kind
      : '';
    if (kind) {
      item.recommendSource = {
        kind,
        topic: String(raw.recommendSource.topic || '')
          .replace(/[\u0000-\u001f\u007f]/g, ' ')
          .slice(0, 40),
      };
    }
    seen.add(item.id);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tweet ID extraction
// ---------------------------------------------------------------------------

/** Parse tweet IDs from free-form text (bulk paste, one per line).
 *  Recognizes:
 *    - https://x.com/<user>/status/<id>[/video/1][?s=20]
 *    - /status/<id> anywhere in a token
 *    - bare numeric IDs 5–25 digits
 *  Returns up to MAX_FEED_BATCH unique IDs, preserving first-seen order. */
export function extractTweetIds(text) {
  const ids = [];
  for (const token of String(text || '').split(/[\s,，;；]+/)) {
    const match = token.match(/\/status\/(\d{5,25})/) || token.match(/^(\d{5,25})$/);
    if (match?.[1]) ids.push(match[1]);
  }
  return [...new Set(ids)].slice(0, MAX_FEED_BATCH);
}

// ---------------------------------------------------------------------------
// Queue helpers
// ---------------------------------------------------------------------------

/** Add incoming items to the tail of the current queue.
 *  Identifies items by their ID; a duplicate anywhere in the current queue
 *  silences one incoming copy. The combined length cannot exceed MAX_QUEUE_ITEMS.
 *
 *  This is a simple append, unlike insertQueue which positions by afterId.
 *  Used by MSG.ITEM and MSG.AGENT_ERROR handlers where position is fixed. */
export function mergeQueue(current, incoming, maxItems = MAX_QUEUE_ITEMS) {
  const seen = new Set(current.map((item) => item.id));
  const cap = Math.min(200, Math.max(20, Math.floor(Number(maxItems) || MAX_QUEUE_ITEMS)));
  const next = [...current];
  for (const item of incoming) {
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    if (next.length >= cap) break;
    next.push(item);
  }
  return next;
}

/** Replace entries by ID instead of dropping the incoming copy — a re-resolved
 *  item carries fresh CDN URLs that must win over the dead ones already in the
 *  queue. Order and selection index are preserved; unknown items append. */
export function replaceQueueItems(current, incoming, maxItems = MAX_QUEUE_ITEMS) {
  const cap = Math.min(200, Math.max(20, Math.floor(Number(maxItems) || MAX_QUEUE_ITEMS)));
  const byId = new Map();
  for (const raw of Array.isArray(incoming) ? incoming : []) {
    const item = sanitizeItem(raw);
    if (item) byId.set(item.id, item);
  }
  if (!byId.size) return current;
  let appended = [];
  const next = current.map((entry) => {
    const fresh = byId.get(entry.id);
    if (!fresh) return entry;
    byId.delete(entry.id);
    return fresh;
  });
  if (byId.size) {
    appended = [...byId.values()];
    if (next.length + appended.length > cap) appended = [];
    else next.push(...appended);
  }
  return next;
}
