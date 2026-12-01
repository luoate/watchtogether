// Extension adapter for RoomAgent. The room protocol and X-independent logic
// live in @wt/agent-core; this file injects the browser storage and the
// logged-in x.com tab provider so the extension keeps its previous behaviour.
import {
  RoomAgent as CoreRoomAgent,
  deriveAgentUrl,
  validateConfig,
} from './agent-core/agent.js';
import { createSettingsStore } from './agent-core/settings.js';
import { createTabXProvider } from './feed.js';

export { deriveAgentUrl, validateConfig };

const CONFIG_KEY = 'wtAgent';
const STATUS_KEY = 'wtAgentStatus';

const tabProvider = createTabXProvider();

export class RoomAgent extends CoreRoomAgent {
  constructor(config, options = {}) {
    super(config, {
      storage: globalThis.chrome?.storage,
      xProvider: tabProvider,
      settings: createSettingsStore({ storage: globalThis.chrome?.storage }),
      ...options,
    });
  }
}

async function writeLegacyStatus(status) {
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

let legacyAgent = null;

// Kept for the old per-room pairing flow and its tests. The computer
// controller creates RoomAgent instances directly.
export async function startAgent(input) {
  const cfg = validateConfig(input);
  if (legacyAgent) legacyAgent.stop('replaced');
  legacyAgent = new RoomAgent(cfg, {
    configKey: CONFIG_KEY,
    legacyStorage: true,
    onStatus: writeLegacyStatus,
  });
  await legacyAgent.start();
  return legacyAgent;
}

export async function restoreAgent(force = false) {
  const stored = await chrome.storage.session.get(CONFIG_KEY);
  if (!stored[CONFIG_KEY]) return null;
  let cfg;
  try {
    cfg = validateConfig(stored[CONFIG_KEY]);
  } catch {
    await chrome.storage.session.remove?.(CONFIG_KEY);
    return null;
  }
  if (!force && legacyAgent?.isConnected()) return legacyAgent;
  if (!legacyAgent || force) {
    legacyAgent?.stop('restored');
    legacyAgent = new RoomAgent(cfg, {
      configKey: CONFIG_KEY,
      legacyStorage: true,
      onStatus: writeLegacyStatus,
    });
  }
  await legacyAgent.start();
  return legacyAgent;
}

export function refreshLegacySettings() {
  return legacyAgent?.sendSettings().catch(() => {});
}

export function stopAgent() {
  if (legacyAgent) {
    legacyAgent.stop('stopped');
    legacyAgent = null;
  }
}
