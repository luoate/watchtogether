import { parseSiteId } from '@wt/shared';

function sourceKey(id) {
  const site = parseSiteId(id);
  return site?.platform === 'bilibili' ? site.id.replace(/~1$/, '') : '';
}

export function parseBilibiliMediaSources(raw) {
  const sources = new Map();
  if (!raw?.trim()) return sources;
  const entries = JSON.parse(raw);
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    throw new Error('Expected a map of Bilibili item IDs to media URLs');
  }
  for (const [id, value] of Object.entries(entries)) {
    const key = sourceKey(id);
    if (!key || sources.has(key)) throw new Error('Invalid or duplicate Bilibili item ID');
    let url;
    try {
      if (typeof value === 'string' && /^https:\/\//i.test(value)) url = new URL(value);
    } catch { /* Reject malformed URLs below. */ }
    if (!url || url.protocol !== 'https:' || url.username || url.password || value.includes('#')) {
      throw new Error('Expected an HTTPS media URL without credentials or fragment');
    }
    sources.set(key, { url: url.href, bitrate: 0, contentType: 'video/mp4' });
  }
  return sources;
}

function configuredSources() {
  try {
    return parseBilibiliMediaSources(import.meta.env?.VITE_BILIBILI_MEDIA_SOURCES);
  } catch {
    console.warn('Ignoring invalid VITE_BILIBILI_MEDIA_SOURCES configuration');
    return new Map();
  }
}

const sources = configuredSources();

export function hasBilibiliMedia(item, map = sources) {
  return map.has(sourceKey(item?.id));
}

export function playbackItem(item, map = sources) {
  const variant = map.get(sourceKey(item?.id));
  if (!variant) return item;
  // This copy belongs to the local player only. Keep the queue item untouched.
  return { ...item, playback: 'video', variants: [variant] };
}
