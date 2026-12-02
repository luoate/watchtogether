// X web-client signing, operation lookup and response parsing, without a DOM.
//
// Adapted from apps/daemon/content/xapi.js, which is vendored from
// https://github.com/THEYAKUZI/x-related-video-feed (MIT) and
// https://github.com/Lqm1/x-client-transaction-id (MIT). The only changes are
// that HTML is read with regular expressions instead of DOMParser and that
// network access is injected by the caller.

import { XError } from './x-errors.js';

export const BEARER = 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
export const CDN = 'https://abs.twimg.com/responsive-web/client-web/';

export const IMMERSIVE_FEATURES = [
  'rweb_video_screen_enabled', 'rweb_cashtags_enabled', 'profile_label_improvements_pcf_label_in_post_enabled',
  'responsive_web_profile_redirect_enabled', 'rweb_tipjar_consumption_enabled', 'verified_phone_label_enabled',
  'creator_subscriptions_tweet_preview_api_enabled', 'responsive_web_graphql_timeline_navigation_enabled',
  'premium_content_api_read_enabled', 'communities_web_enable_tweet_community_results_fetch',
  'c9s_tweet_anatomy_moderator_badge_enabled', 'responsive_web_grok_analyze_button_fetch_trends_enabled',
  'responsive_web_grok_analyze_post_followups_enabled', 'rweb_cashtags_composer_attachment_enabled',
  'responsive_web_jetfuel_frame', 'rweb_sports_post_context_enabled', 'x_elections_post_context_enabled',
  'responsive_web_grok_share_attachment_enabled', 'responsive_web_grok_annotations_enabled',
  'articles_preview_enabled', 'responsive_web_edit_tweet_api_enabled',
  'rweb_conversational_replies_downvote_enabled', 'graphql_is_translatable_rweb_tweet_is_translatable_enabled',
  'view_counts_everywhere_api_enabled', 'longform_notetweets_consumption_enabled',
  'responsive_web_twitter_article_tweet_consumption_enabled', 'content_disclosure_indicator_enabled',
  'content_disclosure_ai_generated_indicator_enabled', 'responsive_web_grok_show_grok_translated_post',
  'responsive_web_grok_analysis_button_from_backend', 'post_ctas_fetch_enabled',
  'freedom_of_speech_not_reach_fetch_enabled', 'standardized_nudges_misinfo',
  'tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled',
  'longform_notetweets_rich_text_read_enabled', 'longform_notetweets_inline_media_enabled',
  'responsive_web_nested_quote_preview_enabled', 'responsive_web_grok_image_annotation_enabled',
  'responsive_web_grok_imagine_annotation_enabled', 'responsive_web_made_on_x_label_enabled',
  'responsive_web_grok_community_note_auto_translation_is_enabled', 'responsive_web_enhance_cards_enabled',
];

export const TWEET_FEATURES = IMMERSIVE_FEATURES.filter(
  (feature) => feature !== 'rweb_video_screen_enabled' && feature !== 'responsive_web_enhance_cards_enabled',
);

// Fallback values, used only when the live x.com page doesn't tell us the current ones.
export const FEATURE_DEFAULTS = {
  articles_preview_enabled: true, c9s_tweet_anatomy_moderator_badge_enabled: true,
  communities_web_enable_tweet_community_results_fetch: true, content_disclosure_ai_generated_indicator_enabled: true,
  content_disclosure_indicator_enabled: true, creator_subscriptions_tweet_preview_api_enabled: true,
  freedom_of_speech_not_reach_fetch_enabled: true, graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
  longform_notetweets_consumption_enabled: true, longform_notetweets_inline_media_enabled: false,
  longform_notetweets_rich_text_read_enabled: true, post_ctas_fetch_enabled: false,
  premium_content_api_read_enabled: false, profile_label_improvements_pcf_label_in_post_enabled: true,
  responsive_web_edit_tweet_api_enabled: true, responsive_web_enhance_cards_enabled: false,
  responsive_web_graphql_timeline_navigation_enabled: true, responsive_web_grok_analysis_button_from_backend: true,
  responsive_web_grok_analyze_button_fetch_trends_enabled: false, responsive_web_grok_analyze_post_followups_enabled: false,
  responsive_web_grok_annotations_enabled: true, responsive_web_grok_community_note_auto_translation_is_enabled: true,
  responsive_web_grok_image_annotation_enabled: true, responsive_web_grok_imagine_annotation_enabled: true,
  responsive_web_grok_share_attachment_enabled: true, responsive_web_grok_show_grok_translated_post: true,
  responsive_web_jetfuel_frame: true, responsive_web_made_on_x_label_enabled: false,
  responsive_web_nested_quote_preview_enabled: true, responsive_web_profile_redirect_enabled: true,
  responsive_web_twitter_article_tweet_consumption_enabled: true, rweb_cashtags_composer_attachment_enabled: true,
  rweb_cashtags_enabled: true, rweb_conversational_replies_downvote_enabled: false,
  rweb_sports_post_context_enabled: true, rweb_tipjar_consumption_enabled: false, rweb_video_screen_enabled: false,
  standardized_nudges_misinfo: true, tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
  verified_phone_label_enabled: false, view_counts_everywhere_api_enabled: true, x_elections_post_context_enabled: true,
};

// Known-good operation IDs. Search and author timelines rotate often, so they
// have no fallback and must be looked up in X's own bundles at runtime.
export const OPS = {
  ImmersiveMedia: { id: 'knKMRvWHvFkNPnuaEfjEvw', method: 'GET', chunk: 'bundle.ImmersiveMediaViewer', features: IMMERSIVE_FEATURES },
  TweetResultByRestId: { id: 'U8lc5aomF5krJzZ9vJ9wxg', method: 'GET', chunk: 'main', features: TWEET_FEATURES },
  // X now wants a user id on UserMedia; the screen name is resolved through
  // UserByScreenName first. Both ids rotate, so they must be discovered live.
  UserByScreenName: { id: '', method: 'GET', chunk: 'main', features: IMMERSIVE_FEATURES },
  SearchTimeline: { id: '', method: 'GET', chunk: 'main', features: IMMERSIVE_FEATURES },
  UserMedia: { id: '', method: 'GET', chunk: 'main', features: IMMERSIVE_FEATURES },
  // The signed GraphQL viewer query is what still answers for a logged-in
  // session; the legacy account/settings.json endpoint no longer does.
  Viewer: { id: '', method: 'GET', chunk: 'main', features: IMMERSIVE_FEATURES },
  CreateBookmark: { id: 'aoDbu3RHznuiSkQ9aNM67Q', method: 'POST', chunk: 'main' },
  DeleteBookmark: { id: 'Wlmlj2-xzyS1GN3a6cj-mQ', method: 'POST', chunk: 'main' },
  FavoriteTweet: { id: 'lI07N6Otwv1PhnEgXILM7A', method: 'POST', chunk: 'main' },
  UnfavoriteTweet: { id: 'ZYKSe-w7KEslx3JhSIk5LA', method: 'POST', chunk: 'main' },
};

// ---------------------------------------------------------------------------
// App shell extraction (no DOMParser)
// ---------------------------------------------------------------------------

function readMeta(html, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`<meta[^>]*\\bname=["']${escaped}["'][^>]*\\bcontent=["']([^"']+)["']`, 'i'),
    new RegExp(`<meta[^>]*\\bcontent=["']([^"']+)["'][^>]*\\bname=["']${escaped}["']`, 'i'),
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match) return match[1];
  }
  return '';
}

function readAnimFrames(html) {
  const frames = [];
  const svgPattern = /<svg\b[^>]*\bid=["']loading-x-anim-(\d+)["'][^>]*>([\s\S]*?)<\/svg>/gi;
  for (const match of html.matchAll(svgPattern)) {
    const paths = [...match[2].matchAll(/<path\b[^>]*\bd=["']([^"']+)["']/gi)].map(item => item[1]);
    // The animation frame is the second path inside the frame's first group.
    if (paths[1]) frames.push(paths[1]);
  }
  return frames;
}

function pathRows(value) {
  return String(value || '')
    .substring(9)
    .split('C')
    .map((segment) => {
      const cleaned = segment.replace(/[^\d]+/g, ' ').trim();
      return cleaned ? cleaned.split(/\s+/).map((number) => parseInt(number, 10)) : [];
    });
}

function base64ToBytes(value) {
  return Array.from(atob(value), (character) => character.charCodeAt(0));
}

function bytesToBase64(bytes) {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
}

export function parseShellMaterial(html) {
  if (typeof html !== 'string' || !html) {
    throw new XError('shell_parse_failed', 'x.com 返回的页面为空');
  }
  const siteKey = readMeta(html, 'twitter-site-verification');
  if (!siteKey) {
    throw new XError('shell_parse_failed', 'x.com 页面缺少 twitter-site-verification');
  }
  let keyBytes;
  try {
    keyBytes = base64ToBytes(siteKey);
  } catch {
    throw new XError('shell_parse_failed', 'twitter-site-verification 不是有效的 base64');
  }
  if (keyBytes.length < 6) {
    throw new XError('shell_parse_failed', 'twitter-site-verification 长度不足');
  }
  const frames = readAnimFrames(html);
  if (!frames.length) {
    throw new XError('shell_parse_failed', 'x.com 页面缺少 loading-x-anim 数据');
  }
  return { html, siteKey, keyBytes, frames };
}

export function ondemandHash(html) {
  const modern = /(\d+):\s*["']ondemand\.s["'][\s\S]*?\}\)\[e\]\s*\|\|\s*e\)\s*\+\s*["']\.["']\s*\+\s*\(\{[\s\S]*?\b\1:\s*["']([a-zA-Z0-9_-]+)["']/;
  const legacy = /["']ondemand\.s["']\s*:\s*["']([a-zA-Z0-9_-]+)["']/;
  const modernMatch = html.match(modern);
  if (modernMatch) return modernMatch[2];
  const legacyMatch = html.match(legacy);
  return legacyMatch ? legacyMatch[1] : '';
}

export function signerIndices(source) {
  return [...String(source || '').matchAll(/\(\w\[(\d{1,2})\],\s*16\)/g)]
    .map(match => parseInt(match[1], 10));
}

// ---------------------------------------------------------------------------
// x-client-transaction-id
// ---------------------------------------------------------------------------

const TX_KEYWORD = 'obfiowerehiring';
const TX_EXTRA_BYTE = 3;

function cubicValue(curves, time) {
  const calc = (a, b, m) => 3 * a * (1 - m) * (1 - m) * m + 3 * b * (1 - m) * m * m + m * m * m;
  if (time <= 0) {
    let slope = 0;
    if (curves[0] > 0) slope = curves[1] / curves[0];
    else if (curves[1] === 0 && curves[2] > 0) slope = curves[3] / curves[2];
    return slope * time;
  }
  if (time >= 1) {
    let slope = 0;
    if (curves[2] < 1) slope = (curves[3] - 1) / (curves[2] - 1);
    else if (curves[2] === 1 && curves[0] < 1) slope = (curves[1] - 1) / (curves[0] - 1);
    return 1 + slope * (time - 1);
  }
  let start = 0;
  let end = 1;
  let middle = 0;
  while (start < end) {
    middle = (start + end) / 2;
    const estimate = calc(curves[0], curves[2], middle);
    if (Math.abs(time - estimate) < 0.00001) return calc(curves[1], curves[3], middle);
    if (estimate < time) start = middle;
    else end = middle;
  }
  return calc(curves[1], curves[3], middle);
}

function interpolate(from, to, fraction) {
  return from.map((value, index) => value * (1 - fraction) + to[index] * fraction);
}

function floatToHex(value) {
  const result = [];
  let quotient = Math.floor(value);
  let fraction = value - quotient;
  while (quotient > 0) {
    quotient = Math.floor(quotient / 16);
    const remainder = Math.floor(value - quotient * 16);
    result.unshift(remainder > 9 ? String.fromCharCode(remainder + 55) : String(remainder));
    value = quotient;
  }
  if (fraction === 0) return result.join('');
  result.push('.');
  while (fraction > 0) {
    fraction *= 16;
    const integer = Math.floor(fraction);
    fraction -= integer;
    result.push(integer > 9 ? String.fromCharCode(integer + 55) : String(integer));
  }
  return result.join('');
}

function solve(value, min, max, rounding) {
  const result = (value * (max - min)) / 255 + min;
  return rounding ? Math.floor(result) : Math.round(result * 100) / 100;
}

export function animate(frames, targetTime) {
  const fromColor = frames.slice(0, 3).concat(1).map(Number);
  const toColor = frames.slice(3, 6).concat(1).map(Number);
  const toRotation = [solve(frames[6], 60, 360, true)];
  const curves = frames.slice(7).map((item, index) => solve(item, index % 2 ? -1 : 0, 1, false));
  const value = cubicValue(curves, targetTime);
  const color = interpolate(fromColor, toColor, value).map((channel) => (channel > 0 ? channel : 0));
  const rotation = interpolate([0], toRotation, value);
  const radians = (rotation[0] * Math.PI) / 180;
  const matrix = [Math.cos(radians), -Math.sin(radians), Math.sin(radians), Math.cos(radians)];
  const parts = color.slice(0, -1).map((channel) => Math.round(channel).toString(16));
  for (const entry of matrix) {
    let rounded = Math.round(entry * 100) / 100;
    if (rounded < 0) rounded = -rounded;
    const hex = floatToHex(rounded);
    parts.push(hex.startsWith('.') ? `0${hex}`.toLowerCase() : hex || '0');
  }
  parts.push('0', '0');
  return parts.join('').replace(/[.-]/g, '');
}

// Builds the animation key from a shell plus X's ondemand script. Throws
// shell_parse_failed when X changes the page structure.
export function createSigner({ html, onDemandSource }) {
  const material = parseShellMaterial(html);
  const indices = signerIndices(onDemandSource);
  if (!indices.length) {
    throw new XError('shell_parse_failed', '无法从 X 的签名脚本读取索引');
  }
  const rowIndexKey = indices[0];
  const keyByteIndices = indices.slice(1);
  const frame = material.frames[material.keyBytes[5] % 4];
  if (!frame) {
    throw new XError('shell_parse_failed', '找不到对应的 loading-x-anim 帧');
  }
  const rows = pathRows(frame);
  const rowIndex = material.keyBytes[rowIndexKey] % 16;
  let frameTime = keyByteIndices.reduce((total, index) => total * (material.keyBytes[index] % 16), 1);
  frameTime = Math.round(frameTime / 10) * 10;
  if (!rows[rowIndex]) {
    throw new XError('shell_parse_failed', 'loading-x-anim 数据格式变化');
  }
  const animationKey = animate(rows[rowIndex], frameTime / 4096);

  async function sign(method, path, timeNow, randomNumber) {
    const time = timeNow ?? Math.floor((Date.now() - 1682924400 * 1000) / 1000);
    const timeBytes = [time & 0xff, (time >> 8) & 0xff, (time >> 16) & 0xff, (time >> 24) & 0xff];
    const data = `${method}!${path}!${time}${TX_KEYWORD}${animationKey}`;
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data)));
    const random = randomNumber ?? Math.floor(Math.random() * 256);
    const bytes = [...material.keyBytes, ...timeBytes, ...Array.from(hash.slice(0, 16)), TX_EXTRA_BYTE];
    return bytesToBase64([random, ...bytes.map((byte) => byte ^ random)]).replace(/=/g, '');
  }

  return { sign, animationKey, material };
}

// ---------------------------------------------------------------------------
// Operation lookup
// ---------------------------------------------------------------------------

export function chunkUrls(html) {
  const urls = {};
  const main = html.match(/https:\/\/abs\.twimg\.com\/responsive-web\/client-web\/main\.[0-9a-f]+\.js/);
  if (main) urls.main = main[0];
  const mapping = html.match(/\(\{([^}]*?ondemand\.s[^}]*?)\}\)\[e\]\|\|e\)\+"\."\+\(\{([^}]*)\}\)\[e\]\+"a\.js"/);
  if (mapping) {
    const names = {};
    for (const [, id, name] of mapping[1].matchAll(/(\d+):"([^"]+)"/g)) names[id] = name;
    for (const [, id, hash] of mapping[2].matchAll(/(\d+):"([^"]+)"/g)) {
      urls[names[id] || id] = `${CDN}${names[id] || id}.${hash}a.js`;
    }
  }
  return urls;
}

export function featureValueFromShell(html, name) {
  const pattern = new RegExp(`"${name}":\\{"value":(true|false)`, 'g');
  let value;
  for (const match of html.matchAll(pattern)) value = match[1] === 'true';
  return value;
}

function featureNames(source) {
  return [...source.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
}

export function findOpInSource(source, name) {
  const strict = new RegExp(
    `queryId:"([\\w-]+)",operationName:"${name}",operationType:"(\\w+)"(?:,metadata:\\{featureSwitches:\\[([^\\]]*)\\])?`,
  );
  const direct = String(source || '').match(strict);
  if (direct) {
    return {
      id: direct[1],
      method: direct[2] === 'mutation' ? 'POST' : 'GET',
      features: direct[3] !== undefined ? featureNames(direct[3]) : null,
    };
  }

  // X has also emitted operationName before queryId, or inserted fields
  // between them. Match the name anywhere, then take the nearest queryId in
  // a bounded window so a neighboring operation is not picked up.
  const token = `operationName:"${name}"`;
  const escaped = new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
  for (const hit of String(source || '').matchAll(escaped)) {
    const start = Math.max(0, hit.index - 400);
    const end = Math.min(source.length, hit.index + 600);
    const window = source.slice(start, end);
    const ids = [...window.matchAll(/queryId:"([\w-]+)"/g)];
    if (!ids.length) continue;
    let best = ids[0];
    let bestDistance = Infinity;
    for (const id of ids) {
      const distance = Math.abs(start + id.index - hit.index);
      if (distance < bestDistance) {
        best = id;
        bestDistance = distance;
      }
    }
    if (bestDistance > 500) continue;
    const type = window.match(/operationType:"(\w+)"/)?.[1] || 'query';
    const features = window.match(/featureSwitches:\[([^\]]*)\]/)?.[1];
    return {
      id: best[1],
      method: type === 'mutation' ? 'POST' : 'GET',
      features: features !== undefined ? featureNames(features) : null,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

function unwrapTweet(result) {
  if (!result) return null;
  if (result.__typename === 'TweetWithVisibilityResults') result = result.tweet;
  if (!result || !result.legacy) return null;
  return result;
}

function pickVideo(legacy) {
  const media = legacy?.extended_entities?.media || [];
  const item = media.find((entry) => entry.type === 'video' || entry.type === 'animated_gif');
  if (!item || !item.video_info) return null;
  const mp4s = (item.video_info.variants || [])
    .filter((variant) => variant.content_type === 'video/mp4' && variant.url)
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  if (!mp4s.length) return null;
  return {
    url: mp4s[0].url,
    urls: mp4s.map((variant) => variant.url),
    variants: mp4s.map((variant) => ({
      url: variant.url,
      bitrate: Number(variant.bitrate) || 0,
      contentType: 'video/mp4',
    })),
    poster: item.media_url_https || '',
    isGif: item.type === 'animated_gif',
    aspect: item.video_info.aspect_ratio || null,
    durationMs: item.video_info.duration_millis || 0,
    shortUrl: item.url || '',
  };
}

function decodeEntities(value) {
  return value.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

function userInfo(tweet) {
  const user = tweet?.core?.user_results?.result || {};
  return {
    screenName: user.core?.screen_name || user.legacy?.screen_name || '',
    name: user.core?.name || user.legacy?.name || '',
    avatar: user.avatar?.image_url || user.legacy?.profile_image_url_https || '',
  };
}

export function toItem(raw, { strict = false } = {}) {
  const node = raw?.__typename === 'TweetWithVisibilityResults' ? raw.tweet : raw;
  // Tombstones: X answers unavailable posts with reason codes instead of data.
  // Surfacing them distinctly keeps "no playable video" from masking cases a
  // re-login (or a different account) would fix.
  if (node?.__typename === 'TweetUnavailable' || node?.__typename === 'TweetTombstone' || node?.tombstone) {
    if (!strict) return null;
    const reason = String(node.reason || node.tombstone?.reason || '');
    if (reason === 'NsfwLoggedOut' || reason === 'NsfwViewerHasNoStatedAge') {
      throw Object.assign(new Error('这条推文包含敏感内容，需要登录后才能查看'), { code: 'auth_required' });
    }
    if (reason === 'Protected') {
      throw Object.assign(new Error('这条推文来自受保护账号，当前会话无权查看'), { code: 'auth_required' });
    }
    throw Object.assign(new Error(reason || '推文不可用'), { code: 'no_video' });
  }
  const outer = unwrapTweet(node);
  if (!outer) return null;
  const candidates = [
    outer,
    unwrapTweet(outer.legacy.retweeted_status_result?.result),
    unwrapTweet(outer.quoted_status_result?.result),
  ].filter(Boolean);
  for (const tweet of candidates) {
    const video = pickVideo(tweet.legacy);
    if (!video) continue;
    const user = userInfo(tweet);
    let text = tweet.note_tweet?.note_tweet_results?.result?.text || tweet.legacy.full_text || '';
    if (video.shortUrl) text = text.split(video.shortUrl).join('');
    text = decodeEntities(text).replace(/\s*https:\/\/t\.co\/\w+\s*$/, '').trim();
    return {
      id: tweet.rest_id || tweet.legacy.id_str,
      ...user,
      text,
      video,
      sensitive: Boolean(tweet.legacy.possibly_sensitive),
      favorited: Boolean(tweet.legacy.favorited),
      bookmarked: Boolean(tweet.legacy.bookmarked),
      likes: tweet.legacy.favorite_count || 0,
      views: tweet.views?.count ? Number(tweet.views.count) : null,
      createdAt: tweet.legacy.created_at || '',
    };
  }
  return null;
}

function findInstructions(object, depth = 0) {
  if (!object || typeof object !== 'object' || depth > 8) return null;
  if (Array.isArray(object.instructions)) return object.instructions;
  for (const value of Object.values(object)) {
    const found = findInstructions(value, depth + 1);
    if (found) return found;
  }
  return null;
}

export function parseTimeline(json) {
  const items = [];
  let cursor = null;
  const instructions = findInstructions(json?.data) || [];

  const handleContent = (content, entryId) => {
    if (!content) return;
    if (content.cursorType || content.entryType === 'TimelineTimelineCursor' || content.itemType === 'TimelineTimelineCursor') {
      const value = content.value || content.itemContent?.value;
      if (content.cursorType === 'Bottom' || /cursor-bottom/.test(entryId || '')) cursor = value || cursor;
      return;
    }
    const itemContent = content.itemContent || content.item?.itemContent;
    if (itemContent?.tweet_results?.result) {
      if (itemContent.promotedMetadata || /^promoted/.test(entryId || '')) return;
      const item = toItem(itemContent.tweet_results.result);
      if (item) items.push(item);
      return;
    }
    if (itemContent && (itemContent.cursorType || itemContent.itemType === 'TimelineTimelineCursor')) {
      handleContent(itemContent, entryId);
      return;
    }
    for (const sub of content.items || []) handleContent(sub.item || sub, sub.entryId);
  };

  for (const instruction of instructions) {
    const entries = instruction.entries || (instruction.entry ? [instruction.entry] : []);
    for (const entry of entries) handleContent(entry.content, entry.entryId);
    for (const sub of instruction.moduleItems || []) handleContent(sub.item, sub.entryId);
  }

  if (!items.length && json?.data) {
    const seen = new Set();
    const walk = (object, depth) => {
      if (!object || typeof object !== 'object' || depth > 30) return;
      if (object.tweet_results?.result) {
        const item = toItem(object.tweet_results.result);
        if (item && !seen.has(item.id)) {
          seen.add(item.id);
          items.push(item);
        }
        return;
      }
      if (object.cursorType === 'Bottom' && object.value) cursor = object.value;
      for (const value of Object.values(object)) walk(value, depth + 1);
    };
    walk(json.data, 0);
  }
  return { items, cursor };
}
