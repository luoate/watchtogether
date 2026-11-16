import assert from 'node:assert/strict';
import { EXPLORE_TOPICS } from '../packages/shared/src/recommendation.js';
import {
  MAX_EXPLORE_TOPICS,
  MAX_TOPIC_LENGTH,
  normalizeAgentSettings,
  parseAgentTopics as parseTopics,
  parseStoredAgentSettings,
  serializeAgentSettings,
} from '../packages/shared/src/agent-settings.js';
import {
  applyRecommendationSettings,
  chooseExploreTopics,
  effectiveExploreTopics,
} from '../apps/extension/src/settings.js';

// Topics are cleaned, de-duplicated case-insensitively, and bounded.
assert.deepEqual(parseTopics(' Cats, space\ncats，music； dogs '), ['Cats', 'space', 'music', 'dogs']);
assert.deepEqual(parseTopics(['', '  ', null]), []);
assert.equal(parseTopics('a'.repeat(100))[0].length, MAX_TOPIC_LENGTH);
const manyTopics = parseTopics(Array.from({ length: MAX_EXPLORE_TOPICS + 5 }, (_, index) => `topic ${index}`));
assert.equal(manyTopics.length, MAX_EXPLORE_TOPICS);
assert.equal(manyTopics[0], 'topic 0');

const defaults = normalizeAgentSettings(null);
assert.deepEqual(defaults.exploreTopics, []);
assert.equal(defaults.relatedEnabled, true);
assert.equal(defaults.exploreEnabled, true);
assert.equal(defaults.autoOpenXTab, true);
const off = normalizeAgentSettings({
  exploreTopics: 'jazz',
  relatedEnabled: false,
  exploreEnabled: false,
  autoOpenXTab: false,
});
assert.deepEqual(off.exploreTopics, ['jazz']);
assert.equal(off.relatedEnabled, false);
assert.equal(off.exploreEnabled, false);
assert.equal(off.autoOpenXTab, false);
assert.deepEqual(effectiveExploreTopics(defaults), [...EXPLORE_TOPICS]);
assert.deepEqual(effectiveExploreTopics(off), ['jazz']);

// The same serialization is used by D1; malformed or legacy rows fall back to
// defaults instead of breaking a computer endpoint.
assert.deepEqual(parseStoredAgentSettings(''), defaults);
assert.deepEqual(parseStoredAgentSettings('not json'), defaults);
assert.deepEqual(parseStoredAgentSettings('{"exploreTopics":"jazz"}'), {
  exploreTopics: ['jazz'],
  relatedEnabled: true,
  exploreEnabled: true,
  autoOpenXTab: true,
});
assert.deepEqual(parseStoredAgentSettings(serializeAgentSettings(off)), off);
assert.deepEqual(JSON.parse(serializeAgentSettings({
  exploreTopics: [' Cats ', 'cats', 'music'], relatedEnabled: 'yes',
})), {
  exploreTopics: ['Cats', 'music'],
  relatedEnabled: true,
  exploreEnabled: true,
  autoOpenXTab: true,
});

// A pick is stable for one request seed, avoids the interest keywords used in
// the same batch, and never returns more than two queries.
const pickArgs = {
  topics: ['cats', 'space', 'jazz', 'music'],
  interestTopics: ['Cats'],
  count: 2,
  seed: 7,
};
const pickA = chooseExploreTopics(pickArgs);
const pickB = chooseExploreTopics(pickArgs);
assert.deepEqual(pickA, pickB);
assert.equal(pickA.length, 2);
assert(pickA.every(topic => topic !== 'cats'));
assert.deepEqual(chooseExploreTopics({
  topics: ['Cats'], interestTopics: ['cats'], count: 2, seed: 3,
}), ['Cats']);
assert.deepEqual(chooseExploreTopics({ topics: [], count: 2 }), []);
assert.equal(chooseExploreTopics({ topics: ['a', 'b', 'c'], count: 9, seed: 1 }).length, 2);

const sources = [
  { kind: 'interest', queries: ['cats'], weight: 40 },
  { kind: 'related', seedId: '123456', weight: 30 },
  { kind: 'explore', topic: 'space', queries: ['space', 'nature'], weight: 30 },
];
const applied = applyRecommendationSettings(sources, {
  exploreTopics: ['jazz', 'music', 'travel'],
  relatedEnabled: true,
  exploreEnabled: true,
}, 11);
assert.equal(applied.length, 3);
assert.equal(applied[0], sources[0]);
assert.equal(applied[1], sources[1]);
const explore = applied.find(source => source.kind === 'explore');
assert.equal(explore.weight, 30);
assert.equal(explore.queries.length, 2);
assert(explore.queries.every(topic => ['jazz', 'music', 'travel'].includes(topic)));
assert.equal(explore.topic, explore.queries[0]);

const noRelated = applyRecommendationSettings(sources, {
  exploreTopics: ['jazz'], relatedEnabled: false, exploreEnabled: true,
}, 11);
assert.deepEqual(noRelated.map(source => source.kind), ['interest', 'explore']);
const noExplore = applyRecommendationSettings(sources, {
  exploreTopics: ['jazz'], relatedEnabled: true, exploreEnabled: false,
}, 11);
assert.deepEqual(noExplore.map(source => source.kind), ['interest', 'related']);
assert.deepEqual(applyRecommendationSettings([
  { kind: 'related', seedId: '123456', weight: 50 },
  { kind: 'explore', topic: 'space', queries: ['space'], weight: 50 },
], { relatedEnabled: false, exploreEnabled: false }, 1), []);

console.log('[ok] shared computer settings normalization, D1 serialization, source toggles and explore selection checks passed');
