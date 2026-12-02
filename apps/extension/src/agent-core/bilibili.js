// Direct Bilibili web-interface search with WBI request signing (the pattern
// of yt-dlp's BilibiliBaseIE._get_wbi_key/_sign_wbi and its random buvid3
// anti-412 bootstrap). Anonymous access works: the nav endpoint hands out the
// two wbi key halves without login, and a fresh random buvid3 cookie avoids
// the -412 risk gate on search.
import { createHash, randomUUID } from 'node:crypto';

const NAV_URL = 'https://api.bilibili.com/x/web-interface/nav';
const SEARCH_URL = 'https://api.bilibili.com/x/web-interface/search/type';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const KEY_TTL_MS = 30 * 60_000;

// getMixinKey() from bilibili's wbi web js: reorder img_key + sub_key by this
// table and keep the first 32 characters.
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

let wbiCache = { key: '', at: 0, pending: null };

function fileName(url) {
  return String(url || '').split('/').pop()?.split('.')[0] || '';
}

async function fetchWbiKey(fetchImpl) {
  if (wbiCache.key && Date.now() - wbiCache.at < KEY_TTL_MS) return wbiCache.key;
  if (!wbiCache.pending) {
    // Assign the promise before any part of the body runs: a fetch that throws
    // synchronously would otherwise complete (and clear `pending`) before the
    // assignment below, permanently caching the rejection.
    const task = (async () => {
      const res = await fetchImpl(NAV_URL, {
        headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
        credentials: 'omit',
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) throw new Error('B站导航接口请求失败（HTTP ' + res.status + '）');
      const json = await res.json();
      const img = fileName(json?.data?.wbi_img?.img_url);
      const sub = fileName(json?.data?.wbi_img?.sub_url);
      if (!img || !sub) throw new Error('B站导航接口没有返回 wbi 密钥');
      const lookup = img + sub;
      const key = MIXIN_KEY_ENC_TAB.slice(0, 32).map(i => lookup[i] || '').join('').slice(0, 32);
      if (key.length < 32 || key.includes('undefined')) throw new Error('B站 wbi 密钥格式异常');
      wbiCache = { key, at: Date.now(), pending: null };
      return key;
    })();
    wbiCache.pending = task;
  }
  try {
    return await wbiCache.pending;
  } catch (error) {
    wbiCache.pending = null;
    throw error;
  }
}

// w_rid = md5(sorted query string + mixin key), with wts pinned to now.
function signParams(params, key) {
  const signed = { ...params, wts: Math.floor(Date.now() / 1000) };
  const query = new URLSearchParams(
    Object.entries(signed)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, String(v).replace(/[!'()*]/g, '')]),
  ).toString();
  return { ...signed, w_rid: createHash('md5').update(query + key).digest('hex') };
}

// Search pages hit the -412 risk gate without a buvid3 cookie; a random one
// matches what the web client mints for anonymous visitors.
const buvid3 = randomUUID().toUpperCase() + 'infoc';

function searchHeaders() {
  return {
    'User-Agent': UA,
    Referer: 'https://search.bilibili.com/',
    Origin: 'https://search.bilibili.com',
    Cookie: 'buvid3=' + buvid3,
  };
}

const seenIds = new Map();
const DEDUPE_TTL_MS = 60 * 60_000;

function pruneSeen() {
  const cutoff = Date.now() - DEDUPE_TTL_MS;
  for (const [id, at] of seenIds) if (at < cutoff) seenIds.delete(id);
}

function rememberSeen(id) {
  if (seenIds.size > 2000) pruneSeen();
  seenIds.set(id, Date.now());
}

// One page of keyword search: {items, cursor} where cursor '' means exhausted.
export async function bilibiliSearchPage(query, cursor, { fetchImpl = globalThis.fetch } = {}) {
  const key = await fetchWbiKey(fetchImpl);
  const page = Math.max(1, (parseInt(cursor, 10) || 1));
  const params = signParams({
    search_type: 'video',
    keyword: String(query).slice(0, 80),
    page,
    page_size: 20,
    order: 'totalrank',
    duration: 0,
    tids: 0,
    highlight: 1,
  }, key);
  const url = SEARCH_URL + '?' + new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
  const res = await fetchImpl(url, { headers: searchHeaders(), credentials: 'omit', signal: AbortSignal.timeout(12_000) });
  if (!res.ok) throw new Error('B站搜索请求失败（HTTP ' + res.status + '）');
  const json = await res.json();
  if (json.code === -412) throw new Error('B站搜索被风控拦截，请稍后再试或在电脑端登录B站');
  if (json.code !== 0) throw new Error('B站搜索返回错误（code ' + json.code + '）');
  const results = Array.isArray(json?.data?.result) ? json.data.result : [];
  const fresh = new Set();
  const items = results
    .filter(v => v.bvid)
    .map((v) => ({
      id: 'bilibili:' + v.bvid,
      text: String(v.title || '').replace(/<[^>]+>/g, '').slice(0, 300),
      handle: String(v.author || '').slice(0, 60),
      authorId: /^-?\d{1,20}$/.test(String(v.mid || '')) ? String(v.mid) : '',
      durationMs: (Number(v.duration) || 0) * 1000,
      createdAt: Number(v.pubdate) || 0 ? new Date(Number(v.pubdate) * 1000).toISOString() : '',
    }))
    .filter((item) => item.id !== 'bilibili:' && !seenIds.has(item.id) && !fresh.has(item.id) && fresh.add(item.id));
  for (const item of items) rememberSeen(item.id);
  const numResults = Number(json?.data?.numResults) || 0;
  const next = page * 20 < Math.min(numResults, 200) ? String(page + 1) : '';
  return { items, cursor: next };
}
