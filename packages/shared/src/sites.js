export const SITE_NAMES = Object.freeze({
  x: 'X', youtube: 'YouTube', peertube: 'PeerTube', bilibili: '哔哩哔哩',
  douyin: '抖音', tiktok: 'TikTok', twitch: 'Twitch', vimeo: 'Vimeo',
});

// These public instances also have matching browser-extension host permissions.
export const PEER_INSTANCES = ['framatube.org', 'tilvids.com', 'peertube.tv'];

const accountPages = {
  x: { home: 'https://x.com/', login: 'https://x.com/i/flow/login' },
  youtube: { home: 'https://www.youtube.com/', login: 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F' },
  bilibili: { home: 'https://www.bilibili.com/', login: 'https://passport.bilibili.com/login' },
  douyin: { home: 'https://www.douyin.com/', login: 'https://www.douyin.com/' },
  tiktok: { home: 'https://www.tiktok.com/', login: 'https://www.tiktok.com/login' },
  twitch: { home: 'https://www.twitch.tv/', login: 'https://www.twitch.tv/login' },
  vimeo: { home: 'https://vimeo.com/', login: 'https://vimeo.com/log_in' },
};

export function siteAccountUrl(site, view, instance) {
  if (view !== 'home' && view !== 'login') return null;
  if (site === 'peertube') {
    if (!PEER_INSTANCES.includes(instance)) return null;
    return 'https://' + instance + (view === 'login' ? '/login' : '/');
  }
  return Object.hasOwn(accountPages, site) ? accountPages[site][view] : null;
}

const peerId = /^[a-zA-Z0-9_-]{22}$|^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const patterns = {
  bilibili: /^BV[a-zA-Z0-9]{10}(?:~[1-9]\d{0,3})?$/,
  douyin: /^\d{10,22}$/, tiktok: /^\d{10,22}$/, vimeo: /^\d{1,14}(?:~[0-9a-f]{10})?$/i,
  twitch: /^(?:v\d{1,16}|c[A-Za-z0-9_-]{1,100})$/,
};

export function parseSiteId(value) {
  const match = /^([a-z]+):([A-Za-z0-9_.~-]+)$/.exec(String(value));
  if (!match) return null;
  const [, platform, rawId] = match;
  if (platform === 'peertube') {
    const parts = rawId.split('~');
    if (parts.length !== 2 || !PEER_INSTANCES.includes(parts[0]) || !peerId.test(parts[1])) return null;
  } else if (!Object.hasOwn(patterns, platform) || !patterns[platform].test(rawId)) return null;
  return { platform, rawId, id: platform + ':' + rawId };
}

export function parseSiteLink(token) {
  if (/^BV[A-Za-z0-9]{10}$/.test(token)) return parseSiteId('bilibili:' + token);
  let url;
  try { url = new URL(token); } catch { return null; }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null;
  const host = url.hostname.replace(/^www\./, '');
  const p = url.pathname.split('/').filter(Boolean);
  let id;
  if (PEER_INSTANCES.includes(host) && (p[0] === 'w' || (p[0] === 'videos' && ['embed','watch'].includes(p[1])))) {
    id = 'peertube:' + host + '~' + p.at(-1);
  } else if (['bilibili.com','m.bilibili.com'].includes(host) && p[0] === 'video') {
    const part = url.searchParams.get('p');
    id = 'bilibili:' + p[1] + (part && part !== '1' ? '~' + part : '');
  } else if (host === 'douyin.com' && url.searchParams.has('modal_id')) {
    id = 'douyin:' + url.searchParams.get('modal_id');
  } else if (['douyin.com','iesdouyin.com'].includes(host) && p.includes('video')) {
    id = 'douyin:' + p[p.indexOf('video') + 1];
  } else if (host === 'tiktok.com' && ((p[0]?.startsWith('@') && p[1] === 'video') || (p[0] === 'player' && p[1] === 'v1'))) {
    id = 'tiktok:' + p[2];
  } else if (host === 'twitch.tv' && p[0] === 'videos') id = 'twitch:v' + p[1];
  else if (host === 'clips.twitch.tv' && p[0]) {
    const slug = p[0] === 'embed' ? url.searchParams.get('clip') : p[0];
    if (slug) id = 'twitch:c' + slug;
  }
  else if (host === 'twitch.tv' && p[1] === 'clip' && p[2]) id = 'twitch:c' + p[2];
  else if (host === 'player.vimeo.com' && p[0] === 'video') id = 'vimeo:' + p[1] + (url.searchParams.has('h') ? '~' + url.searchParams.get('h') : '');
  else if (host === 'vimeo.com') id = 'vimeo:' + p[0] + (p[1] ? '~' + p[1] : '');
  return id ? parseSiteId(id) : null;
}

export function sitePlayer(item, parent = '') {
  const parsed = parseSiteId(item?.id);
  if (!parsed) return null;
  const { platform, rawId } = parsed;
  const [first, second] = rawId.split('~');
  let url, embed;
  let interactive = true;
  switch (platform) {
    case 'peertube':
      url = 'https://' + first + '/w/' + second;
      embed = 'https://' + first + '/videos/embed/' + second + '?api=1&autoplay=0';
      break;
    case 'bilibili':
      url = 'https://www.bilibili.com/video/' + first + (second ? '?p=' + second : '');
      embed = 'https://player.bilibili.com/player.html?autoplay=0&bvid=' + first + '&p=' + (second || '1');
      interactive = false;
      break;
    case 'douyin':
      url = 'https://www.douyin.com/video/' + rawId;
      embed = 'https://open.douyin.com/player/video?vid=' + rawId + '&autoplay=0';
      interactive = false;
      break;
    case 'tiktok':
      embed = 'https://www.tiktok.com/player/v1/' + rawId;
      url = embed;
      break;
    case 'vimeo':
      url = 'https://vimeo.com/' + first + (second ? '/' + second : '');
      embed = 'https://player.vimeo.com/video/' + first + (second ? '?h=' + second : '');
      break;
    case 'twitch': {
      const clip = rawId.startsWith('c');
      const key = rawId.slice(1);
      url = clip ? 'https://clips.twitch.tv/' + key : 'https://www.twitch.tv/videos/' + key;
      embed = (clip ? 'https://clips.twitch.tv/embed?clip=' : 'https://player.twitch.tv/?video=') + key
        + '&autoplay=false&parent=' + encodeURIComponent(parent);
      interactive = !clip;
      break;
    }
  }
  return { platform, label: SITE_NAMES[platform], url, embed, interactive };
}
