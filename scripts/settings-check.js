import assert from 'node:assert/strict';
import { EXPLORE_TOPICS } from '../packages/shared/src/recommendation.js';
import {
  AGENT_SETTINGS_FIELDS,
  DEFAULT_AGENT_SETTINGS,
  MAX_EXPLORE_TOPICS,
  MAX_TOPIC_LENGTH,
  SITE_OVERRIDABLE_FIELDS,
  SITE_OVERRIDABLE_PATHS,
  normalizeAgentSettings,
  parseAgentTopics as parseTopics,
  parseStoredAgentSettings,
  resetAgentSettings,
  resetSiteOverrides,
  serializeAgentSettings,
  siteOverrideKeys,
  siteSettings,
} from '../packages/shared/src/agent-settings.js';
import {
  applyRecommendationSettings,
  chooseExploreTopics,
  effectiveExploreTopics,
} from '../packages/agent-core/src/settings.js';

// Topics are cleaned, de-duplicated case-insensitively, and bounded.
assert.deepEqual(parseTopics(' Cats, space\ncats，music； dogs '), ['Cats', 'space', 'music', 'dogs']);
assert.deepEqual(parseTopics(['', '  ', null]), []);
assert.equal(parseTopics('a'.repeat(100))[0].length, MAX_TOPIC_LENGTH);
// The 4319 console renders straight from this schema, so every field needs a
// human label and the advanced group must exist.
assert(AGENT_SETTINGS_FIELDS.every(field => typeof field.label === 'string' && field.label.trim()));
assert(AGENT_SETTINGS_FIELDS.some(field => field.advanced === true));
assert(AGENT_SETTINGS_FIELDS.every(field => !field.advanced || field.advanced === true));
assert.equal(new Set(AGENT_SETTINGS_FIELDS.map(field => field.path)).size, AGENT_SETTINGS_FIELDS.length);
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

// Every numeric tunable is clamped, and a mixed split of all zeros falls back
// to the documented 40:30:30 instead of dividing by zero.
const bounded = normalizeAgentSettings({
  maxQueueItems: 999,
  manualLimit: -3,
  autoQueueThreshold: 99,
  prefetchTargetSeconds: 31,
  mixedInterestWeight: 0,
  mixedRelatedWeight: 0,
  mixedExploreWeight: 0,
});
assert.equal(bounded.maxQueueItems, 200);
assert.equal(bounded.manualLimit, 1);
assert.equal(bounded.autoQueueThreshold, 15);
assert.equal(bounded.prefetchTargetSeconds, 30);
assert.deepEqual(
  [bounded.mixedInterestWeight, bounded.mixedRelatedWeight, bounded.mixedExploreWeight],
  [40, 30, 30],
);

// Resetting restores every tunable but keeps the user's saved topics.
const reset = resetAgentSettings({ exploreTopics: ' jazz, space ', maxQueueItems: 150, includeGifs: false });
assert.deepEqual(reset.exploreTopics, ['jazz', 'space']);
assert.equal(reset.maxQueueItems, DEFAULT_AGENT_SETTINGS.maxQueueItems);
assert.equal(reset.includeGifs, true);
assert.deepEqual(resetAgentSettings({ exploreTopics: ['jazz'] }, { keepTopics: false }).exploreTopics, []);

// The same serialization is used by D1; malformed or legacy rows fall back to
// defaults instead of breaking a computer endpoint.
assert.deepEqual(parseStoredAgentSettings(''), defaults);
assert.deepEqual(parseStoredAgentSettings('not json'), defaults);
assert.deepEqual(parseStoredAgentSettings('{"exploreTopics":"jazz"}'), {
  ...defaults,
  exploreTopics: ['jazz'],
});
assert.deepEqual(parseStoredAgentSettings(serializeAgentSettings(off)), off);
assert.deepEqual(JSON.parse(serializeAgentSettings({
  exploreTopics: [' Cats ', 'cats', 'music'], relatedEnabled: 'yes',
})), {
  ...defaults,
  exploreTopics: ['Cats', 'music'],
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

// Per-site overridable fields: omitted keys inherit global defaults, explicit
// keys override and clamp cleanly, and resetSiteOverrides restores inheritance.
assert.equal(SITE_OVERRIDABLE_FIELDS.length, SITE_OVERRIDABLE_PATHS.length);
assert(SITE_OVERRIDABLE_PATHS.includes('defaultRecommendMode'));
assert(SITE_OVERRIDABLE_PATHS.includes('filterSensitive'));
const withSiteOverrides = normalizeAgentSettings({
  defaultRecommendMode: 'mixed',
  manualLimit: 6,
  filterSensitive: true,
  sites: {
    youtube: {
      defaultRecommendMode: 'explore',
      manualLimit: 12,
      filterSensitive: false,
      relatedEnabled: false,
      minDurationSeconds: 15,
      exploreTopics: ['music', 'tech'],
    },
    bilibili: {
      catalog: ['https://www.bilibili.com/video/BV1xx411c7mD test'],
    },
  },
});
assert.deepEqual(
  siteOverrideKeys(withSiteOverrides, 'youtube').sort(),
  ['defaultRecommendMode', 'exploreTopics', 'filterSensitive', 'manualLimit', 'minDurationSeconds', 'relatedEnabled'],
);
assert.deepEqual(siteOverrideKeys(withSiteOverrides, 'bilibili'), []);
assert.equal(siteSettings(withSiteOverrides, 'youtube').defaultRecommendMode, 'explore');
assert.equal(siteSettings(withSiteOverrides, 'youtube').filterSensitive, false);
assert.equal(siteSettings(withSiteOverrides, 'youtube').manualLimit, 12);
assert.equal(siteSettings(withSiteOverrides, 'bilibili').defaultRecommendMode, 'mixed');
assert.equal(siteSettings(withSiteOverrides, 'bilibili').manualLimit, 6);
const afterSiteReset = resetSiteOverrides(withSiteOverrides, 'youtube');
assert.deepEqual(siteOverrideKeys(afterSiteReset, 'youtube'), []);
assert.equal(siteSettings(afterSiteReset, 'youtube').defaultRecommendMode, 'mixed');
assert.equal(siteSettings(afterSiteReset, 'youtube').manualLimit, 6);

console.log('[ok] shared computer settings normalization, D1 serialization, source toggles and explore selection checks passed');
