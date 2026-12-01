// Shared candidate-batch state and the small local recommendation memory.
// The state reducer is pure so request/result ordering can be tested without a
// browser. Memory is recommendations-only: it never marks an item watched.
import {
  RECOMMEND_BATCH_TTL_MS,
  RECOMMEND_EXPOSURE_TTL_MS,
  RECOMMEND_MEMORY_LIMIT,
  RECOMMEND_REJECT_TTL_MS,
  RECOMMEND_REQUEST_TTL_MS,
  addCooldown,
  SITE_NAMES,
  buildSeenBloom,
  cooldownKeys,
  normalizeAgentSettings,
  pruneCooldown,
  recommendationKeys,
} from '@wt/shared';
import { compareVersion, version as validVersion } from './room-sync.js';

const MEMORY_PREFIX = 'wt:recommend:v1:';

export function createRecommendationState() {
  return {
    requestId: '',
    pendingOrigin: '',
    batchId: '',
    version: null,
    mode: 'mixed',
    origin: '',
    requester: '',
    status: 'idle',
    items: [],
    failures: [],
    rawCount: 0,
    message: '',
    createdAt: 0,
    expiresAt: 0,
    batchExpiresAt: 0,
    autoRefill: true,
    autoRefillVersion: null,
    autoRefillTouched: false,
    // The room's computer agent broadcasts the account's saved tunables; until
    // then this is the shared default, so the UI always has a full shape.
    settings: normalizeAgentSettings(),
    settingsAt: 0,
    revision: 0,
  };
}

export function recommendationRequestIdValid(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{3,80}$/.test(value);
}

export function recommendationBusy(state, now = Date.now()) {
  return state.status === 'loading' && state.expiresAt > now;
}

// Both clients run the same rule, so two simultaneous requests still resolve
// to one winner. The caller only applies the result when it returns true.
export function acceptRecommendationVersion(state, version, requestId) {
  const next = validVersion(version);
  if (!next || !recommendationRequestIdValid(requestId)) return false;
  if (!state.version) return true;
  const order = compareVersion(next, state.version);
  if (order > 0) return true;
  if (order < 0) return false;
  return !state.requestId || requestId < state.requestId;
}

export function acceptRecommendationRequest(state, event, { now = Date.now() } = {}) {
  const requestId = String(event?.requestId || '');
  const batchId = String(event?.batchId || '');
  if (!recommendationRequestIdValid(requestId) || !recommendationRequestIdValid(batchId)) return state;
  if (event?.origin !== 'manual') return state;
  if (!acceptRecommendationVersion(state, event?.version, requestId)) return state;
  if (event.requestId === state.requestId) return state;
  const expiresAt = Number(event.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return state;
  return {
    ...state,
    requestId,
    batchId,
    version: validVersion(event.version),
    mode: ['mixed', 'similar', 'explore'].includes(event.mode) ? event.mode : 'mixed',
    origin: 'manual',
    requester: String(event.requester || '').slice(0, 64),
    status: 'loading',
    items: [],
    failures: [],
    rawCount: 0,
    message: '',
    createdAt: Number(event.createdAt) || now,
    expiresAt,
    batchExpiresAt: Number(event.batchExpiresAt) || 0,
    revision: state.revision + 1,
  };
}

export function acceptRecommendationResult(state, event, items, { now = Date.now() } = {}) {
  if (event?.requestId !== state.requestId || event?.batchId !== state.batchId) return state;
  const batchExpiresAt = Number(event.batchExpiresAt);
  if (!Number.isFinite(batchExpiresAt) || batchExpiresAt <= now) return state;
  const resultVersion = validVersion(event?.version);
  if (state.version && resultVersion && compareVersion(resultVersion, state.version) < 0) return state;
  const list = Array.isArray(items) ? items : [];
  return {
    ...state,
    status: list.length ? 'ready' : 'empty',
    items: list,
    failures: (Array.isArray(event.failures) ? event.failures : [])
      .slice(0, 6)
      .map(failure => ({
        kind: ['interest', 'related', 'explore', 'account'].includes(failure?.kind) ? failure.kind : '',
        message: String(failure?.message || '').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200),
      })),
    rawCount: Math.max(0, Math.floor(Number(event.rawCount) || 0)),
    message: '',
    expiresAt: 0,
    batchExpiresAt,
    revision: state.revision + 1,
  };
}

export function failRecommendation(state, requestId, message, { now = Date.now(), status = 'error' } = {}) {
  if (requestId && requestId !== state.requestId) return state;
  return {
    ...state,
    status,
    items: [],
    message: String(message || '').slice(0, 300),
    expiresAt: 0,
    revision: state.revision + 1,
    ...(status === 'error' ? { batchExpiresAt: Math.min(state.batchExpiresAt || 0, now) } : {}),
  };
}

export function acceptRecommendationAction(state, event) {
  if (!event || event.batchId !== state.batchId) return state;
  const itemId = String(event.itemId || '');
  if (!itemId) return state;
  const items = state.items.filter(item => item.id !== itemId);
  if (items.length === state.items.length) return state;
  return {
    ...state,
    items,
    status: items.length ? state.status : 'empty',
    revision: state.revision + 1,
  };
}

export function acceptRecommendationSettings(state, event) {
  const next = validVersion(event?.version);
  if (!next) return state;
  if (state.autoRefillVersion && compareVersion(next, state.autoRefillVersion) <= 0) return state;
  return {
    ...state,
    autoRefill: Boolean(event.autoRefill),
    autoRefillVersion: next,
    autoRefillTouched: true,
    revision: state.revision + 1,
  };
}

// The computer agent's authoritative account settings. Messages arrive in
// socket order; `at` is only used to ignore a stale replay.
export function acceptAgentSettings(state, event) {
  const at = Number(event?.at) || 0;
  if (at && state.settingsAt && at < state.settingsAt) return state;
  const settings = normalizeAgentSettings(event?.settings);
  settings.accountHomeSites = ['bilibili', 'douyin'].filter(site => settings.sites[site]?.enabled !== false
    && ((Array.isArray(event.accountHomeSites) && event.accountHomeSites.includes(site)) || (site === 'bilibili' && event.bilibiliHomeSupported === true)));
  if (Array.isArray(event.availableSites)) {
    settings.availableSites = Object.keys(SITE_NAMES).filter(site => event.availableSites.includes(site) && settings.sites[site]?.enabled !== false);
  }
  return {
    ...state,
    settings,
    settingsAt: at || state.settingsAt,
    // Until someone flips the in-room switch by hand, follow the account's
    // "start with auto refill" default.
    autoRefill: state.autoRefillTouched ? state.autoRefill : settings.autoRecommendDefault !== false,
    revision: state.revision + 1,
  };
}

// ---------------------------------------------------------------------------
// Session-scoped exposure/rejection memory
// ---------------------------------------------------------------------------

function memoryStorage(storage) {
  if (storage) return storage;
  try {
    return globalThis.sessionStorage;
  } catch {
    return null;
  }
}

function memoryKey(userId, roomId) {
  return `${MEMORY_PREFIX}${String(userId || '')}:${String(roomId || '')}`;
}

function emptyMemory() {
  return { exposure: [], rejected: [], updatedAt: 0 };
}

function cleanMemory(raw, now) {
  return {
    exposure: pruneCooldown(raw?.exposure, now, RECOMMEND_EXPOSURE_TTL_MS, RECOMMEND_MEMORY_LIMIT),
    rejected: pruneCooldown(raw?.rejected, now, RECOMMEND_REJECT_TTL_MS, RECOMMEND_MEMORY_LIMIT),
    updatedAt: Number(raw?.updatedAt) || 0,
  };
}

export function loadRecommendationMemory(userId, roomId, storage = null) {
  const store = memoryStorage(storage);
  if (!store) return emptyMemory();
  try {
    return cleanMemory(JSON.parse(store.getItem(memoryKey(userId, roomId)) || 'null'), Date.now());
  } catch {
    return emptyMemory();
  }
}

export function saveRecommendationMemory(userId, roomId, memory, storage = null) {
  const store = memoryStorage(storage);
  if (!store) return false;
  const now = Date.now();
  const cleaned = { ...cleanMemory(memory, now), updatedAt: now };
  try {
    store.setItem(memoryKey(userId, roomId), JSON.stringify(cleaned));
    return true;
  } catch {
    return false;
  }
}

export function recordRecommendationExposure(memory, items, now = Date.now()) {
  const keys = [];
  for (const item of Array.isArray(items) ? items : []) keys.push(...recommendationKeys(item));
  return {
    ...memory,
    exposure: addCooldown(memory?.exposure, keys, now, RECOMMEND_EXPOSURE_TTL_MS, RECOMMEND_MEMORY_LIMIT),
    updatedAt: now,
  };
}

export function recordRecommendationRejection(memory, item, now = Date.now()) {
  return {
    ...memory,
    rejected: addCooldown(memory?.rejected, recommendationKeys(item), now, RECOMMEND_REJECT_TTL_MS, RECOMMEND_MEMORY_LIMIT),
    updatedAt: now,
  };
}

export function recommendationCooldownKeys(memory, now = Date.now()) {
  const active = cleanMemory(memory, now);
  return [...new Set([...cooldownKeys(active.exposure), ...cooldownKeys(active.rejected)])];
}

export function recommendationCooldownBloom(memory) {
  const keys = recommendationCooldownKeys(memory);
  return keys.length ? buildSeenBloom(keys).toBase64() : '';
}

export {
  RECOMMEND_BATCH_TTL_MS,
  RECOMMEND_REQUEST_TTL_MS,
};
