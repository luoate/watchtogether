// One RoomAgent serves one room. It is runtime-agnostic: the Chrome extension
// injects chrome.storage.session plus a tab-backed XProvider, while the daemon
// injects its file/memory stores plus the hybrid direct/browser provider.
import {
  BloomFilter,
  PollingAgent,
  RECOMMEND_MAX_SOURCES,
  RECOMMEND_REQUEST_TTL_MS,
  RECOMMEND_STARTER_LIMIT,
  cleanFollowRequest,
  createCipher,
  isValidItemId,
  openFollowRequest,
  parseItemId,
  randomId,
  recommendationRandom,
  recommendationSeed,
  sealFollowReply,
  selectRecommendations,
  toClientAgentSettings,
  variantResolution,
} from '../shared.js';
import { discover, mulberry32 } from './discovery.js';
import { createFollowFeed } from './follow-feed.js';
import { applyRecommendationSettings, createSettingsStore, effectiveExploreTopics } from './settings.js';
import { rotateRecommendationTopics } from './topic-rotation.js';
import { expandShortLink, itemIdFromExpandedUrl } from './short-links.js';
import { shortItemId, parseShortLink as sharedIsShortLink } from '../shared.js';
import { resolveTweet } from './syndication.js';
import { createMemoryStorage } from './storage.js';
import { discoveryCredentials } from './site-access.js';
import { sitePage } from './site-discovery.js';
import { SITE_NAMES, siteSettings, sitePlayer, cleanFeedItem } from '../shared.js';
import { youTubeProviderEnabled, resolveYouTubeItem, youTubeSearchVideos, youTubeFetchRelated } from './youtube.js';

const CONFIG_KEY = 'wtAgent';
const STATUS_KEY = 'wtAgentStatus';
// One legacy pairing used these global keys. New per-room agents namespace
// their sequence and sender id by room so several can run at once.
const LEGACY_SEQ_KEY = 'wtAgentSeq';
const LEGACY_SENDER_KEY = 'wtAgentSenderId';

const OPEN = 1;

export function deriveAgentUrl(serverUrl) {
  return new URL('/api', serverUrl).toString();
}

export function validateConfig(input) {
  if (!input || typeof input !== 'object') throw new Error('bad pairing message');
  const serverUrl = String(input.serverUrl || '');
  if (!/^https?:\/\//.test(serverUrl)) throw new Error('bad serverUrl');

  let agentUrl;
  try {
    agentUrl = input.agentUrl ? new URL(String(input.agentUrl)) : new URL(deriveAgentUrl(serverUrl));
  } catch {
    throw new Error('bad agentUrl');
  }
  if (!['http:', 'https:'].includes(agentUrl.protocol)) {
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

// Turn one raw tweet into the shared feed shape. `filters` comes from the
// account's saved settings and is applied only to discovery/recommendation
// results — a link the viewer pasted by hand is always resolved.
export function toFeedItem(raw, filters = {}) {
  const id = String(raw?.id || '');
  if (!/^\d{5,25}$/.test(id)) return null;

  const durationMs = Number(raw?.video?.durationMs) || 0;
  if (filters.filterSensitive === true && raw?.sensitive === true) return null;
  if (filters.includeGifs === false && raw?.video?.isGif === true) return null;
  const minMs = Math.max(0, Number(filters.minDurationSeconds) || 0) * 1000;
  const maxMs = Math.max(0, Number(filters.maxDurationSeconds) || 0) * 1000;
  // Items with no duration metadata are kept: guessing would silently drop
  // every result from a provider that stopped reporting it.
  if (durationMs && minMs && durationMs < minMs) return null;
  if (durationMs && maxMs && durationMs > maxMs) return null;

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
      ...(variantResolution(variant) ? { resolution: variantResolution(variant) } : {}),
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

// Settings → the bits each discovery path needs. Every value is re-bounded here
// so a malformed stored row can never widen upstream traffic.
function contentFilters(settings) {
  return {
    filterSensitive: settings?.filterSensitive === true,
    includeGifs: settings?.includeGifs !== false,
    minDurationSeconds: Math.max(0, Number(settings?.minDurationSeconds) || 0),
    maxDurationSeconds: Math.max(0, Number(settings?.maxDurationSeconds) || 0),
  };
}

function discoveryOptions(settings) {
  return {
    limit: Math.min(24, Math.max(4, Math.floor(Number(settings?.discoveryPageLimit) || 12))),
    maxPages: Math.min(4, Math.max(1, Math.floor(Number(settings?.discoveryMaxPages) || 2))),
    historyLimit: Math.min(5000, Math.max(300, Math.floor(Number(settings?.roomHistoryLimit) || 1500))),
  };
}

function initialLimitFor(settings) {
  const topics = Math.min(6, Math.max(1, Math.floor(Number(settings?.initialTopics) || 3)));
  const perTopic = Math.min(6, Math.max(1, Math.floor(Number(settings?.initialPerTopic) || 3)));
  return topics * perTopic;
}

export class RoomAgent {
  constructor(config, {
    onStatus = null,
    onAuthError = null,
    configKey = '',
    legacyStorage = false,
    computerPrivateKey = null,
    storage = null,
    xProvider = null,
    bilibiliHome = null,
    accountHomes = bilibiliHome ? { bilibili: bilibiliHome } : {},
    settings = null,
    fetch = globalThis.fetch,
    createSocket = null,
    deliverSoloReply = null,
    starterQueue = null,
    metadataProviders = null,
    logger = null,
    now = Date.now,
    timers = {},
  } = {}) {
    this.deliverSoloReply = deliverSoloReply;
    this.soloUserId = deliverSoloReply ? config.userId : '';
    this.starterQueue = starterQueue;
    this.cfg = deliverSoloReply ? { roomId: 'solo-' + config.userId } : validateConfig(config);
    this.onStatus = onStatus;
    this.onAuthError = onAuthError;
    this.computerPrivateKey = computerPrivateKey;
    this.configKey = configKey;
    this.legacyStorage = legacyStorage;
    this.storage = storage || createMemoryStorage();
    this.xProvider = xProvider;
    this.accountHomes = accountHomes;
    // Optional per-platform metadata readers (e.g. the daemon's douyin
    // profile); each is async (rawItem, rawId) => raw fields or null.
    this.metadataProviders = metadataProviders || {};
    // YouTube discovery rides on anonymous InnerTube over this.fetch — the
    // daemon routes it through the proxy like x.com, the extension asks the
    // browser directly. No provider object is needed for it.
    this.youTubeEnabled = youTubeProviderEnabled();
    this.settings = settings || createSettingsStore({ storage: this.storage });
    this.fetch = fetch;
    this.logger = logger;
    this.now = now;
    this.timers = {
      setTimeout: timers.setTimeout || ((fn, ms) => setTimeout(fn, ms)),
      clearTimeout: timers.clearTimeout || ((timer) => clearTimeout(timer)),
      setInterval: timers.setInterval || ((fn, ms) => setInterval(fn, ms)),
      clearInterval: timers.clearInterval || ((timer) => clearInterval(timer)),
    };
    this.createSocket = createSocket
      || ((base, clientId) => new PollingAgent(base, clientId, { fetch: this.fetch }));
    this.followFeed = xProvider ? createFollowFeed({ xProvider, now }) : null;
    this.ws = null;
    this.cipher = null;
    this.clientSeq = 0;
    this.senderId = '';
    this.reconnectTimer = null;
    this.reconnectStableTimer = null;
    this.reconnectAttempts = 0;
    this.pingTimer = null;
    this.discoveryChain = Promise.resolve();
    this.searchChain = Promise.resolve();
    this.followChain = Promise.resolve();
    this.likeChain = Promise.resolve();
    this.seenLikeRequests = new Set();
    this.recommendRequests = new Set();
    this.stopped = false;
    this.status = { connected: false, roomId: this.cfg.roomId };
  }

  get roomId() {
    return this.cfg.roomId;
  }

  isConnected() {
    if (this.deliverSoloReply) return true;
    return Boolean(this.ws && this.ws.readyState === OPEN);
  }

  seqKey() {
    return this.legacyStorage ? LEGACY_SEQ_KEY : `wtAgentSeq:${this.cfg.roomId}`;
  }

  senderKey() {
    return this.legacyStorage ? LEGACY_SENDER_KEY : `wtAgentSenderId:${this.cfg.roomId}`;
  }

  sessionStore() {
    return this.storage?.session || null;
  }

  requireProvider() {
    if (!this.xProvider) throw new Error('当前运行时没有可用的 X 提供者');
    return this.xProvider;
  }

  // Search/related by platform. YouTube needs no provider object; an error
  // here is a user-facing reason the room shows verbatim.
  requireDiscovery(platform) {
    if (platform === 'youtube') {
      if (!this.youTubeEnabled) throw new Error('当前运行时不支持 YouTube 搜索');
      return null;
    }
    return platform === 'x' ? this.requireProvider() : null;
  }

  // One page of search results for the given platform, in the {items, cursor}
  // shape discover() expects.
  async searchPage(platform, { query, cursor, filters, settings, browse = false }) {
    settings = siteSettings(settings, platform);
    if (!settings.enabled) throw new Error(SITE_NAMES[platform] + ' 已在电脑端关闭');
    if (platform !== 'x' && platform !== 'youtube') {
      return sitePage(platform, { query, cursor, settings, browse, fetchImpl: this.fetch, env: await discoveryCredentials(this.storage.local) });
    }
    if (platform === 'youtube') {
      return youTubeSearchVideos({
        query,
        cursor,
        fetchImpl: this.fetch,
        filters,
        hl: settings?.youtubeHl || undefined,
        gl: settings?.youtubeGl || undefined,
      });
    }
    return this.requireProvider().searchVideos({ query, cursor, product: settings?.searchProduct });
  }

  // One page of related videos. platform comes from the seed id's prefix.
  async relatedPage(platform, { seedId, seedHandle, cursor, filters, settings }) {
    if (!siteSettings(settings, platform).enabled) throw new Error(SITE_NAMES[platform] + ' 已在电脑端关闭');
    if (platform !== 'x' && platform !== 'youtube') return this.searchPage(platform, { query: seedHandle || '', cursor, filters, settings, browse: true });
    if (platform === 'youtube') {
      return youTubeFetchRelated({
        rawId: parseItemId(seedId)?.rawId || '',
        cursor,
        fetchImpl: this.fetch,
        filters,
      });
    }
    return this.requireProvider().fetchRelated({ seedId, seedHandle, cursor });
  }

  async report(status) {
    this.status = { ...this.status, ...status };
    if (this.onStatus) {
      try {
        await this.onStatus(this.status);
      } catch {
        // Status is diagnostic only.
      }
    }
  }

  // Publish the account's tunables to every member of this room. The payload is
  // identical to the computer's local copy, so the console's card and in-room
  // behavior can never disagree.
  async availableSites(settings, forSearch = false) {
    const env = await discoveryCredentials(this.storage.local);
    return Object.keys(SITE_NAMES).filter(site => siteSettings(settings, site).enabled && (
      (site === 'x' && this.xProvider) || (site === 'youtube' && this.youTubeEnabled) || site === 'peertube'
      || (!forSearch && this.accountHomes[site]?.available())
      || settings.sites?.[site]?.catalog?.length || (site === 'vimeo' && env.WT_VIMEO_ACCESS_TOKEN)
      || (site === 'twitch' && env.WT_TWITCH_CLIENT_ID && env.WT_TWITCH_APP_TOKEN)
    ));
  }

  async sendSettings(settings = null) {
    if (!this.deliverSoloReply && (!this.isConnected() || !this.cipher)) return;
    const saved = settings || await this.settings.load();
    const value = toClientAgentSettings(saved);
    await this.reply({ type: 'agent:settings', settings: value, availableSites: await this.availableSites(saved),
      accountHomeSites: Object.keys(this.accountHomes), bilibiliHomeSupported: Boolean(this.accountHomes.bilibili), at: this.now() });
  }

  async onSettingsChanged(settings) {
    try {
      await this.sendSettings(settings);
    } catch {
      // The next connect re-sends; a settings broadcast is not worth
      // interrupting a working room.
    }
  }

  clearReconnect() {
    if (this.reconnectTimer) {
      this.timers.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  closeSocket() {
    const old = this.ws;
    this.ws = null;
    this.cipher = null;
    if (!old) return;
    try {
      old.close();
    } catch {
      // Ignore.
    }
  }

  async start() {
    this.stopped = false;
    if (this.configKey) {
      await this.sessionStore()?.set({ [this.configKey]: this.cfg });
    }
    this.clearReconnect();
    this.closeSocket();
    await this.connect();
    return this;
  }

  stop(reason = 'stopped') {
    if (this.stopped) return;
    this.stopped = true;
    this.clearReconnect();
    if (this.pingTimer) {
      this.timers.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.timers.clearTimeout(this.reconnectStableTimer);
    this.reconnectStableTimer = null;
    const old = this.ws;
    this.ws = null;
    this.cipher = null;
    if (old) {
      try {
        old.close();
      } catch {
        // Already closed.
      }
    }
    this.report({ connected: false, roomId: this.cfg.roomId, reason, at: this.now() });
  }

  async connect() {
    if (this.stopped || !this.cfg) return;
    if (this.ws && (this.ws.readyState === OPEN || this.ws.readyState === 0)) return;

    this.cipher = await createCipher(this.cfg.roomKey, this.cfg.roomId);
    const seqKey = this.seqKey();
    const senderKey = this.senderKey();
    const area = this.sessionStore();
    const stored = area ? await area.get([seqKey, senderKey]) : {};
    this.clientSeq = Number(stored[seqKey] || 0);
    this.senderId = stored[senderKey] || `agent-${randomId('')}`;
    if (!stored[senderKey] && area) {
      await area.set({ [senderKey]: this.senderId });
    }

    const socket = this.createSocket(this.cfg.serverUrl, this.senderId);
    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket) return;
      this.timers.clearTimeout(this.reconnectStableTimer);
      this.reconnectStableTimer = this.timers.setTimeout(() => {
        this.reconnectStableTimer = null;
        this.reconnectAttempts = 0;
      }, 60_000);
      const joined = socket.send(JSON.stringify({
        type: 'agent:hello',
        roomId: this.cfg.roomId,
        roomToken: this.cfg.roomToken,
      }));
      this.report({ connected: true, roomId: this.cfg.roomId, code: 0, reason: '', at: this.now() });
      // Every new connection gets the current settings so a member who joined
      // after the last save still sees the room's real limits.
      Promise.resolve(joined).then(ready => {
        if (ready !== false && this.ws === socket) return this.sendSettings();
      }).catch(() => {});
    };

    socket.onmessage = (event) => {
      if (this.ws !== socket) return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.type === 'agent:msg') {
        this.onEnvelope(message.envelope).catch(() => {});
      } else if (message.type === 'agent:ping') {
        try {
          socket.send(JSON.stringify({ type: 'agent:pong' }));
        } catch {
          // Ignore.
        }
      }
    };

    socket.onclose = async (event) => {
      if (this.ws !== socket) return;
      this.timers.clearTimeout(this.reconnectStableTimer);
      this.reconnectStableTimer = null;
      this.ws = null;
      this.cipher = null;
      await this.report({
        connected: false,
        roomId: this.cfg.roomId,
        at: this.now(),
        code: event.code,
        reason: event.reason || '',
      });
      if (this.stopped) return;
      if (event.code === 4004) {
        // The room was destroyed or no longer exists. Forget the pairing so the
        // keepalive alarm does not retry a dead room every minute.
        this.stopped = true;
        this.clearReconnect();
        await this.report({ roomClosed: true });
        return;
      }
      if (event.code === 4003 && this.onAuthError) {
        try {
          const roomToken = await this.onAuthError();
          if (roomToken) this.cfg.roomToken = roomToken;
        } catch (error) {
          await this.report({ authRefreshError: String(error?.message || error).slice(0, 200) });
        }
      } else if (event.code === 4003 && !this.onAuthError) {
        return;
      }
      this.scheduleReconnect();
    };

    socket.onerror = () => {
      // onclose handles status and retry.
    };

    if (!this.pingTimer) {
      this.pingTimer = this.timers.setInterval(() => {
        if (!this.ws || this.ws.readyState !== OPEN) return;
        try {
          this.ws.send(JSON.stringify({ type: 'agent:ping' }));
        } catch {
          // onclose handles retry.
        }
      }, 25_000);
    }
  }

  scheduleReconnect() {
    this.clearReconnect();
    const attempt = this.reconnectAttempts++;
    const baseDelay = Math.min(3_000 * (2 ** Math.min(attempt, 4)), 45_000);
    const delay = Math.round(baseDelay * (0.8 + Math.random() * 0.4));
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => this.scheduleReconnect());
    }, delay);
  }

  async reply(event) {
    if (this.deliverSoloReply) return this.deliverSoloReply(event);
    if (!this.cipher || !this.ws || this.ws.readyState !== OPEN) return;
    this.clientSeq += 1;
    const sequence = this.clientSeq;
    await this.sessionStore()?.set({ [this.seqKey()]: sequence });
    const envelope = await this.cipher.seal(this.senderId, sequence, event);
    await this.ws.send(JSON.stringify({ type: 'agent:msg', envelope }));
  }

  async replyError(requestId, message) {
    await this.reply({
      type: 'agent:error',
      requestId,
      message: String(message || 'unknown').slice(0, 300),
    });
  }

  async discoverForRoom(event, stream, fetchPage, seedId = '', { convert = toFeedItem, discovery = {} } = {}) {
    // Only the cursor is remembered between requests. The videos themselves
    // are filtered by the web client's watched list and its current queue, so
    // an item that was returned but never played can be offered again once it
    // leaves the queue. Keeping a returned-id history here used to suppress
    // it for the rest of the browser session even though nobody watched it.
    const userKey = /^[A-Za-z0-9_-]{1,80}$/.test(String(event.userId || ''))
      ? String(event.userId)
      : 'room';
    const key = `wtDiscovery:${this.cfg.roomId}:${userKey}`;
    const area = this.sessionStore();
    const stored = area ? await area.get(key) : {};
    const state = stored[key] || {};
    const excludeIds = (Array.isArray(event.excludeIds) ? event.excludeIds : [])
      .filter(isValidItemId).slice(-2500);
    const excludeFilters = (Array.isArray(event.excludeFilters) ? event.excludeFilters : [])
      .filter(value => typeof value === 'string').slice(0, 6)
      .map(value => BloomFilter.fromBase64(value)).filter(Boolean);
    const seed = Number(event.shuffleSeed);
    const random = Number.isFinite(seed) ? mulberry32(seed >>> 0) : undefined;
    const explicitCursor = typeof event.cursor === 'string' ? event.cursor.slice(0, 4000) : '';
    const result = await discover({
      fetchPage,
      convert,
      excludeIds,
      excludeFilters,
      seedId,
      cursor: explicitCursor || state.cursors?.[stream] || '',
      random,
      ...discovery,
    });
    // Feed and search may finish out of order. Re-read before writing so the
    // request that finishes second keeps the other stream's cursor.
    const latest = (area ? (await area.get(key))[key] : null) || {};
    const cursors = { ...state.cursors, ...latest.cursors, [stream]: result.cursor };
    const boundedCursors = Object.fromEntries(Object.entries(cursors).slice(-50));
    await area?.set({ [key]: { cursors: boundedCursors } });
    return result;
  }

  async handleFetch(event) {
    const requestId = String(event.requestId || '');
    const tweetId = String(event.tweetId || event.itemId || '');
    // `itemId` is the cross-platform field ("yt:…" or an X snowflake);
    // `tweetId` stays for backward compatibility with older web clients.
    if (!isValidItemId(tweetId)) {
      await this.replyError(requestId, 'invalid item id');
      return;
    }
    const parsed = parseItemId(tweetId);
    const settings = siteSettings(await this.settings.load(), parsed.platform);
    if (!settings.enabled) { await this.replyError(requestId, SITE_NAMES[parsed.platform] + ' 已在电脑端关闭'); return; }
    // A mobile share link (v.douyin.com, b23.tv, vm.tiktok.com…) resolves via
    // its 302 Location; the real item then goes through this handler again.
    if (parsed.platform === 'short') {
      try {
        const url = await expandShortLink(parsed.rawId, { fetchImpl: this.fetch });
        const expandedId = itemIdFromExpandedUrl(url);
        if (!expandedId) throw new Error('短链跳转后没有识别到视频链接：' + url.slice(0, 120));
        await this.handleFetch({ ...event, requestId, tweetId: expandedId });
      } catch (error) {
        await this.replyError(requestId, '短链解析失败：' + String(error?.message || error).slice(0, 150));
      }
      return;
    }
    if (sitePlayer(parsed)) {
      // Embedded-playback sites already have everything the player needs; a
      // metadata reader (when the daemon has one for this site) only enriches
      // the title, author and duration shown around the player.
      let item = cleanFeedItem(parsed);
      const reader = this.metadataProviders[parsed.platform];
      if (item && reader && event.metadata !== false) {
        try {
          const meta = await reader(parsed.rawId);
          const enriched = meta ? cleanFeedItem({ ...item, ...meta, id: item.id }) : null;
          if (enriched) item = enriched;
        } catch (error) {
          this.logger?.warn('站点元信息读取失败', { platform: parsed.platform, message: String(error?.message || error).slice(0, 120) });
        }
      }
      await this.reply({ type: 'item', requestId, item, mode: event.mode === 'append' ? 'append' : 'play' });
      return;
    }
    if (parsed.platform === 'youtube') {
      await this.handleFetchYouTube(event, requestId, parsed.rawId);
      return;
    }

    const mode = event.mode === 'append' ? 'append' : 'play';
    try {
      let item = null;
      let graphQLError = null;
      try {
        // The logged-in provider is the primary path: it can read
        // age-restricted and sensitive posts, which syndication tombstones.
        const provider = this.requireProvider();
        const tweet = await provider.fetchTweet({ tweetId });
        const resolved = toFeedItem(tweet);
        if (!resolved) throw new Error('x.com 返回的数据里没有 video.twimg.com 变体');
        item = {
          ...resolved,
          name: String(tweet.name || '').slice(0, 80),
          avatar: String(tweet.avatar || '').startsWith('https://pbs.twimg.com/')
            ? String(tweet.avatar)
            : '',
          aspect: Array.isArray(tweet.video?.aspect) ? tweet.video.aspect : undefined,
          durationMs: Number(tweet.video?.durationMs) || undefined,
          isGif: Boolean(tweet.video?.isGif),
          sensitive: Boolean(tweet.sensitive),
          resolvedAt: this.now(),
          source: 'x-graphql',
        };
      } catch (error) {
        graphQLError = error;
      }

      // The public, cookie-less endpoint. Keep it as the fallback for machines
      // without a logged-in session, or when X rejects the GraphQL call.
      if (!item) {
        try {
          item = await resolveTweet(tweetId, { fetch: this.fetch });
        } catch (fallbackError) {
          const primary = graphQLError?.message || '登录态解析没有返回视频';
          throw new Error(`登录态解析失败（${primary}），公开接口也无法解析：${fallbackError?.message || fallbackError}`);
        }
      }

      await this.reply({ type: 'item', requestId, item, mode });
      await this.report({
        connected: this.isConnected(),
        roomId: this.cfg.roomId,
        at: this.now(),
        lastItemAt: this.now(),
        lastTweetId: tweetId,
      });
    } catch (error) {
      await this.replyError(requestId, error?.message || error);
    }
  }

  // YouTube branch of agent:fetch. Metadata only — playback happens on every
  // viewer's device through the IFrame embed, so this never touches video
  // bytes. A terminal failure (not embeddable, private, deleted) reports an
  // error once and never retries.
  async handleFetchYouTube(event, requestId, rawId) {
    const mode = event.mode === 'append' ? 'append' : 'play';
    try {
      const resolved = await resolveYouTubeItem(rawId, { fetch: this.fetch });
      await this.reply({ type: 'item', requestId, item: resolved, mode });
      await this.report({
        connected: this.isConnected(),
        roomId: this.cfg.roomId,
        at: this.now(),
        lastItemAt: this.now(),
        lastTweetId: rawId,
      });
    } catch (error) {
      await this.replyError(requestId, error?.message || error);
    }
  }

  async handleFeed(event) {
    const requestId = String(event.requestId || '');
    const seedId = String(event.seedId || '');
    // Seed ids may be cross-platform ("yt:<videoId>"); anything else keeps the
    // old numeric-only validation so older pages fail the same way as before.
    const parsedSeed = parseItemId(seedId);
    if (!parsedSeed) {
      await this.replyError(requestId, 'invalid seed id');
      return;
    }
    const platform = parsedSeed.platform;
    const settings = await this.settings.load();
    if (!settings.relatedEnabled) {
      await this.replyError(requestId, '电脑端设置已关闭相似推荐');
      return;
    }
    const seedHandle = String(event.seedHandle || '')
      .replace(/[^A-Za-z0-9_]/g, '')
      .slice(0, 30);
    // Queue placement travels with the result so every client inserts the same
    // way. It is an item id, never free text.
    const insertAfterId = isValidItemId(String(event.insertAfterId || ''))
      ? String(event.insertAfterId)
      : '';
    const autoPlay = Boolean(event.autoPlay);

    try {
      const filters = contentFilters(settings);
      const result = await this.discoverForRoom(event, `feed:${seedId}`,
        cursor => this.relatedPage(platform, { seedId, seedHandle, cursor, filters, settings }), seedId, {
          convert: platform !== 'x'
            ? raw => raw
            : raw => toFeedItem(raw, filters),
          discovery: discoveryOptions(settings),
        });
      const items = result.items;

      await this.reply({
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
      await this.report({
        connected: this.isConnected(),
        roomId: this.cfg.roomId,
        at: this.now(),
        lastFeedAt: this.now(),
        lastFeedSeedId: seedId,
        lastFeedSeedHandle: seedHandle,
        lastFeedRawCount: result.rawCount,
        lastFeedCount: items.length,
        lastFeedHasCursor: Boolean(result.cursor),
        lastFeedError: '',
      });
    } catch (error) {
      await this.report({
        connected: this.isConnected(),
        roomId: this.cfg.roomId,
        at: this.now(),
        lastFeedAt: this.now(),
        lastFeedSeedId: seedId,
        lastFeedSeedHandle: seedHandle,
        lastFeedError: String(error?.message || error).slice(0, 300),
      });
      await this.replyError(requestId, error?.message || error);
    }
  }

  async handleSearch(event) {
    const requestId = String(event.requestId || '');
    const query = String(event.query || '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .trim()
      .slice(0, 120);
    if (!query) {
      await this.replyError(requestId, 'empty search query');
      return;
    }
    // A pasted mobile share link in the search box resolves like a direct item.
    if (sharedIsShortLink(query)) {
      await this.handleFetch({ ...event, tweetId: shortItemId(query), mode: event.mode === 'append' ? 'append' : 'play' });
      return;
    }
    // Cross-platform: the page's source switcher picks 'x', 'youtube', or 'mixed'.
    const platform = Object.hasOwn(SITE_NAMES, event.platform) || event.platform === 'mixed' ? event.platform : 'x';

    const insertAfterId = isValidItemId(String(event.insertAfterId || ''))
      ? String(event.insertAfterId)
      : '';
    const autoPlay = Boolean(event.autoPlay);

    try {
      const settings = await this.settings.load();
      const filters = contentFilters(settings);
      let items;
      let rawCount = 0;
      let cursor = '';
      const sources = platform === 'mixed'
        ? await this.availableSites(settings, true)
        : [platform];
      const settled = await Promise.allSettled(sources.map(name => this.discoverForRoom(event,
        'search:' + name + ':' + query.toLowerCase(),
        c => this.searchPage(name, { query, cursor: c, filters, settings }), '',
        { convert: name === 'x' ? raw => toFeedItem(raw, filters) : raw => raw, discovery: discoveryOptions(settings) })));
      const pages = settled.filter(result => result.status === 'fulfilled').map(result => result.value);
      if (!pages.length) throw settled[0]?.reason || new Error('电脑端没有启用任何站点');
      items = [];
      const pageLength = Math.max(...pages.map(page => page.items.length));
      const limit = discoveryOptions(settings).limit;
      for (let index = 0; index < pageLength && items.length < limit; index++) {
        for (const page of pages) {
          if (page.items[index]) items.push(page.items[index]);
          if (items.length === limit) break;
        }
      }
      rawCount = pages.reduce((sum, page) => sum + page.rawCount, 0);
      cursor = pages.length === 1 ? pages[0].cursor : '';

      await this.reply({
        type: 'search:items',
        requestId,
        query,
        platform,
        items,
        rawCount,
        cursor,
        insertAfterId,
        autoPlay,
      });
      await this.report({
        connected: this.isConnected(),
        roomId: this.cfg.roomId,
        at: this.now(),
        lastSearchAt: this.now(),
        lastSearchQuery: query,
        lastSearchRawCount: rawCount,
        lastSearchCount: items.length,
        lastSearchError: '',
      });
    } catch (error) {
      await this.report({
        connected: this.isConnected(),
        roomId: this.cfg.roomId,
        at: this.now(),
        lastSearchAt: this.now(),
        lastSearchQuery: query,
        lastSearchRawCount: 0,
        lastSearchCount: 0,
        lastSearchError: String(error?.message || error).slice(0, 300),
      });
      await this.replyError(requestId, error?.message || error);
    }
  }

  // A phone (or any browser without the extension) asks this always-online
  // computer to fetch its followed authors. The handles arrive sealed to the
  // computer's P-256 key, and the answer leaves sealed with a key only the
  // requester holds, so room members never learn who is followed.
  async handleFollowRequest(event) {
    const requestId = String(event.requestId || '');
    if (!this.computerPrivateKey) {
      await this.replyError(requestId, '这台电脑没有登记关注解析密钥');
      return;
    }
    let request = null;
    try {
      request = cleanFollowRequest(
        await openFollowRequest(this.computerPrivateKey, requestId, event.sealed),
      );
    } catch {
      request = null;
    }
    if (!request || request.requestId !== requestId) {
      await this.replyError(requestId, '关注请求无效');
      return;
    }

    try {
      if (!this.followFeed) {
        this.followFeed = createFollowFeed({
          xProvider: this.requireProvider(),
          fetchImpl: this.fetch,
          now: this.now,
        });
      }
      // The computer's saved follow paging is authoritative; the phone only
      // supplies the handles/channels, cursor and exclusion list.
      const followSettings = await this.settings.load();
      const pageSize = Math.min(25, Math.max(3, Math.floor(Number(followSettings.followPageSize) || 10)));
      const result = await this.followFeed.fetchFollowFeed({
        handles: request.handles,
        channels: request.channels,
        cursor: request.cursor,
        exclude: request.exclude,
        limit: pageSize,
        maxPages: followSettings.followMaxPages,
        filters: contentFilters(followSettings),
      });
      const payload = {
        v: 1,
        requestId,
        fetchedAt: result.fetchedAt,
        // Keep the reply well under the envelope limit: only the fields the
        // page's sanitizer keeps, four variants, short text.
        groups: result.groups.map(group => ({
          ...(group.platform === 'youtube'
            ? { platform: 'youtube', handle: group.handle || '', channelId: group.channelId || '' }
            : { handle: group.handle }),
          cursor: group.cursor || '',
          exhausted: group.exhausted === true,
          items: (Array.isArray(group.items) ? group.items : [])
            .map(item => (item.platform === 'youtube'
              ? {
                  platform: 'youtube',
                  id: item.id,
                  rawId: item.rawId,
                  handle: item.handle,
                  channelId: item.channelId || '',
                  text: String(item.text || '').slice(0, 300),
                  poster: item.poster,
                  durationMs: item.durationMs,
                  isShort: Boolean(item.isShort),
                  createdAt: item.createdAt || '',
                  variants: [],
                }
              : {
                  id: item.id,
                  handle: item.handle,
                  text: String(item.text || '').slice(0, 300),
                  poster: item.poster,
                  aspect: item.aspect,
                  createdAt: item.createdAt || '',
                  variants: (Array.isArray(item.variants) ? item.variants : []).slice(0, 4),
                }))
            .filter(item => item.platform === 'youtube' || item.variants.length),
        })),
      };
      const sealed = await sealFollowReply(request.replyKey, requestId, payload);
      await this.reply({ type: 'follow:items', requestId, sealed });
      await this.report({
        connected: this.isConnected(),
        roomId: this.cfg.roomId,
        at: this.now(),
        lastFollowAt: this.now(),
        lastFollowCount: request.handles.length,
        lastFollowError: '',
      });
    } catch (error) {
      await this.report({
        connected: this.isConnected(),
        roomId: this.cfg.roomId,
        at: this.now(),
        lastFollowAt: this.now(),
        lastFollowError: String(error?.message || error).slice(0, 300),
      });
      await this.replyError(requestId, error?.message || error);
    }
  }

  async recommendSource(source, context) {
    const kind = source.kind;
    // A source carries its platform explicitly ('interest'/'explore') or
    // infers it from the seed id ('related': yt:… seeds recommend YouTube).
    const parsedSeed = parseItemId(String(source.seedId || ''));
    const platform = parsedSeed?.platform || source.platform || 'x';
    if (kind === 'account') {
      const home = this.accountHomes[platform];
      if (!home) throw new Error('账号首页推荐需要连接支持此功能的电脑端 daemon');
      const result = await discover({
        fetchPage: () => home.fetchPage(), convert: item => item,
        excludeIds: context.excludeIds, excludeFilters: context.excludeFilters,
        ...discoveryOptions(context.settings),
      });
      return { rawCount: result.rawCount, failures: [], pools: [{ kind, weight: context.weight, items: result.items }] };
    }
    const queries = kind === 'related'
      ? ['']
      : (Array.isArray(source.queries) ? source.queries : [])
        .map(query => String(query || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120))
        .filter(Boolean)
        .slice(0, 2);
    if (kind === 'related' && !parsedSeed) {
      throw new Error('推荐缺少种子视频');
    }
    if (!queries.length) throw new Error('推荐来源没有关键词');
    this.requireDiscovery(platform);

    const pools = [];
    let rawCount = 0;
    const failures = [];
    for (const query of queries) {
      if (this.now() >= context.deadline - 4_000) {
        failures.push({ kind, message: '推荐请求剩余时间不足' });
        break;
      }
      const seed = recommendationSeed(context.shuffleSeed, kind, query, source.seedId || '');
      const random = recommendationRandom(seed);
      const filters = contentFilters(context.settings);
      const fetchPage = kind === 'related'
        ? cursor => this.relatedPage(platform, {
          seedId: String(source.seedId),
          seedHandle: String(source.seedHandle || ''),
          cursor,
          filters,
          settings: context.settings,
        })
        : cursor => this.searchPage(platform, { query, cursor, filters, settings: context.settings, browse: true });
      let result;
      try {
        result = await discover({
          fetchPage,
          convert: platform !== 'x'
            ? raw => raw
            : raw => toFeedItem(raw, filters),
          excludeIds: context.excludeIds,
          excludeFilters: context.excludeFilters,
          seedId: kind === 'related' ? String(source.seedId) : '',
          cursor: '',
          random,
          ...discoveryOptions(context.settings),
        });
      } catch (error) {
        failures.push({ kind, message: String(error?.message || error).slice(0, 200) });
        continue;
      }
      rawCount += result.rawCount;
      if (!result.items.length) continue;
      for (const item of result.items) context.excludeIds.push(item.id);
      pools.push({
        kind,
        topic: kind === 'related' ? '' : query,
        items: result.items,
      });
    }
    for (const pool of pools) pool.weight = context.weight / pools.length;
    return { pools, rawCount, failures };
  }

  async starterCandidates(platform, settings, excludeIds) {
    const shuffleSeed = this.now();
    const topics = effectiveExploreTopics(settings);
    const home = this.accountHomes[platform]?.available();
    const source = home ? { kind: 'account', platform } : {
      kind: 'interest', platform, queries: [topics[Math.floor(shuffleSeed / 60_000) % topics.length]],
    };
    const result = await this.recommendSource(source, {
      settings, excludeIds, excludeFilters: [], shuffleSeed, deadline: shuffleSeed + 50_000, weight: 100,
    });
    if (!result.pools.length && result.failures.length) throw new Error(result.failures[0].message);
    return result.pools.flatMap(pool => pool.items);
  }

  async handleRecommend(event) {
    const requestId = String(event.requestId || '').slice(0, 80);
    const batchId = String(event.batchId || '').slice(0, 80);
    if (!/^[A-Za-z0-9_-]{3,80}$/.test(requestId) || !/^[A-Za-z0-9_-]{3,80}$/.test(batchId)) {
      await this.replyError(requestId, 'invalid recommendation request');
      return;
    }
    if (this.recommendRequests.has(requestId)) return;
    const now = this.now();
    const expiresAt = Number(event.expiresAt) || 0;
    // Replayed history from before this connection must not trigger new
    // upstream work. A request that is still live is allowed to answer.
    if (expiresAt && expiresAt <= now) return;
    this.recommendRequests.add(requestId);
    if (this.recommendRequests.size > 100) {
      this.recommendRequests.delete(this.recommendRequests.values().next().value);
    }

    // `initial` is the new-room batch: the page picked three saved keywords
    // and asks for a few videos from each. An older page only sends auto and
    // manual, so both of those keep their previous limits.
    const origin = event.origin === 'auto'
      ? 'auto'
      : event.origin === 'initial' ? 'initial'
        : event.origin === 'quick' ? 'quick' : 'manual';
    // The account's saved batch sizes are authoritative. A request may ask for
    // less (an old page sends its own constant) but never for more.
    const baseSettings = await this.settings.load();
    const settings = siteSettings(baseSettings, event.platform);
    const cap = origin === 'auto'
      ? settings.autoLimit
      : origin === 'initial'
        ? initialLimitFor(settings)
        : origin === 'quick' ? settings.exploreNextLimit : settings.manualLimit;
    const requestedLimit = Math.floor(Number(event.limit)) || cap;
    const limit = Math.max(1, Math.min(cap, requestedLimit));
    const deadline = Math.min(
      expiresAt || now + RECOMMEND_REQUEST_TTL_MS,
      now + RECOMMEND_REQUEST_TTL_MS,
    );
    const shuffleSeed = Number(event.shuffleSeed) || now;
    const excludeIds = (Array.isArray(event.excludeIds) ? event.excludeIds : [])
      .filter(isValidItemId)
      .slice(-2500);
    const excludeFilters = (Array.isArray(event.excludeFilters) ? event.excludeFilters : [])
      .filter(value => typeof value === 'string')
      .slice(0, 6)
      .map(value => BloomFilter.fromBase64(value))
      .filter(Boolean);
    // Local recommendation cooldowns travel in their own filter so they never
    // push out the six room-member seen filters above.
    if (typeof event.cooldownBloom === 'string') {
      const cooldown = BloomFilter.fromBase64(event.cooldownBloom);
      if (cooldown) excludeFilters.push(cooldown);
    }

    if (origin === 'initial' && event.starter === true && this.starterQueue
      && (event.platform === 'x' || event.platform === 'mixed')) {
      const platform = Object.hasOwn(SITE_NAMES, event.platform) ? event.platform : 'mixed';
      const count = Math.max(1, Math.min(RECOMMEND_STARTER_LIMIT, Math.floor(Number(event.limit)) || RECOMMEND_STARTER_LIMIT));
      const items = await this.starterQueue.take(platform, excludeIds, excludeFilters, count);
      await this.reply({ type: 'recommend:items', requestId, batchId, platform, origin, items,
        failures: [], rawCount: items.length, batchExpiresAt: now + 3 * 60_000 });
      if (items.length) void this.starterQueue.warm().catch(() => {});
      return;
    }

    const requestedSources = (Array.isArray(event.sources) ? event.sources : [])
      .filter(source => source && (['interest', 'related', 'explore'].includes(source.kind)
        || (source.kind === 'account' && ['bilibili','douyin'].includes(source.platform) && !source.seedId)))
      .slice(0, RECOMMEND_MAX_SOURCES);
    // The page sends the plan and its weights; the computer-side settings decide
    // which source kinds are allowed and which topics an explore source uses.
    const profileFor = source => siteSettings(baseSettings, parseItemId(source.seedId)?.platform || source.platform || 'x');
    const allowed = requestedSources.filter(source => profileFor(source).enabled);
    let sources = allowed.flatMap(source => {
      return applyRecommendationSettings([source], profileFor(source), shuffleSeed, allowed);
    }).slice(0, RECOMMEND_MAX_SOURCES);
    for (const [platform, home] of Object.entries(this.accountHomes)) {
      if (event.mode === 'similar' || !home.available()) continue;
      const homeSources = sources.filter(s => (parseItemId(s.seedId)?.platform || s.platform) === platform);
      if (homeSources.length) {
        sources = sources.filter(s => !homeSources.includes(s));
        sources.push({ kind: 'account', platform, weight: homeSources.reduce((sum, s) => sum + (Number(s.weight) || 1), 0) });
      }
    }
    if (origin !== 'initial') {
      const userId = this.soloUserId || event.userId;
      const account = typeof userId === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(userId)
        ? userId : 'room:' + this.cfg.roomId;
      try {
        sources = await rotateRecommendationTopics(this.storage.local, account, sources, profileFor, event.interestTopics, shuffleSeed);
      } catch (error) {
        this.logger?.warn('读取推荐关键词轮次失败', { message: error.message });
      }
    }
    const pools = [];
    const failures = [];
    if (!sources.length && requestedSources.length) {
      const kinds = new Set(requestedSources.map(source => source.kind));
      const message = kinds.size === 1 && kinds.has('related')
        ? '电脑端设置已关闭相似推荐'
        : kinds.size === 1 && kinds.has('explore')
          ? '电脑端设置已关闭探索推荐'
          : '电脑端设置关闭了所有可用的推荐来源';
      failures.push({ kind: requestedSources[0].kind, message });
    }
    let rawCount = 0;
    const settled = await Promise.allSettled(sources.map(async (source) => {
      if (this.now() >= deadline - 8_000) {
        return { skipped: true };
      }
      const weight = Math.max(1, Math.round(Number(source.weight) || 1));
      return this.recommendSource(source, {
        shuffleSeed,
        deadline,
        weight,
        excludeIds: [...excludeIds],
        excludeFilters,
        settings,
      });
    }));

    for (let i = 0; i < sources.length; i += 1) {
      const source = sources[i];
      const outcome = settled[i];
      if (outcome.status === 'fulfilled') {
        if (outcome.value?.skipped) {
          failures.push({ kind: source.kind, message: '剩余时间不足，未再获取新来源' });
        } else {
          pools.push(...outcome.value.pools);
          failures.push(...outcome.value.failures);
          rawCount += outcome.value.rawCount;
        }
      } else {
        failures.push({
          kind: source.kind,
          message: String(outcome.reason?.message || outcome.reason).slice(0, 200),
        });
      }
    }

    const selected = selectRecommendations(pools, {
      limit,
      seed: shuffleSeed,
      maxPerHandle: settings.maxPerHandle,
    });
    const requester = /^[A-Za-z0-9_-]{3,64}$/.test(String(event.requester || ''))
      ? String(event.requester)
      : '';
    const version = event.version && Number.isSafeInteger(event.version.counter)
      && event.version.counter > 0 && typeof event.version.actor === 'string'
      && event.version.actor.length <= 160
      ? { counter: event.version.counter, actor: event.version.actor }
      : undefined;
    const batchTtlMs = Math.min(60, Math.max(3, Number(settings.batchTtlMinutes) || 10)) * 60_000;
    const batchExpiresAt = Math.min(
      Number(event.batchExpiresAt) || now + batchTtlMs,
      now + batchTtlMs,
    );

    await this.reply({
      type: 'recommend:items',
      platform: Object.hasOwn(SITE_NAMES, event.platform) ? event.platform : 'mixed',
      requestId,
      batchId,
      requester,
      version,
      origin,
      items: selected.items,
      failures: failures.slice(0, 6),
      rawCount,
      batchExpiresAt,
    });
    await this.report({
      connected: this.isConnected(),
      roomId: this.cfg.roomId,
      at: this.now(),
      lastRecommendAt: this.now(),
      lastRecommendRequestId: requestId,
      lastRecommendCount: selected.items.length,
      lastRecommendRawCount: rawCount,
      lastRecommendError: failures.length ? failures.map(failure => failure.message).join('；').slice(0, 300) : '',
    });
  }

  async onEnvelope(envelope) {
    if (!this.cipher || !envelope) return;
    let event;
    try {
      event = await this.cipher.open(envelope);
    } catch {
      return;
    }
    return this.handleRequest(event, envelope);
  }

  async handleRequest(event, envelope) {
    if (event?.type === 'agent:fetch') {
      await this.handleFetch(event);
      return;
    }
    // The web app emits `feed:request`; `agent:feed` is the older spelling and
    // remains accepted so previously paired pages keep working.
    if (event?.type === 'feed:request' || event?.type === 'agent:feed') {
      this.discoveryChain = this.discoveryChain.then(() => this.handleFeed(event)).catch(() => {});
      await this.discoveryChain;
      return;
    }
    if (event?.type === 'search:request') {
      this.searchChain = this.searchChain.then(() => this.handleSearch(event)).catch(() => {});
      await this.searchChain;
      return;
    }
    if (event?.type === 'follow:request') {
      this.followChain = this.followChain.then(() => this.handleFollowRequest(event)).catch(() => {});
      await this.followChain;
      return;
    }
    if (event?.type === 'recommend:request') {
      // Recommendations share the feed chain so several sources never flood
      // x.com at once. Manual search keeps its own chain and stays available.
      this.discoveryChain = this.discoveryChain.then(() => this.handleRecommend(event)).catch(() => {});
      await this.discoveryChain;
      return;
    }
    if (event?.type === 'like:set') {
      this.likeChain = this.likeChain.then(() => this.handleLikeSet(event, envelope)).catch(() => {});
      await this.likeChain;
    }
  }

  async handleLikeSet(event, envelope) {
    const requestId = String(event.requestId || '');
    const tweetId = String(event.tweetId || '');
    const liked = Boolean(event.liked);

    // Never replay stale like mutations on reconnect.
    if (Number.isFinite(envelope?.serverTime) && this.now() - envelope.serverTime > 120_000) {
      return;
    }
    if (requestId) {
      if (this.seenLikeRequests.has(requestId)) return;
      this.seenLikeRequests.add(requestId);
      if (this.seenLikeRequests.size > 500) {
        const oldest = this.seenLikeRequests.values().next().value;
        this.seenLikeRequests.delete(oldest);
      }
    }

    if (!/^\d{5,25}$/.test(tweetId)) {
      await this.reply({
        type: 'like:result',
        requestId,
        tweetId,
        liked,
        ok: false,
        error: 'invalid tweet id',
      });
      return;
    }

    try {
      const provider = this.requireProvider();
      if (typeof provider.setLike !== 'function') {
        throw new Error('当前电脑端不支持写回 X 喜欢');
      }
      await provider.setLike({ tweetId, liked });
      await this.reply({
        type: 'like:result',
        requestId,
        tweetId,
        liked,
        ok: true,
      });
      await this.report({
        connected: this.isConnected(),
        roomId: this.cfg.roomId,
        at: this.now(),
        lastLikeAt: this.now(),
        lastLikeTweetId: tweetId,
        lastLikeOn: liked,
        lastLikeError: '',
      });
    } catch (error) {
      const message = String(error?.message || error || 'unknown').slice(0, 300);
      // X returns "You have already favorited this status" when liking an
      // already-liked tweet; treat that as idempotent success.
      const alreadyLiked = liked && /already favorited/i.test(message);
      if (alreadyLiked) {
        await this.reply({ type: 'like:result', requestId, tweetId, liked, ok: true });
        return;
      }
      await this.reply({
        type: 'like:result',
        requestId,
        tweetId,
        liked,
        ok: false,
        error: message,
      });
      await this.report({
        connected: this.isConnected(),
        roomId: this.cfg.roomId,
        at: this.now(),
        lastLikeAt: this.now(),
        lastLikeTweetId: tweetId,
        lastLikeOn: liked,
        lastLikeError: message,
      });
    }
  }
}
