import { cleanFeedItem, parseSiteLink, PEER_INSTANCES, SITE_NAMES } from '../shared.js';
import { bilibiliSearchPage } from './bilibili.js';

async function jsonPage(fetchImpl, url, headers) {
  const res = await fetchImpl(url.toString(), { headers, redirect: headers ? 'error' : 'follow', credentials: 'omit', signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error('片源请求失败（HTTP ' + res.status + '）');
  return res.json();
}

// Twitch's web client calls gql.twitch.tv with a public client id and
// persisted queries — no developer app or OAuth token needed (pattern from
// yt-dlp's TwitchBaseIE). Falls back gracefully to Helix when the user has
// configured real credentials.
const TWITCH_CLIENT_ID = 'ue6666qo983tsx6so1t0vnawi233wa';
const TWITCH_GQL_URL = 'https://gql.twitch.tv/gql';
// Persisted-query hash (yt-dlp TwitchBaseIE._OPERATION_HASHES).
const TWITCH_VIDEO_TOWER_HASH = '67004f7881e65c297936f32c75246470629557a393788fb5a69d6d9a25a8fd5f';
// Plain (non-persisted) channel lookup by login — stable anonymous operation.
const TWITCH_USER_QUERY = `query($login: String!) { user(login: $login) { id login displayName } }`;

async function twitchGql(fetchImpl, payload, expectArray = true) {
  const res = await fetchImpl(TWITCH_GQL_URL, {
    method: 'POST',
    credentials: 'omit',
    headers: { 'Client-Id': TWITCH_CLIENT_ID, 'Content-Type': 'application/json' },
    body: JSON.stringify(expectArray ? [payload] : payload),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error('Twitch GQL 请求失败（HTTP ' + res.status + '）');
  const json = await res.json();
  const entry = Array.isArray(json) ? json[0] : json;
  if (entry?.errors?.length) throw new Error(entry.errors[0]?.message || 'Twitch GQL 错误');
  return entry?.data || null;
}

// Anonymous discovery: resolve the channel by login, then page its VOD tower.
// `cursor` is the GQL edge cursor from the previous page.
async function twitchAnonymousSearch(query, cursor, count, fetchImpl) {
  const login = String(query || '').trim().toLowerCase().replace(/^@/, '').replace(/[^a-z0-9_]/g, '').slice(0, 25);
  if (!login) return { items: [], cursor: '' };
  const userData = await twitchGql(fetchImpl, {
    query: TWITCH_USER_QUERY,
    variables: { login },
  }, false);
  const user = userData?.user;
  if (!user?.id) return { items: [], cursor: '' };
  const variables = {
    channelOwnerLogin: login,
    broadcastType: 'ARCHIVE',
    videoSort: 'TIME',
    limit: Math.min(50, Math.max(1, count)),
    ...(cursor ? { cursor: String(cursor).slice(0, 200) } : {}),
  };
  const data = await twitchGql(fetchImpl, {
    operationName: 'FilterableVideoTower_Videos',
    variables,
    extensions: { persistedQuery: { version: 1, sha256Hash: TWITCH_VIDEO_TOWER_HASH } },
  });
  const edges = data?.user?.videos?.edges || [];
  const items = edges
    .map((edge) => edge?.node)
    .filter(Boolean)
    .map((node) => ({
      id: 'twitch:v' + String(node.id || ''),
      text: String(node.title || '').slice(0, 300),
      handle: user.displayName || login,
      durationMs: (Number(node.lengthSeconds) || 0) * 1000,
      createdAt: String(node.publishedAt || ''),
    }))
    .filter((item) => item.id !== 'twitch:v');
  const next = edges.at(-1)?.cursor || data?.user?.videos?.pageInfo?.cursor || '';
  return { items, cursor: next || '' };
}

// Vimeo's web client mints an anonymous JWT from its viewer endpoint — enough
// for public api.vimeo.com searches without a user access token (yt-dlp
// VimeoBaseIE._fetch_viewer_info).
let vimeoJwt = { token: '', at: 0, pending: null };
const VIMEO_JWT_TTL_MS = 60 * 60 * 1000;

function vimeoJwtExpired(token) {
  try {
    const [, payload] = String(token || '').split('.');
    if (!payload) return true;
    const claims = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    return !claims.exp || claims.exp * 1000 - Date.now() < 120_000;
  } catch {
    return true;
  }
}

async function vimeoAnonymousToken(fetchImpl) {
  if (vimeoJwt.token && !vimeoJwtExpired(vimeoJwt.token)) return vimeoJwt.token;
  if (!vimeoJwt.pending) {
    vimeoJwt.pending = (async () => {
      try {
        const res = await fetchImpl('https://vimeo.com/_next/viewer', {
          headers: { Accept: 'application/json' },
          credentials: 'omit',
          signal: AbortSignal.timeout(12000),
        });
        if (!res.ok) throw new Error('viewer HTTP ' + res.status);
        const data = await res.json();
        if (data?.jwt) vimeoJwt = { token: data.jwt, at: Date.now(), pending: null };
        else throw new Error('viewer 返回缺少 jwt');
      } finally {
        vimeoJwt.pending = null;
      }
      return vimeoJwt.token;
    })();
  }
  return vimeoJwt.pending;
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
    } else if (platform === 'vimeo') {
      // Anonymous viewer JWT first; the user's own access token still wins
      // when configured (it can also reach private/unlisted content).
      const token = env.WT_VIMEO_ACCESS_TOKEN || await vimeoAnonymousToken(fetchImpl);
      if (token && query) {
        const url = new URL('https://api.vimeo.com/videos');
        url.search = new URLSearchParams({ query, per_page: String(count), page: String(1 + Math.floor(offset / count)), filter: 'embeddable', filter_embeddable: 'true' });
        const data = await jsonPage(fetchImpl, url, { Authorization: 'Bearer ' + token });
        items = (data.data || []).map(v => ({ id: 'vimeo:' + v.uri?.split('/').pop(), text: v.name, handle: v.user?.name, durationMs: v.duration * 1000 }));
        if (data.paging?.next) next = String(offset + count);
      }
    } else if (platform === 'twitch' && query) {
      if (env.WT_TWITCH_CLIENT_ID && env.WT_TWITCH_APP_TOKEN) {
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
      } else {
        // No credentials configured: anonymous GQL treats the query as the
        // channel login and lists its latest VODs.
        const anon = await twitchAnonymousSearch(query, cursor, count, fetchImpl);
        items = anon.items;
        next = anon.cursor;
      }
    } else if (platform === 'bilibili' && query && !cursor) {
      // Direct WBI-signed keyword search; the saved catalog still rides along
      // and keyword search merges under it.
      let searched = { items: [], cursor: '' };
      try {
        searched = await bilibiliSearchPage(query, cursor, { fetchImpl });
      } catch {
        // Risk gate or endpoint change falls back to the catalog-only path.
      }
      items = searched.items;
      next = searched.cursor;
      const localItems = local.map(item => ({ ...item, id: item.id }));
      return { items: [...localItems, ...items].map(cleanFeedItem).filter(Boolean), cursor: next };
    } else if (!catalog.length) throw new Error('请先在电脑端「分站点设置与片单」添加' + SITE_NAMES[platform] + '视频链接');
  } catch (error) {
    if (!local.length) throw error;
  }
  const results = [...(cursor ? [] : local), ...items].map(cleanFeedItem).filter(Boolean);
  return { items: results, cursor: next };
}
