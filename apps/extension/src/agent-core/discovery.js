import { mediaKey } from '../shared.js';

const LIMIT = 12;
const HISTORY_LIMIT = 1500;

export { mediaKey };

export function mulberry32(seed) {
  let value = seed >>> 0;
  return function random() {
    value += 0x6d2b79f5;
    let next = value;
    next = Math.imul(next ^ (next >>> 15), next | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle(items, random = Math.random) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

// History is shared by recommendation and keyword requests for one room.
// Advance through duplicate-only pages, but bound upstream traffic and latency.
// Limits come from the account's saved settings (with the historical defaults).
export async function discover({
  fetchPage, convert, history = {}, excludeIds = [], excludeFilters = [], cursor = '', seedId = '', random,
  limit = LIMIT, maxPages = 2, historyLimit = HISTORY_LIMIT,
}) {
  const pageLimit = Math.min(24, Math.max(4, Math.floor(Number(limit) || LIMIT)));
  const pageCap = Math.min(4, Math.max(1, Math.floor(Number(maxPages) || 2)));
  const historyCap = Math.min(5000, Math.max(300, Math.floor(Number(historyLimit) || HISTORY_LIMIT)));
  const ids = new Set([...(history.ids || []), ...excludeIds, seedId]);
  const media = new Set(history.media || []);
  const filters = excludeFilters.filter(filter => filter && typeof filter.has === 'function');
  const seenCursors = new Set();
  let rawCount = 0;
  let next = cursor;
  let items = [];
  for (let page = 0; page < pageCap; page++) {
    if (seenCursors.has(next)) break;
    seenCursors.add(next);
    const result = await fetchPage(next);
    rawCount += result.items.length;
    const pageIds = new Set(ids);
    const pageMedia = new Set(media);
    const fresh = [];
    for (const raw of result.items) {
      const item = convert(raw);
      if (!item || pageIds.has(item.id)) continue;
      const key = mediaKey(item);
      if (key && pageMedia.has(key)) continue;
      // Other people in the room share compact filters of what they have
      // already been shown, so neither viewer sees a repeated video.
      if (filters.some(filter => filter.has(item.id) || (key && filter.has(`m:${key}`)))) continue;
      pageIds.add(item.id);
      if (key) pageMedia.add(key);
      fresh.push(item);
    }
    next = typeof result.cursor === 'string' ? result.cursor : '';
    items = shuffle(fresh, random).slice(0, pageLimit);
    if (items.length || !next) break;
  }
  for (const item of items) {
    ids.add(item.id);
    const key = mediaKey(item);
    if (key) media.add(key);
  }
  return { items, rawCount, cursor: next,
    history: { ids: [...ids].filter(Boolean).slice(-historyCap), media: [...media].slice(-historyCap) } };
}
