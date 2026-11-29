// Minimal YouTube metadata resolver for the agent runtimes (daemon, extension).
// Uses the public InnerTube "player" endpoint anonymously, with the cookie-less
// oEmbed endpoint as a fallback. No video bytes ever flow through here — only
// metadata (title, channel, duration, poster, embeddability), which the room
// then plays through the YouTube IFrame Player API on every viewer's device.

const PLAYER_URL = 'https://www.youtube.com/youtubei/v1/player';
const SEARCH_URL = 'https://www.youtube.com/youtubei/v1/search';
const NEXT_URL = 'https://www.youtube.com/youtubei/v1/next';
const OEMBED_URL = 'https://www.youtube.com/oembed';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const YT_RAW_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const DEFAULTS = Object.freeze({ hl: 'zh-CN', gl: 'US', timeoutMs: 15_000 });
// "Video" filter for /search — without it results mix channels and playlists.
const SEARCH_VIDEO_PARAMS = 'EgIQAQ%3D%3D';

// An error the room can show verbatim. `code` distinguishes terminal cases the
// retry path must not retry (author disabled embedding / private / deleted)
// from transient ones (network, upstream hiccup).
export class YouTubeResolveError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'YouTubeResolveError';
    this.code = code;
  }
}

function clampText(value, max) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, max);
}

// Highest-area https i.ytimg.com thumbnail, else the canonical hqdefault.
function pickPoster(thumbnails, rawId) {
  let best = null;
  for (const thumb of Array.isArray(thumbnails) ? thumbnails : []) {
    const url = String(thumb?.url || '');
    if (!/^https:\/\/i\.ytimg\.com\//.test(url)) continue;
    const area = (Number(thumb?.width) || 0) * (Number(thumb?.height) || 0);
    if (!best || area > best.area) best = { url, area };
  }
  return best?.url || `https://i.ytimg.com/vi/${rawId}/hqdefault.jpg`;
}

// Shorts are square-ish (9/16); regular videos default to 16/9.
function pickAspect(videoDetails) {
  // InnerTube player does not always report dimensions; infer from Shorts
  // signals instead of guessing wrong the other way.
  return undefined;
}

export function isValidYouTubeRawId(value) {
  return YT_RAW_ID_RE.test(String(value ?? ''));
}

async function postJson(url, body, { timeoutMs, fetchImpl }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': UA,
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new YouTubeResolveError('network', `YouTube 接口 HTTP ${response.status}`);
    }
    return await response.json();
  } catch (error) {
    if (error instanceof YouTubeResolveError) throw error;
    if (error?.name === 'AbortError') {
      throw new YouTubeResolveError('network', 'YouTube 请求超时');
    }
    throw new YouTubeResolveError('network', String(error?.message || error));
  } finally {
    clearTimeout(timer);
  }
}

async function fetchPlayer(rawId, { fetchImpl, timeoutMs, hl, gl }) {
  return postJson(PLAYER_URL, {
    context: {
      client: {
        clientName: 'WEB',
        clientVersion: '2.20240101.00.00',
        hl,
        gl,
      },
    },
    videoId: rawId,
  }, { timeoutMs, fetchImpl });
}

// Cookie-less, zero-risk metadata when the player endpoint is blocked.
async function fetchOEmbed(rawId, { fetchImpl, timeoutMs }) {
  const url = `${OEMBED_URL}?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${rawId}`)}&format=json`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      headers: { 'User-Agent': UA },
      signal: controller.signal,
    });
    if (!response.ok) {
      // 401/404 on oEmbed usually means: deleted, private, or not embeddable.
      throw new YouTubeResolveError('unavailable', 'YouTube 视频不存在或不可嵌入播放');
    }
    return await response.json();
  } catch (error) {
    if (error instanceof YouTubeResolveError) throw error;
    throw new YouTubeResolveError('network', String(error?.message || error));
  } finally {
    clearTimeout(timer);
  }
}

// Resolve one YouTube video into the shared feed-item shape's raw source.
// Returns null fields the web client's cleanFeedItem then validates again.
export async function resolveYouTubeItem(rawId, options = {}) {
  if (!isValidYouTubeRawId(rawId)) {
    throw new YouTubeResolveError('unavailable', '无效的 YouTube 视频 ID');
  }
  const config = { ...DEFAULTS, ...options };
  const fetchImpl = config.fetch || globalThis.fetch;
  // Callers pass `fetch` (RoomAgent convention); the helper destructure reads
  // `fetchImpl`, so normalize here.
  config.fetchImpl = fetchImpl;

  let player = null;
  try {
    player = await fetchPlayer(rawId, config);
  } catch {
    player = null;
  }

  const playability = player?.playabilityStatus || {};
  const status = String(playability.status || '');
  const details = player?.videoDetails || null;

  if (status === 'OK' && details) {
    if (playability.playableInEmbed === false) {
      throw new YouTubeResolveError('not-embeddable', '该视频的作者不允许在外部网站嵌入播放');
    }
    if (details.isLiveContent === true && Number(details.lengthSeconds) === 0) {
      throw new YouTubeResolveError('live', '暂不支持正在直播的 YouTube 视频流');
    }
    return {
      platform: 'youtube',
      id: `yt:${rawId}`,
      rawId,
      handle: clampText(details.author, 60),
      channelId: clampText(details.channelId, 40),
      text: clampText(details.title, 300),
      poster: pickPoster(details.thumbnail?.thumbnails, rawId),
      durationMs: Math.floor(Number(details.lengthSeconds) * 1000) || undefined,
      // Aspect can only be inferred from the thumbnail, and Shorts detection
      // needs the watch page; the web client falls back to 16/9 until then.
      aspect: undefined,
      isShort: false,
    };
  }

  // OK but no videoDetails (restricted/age-gated variants) also means the
  // embed will not play; treat it as not embeddable rather than retrying.
  if (status === 'OK' && !details) {
    throw new YouTubeResolveError('not-embeddable', '该视频的作者不允许在外部网站嵌入播放');
  }

  // Fall back to oEmbed for basic metadata. It cannot tell embeddability
  // apart from deleted/private (both non-200), so the error says both.
  const embed = await fetchOEmbed(rawId, config).catch(() => null);
  if (embed) {
    return {
      platform: 'youtube',
      id: `yt:${rawId}`,
      rawId,
      handle: clampText(embed.author_name, 60),
      channelId: '',
      text: clampText(embed.title, 300),
      poster: `https://i.ytimg.com/vi/${rawId}/hqdefault.jpg`,
      durationMs: undefined,
      aspect: undefined,
      isShort: false,
    };
  }

  // Distinguish terminal unavailability from a network problem so the room
  // does not retry a video that can never play.
  if (status === 'LOGIN_REQUIRED' || status === 'UNPLAYABLE' || status === 'ERROR') {
    const reason = clampText(playability.reason, 120) || '视频不可播放';
    throw new YouTubeResolveError('unavailable', `YouTube：${reason}`);
  }
  throw new YouTubeResolveError('network', '无法连接 YouTube，请稍后重试');
}

// Whether this runtime can serve YouTube lookups at all. The daemon always
// can; the extension can once its manifest allows youtube.com (checked by the
// caller probing fetch reachability).
export function youTubeProviderEnabled() {
  return true;
}

// ---------------------------------------------------------------------------
// Discovery provider (search + related). Raw items already use the shared
// feed-item field names (yt:-prefixed id, platform, text, poster, durationMs)
// so agent.js's convert step and the room's cleanFeedItem accept them as-is.
// ---------------------------------------------------------------------------

// Lengths appear as "4:15" or "1:02:30" in InnerTube payloads.
function parseLengthText(value) {
  const parts = String(value || '').split(':').map(part => Number(part));
  if (!parts.length || parts.some(part => !Number.isFinite(part))) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0) * 1000;
}

// Search and related pages carry videoRenderer shapes; Shorts arrive as
// reelItemRenderer (search) or shortsLockupViewModel (related shelves).
// Channels, playlists, movies and live streams are dropped here so a live
// stream can never be queued (its progress cannot be seek-synced).
export function toYouTubeFeedItem(raw, filters = {}) {
  let videoId = '';
  let title = '';
  let handle = '';
  let channelId = '';
  let poster = '';
  let durationMs = 0;
  let isShort = false;

  const video = raw?.videoRenderer;
  if (video) {
    videoId = String(video.videoId || '');
    title = clampText((video.title?.runs || []).map(run => run.text).join(''), 300);
    handle = clampText(video.ownerText?.runs?.[0]?.text
      || video.longBylineText?.runs?.[0]?.text || '', 60);
    channelId = clampText(video.ownerText?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId
      || video.channelId || '', 40);
    poster = pickPoster(video.thumbnail?.thumbnails, videoId);
    durationMs = parseLengthText(video.lengthText?.simpleText
      || video.lengthText?.runs?.[0]?.text || '');
    isShort = false;
    // Live badge in the overlays even for "video" results means a stream.
    const liveBadge = (video.badges || []).some(badge => badge?.metadataBadgeRenderer?.style
      === 'BADGE_STYLE_TYPE_LIVE_NOW')
      || video.thumbnailOverlays?.some(overlay => overlay?.thumbnailOverlayTimeStatusRenderer?.text === 'LIVE');
    if (liveBadge || !durationMs) return null;
  }

  const reel = raw?.reelItemRenderer;
  if (!video && reel) {
    videoId = String(reel.videoId || '');
    title = clampText(reel.overlayMetadata?.primaryText?.content
      || reel.headline?.simpleText || '', 300);
    handle = clampText(reel.overlayMetadata?.secondaryText?.content || '', 60);
    poster = pickPoster(reel.thumbnail?.thumbnails, videoId);
    isShort = true;
  }

  const lockup = raw?.shortsLockupViewModel;
  if (!video && !reel && lockup) {
    videoId = String(lockup.onTap?.innertubeCommand?.reelWatchEndpoint?.videoId || '');
    title = clampText(lockup.overlayMetadata?.primaryText?.content || '', 300);
    handle = clampText(lockup.overlayMetadata?.secondaryText?.content || '', 60);
    poster = pickPoster(lockup.thumbnailSource?.thumbnails, videoId);
    isShort = true;
  }

  if (!isValidYouTubeRawId(videoId) || !title) return null;
  const minMs = Math.max(0, Number(filters.minDurationSeconds) || 0) * 1000;
  if (durationMs && minMs && durationMs < minMs) return null;
  const maxMs = Math.max(0, Number(filters.maxDurationSeconds) || 0) * 1000;
  if (durationMs && maxMs && durationMs > maxMs) return null;
  return {
    platform: 'youtube',
    id: `yt:${videoId}`,
    rawId: videoId,
    handle: handle.replace(/^@/, ''),
    channelId,
    text: title,
    poster,
    durationMs: durationMs || undefined,
    isShort,
    variants: [],
  };
}

// Continuation tokens come back in one of several shapes; take the first one.
function pickContinuation(contents) {
  for (const content of Array.isArray(contents) ? contents : []) {
    const token = content?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
    if (typeof token === 'string' && token) return token;
  }
  return '';
}

function walkContents(node, visit, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 12) return;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'videoRenderer' || key === 'reelItemRenderer' || key === 'shortsLockupViewModel') {
      // toYouTubeFeedItem reads raw.videoRenderer etc., so hand it back the
      // wrapper it expects rather than the bare renderer object.
      visit({ [key]: value });
    } else if (value && typeof value === 'object') {
      walkContents(value, visit, depth + 1);
    }
  }
}

// Continuation tokens ride anywhere in the payload (search two-column grid,
// related secondaryResults, richGrid continuations); scan for the first one.
function pickNextCursor(json) {
  let token = '';
  const scan = (node, depth = 0) => {
    if (token || !node || typeof node !== 'object' || depth > 12) return;
    if (node.continuationItemRenderer) {
      const found = pickContinuation([node]);
      if (found) token = found;
      return;
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') scan(value, depth + 1);
    }
  };
  scan(json);
  return token;
}

// The same walker finds the next-page token no matter which wrapper the
// payload uses (two-column search results, richItemRenderer, shelf items).
export function youTubeSearchVideos({ query, cursor = '', fetchImpl, timeoutMs = DEFAULTS.timeoutMs, hl = DEFAULTS.hl, gl = DEFAULTS.gl, filters = {} }) {
  return postJson(SEARCH_URL, {
    context: {
      client: { clientName: 'WEB', clientVersion: '2.20240101.00.00', hl, gl },
    },
    query: String(query || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120),
    params: SEARCH_VIDEO_PARAMS,
    ...(cursor ? { continuation: String(cursor).slice(0, 4000) } : {}),
  }, { timeoutMs, fetchImpl }).then((json) => {
    const items = [];
    walkContents(json, (raw) => {
      const item = toYouTubeFeedItem(raw, filters);
      if (item) items.push(item);
    });
    return { items, cursor: pickNextCursor(json) };
  });
}

export function youTubeFetchRelated({ rawId, cursor = '', fetchImpl, timeoutMs = DEFAULTS.timeoutMs, hl = DEFAULTS.hl, gl = DEFAULTS.gl, filters = {} }) {
  if (!isValidYouTubeRawId(rawId)) {
    return Promise.reject(new YouTubeResolveError('unavailable', '无效的 YouTube 视频 ID'));
  }
  return postJson(NEXT_URL, {
    context: {
      client: { clientName: 'WEB', clientVersion: '2.20240101.00.00', hl, gl },
    },
    videoId: rawId,
    ...(cursor ? { continuation: String(cursor).slice(0, 4000) } : {}),
  }, { timeoutMs, fetchImpl }).then((json) => {
    const items = [];
    walkContents(json, (raw) => {
      const item = toYouTubeFeedItem(raw, filters);
      if (item) items.push(item);
    });
    return { items, cursor: pickNextCursor(json) };
  });
}
