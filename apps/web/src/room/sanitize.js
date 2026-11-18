// Input sanitization helpers extracted from App.jsx.
// All functions are pure and fully testable without a browser or React.

import { MAX_FEED_BATCH, MAX_QUEUE_ITEMS } from '@wt/shared';

import {
  MAX_SEARCH_QUERY,
  PREFETCH_TARGET_SECONDS,
  PREFETCH_MIN_START_SECONDS,
} from './constants.js';

export { MAX_SEARCH_QUERY, PREFETCH_TARGET_SECONDS, PREFETCH_MIN_START_SECONDS };

// ---------------------------------------------------------------------------
// URL / host validation
// ---------------------------------------------------------------------------

/** True when url uses https:// and exactly matches the expected hostname.
 *  Used to allowlist X CDN video URLs and poster images from untrusted sources. */
export function isHttpsHost(url, hostname) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === hostname;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Sanitization
// ---------------------------------------------------------------------------

/** Validate and clamp an aspect ratio pair [width, height].
 *  Returns 0 when invalid, otherwise a value clamped to [0.33, 3]. */
export function sanitizeAspect(raw) {
  if (!Array.isArray(raw) || raw.length !== 2) return 0;
  const width = Number(raw[0]);
  const height = Number(raw[1]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 0;
  return Math.min(3, Math.max(0.33, width / height));
}

/** Feed items arrive inside encrypted room messages, but the sender is still an
 *  untrusted room member. This sanitizer validates a raw video item and strips
 *  it down to the fields the room protocol uses.
 *
 *  Returns null when the item has no playable video variants or an invalid ID.
 *  Only direct X CDN video URLs and pbs.twimg.com posters are accepted.
 *
 *  @param {*} raw  Any value from a decrypted envelope
 *  @returns {object|null} */
export function sanitizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '');
  if (!/^\d{5,25}$/.test(id)) return null;

  // De-duplicate by URL, keep highest bitrate, cap at 8 variants.
  const seen = new Set();
  const variants = (Array.isArray(raw.variants) ? raw.variants : [])
    .filter((variant) => typeof variant?.url === 'string' && isHttpsHost(variant.url, 'video.twimg.com'))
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
  return {
    id,
    handle: String(raw.handle || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 30),
    text: String(raw.text || '')
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .trim()
      .slice(0, 1000),
    poster: isHttpsHost(poster, 'pbs.twimg.com') ? poster : '',
    aspect: sanitizeAspect(raw.aspect),
    variants,
  };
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
    const kind = ['interest', 'related', 'explore'].includes(raw?.recommendSource?.kind)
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
export function mergeQueue(current, incoming) {
  const seen = new Set(current.map((item) => item.id));
  const next = [...current];
  for (const item of incoming) {
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    if (next.length >= MAX_QUEUE_ITEMS) break;
    next.push(item);
  }
  return next;
}