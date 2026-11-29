import {
  CLOUDFLARE_CHALLENGE_PATTERN,
  DEFAULT_MAX_PATH_PREFIX_SEGMENTS,
  DEFAULT_MEDIA_ID_PATTERN,
  DEFAULT_PATH_PREFIX_SEGMENT_PATTERN,
} from "./constants.js";

export function isChallengeHtml(html) {
  return typeof html === "string" && CLOUDFLARE_CHALLENGE_PATTERN.test(html);
}

/**
 * Resolve a hostname against a map of canonical host -> origin,
 * matching exact hostnames or subdomains (e.g. "www.example.com" -> "example.com").
 */
export function resolveCanonicalHost(hostname, allowedOrigins) {
  if (!allowedOrigins || typeof allowedOrigins !== "object") {
    return null;
  }

  const normalized = hostname.toLowerCase();
  for (const baseHost of Object.keys(allowedOrigins)) {
    const target = baseHost.toLowerCase();
    if (normalized === target || normalized.endsWith(`.${target}`)) {
      return baseHost;
    }
  }

  return null;
}

/**
 * Validate and rebuild a safe navigation URL to mitigate SSRF risks.
 *
 * @param {string} rawUrl
 * @param {object} [options]
 * @param {Record<string, string>} [options.allowedOrigins] Map of canonical hostname -> origin (e.g. { "example.com": "https://example.com" })
 * @param {number} [options.maxPrefixSegments]
 * @param {RegExp} [options.prefixSegmentPattern]
 * @param {RegExp} [options.mediaIdPattern]
 */
export function buildSafeNavigationTarget(rawUrl, options = {}) {
  const {
    allowedOrigins = {},
    maxPrefixSegments = DEFAULT_MAX_PATH_PREFIX_SEGMENTS,
    prefixSegmentPattern = DEFAULT_PATH_PREFIX_SEGMENT_PATTERN,
    mediaIdPattern = DEFAULT_MEDIA_ID_PATTERN,
  } = options;

  const parsedUrl = new URL(rawUrl);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`Unsupported protocol for URL: ${parsedUrl.protocol}`);
  }

  if (parsedUrl.username || parsedUrl.password || parsedUrl.port) {
    throw new Error(
      "SSRF protection: URLs with credentials or explicit ports are not allowed.",
    );
  }

  const canonicalHost = resolveCanonicalHost(parsedUrl.hostname, allowedOrigins);
  if (!canonicalHost) {
    throw new Error(
      `SSRF protection: Hostname ${parsedUrl.hostname} is not in allowedOrigins.`,
    );
  }

  const pathSegments = parsedUrl.pathname.split("/").filter(Boolean);
  if (pathSegments.some((segment) => segment === "..")) {
    throw new Error("SSRF protection: Path traversal is not allowed in URL path.");
  }

  const mediaId = pathSegments[pathSegments.length - 1];
  if (!mediaId || !mediaIdPattern.test(mediaId)) {
    throw new Error(
      `SSRF protection: Invalid media path in URL: ${parsedUrl.pathname}`,
    );
  }

  const prefixSegments = pathSegments.slice(0, -1);
  if (prefixSegments.length > maxPrefixSegments) {
    throw new Error(
      `SSRF protection: Too many path prefix segments in URL: ${parsedUrl.pathname}`,
    );
  }

  const normalizedPrefixSegments = prefixSegments.map((s) => s.toLowerCase());
  const invalidSegment = normalizedPrefixSegments.find(
    (s) => !prefixSegmentPattern.test(s),
  );
  if (invalidSegment !== undefined) {
    throw new Error(
      `SSRF protection: Invalid route segment "${invalidSegment}" in URL: ${parsedUrl.pathname}`,
    );
  }

  const safePath = `/${[...normalizedPrefixSegments, encodeURIComponent(mediaId)].join("/")}`;
  const safeOrigin = allowedOrigins[canonicalHost];
  if (!safeOrigin) {
    throw new Error(
      `SSRF protection: Hostname ${canonicalHost} has no allowed navigation origin.`,
    );
  }

  return {
    origin: safeOrigin,
    path: safePath,
    mediaId,
    url: `${safeOrigin}${safePath}`,
  };
}
