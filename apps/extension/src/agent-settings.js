// Computer-side agent settings are account-level, not browser-level: the
// Worker's D1 row is the source of truth and every paired computer endpoint
// reads the same normalized shape. The extension keeps a local cache only so
// room agents can read it without an extra request per recommendation.
export const MAX_EXPLORE_TOPICS = 30;
export const MAX_TOPIC_LENGTH = 40;

export const DEFAULT_AGENT_SETTINGS = Object.freeze({
  exploreTopics: Object.freeze([]),
  relatedEnabled: true,
  exploreEnabled: true,
  autoOpenXTab: true,
});

function cleanTopic(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TOPIC_LENGTH);
}

export function parseAgentTopics(input) {
  const values = Array.isArray(input)
    ? input
    : String(input ?? '').split(/[\n,，;；]+/);
  const seen = new Set();
  const topics = [];
  for (const value of values) {
    const topic = cleanTopic(value);
    if (!topic) continue;
    const key = topic.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    topics.push(topic);
    if (topics.length >= MAX_EXPLORE_TOPICS) break;
  }
  return topics;
}

export function normalizeAgentSettings(value) {
  const raw = value && typeof value === 'object' ? value : {};
  return {
    exploreTopics: parseAgentTopics(raw.exploreTopics),
    relatedEnabled: raw.relatedEnabled !== false,
    exploreEnabled: raw.exploreEnabled !== false,
    autoOpenXTab: raw.autoOpenXTab !== false,
  };
}

export function parseStoredAgentSettings(raw) {
  if (typeof raw !== 'string' || !raw) return normalizeAgentSettings();
  try {
    return normalizeAgentSettings(JSON.parse(raw));
  } catch {
    return normalizeAgentSettings();
  }
}

export function serializeAgentSettings(value) {
  return JSON.stringify(normalizeAgentSettings(value));
}
