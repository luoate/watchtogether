// Computer-side agent settings are account-level, not browser-level: the
// Worker's D1 row is the source of truth and every paired computer endpoint
// reads the same normalized shape. The extension keeps a local cache only so
// room agents can read it without an extra request per recommendation.
import { SITE_NAMES, PEER_INSTANCES, parseSiteLink } from './sites.js';

export const COMPUTER_SETTINGS_MAX_BYTES = 256 * 1024;
export const MAX_EXPLORE_TOPICS = 30;
export const MAX_TOPIC_LENGTH = 40;

// One declarative list drives normalization, the 4319 console form and the
// defaults table, so a new tunable cannot drift between validation and UI.
// `path` is the dotted field name; `scale` is how many raw units one UI unit
// represents (minutes → ms, seconds → ms, etc.). Numbers are clamped to
// [min, max]; `int: false` keeps one decimal (used by the hour-based cache).
const FIELD = (path, type, extra = {}) => Object.freeze({ path, type, ...extra });

export const AGENT_SETTINGS_FIELDS = Object.freeze([
  FIELD('relatedEnabled', 'boolean', { label: '相似推荐：围绕当前视频找' }),
  FIELD('exploreEnabled', 'boolean', { label: '探索推荐：按保存的话题换口味' }),
  FIELD('autoOpenXTab', 'boolean', { label: '自动打开 X 标签页取数', advanced: true }),
  FIELD('exploreTopics', 'topics', { label: '探索话题（逗号或换行分隔，最多 30 个）' }),
  FIELD('defaultRecommendMode', 'enum', { label: '「换一批」默认模式', options: ['mixed', 'similar', 'explore'] }),
  FIELD('mixedInterestWeight', 'number', { min: 0, max: 100, step: 5, default: 40, label: '混合模式 · 兴趣权重', advanced: true }),
  FIELD('mixedRelatedWeight', 'number', { min: 0, max: 100, step: 5, default: 30, label: '混合模式 · 相似权重', advanced: true }),
  FIELD('mixedExploreWeight', 'number', { min: 0, max: 100, step: 5, default: 30, label: '混合模式 · 探索权重', advanced: true }),
  FIELD('searchProduct', 'enum', { label: '搜索排序', options: ['Top', 'Latest'], advanced: true }),
  FIELD('manualLimit', 'number', { min: 1, max: 20, step: 1, default: 6, label: '「换一批」条数' }),
  FIELD('autoLimit', 'number', { min: 1, max: 20, step: 1, default: 6, label: '自动补队条数' }),
  FIELD('exploreNextLimit', 'number', { min: 1, max: 20, step: 1, default: 6, label: '「探索入列」条数' }),
  FIELD('initialTopics', 'number', { min: 1, max: 6, step: 1, default: 3, label: '新房间初始话题数', advanced: true }),
  FIELD('initialPerTopic', 'number', { min: 1, max: 6, step: 1, default: 3, label: '每个话题拉取条数', advanced: true }),
  FIELD('discoveryPageLimit', 'number', { min: 4, max: 24, step: 1, default: 12, label: '发现页每页条数', advanced: true }),
  FIELD('discoveryMaxPages', 'number', { min: 1, max: 4, step: 1, default: 2, label: '发现最多翻页', advanced: true }),
  FIELD('autoRecommendDefault', 'boolean', { label: '新房间默认开启自动补队' }),
  FIELD('autoQueueThreshold', 'number', { min: 0, max: 15, step: 1, default: 4, label: '队列剩余多少条时补队' }),
  FIELD('maxQueueItems', 'number', { min: 20, max: 200, step: 10, default: 100, label: '队列上限（条）' }),
  FIELD('prefetchTargetSeconds', 'number', { min: 0, max: 30, step: 1, default: 10, label: '下一条预加载目标（秒，0 关闭）' }),
  FIELD('prefetchMinStartSeconds', 'number', { min: 1, max: 15, step: 1, default: 3, label: '预加载最早开始（秒）', advanced: true }),
  FIELD('maxPerHandle', 'number', { min: 1, max: 10, step: 1, default: 2, label: '同一作者最多条数', advanced: true }),
  FIELD('filterSensitive', 'boolean', { label: '过滤敏感内容' }),
  FIELD('includeGifs', 'boolean', { label: '包含 GIF' }),
  FIELD('minDurationSeconds', 'number', { min: 0, max: 600, step: 5, default: 0, label: '最短时长（秒，0 不限）', advanced: true }),
  FIELD('maxDurationSeconds', 'number', { min: 0, max: 7200, step: 60, default: 0, label: '最长时长（秒，0 不限）', advanced: true }),
  FIELD('exposureTtlMinutes', 'number', { min: 5, max: 240, step: 5, default: 15, label: '已推荐记忆（分钟）', advanced: true }),
  FIELD('rejectTtlMinutes', 'number', { min: 10, max: 1440, step: 10, default: 120, label: '「不感兴趣」记忆（分钟）', advanced: true }),
  FIELD('batchTtlMinutes', 'number', { min: 3, max: 60, step: 1, default: 10, label: '候选批次有效期（分钟）', advanced: true }),
  FIELD('roomHistoryLimit', 'number', { min: 300, max: 5000, step: 100, default: 1500, label: '房间去重历史条数', advanced: true }),
  FIELD('followsLimit', 'number', { min: 10, max: 200, step: 10, default: 50, label: '最多关注作者数', advanced: true }),
  FIELD('followPageSize', 'number', { min: 3, max: 25, step: 1, default: 10, label: '关注页每次条数', advanced: true }),
  FIELD('followMaxPages', 'number', { min: 1, max: 8, step: 1, default: 4, label: '关注页最多翻页', advanced: true }),
]);

const FIELD_BY_PATH = new Map(AGENT_SETTINGS_FIELDS.map(field => [field.path, field]));

// Fields that each video site can either inherit from the global defaults or
// override independently. Keeping this derived from AGENT_SETTINGS_FIELDS
// guarantees normalization, daemon UI and extension UI never drift.
export const SITE_OVERRIDABLE_PATHS = Object.freeze([
  'defaultRecommendMode',
  'relatedEnabled',
  'exploreEnabled',
  'manualLimit',
  'autoLimit',
  'exploreTopics',
  'maxPerHandle',
  'minDurationSeconds',
  'maxDurationSeconds',
  'filterSensitive',
  'includeGifs',
  'discoveryPageLimit',
  'discoveryMaxPages',
]);

export const SITE_OVERRIDABLE_FIELDS = Object.freeze(
  SITE_OVERRIDABLE_PATHS.map(path => FIELD_BY_PATH.get(path)).filter(Boolean),
);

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

function fieldDefault(field) {
  if (field.type === 'topics') return [];
  if (field.type === 'boolean') return field.path === 'filterSensitive' ? false : true;
  if (field.type === 'enum') return field.path === 'searchProduct' ? 'Top' : 'mixed';
  return Number(field.default) || 0;
}

function boundedNumber(value, field) {
  const fallback = fieldDefault(field);
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  const clamped = Math.min(field.max, Math.max(field.min, number));
  return field.int === false ? Math.round(clamped * 10) / 10 : Math.round(clamped);
}

// `autoRecommendDefault` and `autoOpenXTab` default to true; every other
// boolean is off unless explicitly enabled.
const TRUE_BY_DEFAULT = new Set(['relatedEnabled', 'exploreEnabled', 'autoOpenXTab', 'autoRecommendDefault', 'includeGifs']);

function normalizeField(field, raw) {
  switch (field.type) {
    case 'topics':
      return parseAgentTopics(raw);
    case 'boolean':
      return TRUE_BY_DEFAULT.has(field.path) ? raw !== false : raw === true;
    case 'enum':
      return field.options.includes(raw) ? raw : fieldDefault(field);
    default:
      return boundedNumber(raw, field);
  }
}

const DEFAULTS = normalizeAgentSettings({});
DEFAULTS.exploreTopics = Object.freeze(DEFAULTS.exploreTopics);
export const DEFAULT_AGENT_SETTINGS = Object.freeze(DEFAULTS);

export function normalizeAgentSettings(value) {
  const raw = value && typeof value === 'object' ? value : {};
  const next = {};
  for (const field of AGENT_SETTINGS_FIELDS) next[field.path] = normalizeField(field, raw[field.path]);
  // All-zero mixed weights would make the planner divide by zero; fall back to
  // the documented 40:30:30 split instead of silently dropping interest.
  if (!next.mixedInterestWeight && !next.mixedRelatedWeight && !next.mixedExploreWeight) {
    next.mixedInterestWeight = 40;
    next.mixedRelatedWeight = 30;
    next.mixedExploreWeight = 30;
  }
  next.sites = {};
  for (const site of Object.keys(SITE_NAMES)) {
    const input = raw.sites?.[site];
    if (!input || typeof input !== 'object') continue;
    const profile = {};
    if (input.enabled === false) profile.enabled = false;
    for (const field of SITE_OVERRIDABLE_FIELDS) {
      const value = input[field.path];
      if (value === undefined || value === null || value === '') continue;
      if (field.type === 'topics') {
        const topics = parseAgentTopics(value);
        if (topics.length) profile[field.path] = topics;
      } else if (field.type === 'boolean') {
        if (typeof value === 'boolean') profile[field.path] = value;
      } else if (field.type === 'enum') {
        if (field.options.includes(value)) profile[field.path] = value;
      } else {
        const num = Number(value);
        if (Number.isFinite(num)) profile[field.path] = normalizeField(field, num);
      }
    }
    if (site === 'peertube' && PEER_INSTANCES.includes(input.instance)) profile.instance = input.instance;
    if (Array.isArray(input.catalog)) {
      const seen = new Set();
      const catalog = [];
      for (const line of input.catalog) {
        const entry = String(line).trim().slice(0, 400);
        const target = parseSiteLink(entry.split(/\s+/)[0]);
        if (target?.platform !== site || seen.has(target.id)) continue;
        seen.add(target.id);
        catalog.push(entry);
        if (catalog.length >= 100) break;
      }
      if (catalog.length) profile.catalog = catalog;
    }
    if (Object.keys(profile).length) next.sites[site] = profile;
  }
  return next;
}

export function siteOverrideKeys(settings, site) {
  const profile = settings?.sites?.[site];
  if (!profile || typeof profile !== 'object') return [];
  return SITE_OVERRIDABLE_PATHS.filter((path) => {
    const value = profile[path];
    if (Array.isArray(value)) return value.length > 0;
    return value !== undefined;
  });
}

export function resetSiteOverrides(settings, site, { keepCatalog = true } = {}) {
  const next = normalizeAgentSettings(settings);
  const current = next.sites?.[site];
  if (!current) return next;
  const kept = {};
  if (current.enabled === false) kept.enabled = false;
  if (current.instance) kept.instance = current.instance;
  if (keepCatalog && current.catalog?.length) kept.catalog = [...current.catalog];
  if (Object.keys(kept).length) next.sites[site] = kept;
  else delete next.sites[site];
  return next;
}

export function validateSiteCatalogs(sites) {
  for (const [site, label] of Object.entries(SITE_NAMES)) {
    const catalog = sites?.[site]?.catalog;
    if (!Array.isArray(catalog)) continue;
    if (catalog.length > 100) throw new Error(label + '片单最多可保存 100 条视频');
    for (const [index, line] of catalog.entries()) {
      const value = String(line).trim();
      if (value.length > 400 || parseSiteLink(value.split(/\s+/)[0])?.platform !== site) {
        throw new Error(label + '片单第 ' + (index + 1) + ' 行需要本站完整视频链接，整行最多 400 字符');
      }
    }
  }
}

export function siteSettings(settings, platform) {
  return { ...settings, enabled: true, ...settings.sites?.[platform] };
}

// Everything in this shape is safe to broadcast to every room member: it holds
// no credentials, tokens, paths or account identifiers.
export function toClientAgentSettings(value) {
  const settings = normalizeAgentSettings(value);
  for (const profile of Object.values(settings.sites)) delete profile.catalog;
  return settings;
}

// Restore every tunable to its default. The user's explore topics survive
// unless `keepTopics` is explicitly false, because they are content, not a
// tuning knob.
export function resetAgentSettings(value, { keepTopics = true } = {}) {
  const raw = value && typeof value === 'object' ? value : {};
  const next = normalizeAgentSettings({});
  for (const [site, profile] of Object.entries(normalizeAgentSettings(raw).sites)) {
    const kept = {};
    if (profile.catalog) kept.catalog = profile.catalog;
    if (keepTopics && profile.exploreTopics) kept.exploreTopics = profile.exploreTopics;
    if (Object.keys(kept).length) next.sites[site] = kept;
  }
  if (keepTopics) next.exploreTopics = parseAgentTopics(raw.exploreTopics);
  return next;
}

export function agentSettingsField(path) {
  return FIELD_BY_PATH.get(path) || null;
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
