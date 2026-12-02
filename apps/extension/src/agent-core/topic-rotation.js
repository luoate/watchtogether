import { recommendationRandom, recommendationSeed, recommendationShuffle } from '../shared.js';
import { effectiveExploreTopics, parseTopics } from './settings.js';

const STORAGE_KEY = 'wtRecommendationTopicRounds';
const writes = new WeakMap();
const topicKey = topic => topic.toLowerCase();

export function rotateRecommendationTopics(storage, account, sources, profileFor, interestTopics, seed) {
  const plans = sources.map(source => {
    if (source.kind !== 'interest' && source.kind !== 'explore') return { source };
    const preferred = parseTopics(source.queries);
    const available = source.kind === 'interest'
      ? parseTopics([...preferred, ...parseTopics(interestTopics)])
      : effectiveExploreTopics(profileFor(source));
    const random = recommendationRandom(recommendationSeed(seed, source.kind, source.platform));
    const candidates = new Map(recommendationShuffle(available, random).map(topic => [topicKey(topic), topic]));
    const order = [...new Set([...preferred.map(topicKey), ...candidates.keys()])];
    return { source, count: Math.min(2, preferred.length), candidates: order.map(key => candidates.get(key)).filter(Boolean) };
  });
  const eligible = new Set(plans.flatMap(plan => (plan.candidates || []).map(topicKey)));
  if (!eligible.size) return Promise.resolve(sources);

  // Solo requests can be handled by different RoomAgent instances. Reserve
  // words together before sending any request to a provider.
  const previous = writes.get(storage) || Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    const stored = (await storage.get(STORAGE_KEY))[STORAGE_KEY] || {};
    const rounds = new Map(Object.entries(stored));
    const used = new Set(rounds.get(account) || []);
    if ([...eligible].every(key => used.has(key))) {
      for (const key of eligible) used.delete(key);
    }
    const result = plans.flatMap(({ source, count, candidates }) => {
      if (!candidates) return [source];
      const queries = candidates.filter(topic => !used.has(topicKey(topic))).slice(0, count);
      for (const topic of queries) used.add(topicKey(topic));
      return queries.length ? [{ ...source, queries, topic: queries[0] }] : [];
    });
    rounds.delete(account);
    rounds.set(account, [...used].slice(-600));
    await storage.set({ [STORAGE_KEY]: Object.fromEntries([...rounds].slice(-64)) });
    return result;
  });
  writes.set(storage, next);
  return next;
}
