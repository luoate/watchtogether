// Browser-agnostic settings store from packages/agent-core, bound to the
// extension's durable storage. Pure helpers are re-exported unchanged.
import {
  AGENT_SETTINGS_KEY,
  chooseExploreTopics,
  createSettingsStore,
  effectiveExploreTopics,
} from './agent-core/settings.js';

export {
  AGENT_SETTINGS_KEY,
  DEFAULT_AGENT_SETTINGS,
  MAX_EXPLORE_TOPICS,
  MAX_TOPIC_LENGTH,
  applyRecommendationSettings,
  chooseExploreTopics,
  effectiveExploreTopics,
  normalizeAgentSettings,
  parseTopics,
} from './agent-core/settings.js';

let store = null;

function settingsStore() {
  if (!store) store = createSettingsStore({ storage: globalThis.chrome?.storage });
  return store;
}

export function loadAgentSettings() {
  return settingsStore().load();
}

export function cacheAgentSettings(value) {
  return settingsStore().cache(value);
}
