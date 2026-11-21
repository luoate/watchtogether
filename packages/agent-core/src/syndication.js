// Resolve a single public X post without cookies or a logged-in session.
// X's syndication endpoint is what powers embedded tweets. It is rate-limited
// and undocumented; a failure here is expected to be retried by the user.

const TOKEN_RE = /[^0-9]/g;

function syndicationToken(tweetId) {
  return ((Number(tweetId) / 1e15) * Math.PI)
    .toString(36)
    .replace(/(0+|\.)/g, '');
}

function pickVideo(data) {
  const details = Array.isArray(data?.mediaDetails) ? data.mediaDetails : [];
  return details.find((media) => media?.video_info && Array.isArray(media.video_info.variants)) || null;
}

function normalizeVariants(media) {
  const seen = new Set();
  return (media.video_info.variants || [])
    .filter((variant) => variant?.content_type === 'video/mp4')
    .filter((variant) => typeof variant.url === 'string')
    .filter((variant) => {
      try {
        const url = new URL(variant.url);
        return url.protocol === 'https:' && url.hostname === 'video.twimg.com';
      } catch {
        return false;
      }
    })
    .filter((variant) => {
      if (seen.has(variant.url)) return false;
      seen.add(variant.url);
      return true;
    })
    .map((variant) => ({
      url: variant.url,
      bitrate: Number(variant.bitrate) || 0,
      contentType: 'video/mp4',
    }))
    .sort((a, b) => b.bitrate - a.bitrate);
}

export async function resolveTweet(tweetId, { fetch: fetchImpl = globalThis.fetch } = {}) {
  const id = String(tweetId || '').trim();
  if (!/^\d{5,25}$/.test(id)) throw new Error('invalid tweet id');
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available');

  const url = new URL('https://cdn.syndication.twimg.com/tweet-result');
  url.searchParams.set('id', id);
  url.searchParams.set('lang', 'en');
  url.searchParams.set('token', syndicationToken(id));

  const response = await fetchImpl(url.toString(), {
    credentials: 'omit',
    headers: { accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`syndication HTTP ${response.status}`);

  const data = await response.json();
  const media = pickVideo(data);
  if (!media) throw new Error('post has no video');
  const variants = normalizeVariants(media);
  if (!variants.length) throw new Error('no MP4 variants');

  const original = media.original_info || {};
  const videoInfo = media.video_info || {};
  return {
    id: String(data.id_str || id),
    handle: String(data.user?.screen_name || ''),
    name: String(data.user?.name || ''),
    avatar: String(data.user?.profile_image_url_https || ''),
    text: String(data.text || data.full_text || ''),
    poster: String(media.media_url_https || ''),
    variants,
    aspect: original.width && original.height ? [original.width, original.height] : undefined,
    durationMs: Number(videoInfo.duration_millis) || undefined,
    isGif: media.type === 'animated_gif',
    sensitive: Boolean(data.possibly_sensitive),
    resolvedAt: Date.now(),
    source: 'syndication',
  };
}

export function stripTweetId(value) {
  return String(value || '').replace(TOKEN_RE, '').slice(0, 25);
}
