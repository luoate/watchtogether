import { cleanFeedItem, parseSiteLink, PEER_INSTANCES, SITE_NAMES } from '../shared.js';

async function jsonPage(fetchImpl, url, headers) {
  const res = await fetchImpl(url.toString(), { headers, redirect: headers ? 'error' : 'follow', credentials: 'omit', signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error('片源请求失败（HTTP ' + res.status + '）');
  return res.json();
}

export async function sitePage(platform, { query = '', cursor = '', settings, browse = false, fetchImpl, env = {} }) {
  const count = settings.discoveryPageLimit || 12;
  const offset = Math.max(0, parseInt(cursor, 10) || 0);
  const catalog = (settings.catalog || []).flatMap(line => {
    const [link, ...words] = line.split(/\s+/);
    const target = parseSiteLink(link);
    if (!target || target.platform !== platform) return [];
    const text = words.join(' ') || SITE_NAMES[platform] + ' · ' + target.rawId;
    return [{ ...target, text }];
  });
  const matched = catalog.filter(item => !query || item.text.toLowerCase().includes(query.toLowerCase()) || item.rawId.includes(query));
  const local = browse && !matched.length ? catalog : matched;
  let items = [], next = '';
  try {
    if (platform === 'peertube') {
      const host = PEER_INSTANCES.includes(settings.instance) ? settings.instance : PEER_INSTANCES[0];
      const url = new URL(query ? '/api/v1/search/videos' : '/api/v1/videos', 'https://' + host);
      if (query) url.searchParams.set('search', query);
      url.searchParams.set('isLocal', 'true');
      url.searchParams.set('nsfw', 'false');
      url.searchParams.set('start', String(offset));
      url.searchParams.set('count', String(count));
      const data = await jsonPage(fetchImpl, url);
      items = (data.data || []).map(v => ({ id: 'peertube:' + host + '~' + v.uuid, text: v.name, handle: v.channel?.displayName, durationMs: v.duration * 1000 }));
      if (offset + count < data.total) next = String(offset + count);
    } else if (platform === 'vimeo' && env.WT_VIMEO_ACCESS_TOKEN && query) {
      const url = new URL('https://api.vimeo.com/videos');
      url.search = new URLSearchParams({ query, per_page: String(count), page: String(1 + Math.floor(offset / count)), filter: 'embeddable', filter_embeddable: 'true' });
      const data = await jsonPage(fetchImpl, url, { Authorization: 'Bearer ' + env.WT_VIMEO_ACCESS_TOKEN });
      items = (data.data || []).map(v => ({ id: 'vimeo:' + v.uri?.split('/').pop(), text: v.name, handle: v.user?.name, durationMs: v.duration * 1000 }));
      if (data.paging?.next) next = String(offset + count);
    } else if (platform === 'twitch' && env.WT_TWITCH_CLIENT_ID && env.WT_TWITCH_APP_TOKEN && query) {
      const headers = { 'Client-Id': env.WT_TWITCH_CLIENT_ID, Authorization: 'Bearer ' + env.WT_TWITCH_APP_TOKEN };
      const channels = await jsonPage(fetchImpl, 'https://api.twitch.tv/helix/search/channels?first=1&query=' + encodeURIComponent(query), headers);
      const channel = channels.data?.[0];
      if (channel) {
        const url = new URL('https://api.twitch.tv/helix/videos');
        url.search = new URLSearchParams({ user_id: channel.id, first: String(count), type: 'archive' });
        if (cursor) url.searchParams.set('after', cursor);
        const data = await jsonPage(fetchImpl, url, headers);
        items = (data.data || []).map(v => ({ id: 'twitch:v' + v.id, text: v.title, handle: v.user_name }));
        next = data.pagination?.cursor || '';
      }
    } else if (!catalog.length) throw new Error('请先在电脑端「分站点设置与片单」添加' + SITE_NAMES[platform] + '视频链接');
  } catch (error) {
    if (!local.length) throw error;
  }
  const results = [...(cursor ? [] : local), ...items].map(cleanFeedItem).filter(Boolean);
  return { items: results, cursor: next };
}
