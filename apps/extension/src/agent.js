import { createCipher, randomId } from './crypto.js';
import { PollingAgent } from './polling.js';
import { discover } from './discovery.js';
import { resolveTweet } from './syndication.js';
import { fetchRelatedFromTab, fetchTweetFromTab, searchVideosFromTab } from './feed.js';

const CONFIG_KEY = 'wtAgent';
const SEQ_KEY = 'wtAgentSeq';
const SENDER_KEY = 'wtAgentSenderId';
const STATUS_KEY = 'wtAgentStatus';
const FATAL_CODES = new Set([4003, 4004, 4005]);

let cfg = null;
let ws = null;
let cipher = null;
let clientSeq = 0;
let senderId = '';
let reconnectTimer = null;
let pingTimer = null;
// Recommendation and search requests used to share one chain, so a slow feed
// lookup delayed every search behind it. They now run independently and the
// shared history is merged when written.
let discoveryChain = Promise.resolve();
let searchChain = Promise.resolve();
const HISTORY_LIMIT = 1500;

function mergeHistory(...histories) {
  const ids = new Set();
  const media = new Set();
  for (const history of histories) {
    for (const id of history?.ids || []) ids.add(id);
    for (const key of history?.media || []) media.add(key);
  }
  return {
    ids: [...ids].filter(Boolean).slice(-HISTORY_LIMIT),
    media: [...media].slice(-HISTORY_LIMIT),
  };
}

async function discoverForRoom(event, stream, fetchPage, seedId = '') {
  const key = `wtDiscovery:${cfg.roomId}`;
  const stored = await chrome.storage.session.get(key);
  const state = stored[key] || {};
  const excludeIds = (Array.isArray(event.excludeIds) ? event.excludeIds : [])
    .filter(id => typeof id === 'string' && /^\d{5,25}$/.test(id)).slice(-1500);
  const explicitCursor = typeof event.cursor === 'string' ? event.cursor.slice(0, 4000) : '';
  const result = await discover({ fetchPage, convert: toFeedItem, history: state,
    excludeIds, seedId, cursor: explicitCursor || state.cursors?.[stream] || '' });
  // Feed and search may now finish out of order. Re-read before writing and
  // merge, so the request that finishes second does not drop the ids the other
  // just learned (which would resurface the same videos).
  const latest = (await chrome.storage.session.get(key))[key] || {};
  const history = mergeHistory(state, latest, result.history);
  const cursors = { ...state.cursors, ...latest.cursors, [stream]: result.cursor };
  const boundedCursors = Object.fromEntries(Object.entries(cursors).slice(-50));
  await chrome.storage.session.set({ [key]: { ...history, cursors: boundedCursors } });
  return result;
}

function deriveAgentUrl(serverUrl) {
  const url = new URL(serverUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.port = '8081';
  url.pathname = '/agent';
  url.search = '';
  url.hash = '';
  return url.toString();
}

function validateConfig(input) {
  if (!input || typeof input !== 'object') throw new Error('bad pairing message');
  const serverUrl = String(input.serverUrl || '');
  if (!/^https?:\/\//.test(serverUrl)) throw new Error('bad serverUrl');

  let agentUrl;
  try {
    agentUrl = input.agentUrl ? new URL(String(input.agentUrl)) : new URL(deriveAgentUrl(serverUrl));
  } catch {
    throw new Error('bad agentUrl');
  }
  if (!['ws:', 'wss:', 'https:', 'http:'].includes(agentUrl.protocol)) {
    throw new Error('bad agentUrl protocol');
  }

  const roomId = String(input.roomId || '').toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(roomId)) throw new Error('bad roomId');

  const roomToken = String(input.roomToken || '');
  if (roomToken.length < 16) throw new Error('bad roomToken');

  const roomKey = String(input.roomKey || '');
  if (roomKey.length < 40) throw new Error('bad roomKey');

  return {
    serverUrl,
    agentUrl: agentUrl.toString(),
    roomId,
    roomToken,
    roomKey,
  };
}

async function setStatus(status) {
  try {
    const stored = await chrome.storage.session.get(STATUS_KEY);
    const current = stored[STATUS_KEY] && typeof stored[STATUS_KEY] === 'object'
      ? stored[STATUS_KEY]
      : {};
    await chrome.storage.session.set({ [STATUS_KEY]: { ...current, ...status } });
  } catch {
    // Storage may be unavailable during shutdown; status is best-effort.
  }
}

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function closeSocket() {
  const old = ws;
  ws = null;
  cipher = null;
  if (!old) return;
  try {
    old.close();
  } catch {
    // Ignore.
  }
}

async function connect() {
  if (!cfg) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  cipher = await createCipher(cfg.roomKey, cfg.roomId);
  const stored = await chrome.storage.session.get([SEQ_KEY, SENDER_KEY]);
  clientSeq = Number(stored[SEQ_KEY] || 0);
  senderId = stored[SENDER_KEY] || `agent-${randomId('')}`;
  if (!stored[SENDER_KEY]) {
    await chrome.storage.session.set({ [SENDER_KEY]: senderId });
  }

  const socket = /^https?:/.test(cfg.agentUrl)
    ? new PollingAgent(cfg.serverUrl, senderId)
    : new WebSocket(cfg.agentUrl);
  ws = socket;

  socket.onopen = () => {
    if (ws !== socket) return;
    socket.send(JSON.stringify({
      type: 'agent:hello',
      roomId: cfg.roomId,
      roomToken: cfg.roomToken,
    }));
    setStatus({ connected: true, roomId: cfg.roomId, at: Date.now() });
  };

  socket.onmessage = (event) => {
    if (ws !== socket) return;
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message.type === 'agent:msg') {
      onEnvelope(message.envelope).catch(() => {});
    } else if (message.type === 'agent:ping') {
      try {
        socket.send(JSON.stringify({ type: 'agent:pong' }));
      } catch {
        // Ignore.
      }
    }
  };

  socket.onclose = async (event) => {
    if (ws !== socket) return;
    const closedRoomId = cfg?.roomId;
    ws = null;
    cipher = null;
    setStatus({
      connected: false,
      roomId: closedRoomId,
      at: Date.now(),
      code: event.code,
      reason: event.reason || '',
    });
    if (event.code === 4004) {
      // The room was destroyed or no longer exists. Forget the pairing so the
      // keepalive alarm does not retry a dead room every minute.
      cfg = null;
      clearReconnect();
      try {
        await chrome.storage.session.remove?.(CONFIG_KEY);
      } catch {
        // Best effort; a stale config only causes one failed reconnect.
      }
      return;
    }
    if (FATAL_CODES.has(event.code)) return;
    scheduleReconnect();
  };

  socket.onerror = () => {
    // onclose handles status and retry.
  };

  if (!pingTimer) {
    pingTimer = setInterval(() => {
      if (ws?.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(JSON.stringify({ type: 'agent:ping' }));
      } catch {
        // onclose handles retry.
      }
    }, 25_000);
  }
}

function scheduleReconnect() {
  clearReconnect();
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect().catch(() => scheduleReconnect());
  }, 3_000);
}

async function reply(event) {
  if (!cipher || !ws || ws.readyState !== WebSocket.OPEN) return;
  clientSeq += 1;
  const sequence = clientSeq;
  await chrome.storage.session.set({ [SEQ_KEY]: sequence });
  const envelope = await cipher.seal(senderId, sequence, event);
  await ws.send(JSON.stringify({ type: 'agent:msg', envelope }));
}

async function replyError(requestId, message) {
  await reply({
    type: 'agent:error',
    requestId,
    message: String(message || 'unknown').slice(0, 300),
  });
}

function toFeedItem(raw) {
  const id = String(raw?.id || '');
  if (!/^\d{5,25}$/.test(id)) return null;

  const seen = new Set();
  const variants = (Array.isArray(raw?.video?.variants) ? raw.video.variants : [])
    .filter((variant) => typeof variant?.url === 'string'
      && variant.url.startsWith('https://video.twimg.com/'))
    .filter((variant) => {
      if (seen.has(variant.url)) return false;
      seen.add(variant.url);
      return true;
    })
    .slice(0, 8)
    .map((variant) => ({
      url: variant.url,
      bitrate: Number(variant.bitrate) || 0,
      contentType: 'video/mp4',
    }))
    .sort((a, b) => b.bitrate - a.bitrate);
  if (!variants.length) return null;

  const poster = String(raw?.video?.poster || '');
  return {
    id,
    handle: String(raw?.screenName || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 30),
    text: String(raw?.text || '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 500),
    poster: poster.startsWith('https://pbs.twimg.com/') ? poster : '',
    variants,
  };
}

async function handleFetch(event) {
  const requestId = String(event.requestId || '');
  const tweetId = String(event.tweetId || '');
  if (!/^\d{5,25}$/.test(tweetId)) {
    await replyError(requestId, 'invalid tweet id');
    return;
  }

  const mode = event.mode === 'append' ? 'append' : 'play';
  try {
    let item = null;
    let syndicationError = null;
    try {
      item = await resolveTweet(tweetId);
    } catch (error) {
      syndicationError = error;
    }

    // Syndication returns TweetTombstone for age-restricted, sensitive, or
    // otherwise non-public posts. Fall back to the logged-in x.com tab, which
    // can read the same GraphQL data yt-dlp uses with cookies.
    if (!item) {
      try {
        const tweet = await fetchTweetFromTab({ tweetId });
        item = toFeedItem(tweet);
        if (!item) throw new Error('x.com 返回的数据里没有 video.twimg.com 变体');
        item = {
          ...item,
          name: String(tweet.name || '').slice(0, 80),
          avatar: String(tweet.avatar || '').startsWith('https://pbs.twimg.com/')
            ? String(tweet.avatar)
            : '',
          aspect: Array.isArray(tweet.video?.aspect) ? tweet.video.aspect : undefined,
          durationMs: Number(tweet.video?.durationMs) || undefined,
          isGif: Boolean(tweet.video?.isGif),
          sensitive: Boolean(tweet.sensitive),
          resolvedAt: Date.now(),
          source: 'x-graphql',
        };
      } catch (fallbackError) {
        const primary = syndicationError?.message || 'syndication 没有返回视频';
        throw new Error(`公开接口无法解析（${primary}），登录态解析也失败：${fallbackError?.message || fallbackError}`);
      }
    }

    await reply({ type: 'item', requestId, item, mode });
    await setStatus({
      connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
      roomId: cfg?.roomId,
      at: Date.now(),
      lastItemAt: Date.now(),
      lastTweetId: tweetId,
    });
  } catch (error) {
    await replyError(requestId, error?.message || error);
  }
}

async function handleFeed(event) {
  const requestId = String(event.requestId || '');
  const seedId = String(event.seedId || '');
  if (!/^\d{5,25}$/.test(seedId)) {
    await replyError(requestId, 'invalid seed id');
    return;
  }

  const seedHandle = String(event.seedHandle || '')
    .replace(/[^A-Za-z0-9_]/g, '')
    .slice(0, 30);
  // Queue placement travels with the result so every client inserts the same
  // way. It is a tweet id, never free text.
  const insertAfterId = /^\d{5,25}$/.test(String(event.insertAfterId || ''))
    ? String(event.insertAfterId)
    : '';
  const autoPlay = Boolean(event.autoPlay);

  try {
    const result = await discoverForRoom(event, `feed:${seedId}`,
      cursor => fetchRelatedFromTab({ seedId, seedHandle, cursor }), seedId);
    const items = result.items;

    await reply({
      type: 'feed:items',
      requestId,
      seedId,
      seedHandle,
      items,
      rawCount: result.rawCount,
      cursor: result.cursor || '',
      insertAfterId,
      autoPlay,
    });
    await setStatus({
      connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
      roomId: cfg?.roomId,
      at: Date.now(),
      lastFeedAt: Date.now(),
      lastFeedSeedId: seedId,
      lastFeedSeedHandle: seedHandle,
      lastFeedRawCount: result.rawCount,
      lastFeedCount: items.length,
      lastFeedHasCursor: Boolean(result.cursor),
      lastFeedError: '',
    });
  } catch (error) {
    await setStatus({
      connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
      roomId: cfg?.roomId,
      at: Date.now(),
      lastFeedAt: Date.now(),
      lastFeedSeedId: seedId,
      lastFeedSeedHandle: seedHandle,
      lastFeedError: String(error?.message || error).slice(0, 300),
    });
    await replyError(requestId, error?.message || error);
  }
}

async function handleSearch(event) {
  const requestId = String(event.requestId || '');
  const query = String(event.query || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, 120);
  if (!query) {
    await replyError(requestId, 'empty search query');
    return;
  }

  const insertAfterId = /^\d{5,25}$/.test(String(event.insertAfterId || ''))
    ? String(event.insertAfterId)
    : '';
  const autoPlay = Boolean(event.autoPlay);

  try {
    const result = await discoverForRoom(event, `search:${query.toLowerCase()}`,
      cursor => searchVideosFromTab({ query, cursor }));
    const items = result.items;

    await reply({
      type: 'search:items',
      requestId,
      query,
      items,
      rawCount: result.rawCount,
      cursor: result.cursor || '',
      insertAfterId,
      autoPlay,
    });
    await setStatus({
      connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
      roomId: cfg?.roomId,
      at: Date.now(),
      lastSearchAt: Date.now(),
      lastSearchQuery: query,
      lastSearchRawCount: result.rawCount,
      lastSearchCount: items.length,
      lastSearchError: '',
    });
  } catch (error) {
    await setStatus({
      connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
      roomId: cfg?.roomId,
      at: Date.now(),
      lastSearchAt: Date.now(),
      lastSearchQuery: query,
      lastSearchRawCount: 0,
      lastSearchCount: 0,
      lastSearchError: String(error?.message || error).slice(0, 300),
    });
    await replyError(requestId, error?.message || error);
  }
}

async function onEnvelope(envelope) {
  if (!cipher || !envelope) return;
  let event;
  try {
    event = await cipher.open(envelope);
  } catch {
    return;
  }

  if (event?.type === 'agent:fetch') {
    await handleFetch(event);
    return;
  }
  // The web app emits `feed:request`; `agent:feed` is the older spelling and
  // remains accepted so previously paired pages keep working.
  if (event?.type === 'feed:request' || event?.type === 'agent:feed') {
    discoveryChain = discoveryChain.then(() => handleFeed(event)).catch(() => {});
    await discoveryChain;
    return;
  }
  if (event?.type === 'search:request') {
    searchChain = searchChain.then(() => handleSearch(event)).catch(() => {});
    await searchChain;
  }
}

export async function startAgent(input) {
  const next = validateConfig(input);
  await chrome.storage.session.set({ [CONFIG_KEY]: next });
  cfg = next;
  clearReconnect();
  closeSocket();
  await connect();
}

export async function restoreAgent(force = false) {
  const stored = await chrome.storage.session.get(CONFIG_KEY);
  if (!stored[CONFIG_KEY]) return;
  cfg = validateConfig(stored[CONFIG_KEY]);
  if (force) {
    clearReconnect();
    closeSocket();
  }
  await connect();
}
