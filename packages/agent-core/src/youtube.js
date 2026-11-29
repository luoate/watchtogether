// Minimal YouTube metadata resolver for the agent runtimes (daemon, extension).
// Uses the public InnerTube "player" endpoint anonymously, with the cookie-less
// oEmbed endpoint as a fallback. No video bytes ever flow through here — only
// metadata (title, channel, duration, poster, embeddability), which the room
// then plays through the YouTube IFrame Player API on every viewer's device.

const PLAYER_URL = 'https://www.youtube.com/youtubei/v1/player';
const OEMBED_URL = 'https://www.youtube.com/oembed';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const YT_RAW_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const DEFAULTS = Object.freeze({ hl: 'zh-CN', gl: 'US', timeoutMs: 15_000 });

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
