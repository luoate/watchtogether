// Follow refresh for an always-online computer. It reads the followed authors'
// latest videos through the injected XProvider; nothing here touches a room.
//
// A refresh covers one author and one page: ten videos, newest first. The next
// refresh of the same author passes the cursor from the previous reply plus the
// ids already shown, so it moves to ten older videos instead of repeating them.

import {
  FOLLOW_EXCLUDE_MAX,
  FOLLOW_FETCH_MAX,
  FOLLOW_ITEMS_PER_HANDLE,
  FOLLOW_PAGE_MAX_PAGES,
  FOLLOW_PAGE_SIZE,
  compareIds,
  followQuery,
  followQueryBatches,
  groupFollowItems,
  isValidItemId,
  normalizeHandle,
  pageFollowItems,
} from '../shared.js';
import { youTubeFetchChannelVideos } from './youtube.js';

// One fetch step for one author page. UserMedia (the author's media timeline)
// gives exact chronology; X rotates its operation id, so search stays as the
// fallback for every refusal.
async function authorPageSource(xProvider, handle) {
  let first;
  try {
    first = await xProvider.userMedia({ handle, cursor: '' });
    return {
      via: 'timeline',
      async next(cursor) {
        return cursor ? xProvider.userMedia({ handle, cursor }) : first;
      },
    };
  } catch {
    return {
      via: 'search',
      async next(cursor) {
        return xProvider.searchVideos({
          query: followQuery([handle]),
          cursor,
          product: 'Latest',
        });
      },
    };
  }
}

// Same flat item shape the agent sends into a room, so the page can run its
// existing sanitizer and queue it without a second conversion.
export function toFollowItem(raw, filters = {}) {
  const id = String(raw?.id || '');
  if (!/^\d{5,25}$/.test(id)) return null;

  const durationMs = Number(raw?.video?.durationMs) || 0;
  if (filters.filterSensitive === true && raw?.sensitive === true) return null;
  if (filters.includeGifs === false && raw?.video?.isGif === true) return null;
  const minMs = Math.max(0, Number(filters.minDurationSeconds) || 0) * 1000;
  const maxMs = Math.max(0, Number(filters.maxDurationSeconds) || 0) * 1000;
  if (durationMs && minMs && durationMs < minMs) return null;
  if (durationMs && maxMs && durationMs > maxMs) return null;

  const seen = new Set();
  const variants = (Array.isArray(raw?.video?.variants) ? raw.video.variants : [])
    .filter((variant) => typeof variant?.url === 'string'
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

  const poster = String(raw?.video?.poster || '');
  const aspect = Array.isArray(raw?.video?.aspect) ? raw.video.aspect : null;
  const avatar = String(raw?.avatar || '');
  return {
    id,
    handle: String(raw?.screenName || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 30),
    name: String(raw?.name || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 60),
    avatar: avatar.startsWith('https://pbs.twimg.com/') ? avatar : '',
    // Line breaks are kept: the page shows the first line as the card title.
    text: String(raw?.text || '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ')
      .trim()
      .slice(0, 500),
    poster: poster.startsWith('https://pbs.twimg.com/') ? poster : '',
    aspect: aspect && Number.isFinite(Number(aspect[0])) && Number.isFinite(Number(aspect[1]))
      ? Number(aspect[0]) / Number(aspect[1])
      : 0,
    variants,
    createdAt: String(raw?.createdAt || '').slice(0, 40),
  };
}

function cleanHandles(raw) {
  const wanted = [];
  const seen = new Set();
  for (const candidate of Array.isArray(raw) ? raw : []) {
    const handle = normalizeHandle(candidate);
    if (!handle) continue;
    const key = handle.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    wanted.push(handle);
    if (wanted.length >= FOLLOW_FETCH_MAX) break;
  }
  return wanted;
}

// Walks timeline pages until the page holds `limit` unseen videos, the
// cursor runs out, or the page budget is spent. `cursor` in the result is where
// the next refresh continues; when it is empty the author has no older videos.
// The timeline path fails over to search for the whole page, so a refresh is
// never a mix of the two sources.
async function fetchAuthorPage(xProvider, handle, { cursor, exclude, limit, maxPages = FOLLOW_PAGE_MAX_PAGES, filters = {} } = {}, now) {
  const pageSize = Math.min(25, Math.max(1, Number(limit) || FOLLOW_PAGE_SIZE));
  const pageBudget = Math.min(8, Math.max(1, Math.floor(Number(maxPages) || FOLLOW_PAGE_MAX_PAGES)));
  const blocked = new Set();
  for (const raw of Array.isArray(exclude) ? exclude.slice(-FOLLOW_EXCLUDE_MAX) : []) {
    const id = String(raw || '');
    if (/^\d{5,25}$/.test(id)) blocked.add(id);
  }

  const collected = [];
  let cursorIn = typeof cursor === 'string' ? cursor.slice(0, 4000) : '';
  let resumeCursor = cursorIn;
  let exhausted = false;
  let via = 'timeline';

  for (let page = 0; page < pageBudget; page += 1) {
    let result;
    if (page === 0) {
      const source = await authorPageSource(xProvider, handle);
      via = source.via;
      result = await source.next(cursorIn);
    } else {
      result = await (via === 'timeline'
        ? xProvider.userMedia({ handle, cursor: cursorIn })
        : xProvider.searchVideos({ query: followQuery([handle]), cursor: cursorIn, product: 'Latest' }));
    }
    const items = [];
    for (const raw of result.items) {
      const item = toFollowItem(raw, filters);
      if (item) items.push(item);
    }
    const fresh = pageFollowItems(items, [...blocked], pageSize - collected.length);
    for (const item of fresh) {
      blocked.add(item.id);
      collected.push(item);
    }

    if (collected.length >= pageSize) {
      // The page is full. If the whole page was consumed, X's next cursor is
      // the right place to continue; otherwise this page still has unseen
      // videos and the next refresh must re-read it (excluded ids keep it from
      // repeating these cards).
      const available = pageFollowItems(items, [...blocked], Number.MAX_SAFE_INTEGER).length;
      const next = String(result.cursor || '');
      if (available === 0 && next) {
        resumeCursor = next;
      } else if (available === 0) {
        exhausted = true;
        resumeCursor = '';
      } else {
        resumeCursor = cursorIn;
      }
      break;
    }
    const next = String(result.cursor || '');
    if (!next || next === cursorIn) {
      exhausted = true;
      resumeCursor = '';
      break;
    }
    cursorIn = next;
    resumeCursor = next;
  }

  collected.sort((a, b) => compareIds(b.id, a.id));
  return {
    groups: [{ handle, items: collected, cursor: resumeCursor, exhausted }],
    fetchedAt: now(),
  };
}

// Older callers may still ask for several authors at once; each then gets one
// page from a single query. The panel only ever asks for one.
async function fetchAuthorBatch(xProvider, handles, now, filters = {}) {
  const collected = [];
  for (const batch of followQueryBatches(handles)) {
    const result = await xProvider.searchVideos({
      query: followQuery(batch),
      product: 'Latest',
    });
    for (const raw of result.items) {
      const item = toFollowItem(raw, filters);
      if (item) collected.push(item);
    }
  }
  const groups = groupFollowItems(collected, handles, FOLLOW_ITEMS_PER_HANDLE)
    .map((group) => ({
      handle: group.handle,
      items: group.items,
      cursor: '',
      exhausted: true,
    }));
  return { groups, fetchedAt: now() };
}

export function createFollowFeed({ xProvider, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  if (!xProvider) throw new Error('createFollowFeed requires an xProvider');

  async function fetchYouTubeChannelPage(channel, { cursor, exclude, limit, maxPages = FOLLOW_PAGE_MAX_PAGES, filters = {} } = {}) {
    const pageSize = Math.min(25, Math.max(1, Number(limit) || FOLLOW_PAGE_SIZE));
    const pageBudget = Math.min(4, Math.max(1, Math.floor(Number(maxPages) || FOLLOW_PAGE_MAX_PAGES)));
    const blocked = new Set();
    for (const raw of Array.isArray(exclude) ? exclude.slice(-FOLLOW_EXCLUDE_MAX) : []) {
      const id = String(raw || '');
      if (isValidItemId(id)) blocked.add(id);
    }

    const collected = [];
    let cursorIn = typeof cursor === 'string' ? cursor.slice(0, 4000) : '';
    let resumeCursor = cursorIn;
    let exhausted = false;
    let resolvedHandle = channel.handle || '';
    let resolvedChannelId = channel.channelId || '';

    for (let page = 0; page < pageBudget; page += 1) {
      let result;
      try {
        result = await youTubeFetchChannelVideos({
          handle: resolvedHandle,
          channelId: resolvedChannelId,
          cursor: cursorIn,
          fetchImpl,
          filters,
        });
      } catch (error) {
        if (collected.length > 0) {
          exhausted = true;
          resumeCursor = '';
          break;
        }
        throw error;
      }
      if (result.handle) resolvedHandle = result.handle;
      if (result.channelId) resolvedChannelId = result.channelId;

      const fresh = pageFollowItems(result.items, [...blocked], pageSize - collected.length);
      for (const item of fresh) {
        blocked.add(item.id);
        collected.push(item);
      }

      if (collected.length >= pageSize) {
        const available = pageFollowItems(result.items, [...blocked], Number.MAX_SAFE_INTEGER).length;
        const next = String(result.cursor || '');
        if (available === 0 && next) {
          resumeCursor = next;
        } else if (available === 0) {
          exhausted = true;
          resumeCursor = '';
        } else {
          resumeCursor = cursorIn;
        }
        break;
      }

      const next = String(result.cursor || '');
      if (!next || next === cursorIn) {
        exhausted = true;
        resumeCursor = '';
        break;
      }
      cursorIn = next;
      resumeCursor = next;
    }

    return {
      groups: [{
        platform: 'youtube',
        handle: resolvedHandle,
        channelId: resolvedChannelId,
        items: collected,
        cursor: resumeCursor,
        exhausted,
      }],
      fetchedAt: now(),
    };
  }

  async function fetchFollowFeed({ handles = [], channels = [], cursor, exclude, limit, maxPages = FOLLOW_PAGE_MAX_PAGES, filters = {} } = {}) {
    const ytChannels = [];
    const xHandlesRaw = [...(Array.isArray(handles) ? handles : [])];
    for (const ch of Array.isArray(channels) ? channels : []) {
      if (ch?.platform === 'youtube') ytChannels.push(ch);
      else if (ch?.handle) xHandlesRaw.push(ch.handle);
    }
    const wantedX = cleanHandles(xHandlesRaw);

    if (ytChannels.length === 1 && !wantedX.length) {
      return fetchYouTubeChannelPage(ytChannels[0], { cursor, exclude, limit, maxPages, filters });
    }

    const groups = [];
    if (wantedX.length === 1 && !ytChannels.length) {
      return fetchAuthorPage(xProvider, wantedX[0], { cursor, exclude, limit, maxPages, filters }, now);
    }
    if (wantedX.length) {
      const xRes = await fetchAuthorBatch(xProvider, wantedX, now, filters);
      groups.push(...xRes.groups);
    }
    for (const ch of ytChannels) {
      const ytRes = await fetchYouTubeChannelPage(ch, {
        limit: ytChannels.length === 1 && !wantedX.length ? limit : FOLLOW_ITEMS_PER_HANDLE,
        maxPages: 1,
        filters,
      });
      groups.push(...ytRes.groups);
    }
    return { groups, fetchedAt: now() };
  }
  return { fetchFollowFeed };
}
