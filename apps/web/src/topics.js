// Keyword shortcut buttons for the Discover panel. They belong to the account,
// are cached in this browser, and sync encrypted across rooms and devices when
// the account library is unlocked. Clicking one asks the computer extension to
// search and inserts the results into the shared queue.

const STORAGE_PREFIX = 'wt:topics:v1:';
export const TOPIC_LIMIT = 16;
export const TOPIC_MAX_LENGTH = 40;

export function normalizeTopic(raw) {
  return String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, TOPIC_MAX_LENGTH);
}

function storageKey(userId) {
  return `${STORAGE_PREFIX}${userId}`;
}

function cleanList(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const topic = normalizeTopic(raw);
    if (!topic) continue;
    const key = topic.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(topic);
    if (out.length >= TOPIC_LIMIT) break;
  }
  return out;
}

export function cleanTopics(list) {
  return cleanList(list);
}

// Merge used when the account library arrives from another device. Primary
// keeps its order; topics only present in secondary are appended.
export function mergeTopics(primary, secondary) {
  return cleanList([
    ...(Array.isArray(primary) ? primary : []),
    ...(Array.isArray(secondary) ? secondary : []),
  ]);
}

export function loadTopics(userId) {
  try {
    return cleanList(JSON.parse(localStorage.getItem(storageKey(userId)) || '[]'));
  } catch {
    return [];
  }
}

export function persistTopics(userId, topics) {
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(cleanList(topics)));
    return true;
  } catch {
    return false;
  }
}

export function addTopic(topics, raw) {
  const list = Array.isArray(topics) ? topics : [];
  const topic = normalizeTopic(raw);
  if (!topic) return { topics: list, added: false, reason: 'empty' };
  if (list.some((entry) => entry.toLowerCase() === topic.toLowerCase())) {
    return { topics: list, added: false, reason: 'duplicate' };
  }
  if (list.length >= TOPIC_LIMIT) return { topics: list, added: false, reason: 'full' };
  return { topics: [...list, topic], added: true, reason: '' };
}

export function removeTopic(topics, topic) {
  return (Array.isArray(topics) ? topics : []).filter((entry) => entry !== topic);
}
