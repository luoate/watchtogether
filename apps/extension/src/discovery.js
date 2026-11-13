const LIMIT = 12;
const HISTORY_LIMIT = 1500;

export function mediaKey(item) {
  try {
    const url = new URL(item?.variants?.[0]?.url || '');
    const match = url.pathname.match(/\/(?:ext_tw_video|amplify_video|tweet_video)\/([^/]+)/);
    return match ? `media:${match[1]}` : `${url.hostname}${url.pathname}`;
  } catch { return ''; }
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
export async function discover({ fetchPage, convert, history = {}, excludeIds = [], cursor = '', seedId = '', random }) {
  const ids = new Set([...(history.ids || []), ...excludeIds, seedId]);
  const media = new Set(history.media || []);
  const seenCursors = new Set();
  let rawCount = 0;
  let next = cursor;
  let items = [];
  for (let page = 0; page < 2; page++) {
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
      pageIds.add(item.id);
      if (key) pageMedia.add(key);
      fresh.push(item);
    }
    next = typeof result.cursor === 'string' ? result.cursor : '';
    items = shuffle(fresh, random).slice(0, LIMIT);
    if (items.length || !next) break;
  }
  for (const item of items) {
    ids.add(item.id);
    const key = mediaKey(item);
    if (key) media.add(key);
  }
  return { items, rawCount, cursor: next,
    history: { ids: [...ids].filter(Boolean).slice(-HISTORY_LIMIT), media: [...media].slice(-HISTORY_LIMIT) } };
}
