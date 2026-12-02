import { parseItemId, parseSiteLink, parseShortLink } from '../shared.js';

// Short links (v.douyin.com, b23.tv, vm/vt.tiktok.com, tiktok.com/t/…) only
// resolve server-side via their 302 Location. A HEAD request pretending to be a
// link-unfolding crawler gets the redirect without any JS challenge — the same
// trick yt-dlp's TikTokVMIE uses with facebookexternalhit/1.1. Results live in
// memory for a day: a share link always points at the same video.
const TTL_MS = 24 * 60 * 60 * 1000;
const cache = new Map();

function remember(url, resolved) {
  if (cache.size > 500) cache.clear();
  cache.set(url, { resolved, at: Date.now() });
  return resolved;
}

export function isShortLink(token) {
  return Boolean(parseShortLink(token));
}

export async function expandShortLink(token, { fetchImpl = globalThis.fetch, signal } = {}) {
  const url = parseShortLink(token);
  if (!url) return null;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.resolved;
  const res = await fetchImpl(url, {
    method: 'HEAD',
    redirect: 'manual',
    credentials: 'omit',
    headers: { 'User-Agent': 'facebookexternalhit/1.1', Accept: '*/*' },
    signal: signal || AbortSignal.timeout(10_000),
  });
  // Some hosts 405 HEAD; a GET with the same UA behaves identically.
  let location = res.status === 301 || res.status === 302 ? res.headers.get('location') : null;
  if (!location) {
    const get = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      headers: { 'User-Agent': 'facebookexternalhit/1.1', Accept: 'text/html,*/*' },
      signal: AbortSignal.timeout(10_000),
    });
    location = get.status === 301 || get.status === 302 ? get.headers.get('location') : null;
    try { await get.body?.cancel(); } catch {}
  }
  if (!location) throw new Error('短链没有返回跳转地址，可能已过期或失效');
  return remember(url, new URL(location, url).toString());
}

// Turn an expanded redirect target back into a queue item id: either it is
// already parseable (douyin.com/video/<id>, bilibili.com/video/BV…), or strip
// tracking params and try again as a bare token.
export function itemIdFromExpandedUrl(url) {
  const direct = parseSiteLink(url);
  if (direct) return direct.id;
  const parsed = new URL(url);
  parsed.search = '';
  parsed.hash = '';
  return parseSiteLink(parsed.toString())?.id || null;
}
