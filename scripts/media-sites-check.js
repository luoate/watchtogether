import assert from 'node:assert/strict';
import {
  cleanFeedItem, extractMediaTargets, itemExternalUrl, normalizeAgentSettings, parseItemId, parseSiteLink,
  planRecommendationSources, resetAgentSettings, sitePlayer, siteSettings, toClientAgentSettings, validateSiteCatalogs,
} from '@wt/shared';
import { accessStatus, discoveryCredentials, updateSiteAccess } from '../packages/agent-core/src/site-access.js';
import { createMemoryStorage } from '../packages/agent-core/src/storage.js';
import { sitePage } from '../packages/agent-core/src/site-discovery.js';
import { cleanFavorites } from '../apps/web/src/favorites.js';
import { cleanSeenKeys } from '../apps/web/src/seen.js';
import { qualityIndex, sdkQuality } from '../apps/web/src/room/quality.js';
import { hasBilibiliMedia, parseBilibiliMediaSources, playbackItem } from '../apps/web/src/room/bilibili-media.js';

const streams = [2160, 1080, 720].map(resolution => ({ resolution }));
assert.equal(qualityIndex(streams), 1);
assert.equal(qualityIndex([streams[0], streams[2]]), 1);
assert.equal(qualityIndex([{ width: 1080, height: 1920 }, ...streams]), 0);
assert.equal(qualityIndex([{ url: '/vid/3840x2160/sample' }, { url: '/vid/1280x720/sample' }]), 1);
assert.equal(qualityIndex([{ resolution: 2160 }, { resolution: 1440 }]), 1);
assert.equal(qualityIndex(streams, 'data'), 2);
assert.equal(qualityIndex([{ bitrate: 200 }, { bitrate: 100 }]), 0);
assert.equal(sdkQuality(['auto', '2160p', '720p60', '1080p60']), '1080p60');
assert.equal(sdkQuality(['auto', '4K', '2K']), '2K');
assert.equal(sdkQuality([{ id: 1080 }, { id: 1440 }]).id, 1080);

const links = [
  ['https://www.bilibili.com/video/BV1xx411c7mD?p=2', 'bilibili:BV1xx411c7mD~2', false],
  ['https://www.douyin.com/video/7356906132482428172', 'douyin:7356906132482428172', false],
  ['https://www.tiktok.com/@user/video/6718335390845095173', 'tiktok:6718335390845095173', true],
  ['https://www.twitch.tv/videos/123456', 'twitch:v123456', true],
  ['https://clips.twitch.tv/Test-clip', 'twitch:cTest-clip', false],
  ['https://vimeo.com/12345/aabbccddee', 'vimeo:12345~aabbccddee', true],
  ['https://tilvids.com/w/3dde86ae-3dc6-4a80-a7e9-689745178428', 'peertube:tilvids.com~3dde86ae-3dc6-4a80-a7e9-689745178428', true],
];
for (const [link, id, interactive] of links) {
  const [target] = extractMediaTargets(link);
  assert.equal(target.id, id);
  const item = cleanFeedItem({ ...target, embed: 'https://example.org', variants: [{ url: 'https://example.org' }] });
  assert.deepEqual(item.variants, []);
  assert.equal(sitePlayer(item, 'example.com').interactive, interactive);
  assert.equal(parseSiteLink(itemExternalUrl(item)).id, id);
  assert.equal(cleanFavorites([item])[0].id, id);
  assert.deepEqual([...cleanSeenKeys([id])], [id]);
}
const videoId = 'bilibili:BV1xx411c7mD';
const authorized = 'https://media.example.org/selected-part.mp4';
const mediaSources = parseBilibiliMediaSources(JSON.stringify({ [videoId + '~1']: authorized }));
const queueEntry = cleanFeedItem({ id: videoId, variants: [{ url: 'https://example.org/injected.mp4' }] });
assert.deepEqual(queueEntry.variants, []);
const localPlayback = playbackItem(queueEntry, mediaSources);
assert.equal(localPlayback.playback, 'video');
assert.equal(localPlayback.variants[0].url, authorized);
assert.equal(playbackItem({ ...queueEntry, id: videoId + '~1' }, mediaSources).variants[0].url, authorized);
assert(!JSON.stringify(queueEntry).includes(authorized));
assert.equal(cleanFeedItem(localPlayback).playback, 'site-native');
assert.deepEqual(cleanFeedItem(localPlayback).variants, []);
const secondPart = cleanFeedItem({ id: videoId + '~2' });
assert(!hasBilibiliMedia(secondPart, mediaSources));
assert.equal(playbackItem(secondPart, mediaSources), secondPart);
assert.equal(playbackItem(queueEntry, parseBilibiliMediaSources('')), queueEntry);
assert.equal(secondPart.playback, 'site-native');
assert.throws(() => parseBilibiliMediaSources(JSON.stringify({ [videoId]: authorized, [videoId + '~1']: authorized })));
for (const url of ['http://media.example.org/a.mp4', 'https://u:p@media.example.org/a.mp4', authorized + '#t=1', '/relative.mp4']) {
  assert.throws(() => parseBilibiliMediaSources(JSON.stringify({ [videoId]: url })));
}
assert.throws(() => parseBilibiliMediaSources(JSON.stringify({ 'douyin:7356906132482428172': authorized })));
assert.throws(() => parseBilibiliMediaSources('[]'));

assert.equal(parseSiteLink('https://vimeo.com.example.org/12345'), null);
assert.equal(parseSiteLink('https://example.org/w/3dde86ae-3dc6-4a80-a7e9-689745178428'), null);
assert.deepEqual(extractMediaTargets(links[0][0] + ' ' + links[0][1]).length, 1);

// Mobile share short links: the page hands them to the computer as short:*
// item ids; only the computer follows the 302.
const shortTargets = extractMediaTargets('https://v.douyin.com/iabc1234/ https://b23.tv/BV1xx411c7mD https://vm.tiktok.com/ZMhqkQpVn/');
assert.deepEqual(shortTargets.map(t => t.platform), ['short', 'short', 'short']);
assert(shortTargets.every(t => t.id.startsWith('short:')));
assert.equal(parseItemId(shortTargets[0].id).platform, 'short');
assert.equal(new URL(atob(shortTargets[0].id.slice(6).replace(/-/g, '+').replace(/_/g, '/'))).host, 'v.douyin.com');
assert.equal(parseItemId('short:!!!'), null);
assert.equal(extractMediaTargets('https://www.douyin.com/video/7356906132482428172')[0].id, 'douyin:7356906132482428172');

const catalog = [links[0][0] + ' Cats', 'https://www.bilibili.com/video/BV1xx411c7mE Space'];
const settings = normalizeAgentSettings({ sites: { bilibili: { manualLimit: 1, catalog }, youtube: { enabled: false } } });
assert.equal(siteSettings(settings, 'bilibili').manualLimit, 1);
assert.equal(siteSettings(settings, 'vimeo').manualLimit, settings.manualLimit);
assert.equal(siteSettings(settings, 'youtube').enabled, false);
assert.equal(toClientAgentSettings(settings).sites.bilibili.catalog, undefined);
assert.deepEqual(resetAgentSettings(settings).sites.bilibili.catalog, catalog);
assert.throws(() => validateSiteCatalogs({ bilibili: { catalog: [links[2][0]] } }), /第 1 行/);
assert.deepEqual(planRecommendationSources({ platform: 'mixed', availableSites: [] }), []);
assert(planRecommendationSources({ platform: 'mixed', topics: ['cats'], availableSites: ['bilibili'] })
  .every(source => source.platform === 'bilibili'));
const opts = { settings: siteSettings(settings, 'bilibili'), fetchImpl: async () => { throw new Error('fixture offline'); } };
assert.equal((await sitePage('bilibili', { ...opts, query: 'cats' })).items[0].id, links[0][1]);
await assert.rejects(sitePage('bilibili', { ...opts, query: 'other' }), /fixture offline/);
assert.equal((await sitePage('bilibili', { ...opts, query: 'other', browse: true })).items.length, 2);

const json = value => Response.json(value);
const peer = await sitePage('peertube', { query: 'cats', cursor: '4', settings: { instance: 'tilvids.com', discoveryPageLimit: 4 },
  fetchImpl(url) {
    const request = new URL(url);
    assert.equal(request.origin, 'https://tilvids.com');
    assert.equal(request.searchParams.get('start'), '4');
    assert.equal(request.searchParams.get('search'), 'cats');
    return json({ total: 12, data: [{ name: 'Cats', uuid: links.at(-1)[1].split('~')[1], duration: 7 }] });
  },
});
assert.equal(peer.cursor, '8');
assert.equal(peer.items[0].durationMs, 7000);
const vimeo = await sitePage('vimeo', { query: 'space', settings: {}, env: { WT_VIMEO_ACCESS_TOKEN: 'fixture' },
  fetchImpl(url, init) {
    assert.equal(new URL(url).origin, 'https://api.vimeo.com');
    assert.equal(init.headers.Authorization, 'Bearer fixture');
    return json({ data: [{ uri: '/videos/42', name: 'Space' }] });
  },
});
assert.equal(vimeo.items[0].id, 'vimeo:42');
const twitch = await sitePage('twitch', { query: 'channel', cursor: 'next', settings: {},
  env: { WT_TWITCH_APP_TOKEN: 'fixture', WT_TWITCH_CLIENT_ID: 'client' }, fetchImpl(url, init) {
    const request = new URL(url);
    assert.equal(request.origin, 'https://api.twitch.tv');
    assert.equal(init.headers['Client-Id'], 'client');
    if (request.pathname.endsWith('/channels')) return json({ data: [{ id: '1' }] });
    assert.equal(request.searchParams.get('after'), 'next');
    return json({ data: [{ id: '123', title: 'Stream' }], pagination: { cursor: 'last' } });
  },
});
assert.equal(twitch.items[0].id, 'twitch:v123');
assert.equal(twitch.cursor, 'last');

// Bilibili keyword search goes through the WBI-signed web interface, merging
// its results under any catalog entries that match the query.
const biliOptions = { query: 'cats', settings: siteSettings(settings, 'bilibili'),
  fetchImpl(url, init) {
    const request = new URL(url);
    if (request.origin === 'https://api.bilibili.com' && request.pathname === '/x/web-interface/nav') {
      return json({ code: -101, data: { wbi_img: {
        img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
        sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
      } } });
    }
    assert.equal(request.pathname, '/x/web-interface/search/type');
    assert(request.searchParams.get('w_rid')?.length === 32, 'search request carries a w_rid signature');
    assert(request.searchParams.get('wts'), 'search request carries a timestamp');
    assert(init.headers.Cookie.includes('buvid3='), 'search request carries a buvid3 cookie');
    if (request.searchParams.get('page') === '2') return json({ code: 0, data: { numResults: 23, result: [{ bvid: 'BV1Search03C', title: 'Older cats' }] } });
    assert.equal(request.searchParams.get('page'), '1');
    return json({ code: 0, data: { numResults: 23, result: [
      { bvid: 'BV1Search01A', title: 'Cat <em class="keyword">highlight</em>', author: 'up1', mid: 42, duration: 91, pubdate: 1700000000 },
      { bvid: 'BV1Search01A', title: 'duplicate', author: 'up2', mid: 7, duration: 5, pubdate: 1700000001 },
      { bvid: 'BV1Search02B', title: 'More cats', author: 'up3', mid: 43, duration: 30 },
    ] } });
  },
};
const bili = await sitePage('bilibili', biliOptions);
assert.equal(bili.items[0].id, 'bilibili:BV1xx411c7mD~2');
assert.equal(bili.items[1].id, 'bilibili:BV1Search01A');
assert.equal(bili.items[1].text, 'Cat highlight');
assert.equal(bili.items[1].authorId, '42');
assert.equal(bili.items[1].durationMs, 91000);
assert.equal(bili.items[2].id, 'bilibili:BV1Search02B');
assert.equal(bili.items.length, 3, 'duplicate search results are dropped');
assert.equal(bili.cursor, '2');
assert.deepEqual((await sitePage('bilibili', biliOptions)).items, bili.items);
const second = await sitePage('bilibili', { ...biliOptions, cursor: bili.cursor });
assert.deepEqual(second.items.map(item => item.id), ['bilibili:BV1Search03C']);
assert.equal(second.cursor, '');
await assert.rejects(sitePage('bilibili', { ...opts, query: 'cats', cursor: '2' }), /fixture offline/);
const local = createMemoryStorage().local;
const fallback = { WT_VIMEO_ACCESS_TOKEN: 'from-environment' };
assert.deepEqual(await accessStatus(local, 'vimeo', fallback), { source: 'environment' });
await updateSiteAccess(local, 'vimeo', { token: 'saved' }, async (url, init) => {
  assert.equal(new URL(url).origin, 'https://api.vimeo.com');
  assert.equal(init.headers.Authorization, 'Bearer saved');
  assert.equal(init.redirect, 'error');
  return json({ data: [] });
});
assert.deepEqual(await accessStatus(local, 'vimeo', fallback), { source: 'local' });
await assert.rejects(updateSiteAccess(local, 'vimeo', { token: 'expired' }, async () => new Response('', { status: 401 })), /401/);
assert.equal((await discoveryCredentials(local, fallback)).WT_VIMEO_ACCESS_TOKEN, 'saved');
await updateSiteAccess(local, 'twitch', { clientId: 'wt', token: 'another' }, async (url, init) => {
  assert.equal(new URL(url).origin, 'https://api.twitch.tv');
  assert.equal(init.headers['Client-Id'], 'wt');
  return json({ data: [] });
});
await updateSiteAccess(local, 'vimeo', { clear: true });
const credentials = await discoveryCredentials(local, fallback);
assert.equal(credentials.WT_VIMEO_ACCESS_TOKEN, 'from-environment');
assert.equal(credentials.WT_TWITCH_APP_TOKEN, 'another');
await assert.rejects(updateSiteAccess(local, 'youtube', { clear: true }), /不使用找片凭据/);
console.log('[ok] site URLs, player capabilities, library, independent settings, catalog and API discovery');
