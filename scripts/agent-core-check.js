// Offline checks for packages/agent-core.
//
// Runs the real RoomAgent against a fake polling socket, the real follow feed
// against a stub XProvider, and the whole room service (login -> key -> room
// join -> leave) against a local HTTP server. No X access and no browser.

import assert from 'node:assert/strict';
import http from 'node:http';

import {
  b64urlEncode,
  computerKeyId,
  createCipher,
  generateComputerKeyPair,
  generateRoomKey,
  normalizeAgentSettings,
  openFollowReply,
  randomBytes,
  sealFollowRequest,
  shortItemId,
  wrapRoomKey,
} from '@wt/shared';
import {
  RoomAgent,
  createFollowFeed,
  createMemoryStorage,
  createSettingsStore,
  resolveTweet,
} from '../packages/agent-core/src/index.js';
import { startRoomService } from '../apps/daemon/src/index.js';
import { youTubeSearchVideos } from '../packages/agent-core/src/youtube.js';

let passed = 0;
function check(condition, message) {
  assert.ok(condition, message);
  passed += 1;
}

// Keep the clock override scoped to the offline client-cache fixture.
{
  const realNow = Date.now;
  const ttl = 60 * 60 * 1000;
  let now = Date.UTC(2026, 6, 8);
  let homepageCalls = 0;
  let version = '2.20260708.11.12';
  let offline = false;
  const versions = [];
  const fetchImpl = async (url, init) => {
    if (url === 'https://www.youtube.com/') {
      homepageCalls += 1;
      if (offline) throw new Error('offline homepage');
      return new Response(`{"INNERTUBE_CLIENT_VERSION":"${version}","visitorData":"fixture"}`);
    }
    assert.equal(url, 'https://www.youtube.com/youtubei/v1/search');
    const sentVersion = JSON.parse(init.body).context.client.clientVersion;
    assert.equal(init.headers['X-YouTube-Client-Version'], sentVersion);
    versions.push(sentVersion);
    return Response.json({});
  };
  const search = () => youTubeSearchVideos({ query: 'fixture', fetchImpl });
  try {
    Date.now = () => now;
    await Promise.all([search(), search()]);
    check(homepageCalls === 1 && versions.length === 2 && versions.every(value => value === version),
      'concurrent YouTube searches share one refresh and use the four-part version');
    now += ttl;
    version = '2.20260709.13.14';
    await search();
    await search();
    check(homepageCalls === 2 && versions.slice(-2).every(value => value === version),
      'successful YouTube refresh renews the TTL');
    now += ttl;
    offline = true;
    await search();
    await search();
    check(homepageCalls === 3 && versions.slice(-2).every(value => value === version),
      'failed YouTube refresh retains the last version and backs off for a TTL');
  } finally {
    Date.now = realNow;
  }
}

async function waitFor(predicate, message, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(message);
}

function rawItem(id, handle = 'alice') {
  return {
    id,
    screenName: handle,
    name: handle,
    text: `video ${id}`,
    video: {
      poster: 'https://pbs.twimg.com/p.jpg',
      aspect: [16, 9],
      variants: [{ url: `https://video.twimg.com/${id}.mp4`, bitrate: 1000 }],
    },
  };
}

// ---------------------------------------------------------------------------
// Settings store and pure discovery helpers
// ---------------------------------------------------------------------------
{
  const storage = createMemoryStorage();
  const store = createSettingsStore({ storage });
  const initial = await store.load();
  check(initial.relatedEnabled === true, 'settings store returns defaults');
  await store.cache({ exploreTopics: ['cats'], relatedEnabled: false });
  const loaded = await store.load();
  check(loaded.relatedEnabled === false, 'settings cache round-trips');
  check(loaded.exploreTopics.join(',') === 'cats', 'settings topics round-trip');
}

// ---------------------------------------------------------------------------
// Follow feed: timeline first, search fallback, paging
// ---------------------------------------------------------------------------
{
  const run = (timeline, search) => {
    const calls = [];
    const feed = createFollowFeed({
      xProvider: {
        userMedia: (input) => { calls.push(['timeline', input]); return timeline(input); },
        searchVideos: (input) => { calls.push(['search', input]); return search(input); },
      },
    });
    return { feed, calls };
  };

  {
    const { feed, calls } = run(
      async ({ cursor }) => ({
        items: Array.from({ length: 10 }, (_, i) => rawItem(`1000${i}`)).reverse(),
        cursor: cursor ? '' : 'T-CUR',
      }),
      async () => { throw new Error('search must not run'); },
    );
    const reply = await feed.fetchFollowFeed({ handles: ['alice'] });
    check(calls.every(([kind]) => kind === 'timeline'), 'a working timeline excludes search');
    check(reply.groups[0].items.length === 10, 'the timeline fills a full page');
    check(reply.groups[0].cursor === 'T-CUR', 'the timeline cursor reaches the reply');
  }

  {
    const { feed, calls } = run(
      async () => { throw new Error('X refused'); },
      async ({ cursor }) => ({
        items: Array.from({ length: 10 }, (_, i) => rawItem(`2000${i}`)).reverse(),
        cursor: cursor ? '' : 'S-CUR',
      }),
    );
    const reply = await feed.fetchFollowFeed({ handles: ['alice'] });
    check(calls[0][0] === 'timeline', 'the timeline is tried first');
    check(calls.slice(1).every(([kind]) => kind === 'search'), 'search takes over after a refusal');
    check(reply.groups[0].cursor === 'S-CUR', 'the fallback cursor reaches the reply');
  }
}

// ---------------------------------------------------------------------------
// RoomAgent over a fake polling socket
// ---------------------------------------------------------------------------
function fakeSocket() {
  const sent = [];
  return {
    readyState: 0,
    sent,
    send(raw) {
      const message = JSON.parse(raw);
      if (message.type === 'agent:hello') return;
      sent.push(message);
    },
    close() { this.readyState = 3; },
    emit(envelope) {
      this.onmessage?.({ data: JSON.stringify({ type: 'agent:msg', envelope }) });
    },
    open() {
      this.readyState = 1;
      this.onopen?.();
    },
  };
}

{
  const roomId = 'ABC123';
  const roomKey = generateRoomKey();
  const peerCipher = await createCipher(roomKey, roomId);
  const socket = fakeSocket();
  const storage = createMemoryStorage();
  const keyPair = await generateComputerKeyPair();

  const resolutionOrder = [];
  const provider = {
    async fetchRelated() {
      return {
        items: [
          rawItem('2120867174654918703'),
          rawItem('2120867174654918711'),
          rawItem('2120867174654918711'),
          rawItem('2120867174654918755'),
        ],
        cursor: 'FEED-CURSOR',
      };
    },
    async searchVideos({ query }) {
      if (query === 'broken-topic') throw new Error('unavailable topic');
      return { items: [rawItem('2120867174654918722', 'bob')], cursor: 'SEARCH-CURSOR' };
    },
    async userMedia() {
      return { items: [rawItem('2120867174654918733', 'carol')], cursor: '' };
    },
    async fetchTweet() {
      resolutionOrder.push('graphql');
      return rawItem('2120867174654918744', 'dave');
    },
  };

  const agent = new RoomAgent({
    serverUrl: 'http://127.0.0.1:9',
    roomId,
    roomToken: 'room-token-for-the-agent-123',
    roomKey,
  }, {
    storage,
    xProvider: provider,
    accountHomes: { douyin: {
      available: () => true,
      fetchPage: async () => ({ items: [{ id: 'douyin:7356906132482428172', platform: 'douyin', text: '海岸日出' }], cursor: '' }),
    } },
    computerPrivateKey: keyPair.privateKey,
    createSocket: () => socket,
    fetch: async (url, init) => {
      if (String(url).startsWith('https://v.douyin.com/') && init?.redirect === 'manual') {
        return new Response(null, { status: 302, headers: { location: 'https://www.douyin.com/video/7356906132482428172?previous_page=app_code_link' } });
      }
      throw new Error('offline');
    },
  });

  const noCatalogOrCredentials = normalizeAgentSettings({ sites: {
    bilibili: { enabled: true }, twitch: { enabled: true }, vimeo: { enabled: true }, douyin: { enabled: true },
  } });
  const searchable = await agent.availableSites(noCatalogOrCredentials, true);
  check(['bilibili', 'twitch', 'vimeo'].every(site => searchable.includes(site)),
    'online search does not require a catalog or manually supplied credentials');
  check(!searchable.includes('douyin') && (await agent.availableSites(noCatalogOrCredentials)).includes('douyin'),
    'account-home availability does not advertise keyword search');
  const disabled = normalizeAgentSettings({ sites: { bilibili: { enabled: false } } });
  check(!(await agent.availableSites(disabled, true)).includes('bilibili'), 'disabled online site stays out of search');

  await agent.start();
  socket.open();
  await waitFor(() => agent.isConnected(), 'agent connects to the fake socket', 1_000);
  check(agent.isConnected(), 'agent reports connected');

  let clientSeq = 0;
  const send = async (event) => {
    clientSeq += 1;
    socket.emit(await peerCipher.seal('web-client', clientSeq, event));
  };
  const replyFor = async (requestId) => {
    let found = null;
    await waitFor(() => {
      for (const message of socket.sent) {
        if (message.type !== 'agent:msg') continue;
        found = message.envelope;
        if (found) return true;
      }
      return false;
    }, `reply for ${requestId}`, 2_000);
    const event = await peerCipher.open(found);
    socket.sent.length = 0;
    return event;
  };

  // The agent announces the account's tunables right after it connects; every
  // room member applies that envelope before it asks for anything else.
  const initialSettings = await replyFor('settings-0');
  check(initialSettings.type === 'agent:settings', 'agent announces settings on connect');
  check(Array.isArray(initialSettings.settings.exploreTopics), 'settings envelope carries the normalized shape');
  check(initialSettings.accountHomeSites.includes('douyin') && initialSettings.availableSites.includes('douyin'),
    'the connected computer advertises the Douyin home feed');
  await send({ type: 'recommend:request', requestId: 'douyin-home', batchId: 'douyin-home', platform: 'douyin',
    origin: 'manual', mode: 'account', sources: [{ kind: 'account', platform: 'douyin', weight: 100 }] });
  const home = await replyFor('douyin-home');
  check(home.items?.[0]?.id === 'douyin:7356906132482428172' && home.items[0].recommendSource.kind === 'account',
    'explicit account mode delivers the Douyin recommendation to the viewer');

  await send({
    type: 'feed:request',
    requestId: 'feed-1',
    seedId: '2120867174654918703',
    seedHandle: 'alice',
  });
  const feedReply = await replyFor('feed-1');
  check(feedReply.type === 'feed:items', 'feed request returns feed:items');
  check(feedReply.items.length === 2, 'feed reply drops the seed and the duplicate');
  check(feedReply.cursor === 'FEED-CURSOR', 'feed reply keeps the provider cursor');

  await send({ type: 'search:request', requestId: 'search-1', query: 'cats' });
  const searchReply = await replyFor('search-1');
  check(searchReply.type === 'search:items', 'search request returns search:items');
  check(searchReply.items.length === 1, 'search reply carries the video');

  await send({ type: 'agent:fetch', requestId: 'fetch-1', tweetId: '2120867174654918744' });
  const fetchReply = await replyFor('fetch-1');
  check(fetchReply.type === 'item', 'agent:fetch prefers the provider');
  check(fetchReply.item.handle === 'dave', 'provider tweet is converted to a feed item');
  check(resolutionOrder.join(',') === 'graphql', 'provider resolution does not touch syndication');

  const requestId = 'follow-1';
  const replyKey = randomBytes(32);
  const sealed = await sealFollowRequest(keyPair.publicKey, {
    v: 1,
    requestId,
    handles: ['carol'],
    cursor: '',
    exclude: [],
    limit: 10,
    replyKey: b64urlEncode(replyKey),
  }, requestId);
  await send({ type: 'follow:request', requestId, sealed });
  const followReply = await replyFor(requestId);
  check(followReply.type === 'follow:items', 'follow request returns follow:items');
  const opened = await openFollowReply(replyKey, requestId, followReply.sealed);
  check(opened.groups[0].items.length === 1, 'the sealed follow reply opens to one video');

  await send({
    type: 'recommend:request',
    requestId: 'recommend-1',
    batchId: 'batch-1',
    origin: 'manual',
    sources: [{ kind: 'interest', queries: ['cats'], weight: 1 }],
    shuffleSeed: 7,
    expiresAt: Date.now() + 30_000,
  });
  const recommendReply = await replyFor('recommend-1');
  check(recommendReply.type === 'recommend:items', 'recommend request returns recommend:items');

  // The topic rotator cools each account's recently used keywords; without a
  // reset the earlier 'cats' request would rotate this test's healthy query
  // away and mask the partial-failure behavior under test.
  await storage.local.remove('wtRecommendationTopicRounds');
  for (const queries of [['cats', 'broken-topic'], ['broken-topic', 'cats']]) {
    const requestId = 'partial-' + queries[0];
    await send({ type: 'recommend:request', requestId, batchId: requestId, origin: 'manual',
      userId: 'partial-' + queries[0],
      sources: [{ kind: 'interest', queries, weight: 1 }], shuffleSeed: 7, expiresAt: Date.now() + 30_000 });
    const batch = await replyFor(requestId);
    check(batch.items.some(item => item.id === '2120867174654918722'), 'a healthy query survives its sibling failing');
    check(batch.failures.some(f => f.message === 'unavailable topic'), 'partial query failure is reported');
  }

  // A pasted share short link expands through its 302 and comes back as the
  // real douyin item.
  const shortId = shortItemId('https://v.douyin.com/iabc1234/');
  await send({ type: 'agent:fetch', requestId: 'short-1', itemId: shortId, tweetId: shortId });
  const shortReply = await replyFor('short-1');
  check(shortReply.type === 'item', 'a short link fetch expands and returns an item');
  check(shortReply.item?.id === 'douyin:7356906132482428172', 'the expanded short link resolves to the douyin video');

  agent.stop('done');
  check(!agent.isConnected(), 'stop closes the agent');
}

// ---------------------------------------------------------------------------
// agent:fetch falls back to syndication when the provider fails
// ---------------------------------------------------------------------------
{
  const roomId = 'DEF456';
  const roomKey = generateRoomKey();
  const peerCipher = await createCipher(roomKey, roomId);
  const socket = fakeSocket();
  const storage = createMemoryStorage();
  const keyPair = await generateComputerKeyPair();
  const calls = [];
  const tweetId = '2120867174654918755';

  const agent = new RoomAgent({
    serverUrl: 'http://127.0.0.1:9',
    roomId,
    roomToken: 'room-token-for-the-agent-456',
    roomKey,
  }, {
    storage,
    xProvider: {
      async fetchRelated() { return { items: [], cursor: '' }; },
      async searchVideos() { return { items: [], cursor: '' }; },
      async userMedia() { return { items: [], cursor: '' }; },
      async fetchTweet() {
        calls.push('graphql');
        throw new Error('x.com 拒绝解析');
      },
    },
    computerPrivateKey: keyPair.privateKey,
    createSocket: () => socket,
    fetch: async (url) => {
      calls.push('syndication');
      check(String(url).includes(tweetId), 'syndication receives the requested tweet id');
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            id_str: tweetId,
            user: {
              screen_name: 'erin',
              name: 'Erin',
              profile_image_url_https: 'https://pbs.twimg.com/erin.jpg',
            },
            text: 'public video',
            mediaDetails: [{
              type: 'video',
              media_url_https: 'https://pbs.twimg.com/erin.jpg',
              original_info: { width: 1280, height: 720 },
              video_info: {
                duration_millis: 12_000,
                variants: [
                  { content_type: 'video/mp4', url: `https://video.twimg.com/${tweetId}-360.mp4`, bitrate: 600_000 },
                  { content_type: 'video/mp4', url: `https://video.twimg.com/${tweetId}-720.mp4`, bitrate: 2_000_000 },
                  { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/playlist.m3u8' },
                ],
              },
            }],
          };
        },
      };
    },
  });

  await agent.start();
  socket.open();
  await waitFor(() => agent.isConnected(), 'fallback agent connects', 1_000);

  let clientSeq = 0;
  const send = async (event) => {
    clientSeq += 1;
    socket.emit(await peerCipher.seal('web-client', clientSeq, event));
  };
  const replyFor = async (requestId) => {
    let found = null;
    await waitFor(() => {
      for (const message of socket.sent) {
        if (message.type !== 'agent:msg') continue;
        found = message.envelope;
        if (found) return true;
      }
      return false;
    }, `reply for ${requestId}`, 2_000);
    const event = await peerCipher.open(found);
    socket.sent.length = 0;
    return event;
  };

  const initial = await replyFor('settings-0');
  check(initial.type === 'agent:settings', 'fallback agent announces settings');

  await send({ type: 'agent:fetch', requestId: 'fetch-2', tweetId });
  const reply = await replyFor('fetch-2');
  check(reply.type === 'item', 'syndication resolves the tweet after the provider fails');
  check(reply.item.source === 'syndication', 'fallback item carries the syndication source');
  check(reply.item.id === tweetId, 'fallback item id matches the request');
  check(reply.item.variants.length === 2, 'fallback item keeps only MP4 variants');
  check(calls.join(',') === 'graphql,syndication', 'provider is tried before syndication');

  agent.stop('done');
}

// ---------------------------------------------------------------------------
// Syndication is injectable and offline-safe
// ---------------------------------------------------------------------------
{
  let called = '';
  try {
    await resolveTweet('2120867174654918703', {
      fetch: async (url) => {
        called = url;
        return { ok: false, status: 404 };
      },
    });
  } catch (error) {
    check(/HTTP 404/.test(error.message), 'syndication surfaces the injected fetch status');
  }
  check(called.includes('cdn.syndication.twimg.com'), 'syndication calls the public endpoint');
}

// ---------------------------------------------------------------------------
// Whole room service against a local server: login -> key -> join -> leave
// ---------------------------------------------------------------------------
{
  const ROOM_ID = 'ROOM01';
  const roomKey = generateRoomKey();
  const serverState = {
    publicKey: null,
    keyId: '',
    wrapped: null,
    joined: false,
    left: 0,
    logins: 0,
    token: 'computer-token-0000',
    tokenSeq: 0,
    roomsHitsAuth: 0,
    settings: normalizeAgentSettings(),
    grant: 'agent-grant-token-1234567890',
  };

  const readBody = (request) => new Promise((resolve) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      try { resolve(JSON.parse(body || '{}')); } catch { resolve({}); }
    });
  });
  const sendJson = (response, status, data) => {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(data));
  };

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const path = url.pathname;
    if (path === '/api/auth/admin-login' && request.method === 'POST') {
      const input = await readBody(request);
      if (input.username !== 'admin' || input.password !== 'admin') return sendJson(response, 401, { error: 'bad_credentials' });
      serverState.logins += 1;
      serverState.tokenSeq += 1;
      serverState.token = `computer-token-${String(serverState.tokenSeq).padStart(4, '0')}`;
      return sendJson(response, 200, {
        token: serverState.token,
        user: { username: 'admin', isComputer: true },
      });
    }
    const authorized = request.headers.authorization === `Bearer ${serverState.token}`;
    if (path === '/api/computer/key' && request.method === 'POST') {
      if (!authorized) return sendJson(response, 401, { error: 'auth_required' });
      const input = await readBody(request);
      serverState.publicKey = input.publicKey;
      serverState.keyId = await computerKeyId(input.publicKey);
      serverState.wrapped = await wrapRoomKey(input.publicKey, roomKey, ROOM_ID);
      return sendJson(response, 200, { keyId: serverState.keyId, publicKey: input.publicKey });
    }
    if (path === '/api/computer/rooms' && request.method === 'GET') {
      if (!authorized) return sendJson(response, 401, { error: 'auth_required' });
      serverState.roomsHitsAuth += 1;
      const rooms = serverState.keyId
        ? [{
          roomId: ROOM_ID,
          mode: 'solo',
          participants: 1,
          agentConnected: serverState.joined,
          wrappedKey: serverState.wrapped,
        }]
        : [];
      return sendJson(response, 200, {
        keyId: serverState.keyId,
        settings: serverState.settings,
        rooms,
      });
    }
    if (path === '/api/computer/settings' && request.method === 'PUT') {
      serverState.settings = normalizeAgentSettings(await readBody(request));
      return sendJson(response, 200, { settings: serverState.settings });
    }
    if (path === `/api/rooms/${ROOM_ID}/computer-join` && request.method === 'POST') {
      return sendJson(response, 200, { ok: true, token: serverState.grant, mode: 'solo' });
    }
    if (path === `/api/rooms/${ROOM_ID}/join` && request.method === 'POST') {
      const input = await readBody(request);
      if (input.roomToken !== serverState.grant) return sendJson(response, 403, { error: 'bad_token' });
      serverState.joined = true;
      return sendJson(response, 200, {
        ok: true,
        token: 'agent-session-token-123456',
        serverTime: Date.now(),
        participants: [{ clientId: 'web-client' }],
        envelopes: [],
      });
    }
    if (path === `/api/rooms/${ROOM_ID}/poll` && request.method === 'GET') {
      return sendJson(response, 200, {
        serverTime: Date.now(),
        participants: [{ clientId: 'web-client' }],
        envelopes: [],
      });
    }
    if (path === `/api/rooms/${ROOM_ID}/messages` && request.method === 'POST') {
      return sendJson(response, 200, { ok: true });
    }
    if (path === `/api/rooms/${ROOM_ID}/leave` && request.method === 'POST') {
      serverState.left += 1;
      return sendJson(response, 200, { ok: true });
    }
    return sendJson(response, 404, { error: 'not_found' });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const storage = createMemoryStorage();
  const service = await startRoomService({
    config: {
      serverUrl: base,
      account: { username: 'admin', password: 'admin' },
      computerToken: '',
    },
    storage,
    xProvider: { fetchRelated: async () => ({ items: [], cursor: '' }) },
    pollMs: 100,
    retryMs: 100,
  });

  await waitFor(() => serverState.keyId !== '', 'the daemon registers its public key');
  check(service.keyId === serverState.keyId, 'the daemon registers the generated key');
  check(serverState.logins === 1, 'the daemon logs in once with the computer account');

  await waitFor(async () => (await service.controller.computerState()).online, 'the controller reports online');
  await waitFor(async () => {
    const state = await service.controller.computerState();
    return state.rooms.length === 1 && state.rooms[0].connected;
  }, 'the controller joins the room over HTTP');

  const saved = await service.controller.saveComputerSettings({ exploreTopics: ['space'] });
  check(saved.exploreTopics.join(',') === 'space', 'settings save returns the normalized value');
  check(serverState.settings.exploreTopics.join(',') === 'space', 'settings save reaches the server');

  // A server-side revocation (re-pairing, a redeployed site) must not leave the
  // service offline: it logs in again with the stored credentials and recovers.
  serverState.token = 'revoked-token-000000000000';
  await waitFor(() => serverState.logins === 2, 'a rejected token triggers one re-login');
  await waitFor(async () => (await storage.local.get('wtComputer')).wtComputer.computerToken === serverState.token,
    'the client finishes persisting the refreshed token');
  const storedAfter = await storage.local.get('wtComputer');
  check(storedAfter.wtComputer.computerToken === serverState.token, 'the refreshed token is persisted');
  const hitsAtRefresh = serverState.roomsHitsAuth;
  await waitFor(() => serverState.roomsHitsAuth > hitsAtRefresh,
    'polling continues with the refreshed token');
  check((await service.controller.computerState()).online, 'the controller stays online across the re-login');

  await service.stop();
  check(serverState.left >= 1, 'shutdown sends /leave for the joined room');

  await new Promise(resolve => server.close(resolve));
}

// 4. RoomAgent handles like:set (success, already favorited idempotency, error).
{
  const roomId = 'LIK123';
  const roomKey = generateRoomKey();
  const cipher = await createCipher(roomKey, roomId);
  const keyPair = await generateComputerKeyPair();
  const socket = fakeSocket();
  const likesCalled = [];
  let mode = 'ok';

  const agent = new RoomAgent({
    serverUrl: 'http://127.0.0.1:8787',
    roomId,
    roomToken: 'rt-like-1234567890',
    roomKey,
  }, {
    computerPrivateKey: keyPair.privateKey,
    storage: createMemoryStorage(),
    createSocket: () => socket,
    xProvider: {
      setLike: async ({ tweetId, liked }) => {
        likesCalled.push({ tweetId, liked });
        if (mode === 'already') throw new Error('You have already favorited this status.');
        if (mode === 'fail') throw new Error('rate limited');
        return { tweetId, liked };
      },
    },
  });

  await agent.start();
  socket.open();
  await waitFor(() => agent.isConnected(), 'agent connected', 2_000);
  const sendLike = async (requestId, tweetId, liked) => {
    const env = await cipher.seal('u-viewer', 1, {
      type: 'like:set',
      requestId,
      tweetId,
      liked,
    });
    await agent.onEnvelope({ ...env, serverTime: Date.now() });
  };

  await sendLike('l-1', '123456789', true);
  await sendLike('l-1', '123456789', true); // duplicate requestId is ignored
  mode = 'already';
  await sendLike('l-2', '123456789', true);
  mode = 'fail';
  await sendLike('l-3', '123456789', false);

  check(likesCalled.length === 3, 'duplicate like:set requestId is deduplicated');
  const results = [];
  for (const msg of socket.sent) {
    if (msg?.type === 'agent:msg') {
      const opened = await cipher.open(msg.envelope);
      if (opened.type === 'like:result') results.push(opened);
    }
  }
  check(results.length === 3, 'agent replies with like:result for each unique request');
  check(results[0]?.ok === true && results[0]?.liked === true, 'like:result reports ok on success');
  check(results[1]?.ok === true, 'already favorited error is treated as idempotent success');
  check(results[2]?.ok === false && /rate limited/.test(results[2]?.error || ''), 'like:result forwards failure error');

  await agent.stop();
}

// ---------------------------------------------------------------------------
// Short share links expand through their 302 and then resolve as real items
// ---------------------------------------------------------------------------
{
  const { expandShortLink, itemIdFromExpandedUrl } = await import('../packages/agent-core/src/short-links.js');
  const redirect = (location, status = 302) => new Response(null, { status, headers: { location } });
  const fetchImpl = async (url, init) => {
    check(String(url).startsWith('https://v.douyin.com/'), 'short-link request goes to the short host');
    check(init.headers['User-Agent'] === 'facebookexternalhit/1.1', 'short-link uses the crawler user agent');
    check(init.redirect === 'manual', 'short-link request never follows redirects automatically');
    if (init.method === 'HEAD') return redirect('https://www.douyin.com/video/7356906132482428172?previous_page=app_code_link');
    return redirect('', 200);
  };
  const url = await expandShortLink('https://v.douyin.com/iabc1234/', { fetchImpl });
  check(url === 'https://www.douyin.com/video/7356906132482428172?previous_page=app_code_link', 'short link expands to its 302 target');
  check(await expandShortLink('https://v.douyin.com/iabc1234/', { fetchImpl: () => { throw new Error('should be cached'); } }) === url,
    'expanded short links are cached');
  check(itemIdFromExpandedUrl(url) === 'douyin:7356906132482428172', 'expanded URL becomes a douyin item id');
  check(itemIdFromExpandedUrl('https://www.bilibili.com/video/BV1xx411c7mE?p=2&spm=x') === 'bilibili:BV1xx411c7mE~2', 'b23.tv expansion keeps the page part');
  check(itemIdFromExpandedUrl('https://www.tiktok.com/?_r=1') === null, 'a dead short link expands to no item');
  check(await expandShortLink('https://www.douyin.com/video/7356906132482428172', { fetchImpl }) === null, 'full links are not short links');
}

console.log(`agent-core-check: ${passed} assertions passed`);
