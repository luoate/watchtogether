import { createHash } from 'node:crypto';
import { lookup } from 'node:dns';
import { readFile } from 'node:fs/promises';
import { get } from 'node:https';
import { BlockList } from 'node:net';
import { extractPlaylistUrls } from '../../../hls-extractor/src/packer.js';
import { isChallengeHtml } from '../../../hls-extractor/src/navigation.js';
import { selectBestPlaylistUrl } from '../../../hls-extractor/src/playlist.js';

const PAGE_LIMIT = 768 * 1024;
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
    return { name, pageHosts, mediaHosts, referer, origin: originURL?.origin, userAgent, entries };
  });
}

function requestPage(url, pageHosts, signal, redirects = 2) {
  return new Promise((resolve, reject) => {
    const request = get(url, {
      lookup: publicLookup,
      signal,
      agent: false,
      headers: { Accept: 'text/html,application/xhtml+xml', 'Accept-Encoding': 'identity' },
    }, response => {
      response.on('error', reject);
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        response.destroy();
        const target = URL.canParse(response.headers.location ?? '', url)
          ? inHosts(new URL(response.headers.location ?? '', url).href, pageHosts) : null;
        if (!redirects || !response.headers.location || !target) return reject(new Error('播放页重定向超出站点配置。'));
        return resolve(requestPage(target, pageHosts, signal, redirects - 1));
      }
      if (response.statusCode !== 200 || !/^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(response.headers['content-type'] ?? '')) {
        response.destroy();
        return reject(new Error(`电脑端未取得可解析的播放页（HTTP ${response.statusCode}）。`));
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

function title(value) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 160) : '';
}

export function createDirectHLSResolver(configPath, { loadPage = requestPage } = {}) {
  return async input => {
    const page = httpsURL(input);
    if (!page) throw new Error('请提交有效的 HTTPS 播放页地址。');

    let profiles;
    try {
      const source = await readFile(configPath);
      if (source.length > 256 * 1024) throw new Error('配置过大。');
      profiles = parseDirectHLSProfiles(JSON.parse(source));
    } catch (error) {
      throw new Error(error.code === 'ENOENT' ? '电脑端尚未配置 HLS 站点。' : '电脑端 HLS 站点配置有误。');
    }
    const profile = profiles.find(candidate => candidate.pageHosts.has(page.hostname));
    if (!profile) throw new Error('这个播放页未匹配到电脑端配置的 HLS 站点。');

    let media = profile.entries.get(page.href);
    let finalPage = page;
    if (!media) {
      const result = await loadPage(page, profile.pageHosts, AbortSignal.timeout(12_000));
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
    const id = 'hls:' + createHash('sha256').update(page.href).digest('hex');
    return {
      item: { id, platform: 'hls', text: media.title || profile.name, pageUrl: page.href },
      direct: {
        url: media.url,
        referer: profile.referer === 'page' ? finalPage.origin + finalPage.pathname : profile.referer,
        origin: profile.origin,
        userAgent: profile.userAgent,
      },
    };
  };
}
