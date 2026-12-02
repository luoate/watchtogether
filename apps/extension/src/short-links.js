// Mobile share short links can't be parsed into a video id locally — they
// redirect through the site's own 302. We recognize the hosts here (shared, so
// the room page can warn early) and resolve them on the computer side, where a
// HEAD request with a crawler User-Agent gets the redirect Location without a
// JS challenge (yt-dlp TikTokVMIE: facebookexternalhit/1.1 → 301/302).

const SHORT_LINK_HOSTS = new Set([
  'v.douyin.com', 'b23.tv', 'vm.tiktok.com', 'vt.tiktok.com',
]);

export function shortLinkHost(host) {
  return SHORT_LINK_HOSTS.has(String(host || '').toLowerCase()) ? String(host).toLowerCase() : null;
}

// A pasted token that is a short link: returns the absolute URL, else null.
// Also accepts tiktok.com/t/<id> which lives on the main host.
export function parseShortLink(token) {
  const value = String(token ?? '').trim();
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) return null;
  const host = url.hostname.replace(/^www\./, '').toLowerCase();
  if (host === 'tiktok.com' && /^\/t\/[A-Za-z0-9_-]+$/.test(url.pathname)) return url.toString();
  return shortLinkHost(host) ? url.toString() : null;
}
