// Watched history ("看过"): the most recent videos this account actually
// watched, kept as full sanitized queue items so they can be replayed or
// requeued without contacting x.com again. Local-only by design — it is a
// browsing trail, not account data — so it never joins the encrypted library.
// Newest first, capped hard at 100 records.

import { cleanFeedItem, parseItemId } from '@wt/shared';

const STORAGE_PREFIX = 'wt:seen-history:v1:';
export const SEEN_HISTORY_LIMIT = 100;

function storageKey(userId) {
  return `${STORAGE_PREFIX}${userId}`;
}

function cleanEntry(raw, seenAt = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '');
  const parsed = parseItemId(id);
  if (!parsed) return null;
  if (parsed.platform !== 'x') {
    const item = cleanFeedItem({ ...raw, platform: parsed.platform });
    const at = seenAt || Number(raw.seenAt);
    return item && { ...item, seenAt: Number.isFinite(at) && at > 0 ? at : Date.now() };
  }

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

  const at = seenAt || Number(raw.seenAt);
  return {
    id,
    handle: String(raw.handle || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 30),
    text: String(raw.text || '')
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .trim()
      .slice(0, 300),
    poster: String(raw.poster || '').startsWith('https://pbs.twimg.com/')
      ? String(raw.poster)
      : '',
    aspect: Math.min(3, Math.max(0.33, Number(raw.aspect) || 16 / 9)),
    variants,
    seenAt: Number.isFinite(at) && at > 0 ? at : Date.now(),
  };
}

function cleanHistory(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const entry = cleanEntry(raw);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push(entry);
    if (out.length >= SEEN_HISTORY_LIMIT) break;
  }
  return out;
}

export function loadSeenHistory(userId) {
  try {
    return cleanHistory(JSON.parse(localStorage.getItem(storageKey(userId)) || '[]'));
  } catch {
    return [];
  }
}

export function persistSeenHistory(userId, history) {
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(cleanHistory(history)));
    return true;
  } catch {
    return false;
  }
}

// Replays get a fresh timestamp and move to the top; a re-watched video is
// by definition recently watched. Other entries keep their place — the list
// is ordered by watch time, not by insertion.
export function recordSeenHistory(history, item, seenAt = Date.now()) {
  const list = Array.isArray(history) ? history : [];
  const entry = cleanEntry(item, seenAt);
  if (!entry) return { history: list, changed: false };
  const rest = list
    .filter((past) => past.id !== entry.id)
    .sort((a, b) => (b.seenAt || 0) - (a.seenAt || 0));
  const merged = [entry, ...rest].slice(0, SEEN_HISTORY_LIMIT);
  const head = list[0];
  const changed = head?.id !== entry.id
    || head?.seenAt !== entry.seenAt
    || merged.length !== list.length;
  return { history: merged, changed };
}

export function clearSeenHistory(userId) {
  try {
    localStorage.removeItem(storageKey(userId));
  } catch {
    // Nothing to undo; the in-memory list is cleared by the caller.
  }
}
