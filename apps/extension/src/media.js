// Cross-platform item ids, link parsing and feed-item cleaning, shared by the
// page, the extension and the daemon. One id format per platform:
//   X        "189…"              (existing snowflake ids, no prefix)
//   YouTube  "yt:<11-char id>"   (prefixed namespace, unique across surfaces)
//
// Everything that only passes an id around — queue dedupe, favorites, seen
// history, Bloom filters, exclusion lists — can then stay platform-agnostic.
// A `platform` field plus a per-platform URL allowlist keeps a hostile search
// result from pointing the player anywhere else.

import { SITE_NAMES, parseSiteId, parseSiteLink, sitePlayer } from './sites.js';
import { parseShortLink } from './short-links.js';
export const PLATFORMS = Object.freeze(Object.keys(SITE_NAMES));

const X_ID_RE = /^\d{5,25}$/;
const YT_RAW_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YT_ITEM_ID_RE = /^yt:([A-Za-z0-9_-]{11})$/;
const SHORT_ITEM_ID_RE = /^short:([A-Za-z0-9_-]+)$/;

function b64urlEncode(text) {
  return btoa(unescape(encodeURIComponent(text))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(text) {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/');
  return decodeURIComponent(escape(atob(padded + '='.repeat((4 - padded.length % 4) % 4))));
}

// A not-yet-expanded share link rides the queue as `short:<url>`; only the
// computer side (which can follow the 302) turns it into a real item.
export function shortItemId(url) {
  const encoded = b64urlEncode(String(url || ''));
  return encoded && encoded.length <= 400 ? 'short:' + encoded : '';
}

export function parseItemId(value) {
  const id = String(value ?? '');
  if (X_ID_RE.test(id)) return { platform: 'x', id, rawId: id };
  const yt = id.match(YT_ITEM_ID_RE);
  if (yt) return { platform: 'youtube', id, rawId: yt[1] };
  const short = id.match(SHORT_ITEM_ID_RE);
  if (short) {
    try {
      const url = b64urlDecode(short[1]);
      return parseShortLink(url) ? { platform: 'short', id, rawId: url } : null;
    } catch { return null; }
  }
  return parseSiteId(id);
}

export function isValidItemId(value) {
  return Boolean(parseItemId(value));
}

// The queue protocol's legacy field name. X ids are still called tweetId on
// the wire; a YouTube id rides the new optional itemId field instead.
export function isXItemId(value) {
  return X_ID_RE.test(String(value ?? ''));
}

export function youTubeItemId(rawId) {
  const match = String(rawId ?? '').match(YT_RAW_ID_RE);
  return match ? `yt:${match[0]}` : '';
}

// ---------------------------------------------------------------------------
// Link parsing
// ---------------------------------------------------------------------------

const YT_HOST_RE = /(^|\.)(youtube\.com|youtube-nocookie\.com)$/i;
const YT_SHORT_HOST_RE = /(^|\.)youtu\.be$/i;

// Accepts watch URLs (any subdomain), youtu.be short links, /shorts/, /embed/,
// /live/ and /v/ paths. Returns { rawId, isShort } or null.
export function parseYouTubeUrl(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname;
  if (YT_HOST_RE.test(host)) {
    if (url.pathname === '/watch') {
      const rawId = String(url.searchParams.get('v') || '');
      if (YT_RAW_ID_RE.test(rawId)) return { rawId, isShort: false };
      return null;
    }
    const shortPath = url.pathname.match(/^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})(?:[/?]|$)/);
    if (shortPath) return { rawId: shortPath[1], isShort: url.pathname.startsWith('/shorts/') };
    return null;
  }
  if (YT_SHORT_HOST_RE.test(host)) {
    const rawId = url.pathname.match(/^\/([A-Za-z0-9_-]{11})(?:[/?]|$)/);
    if (rawId) return { rawId: rawId[1], isShort: false };
  }
  return null;
}

// Accepts https://x.com|twitter.com/<user>/status/<id>[/video/1][?s=20],
// bare /status/<id> inside a token, and bare numeric ids.
export function parseXUrl(value) {
  const token = String(value ?? '').trim();
  if (!token) return null;
  const match = token.match(/\/status\/(\d{5,25})/) || token.match(/^(\d{5,25})$/);
  return match ? { rawId: match[1] } : null;
}

// One pasted line may hold an X link, a YouTube link or a bare id. Bare ids
// resolve per the room's current platform selection; here `defaultPlatform`
// only applies when the token itself carries no signal (bare numeric ids are
// X, 11-char base64-ish tokens are YouTube).
export function extractMediaTargets(text, { defaultPlatform = 'x' } = {}) {
  const out = [];
  const seen = new Set();
  for (const token of String(text || '').split(/[\s,，;；]+/)) {
    if (!token) continue;
    // Mobile share short links expand on the computer side; the page just
    // hands the URL over as a short item id.
    const shortUrl = parseShortLink(token);
    if (shortUrl) {
      const id = shortItemId(shortUrl);
      if (id && !seen.has(id)) { seen.add(id); out.push({ platform: 'short', id, rawId: shortUrl }); }
      continue;
    }
    const site = parseSiteLink(token) || parseItemId(token);
    if (site) {
      if (!seen.has(site.id)) { seen.add(site.id); out.push(site); }
      continue;
    }
    const yt = parseYouTubeUrl(token);
    if (yt) {
      const id = youTubeItemId(yt.rawId);
      if (!seen.has(id)) {
        seen.add(id);
        out.push({ platform: 'youtube', id, rawId: yt.rawId, isShort: yt.isShort });
      }
      continue;
    }
    const x = parseXUrl(token);
    if (x) {
      if (!seen.has(x.rawId)) {
        seen.add(x.rawId);
        out.push({ platform: 'x', id: x.rawId, rawId: x.rawId });
      }
      continue;
    }
    // Bare token fallback: an 11-char id-like token counts as YouTube when the
    // current source is YouTube, a numeric token as X. Full URLs always win.
    if (defaultPlatform === 'youtube' && YT_RAW_ID_RE.test(token)) {
      const id = youTubeItemId(token);
      if (!seen.has(id)) {
        seen.add(id);
        out.push({ platform: 'youtube', id, rawId: token, isShort: false });
      }
    } else if (defaultPlatform === 'x' && X_ID_RE.test(token)) {
      if (!seen.has(token)) {
        seen.add(token);
        out.push({ platform: 'x', id: token, rawId: token });
      }
    }
  }
  return out.slice(0, 24);
}

// ---------------------------------------------------------------------------
// Feed item cleaning
// ---------------------------------------------------------------------------

function cleanMultiline(value, max) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanText(value, max) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, max);
}

function isHttpsHost(url, hostnames) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && hostnames.test(parsed.hostname);
  } catch {
    return false;
  }
}

function aspectRatio(raw) {
  if (!Array.isArray(raw) || raw.length !== 2) return 0;
  const width = Number(raw[0]);
  const height = Number(raw[1]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 0;
  return Math.min(3, Math.max(0.33, width / height));
}

function timestamp(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

const X_MEDIA_HOST = /(^|\.)video\.twimg\.com$/i;
const X_POSTER_HOST = /(^|\.)pbs\.twimg\.com$/i;
const YT_POSTER_HOST = /(^|\.)(i\.ytimg\.com|i9\.ytimg\.com)$/i;

export function variantResolution(variant) {
  const width = Number(variant?.width);
  const height = Number(variant?.height);
  if (height > 0) return width > 0 ? Math.min(width, height) : height;
  if (Number(variant?.resolution) > 0) return Number(variant.resolution);
  const size = /\/(\d{2,5})x(\d{2,5})\//.exec(String(variant?.url || '').split('?')[0]);
  return size ? Math.min(Number(size[1]), Number(size[2])) : 0;
}

// X items must carry direct twimg CDN variants. YouTube items play through the
// iframe embed: variants are forced empty and poster stays on ytimg.
export function cleanFeedItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const parsed = parseItemId(raw.id);
  if (!parsed) return null;
  const embedded = sitePlayer(parsed);
  if (embedded) return {
    ...parsed, playback: embedded.interactive ? 'site-iframe' : 'site-native',
    text: cleanMultiline(raw.text, 300) || embedded.label + ' · ' + parsed.rawId,
    handle: cleanText(raw.handle, 60), variants: [], poster: '', aspect: 0,
    ...(parsed.platform === 'bilibili' && /^\d{1,20}$/.test(String(raw.authorId || '')) ? { authorId: String(raw.authorId) } : {}),
    durationMs: timestamp(raw.durationMs), createdAt: timestamp(raw.createdAt),
  };
  const platform = raw.platform === 'youtube' && parsed.platform === 'youtube' ? 'youtube' : 'x';
  if (platform === 'youtube') {
    const poster = String(raw.poster || '');
    return {
      id: parsed.id,
      platform,
      playback: 'youtube-iframe',
      rawId: parsed.rawId,
      handle: cleanText(raw.handle, 60),
      channelId: cleanText(raw.channelId, 40),
      text: cleanMultiline(raw.text, 300),
      poster: isHttpsHost(poster, YT_POSTER_HOST) ? poster : '',
      aspect: aspectRatio(raw.aspect) || 16 / 9,
      durationMs: timestamp(raw.durationMs) || undefined,
      isShort: raw.isShort === true,
      createdAt: timestamp(raw.createdAt),
      variants: [],
    };
  }
  const seen = new Set();
  const variants = (Array.isArray(raw.variants) ? raw.variants : [])
    .filter((variant) => typeof variant?.url === 'string' && isHttpsHost(variant.url, X_MEDIA_HOST))
    .filter((variant) => {
      if (seen.has(variant.url)) return false;
      seen.add(variant.url);
      return true;
    })
    .slice(0, 8)
    .map((variant) => ({
      url: variant.url,
      bitrate: Number(variant.bitrate) || 0,
      ...(variantResolution(variant) ? { resolution: variantResolution(variant) } : {}),
      contentType: 'video/mp4',
    }))
    .sort((a, b) => b.bitrate - a.bitrate);
  if (!variants.length) return null;
  const poster = String(raw.poster || '');
  return {
    id: parsed.id,
    platform: 'x',
    playback: 'video',
    rawId: parsed.rawId,
    handle: String(raw.handle || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 30),
    text: cleanMultiline(raw.text, 300),
    poster: isHttpsHost(poster, X_POSTER_HOST) ? poster : '',
    aspect: aspectRatio(raw.aspect),
    createdAt: timestamp(raw.createdAt),
    variants,
  };
}

// Where the viewer can open this item outside the app. Used by card menus and
// the error panel's "open externally" button.
export function itemExternalUrl(item) {
  const parsed = parseItemId(item?.id);
  if (!parsed) return '';
  const embedded = sitePlayer(parsed);
  if (embedded) return embedded.url;
  if (parsed.platform === 'youtube') return `https://www.youtube.com/watch?v=${parsed.rawId}`;
  return `https://x.com/i/status/${parsed.rawId}`;
}
