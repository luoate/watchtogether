// The always-online computer controller.
//
// One pairing (server URL + computer account token) is stored in the injected
// durable store. The controller generates a P-256 keypair, registers the public
// half, and polls the server for live rooms whose owner wrapped the room key to
// that public key. Each such room gets its own RoomAgent; the server never sees
// a plaintext room key.
import {
  DEFAULT_AGENT_SETTINGS,
  computerKeyId,
  createCipher,
  generateComputerKeyPair,
  normalizeAgentSettings,
  validateSiteCatalogs,
  resetAgentSettings,
  unwrapRoomKey,
} from '@wt/shared';
import { accessStatus, updateSiteAccess } from './site-access.js';
import { RoomAgent, deriveAgentUrl } from './agent.js';
import { AGENT_SETTINGS_KEY, createSettingsStore } from './settings.js';
import { createStarterQueue } from './starter-queue.js';

const CONFIG_KEY = 'wtComputer';
const KEYPAIR_KEY = 'wtComputerKeyPair';
const STATUS_KEY = 'wtComputerStatus';

function validateComputerConfig(input) {
  if (!input || typeof input !== 'object') throw new Error('bad computer pairing');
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
  const computerToken = String(input.computerToken || '');
  if (computerToken.length < 16) throw new Error('bad computerToken');
  return { serverUrl, agentUrl: agentUrl.toString(), computerToken };
}

export function createComputerController({
  storage,
  xProvider = null,
  bilibiliHome = null,
  accountHomes = bilibiliHome ? { bilibili: bilibiliHome } : {},
  metadataProviders = null,
  fetch: fetchImpl = globalThis.fetch,
  logger = null,
  now = Date.now,
  pollMs = 4_000,
  retryMs = 10_000,
  apiTimeoutMs = 10_000,
  timers = {},
  refreshToken = null,
  directHLS = null,
} = {}) {
  if (!storage?.local || !storage?.session) throw new Error('createComputerController requires a storage adapter with local and session');
  const setTimeoutImpl = timers.setTimeout || ((fn, ms) => setTimeout(fn, ms));
  const clearTimeoutImpl = timers.clearTimeout || ((timer) => clearTimeout(timer));
  // Editable while the daemon runs; every tick reads these instead of the
  // values captured at construction.
  const bounded = (value, min, max, fallback) => {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, number));
  };
  const runtime = {
    pollMs: bounded(pollMs, 2_000, 15_000, 4_000),
    retryMs: bounded(retryMs, 5_000, 60_000, 10_000),
    apiTimeoutMs: bounded(apiTimeoutMs, 5_000, 30_000, 10_000),
  };
  const settingsStore = createSettingsStore({ storage });
  const roomAgentOptions = {
    storage,
    xProvider,
    accountHomes,
    metadataProviders,
    settings: settingsStore,
    fetch: fetchImpl,
    logger,
    now,
    timers,
  };

  let config = null;
  let keyPair = null;
  let starterQueue = null;
  let keyId = '';
  let timer = null;
  let tickInFlight = false;
  let running = false;
  let registered = false;
  const activeSoloJobs = new Set();
  let online = false;
  let needsPairing = false;
  let lastError = '';

  // The server copy is authoritative. This is only a local cache so room agents
  // can read settings synchronously from storage, and the popup/status output
  // has something to show while the first poll is still in flight.
  let settings = normalizeAgentSettings();
  let settingsSerialized = JSON.stringify(settings);
  let settingsSavedAt = 0;

  const agents = new Map();
  const accessWrites = new Map();
  const pending = new Set();
  const roomErrors = new Map();

  // Shared across concurrent callers so a burst of 401s triggers one login.
  let tokenRefresh = null;
  // A rejected password/account is not worth retrying every poll; a restart
  // (after fixing the account) turns refreshing back on.
  let tokenRefreshDead = false;

  async function api(path, options = {}) {
    try {
      return await sendApi(path, options);
    } catch (error) {
      const rejected = error?.status === 401 || error?.status === 403;
      if (!rejected || !refreshToken || options.skipRefresh || tokenRefreshDead) throw error;
      if (!tokenRefresh) {
        tokenRefresh = refreshToken()
          .then((token) => {
            config = { ...config, computerToken: token };
            return storage.local.set({ [CONFIG_KEY]: config }).catch(() => {});
          })
          .finally(() => { tokenRefresh = null; });
      }
      try {
        await tokenRefresh;
      } catch (refreshError) {
        if (refreshError?.status === 401 || refreshError?.status === 403) tokenRefreshDead = true;
        throw refreshError;
      }
      return sendApi(path, { ...options, skipRefresh: true });
    }
  }

  async function sendApi(path, options = {}) {
    if (!config) throw new Error('computer is not configured');
    const controller = new AbortController();
    // Remember whether we aborted: undici reports our own timeout as
    // "This operation was aborted", which reads like a network fault.
    let timedOut = false;
    const timeoutMs = runtime.apiTimeoutMs;
    const timeout = setTimeoutImpl(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const response = await fetchImpl(new URL(path, config.serverUrl), {
        method: options.method || 'GET',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.computerToken}`,
          ...(options.headers || {}),
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal,
        cache: 'no-store',
      });
      let data = {};
      try {
        data = await response.json();
      } catch {
        // Empty or non-JSON error bodies fall through to the status code.
      }
      if (!response.ok) {
        const error = new Error(data?.error || `HTTP ${response.status}`);
        error.status = response.status;
        error.data = data;
        throw error;
      }
      return data;
    } catch (error) {
      if (timedOut) {
        // Our own deadline fired. A late reply is not worth reporting as a
        // network error; the next tick retries on its own.
        const timeoutError = new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
        timeoutError.status = 0;
        timeoutError.timedOut = true;
        throw timeoutError;
      }
      // undici reports every transport problem as "fetch failed" and keeps the
      // real reason in `cause`; without it the poll log cannot tell a DNS
      // failure from a refused connection or a blocked proxy.
      if (!error?.status) {
        const cause = error?.cause;
        const detail = cause?.code || cause?.errno || cause?.message || '';
        if (detail && !String(error.message).includes(String(detail))) {
          error.message = `${error.message}（${detail}）`;
        }
      }
      throw error;
    } finally {
      clearTimeoutImpl(timeout);
    }
  }

  async function loadKeyPair() {
    const stored = await storage.local.get(KEYPAIR_KEY);
    const existing = stored[KEYPAIR_KEY];
    if (existing?.publicKey?.x && existing?.privateKey?.d && existing.privateKey.x === existing.publicKey.x) {
      return existing;
    }
    const next = await generateComputerKeyPair();
    await storage.local.set({ [KEYPAIR_KEY]: next });
    return next;
  }

  async function loadCachedSettings() {
    settings = await settingsStore.load();
    settingsSerialized = JSON.stringify(settings);
  }

  async function applyServerSettings(value, requestStartedAt = 0) {
    // A save that completed after this poll started must win over the older
    // response; the next poll will confirm it.
    if (requestStartedAt && requestStartedAt < settingsSavedAt) return settings;
    const next = normalizeAgentSettings(value);
    const serialized = JSON.stringify(next);
    if (serialized !== settingsSerialized) {
      settings = next;
      settingsSerialized = serialized;
      await settingsStore.cache(next);
      // Another device changed the account's settings; every live room must
      // pick the new limits up without waiting for a manual refresh.
      broadcastSettings(next);
    }
    return settings;
  }

  // Room agents broadcast the tunables over the room's own E2EE channel. A room
  // that is mid-connect gets them again from its own `agent:settings` on open.
  function broadcastSettings(next) {
    for (const entry of agents.values()) {
      Promise.resolve(entry.agent.onSettingsChanged?.(next)).catch(() => {});
    }
  }

  function computerSettings() {
    return normalizeAgentSettings(settings);
  }

  async function saveComputerSettings(input) {
    if (!config) throw new Error('请先在主页配对电脑端');
    validateSiteCatalogs(input?.sites);
    const next = normalizeAgentSettings(input);
    const data = await api('/api/computer/settings', { method: 'PUT', body: next });
    settingsSavedAt = now();
    const saved = await applyServerSettings(data?.settings || next);
    await publish();
    return saved;
  }

  // Restoring the defaults is still a server-side write, so it goes through the
  // same path as a manual save and every live room hears the change.
  async function resetComputerSettings({ keepTopics = true } = {}) {
    return saveComputerSettings(resetAgentSettings(settings, { keepTopics }));
  }

  function computerDefaults() {
    return DEFAULT_AGENT_SETTINGS;
  }

  function roomList() {
    return [...agents.entries()].map(([roomId, entry]) => ({
      roomId,
      mode: entry.meta?.mode || '',
      participants: Number(entry.meta?.participants || 0),
      serverAgentConnected: Boolean(entry.meta?.agentConnected),
      connected: entry.agent.isConnected(),
      lastError: roomErrors.get(roomId)
        || entry.status.lastFeedError
        || entry.status.lastSearchError
        || '',
      lastItemAt: entry.status.lastItemAt || 0,
      lastFeedAt: entry.status.lastFeedAt || 0,
      lastSearchAt: entry.status.lastSearchAt || 0,
    }));
  }

  async function publish(patch = {}) {
    const status = {
      configured: Boolean(config),
      running,
      online,
      keyId,
      needsPairing,
      error: lastError,
      serverUrl: config?.serverUrl || '',
      agentUrl: config?.agentUrl || '',
      rooms: roomList(),
      updatedAt: now(),
      ...patch,
    };
    try {
      await storage.session.set({ [STATUS_KEY]: status });
    } catch {
      // Status is diagnostic only.
    }
    return status;
  }

  async function ensureRegistered() {
    if (registered) return;
    const result = await api('/api/computer/key', {
      method: 'POST',
      body: { publicKey: keyPair.publicKey },
    });
    if (result?.keyId !== keyId) {
      throw new Error('电脑端公钥指纹不一致');
    }
    registered = true;
    logger?.info('电脑端公钥已登记', { keyId });
  }

  async function ensureRoomAgent(room) {
    const roomId = room.roomId;
    if (agents.has(roomId) || pending.has(roomId)) return;
    pending.add(roomId);
    try {
      const wrapped = room.wrappedKey;
      if (!wrapped || wrapped.keyId !== keyId) {
        throw new Error('房间密钥还没有交给当前电脑端');
      }
      const roomKey = await unwrapRoomKey(keyPair.privateKey, roomId, wrapped);
      const joined = await api(`/api/rooms/${roomId}/computer-join`, { method: 'POST', body: {} });
      if (!joined?.token) throw new Error(joined?.error || '没有拿到房间凭证');

      const entry = { agent: null, meta: room, status: {} };
      const agent = new RoomAgent({
        serverUrl: config.serverUrl,
        agentUrl: config.agentUrl,
        roomId,
        roomToken: joined.token,
        roomKey,
      }, {
        ...roomAgentOptions,
        starterQueue,
        onStatus: (status) => {
          entry.status = { ...entry.status, ...status };
        },
        onAuthError: async () => {
          const renewed = await api(`/api/rooms/${roomId}/computer-join`, { method: 'POST', body: {} });
          if (!renewed?.token) throw new Error(renewed?.error || 'room_token_refresh_failed');
          return renewed.token;
        },
        // Phones seal follow refreshes to this key; the agent opens them here.
        computerPrivateKey: keyPair?.privateKey || null,
      });
      entry.agent = agent;
      agents.set(roomId, entry);
      roomErrors.delete(roomId);
      logger?.info('加入房间', { roomId, mode: room.mode || '', participants: room.participants || 0 });
      await agent.start();
    } catch (error) {
      roomErrors.set(roomId, String(error?.message || error).slice(0, 200));
      logger?.warn('加入房间失败', { roomId, message: error?.message || String(error) });
    } finally {
      pending.delete(roomId);
    }
  }

  function dropRoom(roomId, reason) {
    const entry = agents.get(roomId);
    if (!entry) return;
    entry.agent.stop(reason);
    agents.delete(roomId);
    roomErrors.delete(roomId);
    logger?.info('离开房间', { roomId, reason });
  }

  async function syncRooms(list) {
    const seen = new Set();
    for (const room of list) {
      if (!room || typeof room.roomId !== 'string' || !/^[A-Z0-9]{6}$/.test(room.roomId)) continue;
      seen.add(room.roomId);
      const existing = agents.get(room.roomId);
      if (existing) {
        existing.meta = room;
        continue;
      }
      await ensureRoomAgent(room);
    }
    for (const roomId of [...agents.keys()]) {
      if (!seen.has(roomId)) dropRoom(roomId, 'room_gone');
    }
  }

  async function resolveSoloJob(job) {
    const pairing = config;
    const privateKey = keyPair.privateKey;
    const scope = 'solo-job-' + job.id;
    let payload;
    try {
      const secret = await unwrapRoomKey(privateKey, scope, job.wrappedKey);
      const cipher = await createCipher(secret, scope);
      const event = await cipher.open(job.request);
      const replies = [];
      const resolver = new RoomAgent({ userId: job.userId }, {
        ...roomAgentOptions, starterQueue, computerPrivateKey: privateKey, deliverSoloReply: value => replies.push(value),
      });
      if (['solo:hls', 'solo:hls:catalogs', 'solo:hls:list'].includes(event?.type)) {
        const requestId = String(event.requestId || '').slice(0, 80);
        try {
          if (!directHLS) throw new Error('当前电脑端版本未启用 HLS 直连。');
          if (event.type === 'solo:hls:catalogs') {
            replies.push({ type: 'solo:hls:catalogs', requestId, catalogs: await directHLS.catalogs() });
          } else if (event.type === 'solo:hls:list') {
            const result = await directHLS.list({ id: event.catalogId, cursor: event.cursor, userID: job.userId });
            replies.push({ type: 'solo:hls:list', requestId, ...result });
          } else {
            replies.push({ type: 'solo:hls:item', requestId, ...await directHLS.resolve(event.query) });
          }
        } catch (error) {
          replies.push({ type: 'agent:error', requestId, message: String(error.message).slice(0, 200) });
        }
      } else if (event?.type === 'solo:settings') await resolver.sendSettings();
      else await resolver.handleRequest(event, job.request);
      if (!replies.length) replies.push({ type: 'agent:error', requestId: event?.requestId, message: '电脑端未返回结果，请重试' });
      payload = { reply: await cipher.seal('computer', 1, { replies }) };
    } catch {
      payload = { failed: true };
    }
    if (running && config === pairing) await api('/api/solo/requests/' + job.id, { method: 'PUT', body: payload });
  }

  async function tick() {
    if (!running || tickInFlight) return;
    tickInFlight = true;
    const startedAt = now();
    try {
      await ensureRegistered();
      const data = await api('/api/computer/rooms', { headers: { 'X-WT-Solo-Slots': String(Math.max(0, 2 - activeSoloJobs.size)) } });
      if (data?.keyId && data.keyId !== keyId) {
        // Another client registered a different key. Our wrappers are stale
        // until the owner re-delivers them, so reclaim the registration.
        registered = false;
        throw new Error('电脑端公钥已被替换，正在重新登记');
      }
      if (data?.settings) await applyServerSettings(data.settings, startedAt);
      void starterQueue?.warm().catch(() => {});
      for (const job of data?.soloJobs || []) {
        if (!/^[A-Za-z0-9_-]{32,64}$/.test(job?.id) || activeSoloJobs.has(job.id)) continue;
        activeSoloJobs.add(job.id);
        resolveSoloJob(job).catch(error => logger?.warn('单人找片结果发送失败', { message: error.message }))
          .finally(() => activeSoloJobs.delete(job.id));
      }
      online = true;
      needsPairing = false;
      lastError = '';
      await syncRooms(Array.isArray(data?.rooms) ? data.rooms : []);
    } catch (error) {
      online = false;
      if (error?.status === 401 || error?.status === 403) {
        needsPairing = true;
        lastError = '电脑账号凭证已失效，请回到主页重新连接';
      } else {
        lastError = String(error?.message || error).slice(0, 200);
      }
      if (error?.status === 409) registered = false;
      logger?.warn('电脑端轮询失败', { status: error?.status || 0, message: lastError });
    } finally {
      tickInFlight = false;
      await publish();
      if (running) {
        clearTimeoutImpl(timer);
        timer = setTimeoutImpl(tick, online ? runtime.pollMs : runtime.retryMs);
        timer?.unref?.();
      }
    }
  }

  async function startComputer(input) {
    const next = validateComputerConfig(input);
    // A new pairing may point at a different server or account. Agents from the
    // old configuration must not keep serving rooms under the new identity.
    for (const roomId of [...agents.keys()]) dropRoom(roomId, 'controller_restarted');
    await storage.local.set({ [CONFIG_KEY]: next });
    config = next;
    starterQueue = createStarterQueue({
      storage: storage.local, serverUrl: next.serverUrl, settings: settingsStore, now,
      resolver: new RoomAgent({ userId: 'starter' }, { ...roomAgentOptions, deliverSoloReply() {} }),
    });
    await loadCachedSettings();
    keyPair = await loadKeyPair();
    keyId = await computerKeyId(keyPair.publicKey);
    registered = false;
    online = false;
    needsPairing = false;
    lastError = '';
    running = true;
    clearTimeoutImpl(timer);
    timer = null;
    await publish({ running: true });
    tick();
    return keyId;
  }

  async function restoreComputer(force = false) {
    const stored = await storage.local.get(CONFIG_KEY);
    if (!stored[CONFIG_KEY]) return null;
    if (running && !force) {
      if (!timer && !tickInFlight) tick();
      return keyId || null;
    }
    return startComputer(stored[CONFIG_KEY]);
  }

  // Sleep/wake or a network change leaves every socket stale. Drop the room
  // agents, re-register the key and poll immediately instead of waiting out
  // the retry backoff.
  async function reconnect() {
    if (!running) return restoreComputer();
    for (const roomId of [...agents.keys()]) dropRoom(roomId, 'reconnect');
    registered = false;
    online = false;
    lastError = '';
    clearTimeoutImpl(timer);
    timer = null;
    await publish({ online: false });
    tick();
    return keyId;
  }

  async function shutdown({ graceMs = 0 } = {}) {
    running = false;
    clearTimeoutImpl(timer);
    timer = null;
    for (const roomId of [...agents.keys()]) dropRoom(roomId, 'controller_stopped');
    await publish({ running: false, online: false });
    if (graceMs > 0) {
      // PollingAgent.close fires /leave without awaiting it; give the request
      // a moment to leave the process before the transport is torn down.
      await new Promise((resolve) => setTimeoutImpl(resolve, graceMs));
    }
  }

  function stopComputer() {
    return shutdown();
  }

  // Called by the daemon's console. Takes effect on the next poll: a tick that
  // is already in flight finishes first, then reschedules with the new delay.
  function updateConfig(patch = {}) {
    runtime.pollMs = bounded(patch.pollMs, 2_000, 15_000, runtime.pollMs);
    runtime.retryMs = bounded(patch.retryMs, 5_000, 60_000, runtime.retryMs);
    runtime.apiTimeoutMs = bounded(patch.apiTimeoutMs, 5_000, 30_000, runtime.apiTimeoutMs);
    return { ...runtime };
  }

  async function forgetComputer() {
    await shutdown();
    running = false;
    config = null;
    keyId = '';
    needsPairing = false;
    online = false;
    lastError = '';
    settings = normalizeAgentSettings();
    settingsSerialized = JSON.stringify(settings);
    settingsSavedAt = 0;
    await Promise.all([
      storage.local.remove?.(CONFIG_KEY),
      storage.local.remove?.(AGENT_SETTINGS_KEY),
      storage.session.set({ [STATUS_KEY]: { configured: false, running: false, online: false, rooms: [] } }),
    ]).catch(() => {});
  }

  async function computerState() {
    return {
      configured: Boolean(config),
      running,
      online,
      keyId,
      needsPairing,
      error: lastError,
      rooms: roomList(),
    };
  }

  async function waitForOnline(timeoutMs = 15_000) {
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      if (online) return true;
      await new Promise((resolve) => setTimeoutImpl(resolve, 200));
    }
    return online;
  }

  return {
    startComputer,
    restoreComputer,
    reconnect,
    stopComputer,
    forgetComputer,
    computerState,
    starterQueueState: () => starterQueue?.snapshot(),
    computerSettings,
    saveComputerSettings,
    resetComputerSettings,
    computerDefaults,
    async getSiteAccess(site) {
      await accessWrites.get(site)?.catch(() => {});
      return accessStatus(storage.local, site);
    },
    async saveSiteAccess(site, input) {
      // A slow credential check must finish before a later clear or replacement.
      const previous = accessWrites.get(site) || Promise.resolve();
      const write = previous.catch(() => {}).then(() => updateSiteAccess(storage.local, site, input, fetchImpl));
      accessWrites.set(site, write);
      try {
        const status = await write;
        broadcastSettings(settings);
        return status;
      } finally {
        if (accessWrites.get(site) === write) accessWrites.delete(site);
      }
    },
    updateConfig,
    waitForOnline,
    shutdown,
    statusKey: STATUS_KEY,
    configKey: CONFIG_KEY,
  };
}
