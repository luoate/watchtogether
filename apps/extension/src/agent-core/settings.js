import {
  EXPLORE_TOPICS,
  recommendationRandom,
  recommendationSeed,
  recommendationShuffle,
} from '../shared.js';
import {
  normalizeAgentSettings,
  parseAgentTopics,
} from '../shared.js';

export {
  DEFAULT_AGENT_SETTINGS,
  MAX_EXPLORE_TOPICS,
  MAX_TOPIC_LENGTH,
  normalizeAgentSettings,
} from '../shared.js';

// The stored value is a cache of the computer account's server-side settings.
export const AGENT_SETTINGS_KEY = 'wtAgentSettings';

export const parseTopics = parseAgentTopics;

export function effectiveExploreTopics(settings) {
  const topics = parseTopics(settings?.exploreTopics);
  return topics.length ? topics : [...EXPLORE_TOPICS];
}

// One explore source asks for one or two queries. Pick fresh custom topics for
// that source and avoid repeating a keyword that the interest source already
// searches in the same batch. The seed makes the pick stable for a request.
export function chooseExploreTopics({
  topics = [],
  interestTopics = [],
  count = 1,
  seed = 0,
  salt = '',
} = {}) {
  const available = parseTopics(topics);
  if (!available.length) return [];
  const used = new Set(parseTopics(interestTopics).map(topic => topic.toLowerCase()));
  const fresh = available.filter(topic => !used.has(topic.toLowerCase()));
  const pool = fresh.length ? fresh : available;
  const wanted = Number.isFinite(Number(count))
    ? Math.max(1, Math.min(2, Math.floor(Number(count))))
    : 1;
  return recommendationShuffle(
    pool,
    recommendationRandom(recommendationSeed(seed, 'explore-topics', salt)),
  ).slice(0, wanted);
}

export function applyRecommendationSettings(sources, settings, seed, allSources = sources) {
  const relatedEnabled = settings?.relatedEnabled !== false;
  const exploreEnabled = settings?.exploreEnabled !== false;
  const topics = effectiveExploreTopics(settings);
  const base = (Array.isArray(sources) ? sources : [])
    .filter(source => source && typeof source === 'object')
    .filter(source => source.kind !== 'related' || relatedEnabled)
    .filter(source => source.kind !== 'explore' || exploreEnabled);
  const interestTopics = (Array.isArray(allSources) ? allSources : [])
    .filter(source => source?.kind === 'interest')
    .flatMap(source => (Array.isArray(source.queries) ? source.queries : []));
  return base.flatMap(source => {
    if (source.kind !== 'explore') return [source];
    const queries = chooseExploreTopics({
      topics,
      interestTopics,
      count: Array.isArray(source.queries) ? source.queries.length : 1,
      seed,
      salt: String(source.topic || ''),
    });
    if (!queries.length) return [];
    return [{ ...source, queries, topic: queries[0] }];
  });
}

// Settings are cached locally so room agents can read them synchronously and
// the daemon has a value before its first server poll. The server stays the
// source of truth; `storage` is the injected StorageAdapter.
export function createSettingsStore({ storage = null, local = null, key = AGENT_SETTINGS_KEY } = {}) {
  return {
    key,
    async load() {
      try {
        const area = local || storage?.local;
        if (!area) return normalizeAgentSettings();
        const stored = await area.get(key);
        return normalizeAgentSettings(stored?.[key]);
      } catch {
        return normalizeAgentSettings();
      }
    },
    async cache(value) {
      const next = normalizeAgentSettings(value);
      try {
        const area = local || storage?.local;
        await area?.set({ [key]: next });
      } catch {
        // The server remains the source of truth if this cache write fails.
      }
      return next;
    },
  };
}
