import { createHash, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:https';
import { BlockList } from 'node:net';
import { load } from 'cheerio/slim';
import { extractPlaylistUrls } from '../../../hls-extractor/src/packer.js';
import { isChallengeHtml } from '../../../hls-extractor/src/navigation.js';
import { selectBestPlaylistUrl } from '../../../hls-extractor/src/playlist.js';
import { createTransport } from './http-transport.js';

const PAGE_LIMIT = 768 * 1024;
const PAGE_TIMEOUT = 12_000;
const PAGE_HEADERS = { Accept: 'text/html,application/xhtml+xml', 'Accept-Encoding': 'identity' };
const PAGE_REDIRECTS = new Set([301, 302, 303, 307, 308]);
export const STREAMING_CONFIG_LIMIT = 256 * 1024;
const CATALOG_BATCH = 20;
const CATALOG_ITEM_LIMIT = 150;
const CATALOG_CURSOR_TTL = 5 * 60_000;
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const blocked = new BlockList();
for (const [range, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) blocked.addSubnet(range, bits, 'ipv4');
const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');
blocked.addSubnet('2001:db8::', 32, 'ipv6');
blocked.addSubnet('2002::', 16, 'ipv6');

function publicLookup(hostname, options, callback) {
  lookup(hostname, { all: true, family: options.family }, (error, addresses) => {
    if (error) return callback(error);
    const publicAddresses = addresses.filter(({ address, family }) => family === 4
      ? !blocked.check(address, 'ipv4')
      : globalIPv6.check(address, 'ipv6') && !blocked.check(address, 'ipv6'));
    if (!publicAddresses.length || publicAddresses.length !== addresses.length) {
      return callback(new Error('仅允许连接公网地址。'));
    }
    if (options.all) return callback(null, publicAddresses);
    const [first] = publicAddresses;
    callback(null, first.address, first.family);
  });
}

function httpsURL(value) {
  if (typeof value !== 'string' || value.length > 4_096 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      !url.hash && HOST.test(url.hostname) && !url.hostname.endsWith('.local') ? url : null;
  } catch {
    return null;
  }
}

function hosts(values) {
  if (!Array.isArray(values) || !values.length || values.length > 20) throw new Error('站点主机列表无效。');
  return new Set(values.map(value => {
    if (typeof value !== 'string' || !HOST.test(value.toLowerCase()) || value.toLowerCase().endsWith('.local')) {
      throw new Error('主机白名单只接受完整公网域名。');
    }
    return value.toLowerCase();
  }));
}

function cleanHeader(value) {
  if (value == null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 512 || /[^\x20-\x7e]/.test(value)) throw new Error('请求头格式无效。');
  return value.trim() || undefined;
}

function inHosts(value, allowed) {
  const url = httpsURL(value);
  return url && allowed.has(url.hostname) ? url : null;
}

function playlist(value, allowed) {
  const url = inHosts(value, allowed);
  return url && /\.m3u8$/i.test(url.pathname) ? url : null;
}

function validateSelector(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 200 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`${label}格式无效。`);
  }
  try { load('<a href="/"></a>')(value); }
  catch { throw new Error(`${label}不是有效的 CSS 选择器。`); }
  return value.trim();
}

export function parseDirectHLSProfiles(config) {
  if (config?.enabled !== true) return [];
  if (!Array.isArray(config.profiles) || config.profiles.length > 12) throw new Error('流媒体配置最多支持 12 个站点。');
  const usedHosts = new Set();
  return config.profiles.map(profile => {
    const pageHosts = hosts(profile?.pageHosts);
    const mediaHosts = hosts(profile?.mediaHosts);
    const name = title(profile?.name);
    if (!name || name.length > 64) throw new Error('请填写站点名称。');
    for (const host of pageHosts) {
      if (usedHosts.has(host)) throw new Error('播放页域名在多个配置中重复。');
      usedHosts.add(host);
    }

    const referer = cleanHeader(profile.headers?.referer);
    const origin = cleanHeader(profile.headers?.origin);
    const userAgent = cleanHeader(profile.headers?.userAgent);
    const refererURL = referer && referer !== 'page' ? inHosts(referer, pageHosts) : null;
    const originURL = origin ? inHosts(origin, pageHosts) : null;
    if (referer && referer !== 'page' && !refererURL) throw new Error('Referer 必须属于已配置的播放页域名。');
    if (origin && (!originURL || originURL.pathname !== '/' || originURL.search)) {
      throw new Error('Origin 必须是已配置播放页域名的 HTTPS 源站地址。');
    }

    const entries = new Map();
    if (profile.entries != null && (!Array.isArray(profile.entries) || profile.entries.length > 30)) {
      throw new Error('每个站点最多支持 30 条手动映射。');
    }
    for (const entry of profile.entries ?? []) {
      const page = inHosts(entry?.pageUrl, pageHosts);
      const stream = playlist(entry?.playlistUrl, mediaHosts);
      if (!page || !stream || entries.has(page.href)) throw new Error('播放页和 HLS 链接映射无效或重复。');
      entries.set(page.href, { url: stream.href, title: title(entry.title) });
    }
    let catalog = null;
    if (profile.catalog != null) {
      const url = inHosts(profile.catalog.url, pageHosts);
      if (!url) throw new Error('列表地址必须属于已配置的播放页域名。');
      const mode = profile.catalog.mode ?? 'direct';
      if (mode !== 'direct' && mode !== 'browser') throw new Error('列表读取方式无效。');
      catalog = {
        url, mode,
        linkSelector: validateSelector(profile.catalog.linkSelector, '视频链接选择器'),
        nextSelector: validateSelector(profile.catalog.nextSelector || 'a[rel~="next"][href]', '下一页选择器'),
      };
    }
    const network = profile.network ?? 'inherit';
    if (!['inherit', 'direct', 'proxy'].includes(network)) throw new Error('网页请求网络方式无效。');
    const id = createHash('sha256').update([...pageHosts].sort().join('\n')).digest('hex').slice(0, 24);
    return { id, name, pageHosts, mediaHosts, network, referer, origin: originURL?.origin, userAgent, entries, catalog };
  });
}

function redirectPage(url, location, pageHosts, redirects) {
  const target = redirects && typeof location === 'string' && location && URL.canParse(location, url)
    ? inHosts(new URL(location, url).href, pageHosts) : null;
  if (!target) throw new Error('网页重定向超出站点配置。');
  return target;
}

function checkPageResponse(status, contentType) {
  if (status !== 200 || !/^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(contentType ?? '')) {
    throw Object.assign(new Error(`电脑端未取得可解析的网页（HTTP ${status}）。`), { httpStatus: status });
  }
}

function requestPage(url, pageHosts, signal, redirects = 2) {
  return new Promise((resolve, reject) => {
    const request = get(url, {
      lookup: publicLookup,
      signal,
      agent: false,
      headers: PAGE_HEADERS,
    }, response => {
      response.on('error', reject);
      try {
        if (PAGE_REDIRECTS.has(response.statusCode)) {
          const target = redirectPage(url, response.headers.location, pageHosts, redirects);
          response.destroy();
          return resolve(requestPage(target, pageHosts, signal, redirects - 1));
        }
        checkPageResponse(response.statusCode, response.headers['content-type']);
      } catch (error) {
        response.destroy();
        return reject(error);
      }

      let size = 0;
      const chunks = [];
      response.on('data', chunk => {
        size += chunk.length;
        if (size > PAGE_LIMIT) {
          response.destroy(new Error('播放页超过解析大小上限。'));
        } else {
          chunks.push(chunk);
        }
      });
      response.on('end', () => resolve({ html: Buffer.concat(chunks).toString('utf8'), page: url }));
    });
    request.on('error', reject);
  });
}

async function requestProxyPage(url, pageHosts, signal, proxyUrl) {
  // The configured proxy resolves allowlisted hostnames. Keep TLS hostname
  // verification and apply the same URL restrictions to every redirect.
  const transport = createTransport({ proxyUrl, timeoutMs: PAGE_TIMEOUT });
  let page = url;
  for (let redirects = 2; ; redirects--) {
    const response = await transport.request(page, { headers: PAGE_HEADERS, signal, maxResponseBytes: PAGE_LIMIT });
    if (!PAGE_REDIRECTS.has(response.status)) {
      checkPageResponse(response.status, response.headers['content-type']);
      return { html: response.body, page };
    }
    page = redirectPage(page, response.headers.location, pageHosts, redirects);
  }
}

function title(value) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 160) : '';
}

function mediaItem(page, text) {
  const id = 'hls:' + createHash('sha256').update(page.href).digest('hex');
  return { id, platform: 'hls', text, pageUrl: page.href };
}

function resolveAnchor(anchor, page, allowed) {
  if (typeof anchor !== 'string' || !anchor.trim() || anchor.length > 1_024 || !URL.canParse(anchor, page)) return null;
  const url = new URL(anchor, page);
  url.hash = '';
  return inHosts(url.href, allowed);
}

function configError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

export function createDirectHLSService(configPath, {
  loadPage = requestPage, loadProxyPage = requestProxyPage, proxyConfig = () => null, browserCatalog, now = Date.now,
} = {}) {
  let saveTail = Promise.resolve();
  const cursors = new Map();
  const pageCache = new Map();

  function networkProxy(profile) {
    const proxy = proxyConfig();
    if (profile.network === 'direct' || (profile.network === 'inherit' && proxy?.scope !== 'all')) return '';
    const url = proxy?.url?.trim() || '';
    if (!url && profile.network === 'proxy') throw new Error('这个 HLS 站点需要代理。请先在「本机服务与诊断」填写并保存代理地址。');
    return url;
  }

  async function loadSitePage(profile, url, proxyUrl, label) {
    const signal = AbortSignal.timeout(PAGE_TIMEOUT);
    const via = proxyUrl ? '经代理请求' : '直连';
    try {
      return await (proxyUrl
        ? loadProxyPage(url, profile.pageHosts, signal, proxyUrl)
        : loadPage(url, profile.pageHosts, signal));
    } catch (error) {
      if (signal.aborted || error.code === 'ABORT_ERR' || error.name === 'TimeoutError' || error.name === 'AbortError' ||
          error.code === 'request_timeout' || error.code === 'proxy_timeout') {
        throw new Error(`电脑端${via}${label}超时（12 秒）。`, { cause: error });
      }
      if (error.httpStatus === 403 || error.httpStatus === 429) {
        throw new Error(`站点拒绝了电脑端请求（${via}，HTTP ${error.httpStatus}）。请确认该网页在浏览器中能够打开。`, { cause: error });
      }
      if (error.httpStatus) {
        throw new Error(`电脑端${via}未取得可解析的${label}（HTTP ${error.httpStatus}）。`, { cause: error });
      }
      throw error;
    }
  }

  async function getConfig() {
    let source;
    try { source = await readFile(configPath); }
    catch (error) {
      if (error.code === 'ENOENT') return { config: { enabled: false, profiles: [] }, revision: 'missing' };
      throw error;
    }
    if (source.length > STREAMING_CONFIG_LIMIT) throw configError('streaming.json 超过大小上限。');
    let config;
    try { config = JSON.parse(source); }
    catch { throw configError('streaming.json 格式有误，请先修正 JSON。'); }
    return { config, revision: createHash('sha256').update(source).digest('hex') };
  }

  function validateConfig(config) {
    if (typeof config?.enabled !== 'boolean' || !Array.isArray(config?.profiles)) {
      throw configError('配置需要包含 enabled 和 profiles。');
    }
    try { return parseDirectHLSProfiles({ ...config, enabled: true }); }
    catch (error) { throw configError(error.message); }
  }

  function saveConfig(config, revision) {
    const saving = saveTail.then(async () => {
      const current = await getConfig();
      if (revision !== current.revision) throw configError('配置已在别处修改，请重新读取后再保存。', 409);
      validateConfig(config);
      const source = JSON.stringify(config, null, 2) + '\n';
      if (Buffer.byteLength(source) > STREAMING_CONFIG_LIMIT) throw configError('配置超过大小上限。');
      const temporary = configPath + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(temporary, source, { flag: 'wx', mode: 0o600 });
        await rename(temporary, configPath);
      } finally {
        await rm(temporary, { force: true });
      }
      return getConfig();
    });
    saveTail = saving.catch(() => {});
    return saving;
  }

  async function profiles() {
    try {
      const { config, revision } = await getConfig();
      return { profiles: parseDirectHLSProfiles(config), revision };
    } catch {
      throw new Error('电脑端 HLS 站点配置有误。');
    }
  }

  async function resolve(input) {
    const page = httpsURL(input);
    if (!page) throw new Error('请提交有效的 HTTPS 播放页地址。');

    const active = await profiles();
    const profile = active.profiles.find(candidate => candidate.pageHosts.has(page.hostname));
    if (!profile) throw new Error('这个播放页未匹配到电脑端配置的 HLS 站点。');

    let media = profile.entries.get(page.href);
    let finalPage = page;
    if (!media) {
      const result = await loadSitePage(profile, page, networkProxy(profile), '播放页');
      finalPage = result.page;
      if (isChallengeHtml(result.html)) throw new Error('播放页要求在浏览器中完成访问验证。');
      if ([...result.html.matchAll(/function\s*\(\s*p\s*,\s*a\s*,/g)].length > 24) {
        throw new Error('播放页超过脚本解析上限。');
      }
      const candidates = extractPlaylistUrls(result.html).flatMap(value => {
        const allowed = playlist(value, profile.mediaHosts);
        return allowed ? [allowed.href] : [];
      });
      const url = selectBestPlaylistUrl(candidates, { preferredCdnHosts: [...profile.mediaHosts], hasFormatSort: true });
      if (!url) throw new Error('播放页未提供可用的 HLS 列表，或媒体域名未加入配置。');
      const pageTitle = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(result.html)?.[1];
      media = { url, title: title(pageTitle) };
    }
    return {
      item: mediaItem(page, media.title || profile.name),
      direct: {
        url: media.url,
        referer: profile.referer === 'page' ? finalPage.origin + finalPage.pathname : profile.referer,
        origin: profile.origin,
        userAgent: profile.userAgent,
      },
    };
  }

  async function readDirectList(profile, url, proxyUrl) {
    const result = await loadSitePage(profile, url, proxyUrl, '列表页');
    if (isChallengeHtml(result.html)) throw new Error('列表页需要在浏览器中完成访问验证。');
    const $ = load(result.html);
    return {
      page: result.page.href,
      links: $(profile.catalog.linkSelector).toArray().map(node => {
        const anchor = $(node);
        return {
          href: anchor.attr('href'),
          title: anchor.attr('title'),
          text: anchor.text(),
          alt: anchor.find('img').first().attr('alt'),
        };
      }),
      nextHref: $(profile.catalog.nextSelector).first().attr('href'),
    };
  }

  async function fetchCatalogPage(profile, url, proxyUrl) {
    if (profile.catalog.mode === 'browser' && !browserCatalog) throw new Error('当前 daemon 未启用浏览器列表读取。');
    const result = profile.catalog.mode === 'browser'
      ? await browserCatalog.loadList(url, profile, proxyUrl)
      : await readDirectList(profile, url, proxyUrl);
    const page = inHosts(result.page, profile.pageHosts);
    if (!page) throw new Error('列表页跳转到了站点配置以外的地址。');
    const items = new Map();
    for (const anchor of result.links) {
      if (items.size === CATALOG_ITEM_LIMIT) break;
      const video = resolveAnchor(anchor.href, page, profile.pageHosts);
      if (!video || video.href === page.href || /\.m3u8$/i.test(video.pathname) || items.has(video.href)) continue;
      const label = title(anchor.title) || title(anchor.text?.replace(/\s+/g, ' ')) || title(anchor.alt);
      items.set(video.href, mediaItem(video, label || video.pathname.split('/').pop() || profile.name));
    }
    const next = resolveAnchor(result.nextHref, page, profile.pageHosts);
    return { items: [...items.values()], next: next?.origin === page.origin && next.href !== page.href ? next : null };
  }

  function cachedCatalogPage(profile, url, revision) {
    const proxyUrl = networkProxy(profile);
    const proxyKey = createHash('sha256').update(proxyUrl).digest('hex');
    const key = revision + ':' + proxyKey + ':' + url.href;
    const existing = pageCache.get(key);
    if (existing && existing.expires > now()) return existing.promise;
    if (pageCache.size >= 32) pageCache.delete(pageCache.keys().next().value);
    const record = { expires: now() + 45_000, promise: null };
    record.promise = fetchCatalogPage(profile, url, proxyUrl).catch(error => {
      if (pageCache.get(key) === record) pageCache.delete(key);
      throw error;
    });
    pageCache.set(key, record);
    return record.promise;
  }

  async function catalogs() {
    const active = await profiles();
    return active.profiles.filter(profile => profile.catalog).map(({ id, name }) => ({ id, name }));
  }

  async function list({ id, cursor, userID }) {
    const active = await profiles();
    const profile = active.profiles.find(option => option.id === id && option.catalog);
    if (!profile) throw new Error('这个 HLS 站点未配置列表。');
    const position = cursor
      ? cursors.get(cursor)
      : { url: profile.catalog.url, offset: 0, seen: new Set(), visited: new Set() };
    if (!position || (cursor && (position.userID !== userID || position.id !== id ||
        position.revision !== active.revision || position.expires <= now()))) {
      throw new Error('列表分页已失效，请重新打开站点。');
    }

    const page = await cachedCatalogPage(profile, position.url, active.revision);
    const seen = new Set(position.seen);
    const items = [];
    let offset = position.offset;
    while (offset < page.items.length && items.length < CATALOG_BATCH) {
      const item = page.items[offset++];
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
    const visited = new Set([...position.visited, position.url.href]);
    const samePage = offset < page.items.length;
    const next = samePage ? position.url : page.next;
    let nextCursor;
    if (next && seen.size < 500 && visited.size < 25 && (samePage || !visited.has(next.href))) {
      nextCursor = randomUUID();
      if (cursors.size >= 120) cursors.delete(cursors.keys().next().value);
      cursors.set(nextCursor, {
        id, userID, revision: active.revision, expires: now() + CATALOG_CURSOR_TTL,
        url: next, offset: samePage ? offset : 0, seen, visited,
      });
    }
    return { items, cursor: nextCursor };
  }

  async function preview(config, index) {
    const profile = validateConfig(config)[index];
    if (!profile?.catalog) throw configError('请先填写该站点的列表地址和选择器。');
    const { items, next } = await fetchCatalogPage(profile, profile.catalog.url, networkProxy(profile));
    return { items: items.slice(0, 8), count: items.length, hasNext: Boolean(next) };
  }

  return { getConfig, saveConfig, preview, resolve, catalogs, list };
}
