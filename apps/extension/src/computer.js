// The always-online computer controller.
//
// One pairing (server URL + computer account token) is stored in
// chrome.storage.local. The controller generates a P-256 keypair, registers the
// public half, and polls the server for live rooms whose owner wrapped the room
// key to that public key. Each such room gets its own RoomAgent; the server
// never sees a plaintext room key.
import { RoomAgent, deriveAgentUrl } from './agent.js';
import { normalizeAgentSettings } from './agent-settings.js';
import { computerKeyId, generateComputerKeyPair, unwrapRoomKey } from './computer-key.js';
import { AGENT_SETTINGS_KEY, cacheAgentSettings } from './settings.js';

const CONFIG_KEY = 'wtComputer';
const KEYPAIR_KEY = 'wtComputerKeyPair';
const STATUS_KEY = 'wtComputerStatus';
const POLL_MS = 4_000;
const RETRY_MS = 10_000;

let config = null;
let keyPair = null;
let keyId = '';
let timer = null;
let tickInFlight = false;
let running = false;
let registered = false;
let online = false;
let needsPairing = false;
let lastError = '';

// The server copy is authoritative. This is only a local cache so room agents
// can read settings synchronously from storage, and the popup has something to
// show while the first poll is still in flight.
let settings = normalizeAgentSettings();
let settingsSerialized = JSON.stringify(settings);
let settingsSavedAt = 0;

const agents = new Map();
const pending = new Set();
const roomErrors = new Map();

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

async function api(path, options = {}) {
  if (!config) throw new Error('computer is not configured');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(new URL(path, config.serverUrl), {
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
  } finally {
    clearTimeout(timeout);
  }
}

async function loadKeyPair() {
  const stored = await chrome.storage.local.get(KEYPAIR_KEY);
  const existing = stored[KEYPAIR_KEY];
  if (existing?.publicKey?.x && existing?.privateKey?.d && existing.privateKey.x === existing.publicKey.x) {
    return existing;
  }
  const next = await generateComputerKeyPair();
  await chrome.storage.local.set({ [KEYPAIR_KEY]: next });
  return next;
}

async function loadCachedSettings() {
  try {
    const stored = await chrome.storage.local.get(AGENT_SETTINGS_KEY);
    settings = normalizeAgentSettings(stored[AGENT_SETTINGS_KEY]);
    settingsSerialized = JSON.stringify(settings);
  } catch {
    settings = normalizeAgentSettings();
    settingsSerialized = JSON.stringify(settings);
  }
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
    await cacheAgentSettings(next);
  }
  return settings;
}

export function computerSettings() {
  return normalizeAgentSettings(settings);
}

export async function saveComputerSettings(input) {
  if (!config) throw new Error('请先在主页配对电脑端');
  const next = normalizeAgentSettings(input);
  const data = await api('/api/computer/settings', { method: 'PUT', body: next });
  settingsSavedAt = Date.now();
  const saved = await applyServerSettings(data?.settings || next);
  await publish();
  return saved;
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
    updatedAt: Date.now(),
    ...patch,
  };
  try {
    await chrome.storage.session.set({ [STATUS_KEY]: status });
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
    await agent.start();
  } catch (error) {
    roomErrors.set(roomId, String(error?.message || error).slice(0, 200));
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

async function tick() {
  if (!running || tickInFlight) return;
  tickInFlight = true;
  const startedAt = Date.now();
  try {
    await ensureRegistered();
    const data = await api('/api/computer/rooms');
    if (data?.keyId && data.keyId !== keyId) {
      // Another client registered a different key. Our wrappers are stale
      // until the owner re-delivers them, so reclaim the registration.
      registered = false;
      throw new Error('电脑端公钥已被替换，正在重新登记');
    }
    if (data?.settings) await applyServerSettings(data.settings, startedAt);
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
  } finally {
    tickInFlight = false;
    await publish();
    if (running) {
      clearTimeout(timer);
      timer = setTimeout(tick, online ? POLL_MS : RETRY_MS);
      timer?.unref?.();
    }
  }
}

export async function startComputer(input) {
  const next = validateComputerConfig(input);
  // A new pairing may point at a different server or account. Agents from the
  // old configuration must not keep serving rooms under the new identity.
  for (const roomId of [...agents.keys()]) dropRoom(roomId, 'controller_restarted');
  await chrome.storage.local.set({ [CONFIG_KEY]: next });
  config = next;
  await loadCachedSettings();
  keyPair = await loadKeyPair();
  keyId = await computerKeyId(keyPair.publicKey);
  registered = false;
  online = false;
  needsPairing = false;
  lastError = '';
  running = true;
  clearTimeout(timer);
  timer = null;
  await publish({ running: true });
  tick();
  return keyId;
}

export async function restoreComputer(force = false) {
  const stored = await chrome.storage.local.get(CONFIG_KEY);
  if (!stored[CONFIG_KEY]) return null;
  if (running && !force) {
    if (!timer && !tickInFlight) tick();
    return keyId || null;
  }
  return startComputer(stored[CONFIG_KEY]);
}

export function stopComputer() {
  running = false;
  clearTimeout(timer);
  timer = null;
  for (const roomId of [...agents.keys()]) dropRoom(roomId, 'controller_stopped');
  publish({ running: false, online: false });
}

export function forgetComputer() {
  stopComputer();
  running = false;
  config = null;
  keyId = '';
  needsPairing = false;
  online = false;
  lastError = '';
  settings = normalizeAgentSettings();
  settingsSerialized = JSON.stringify(settings);
  settingsSavedAt = 0;
  return Promise.all([
    chrome.storage.local.remove?.(CONFIG_KEY),
    chrome.storage.local.remove?.(AGENT_SETTINGS_KEY),
    chrome.storage.session.set({ [STATUS_KEY]: { configured: false, running: false, online: false, rooms: [] } }),
  ]).catch(() => {});
}

export async function computerState() {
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
