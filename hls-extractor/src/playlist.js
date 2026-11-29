const MAX_COMPARED_VARIANTS = 2;

function getUrlParts(input) {
  try {
    const parsedUrl = new URL(input);
    return {
      hostname: parsedUrl.hostname.toLowerCase(),
      pathname: parsedUrl.pathname,
    };
  } catch {
    return { hostname: "", pathname: "" };
  }
}

function matchesAnyHost(hostname, preferredHosts) {
  if (!hostname || !Array.isArray(preferredHosts) || preferredHosts.length === 0) {
    return false;
  }
  return preferredHosts.some((host) => {
    const normalized = host.toLowerCase();
    return hostname === normalized || hostname.endsWith(`.${normalized}`);
  });
}

/**
 * Select the best .m3u8 URL from captured candidates.
 * Priority:
 * 1. Preferred CDN hostnames (if configured)
 * 2. Master playlists (/playlist.m3u8 or /master/)
 * 3. Highest explicit resolution token (\d+p), while preferring master over <480p
 */
export function selectBestPlaylistUrl(urls, options = {}) {
  if (!Array.isArray(urls) || urls.length === 0) {
    return null;
  }

  const { hasFormatSort = false, preferredCdnHosts = [] } = options;

  const sorted = [...urls].sort((a, b) => {
    const aParts = getUrlParts(a);
    const bParts = getUrlParts(b);

    const aIsPreferredCdn = matchesAnyHost(aParts.hostname, preferredCdnHosts);
    const bIsPreferredCdn = matchesAnyHost(bParts.hostname, preferredCdnHosts);
    if (aIsPreferredCdn && !bIsPreferredCdn) return -1;
    if (!aIsPreferredCdn && bIsPreferredCdn) return 1;

    const aIsMaster =
      aParts.pathname.endsWith("/playlist.m3u8") ||
      aParts.pathname.includes("/master/");
    const bIsMaster =
      bParts.pathname.endsWith("/playlist.m3u8") ||
      bParts.pathname.includes("/master/");

    if (aIsPreferredCdn && bIsPreferredCdn) {
      const aHasPlaylist = aParts.pathname.includes("playlist.m3u8");
      const bHasPlaylist = bParts.pathname.includes("playlist.m3u8");
      if (aHasPlaylist && !bHasPlaylist) return -1;
      if (!aHasPlaylist && bHasPlaylist) return 1;
    }

    if (hasFormatSort) {
      if (aIsMaster && !bIsMaster) return -1;
      if (!aIsMaster && bIsMaster) return 1;
    }

    const aQualityNum = parseInt(a.match(/(\d+p)/)?.[1] || "0", 10) || 0;
    const bQualityNum = parseInt(b.match(/(\d+p)/)?.[1] || "0", 10) || 0;

    if (aQualityNum > 0 && bQualityNum > 0) {
      return bQualityNum - aQualityNum;
    }

    if (aIsMaster && bQualityNum > 0 && bQualityNum < 480) return -1;
    if (bIsMaster && aQualityNum > 0 && aQualityNum < 480) return 1;

    if (aQualityNum !== bQualityNum) {
      return bQualityNum - aQualityNum;
    }

    if (aIsMaster && !bIsMaster) return -1;
    if (!aIsMaster && bIsMaster) return 1;

    return 0;
  });

  return sorted[0];
}

/**
 * Fallback extractor for Packer-obfuscated inline playlist tokens:
 * `m3u8|<uuid-parts-reversed>|<host-parts-reversed>|<protocol>|video|<quality>|playlist|source`
 */
export function extractPackedPlaylistFromHtml(html) {
  if (typeof html !== "string" || !html) {
    return null;
  }

  const match = html.match(/m3u8\|[^"]+\|playlist\|source/);
  if (!match) {
    return null;
  }

  const cleanString = match[0]
    .replace("m3u8|", "")
    .replace("|playlist|source", "");
  const words = cleanString.split("|");
  const videoIndex = words.indexOf("video");
  if (videoIndex < 6 || videoIndex + 1 >= words.length) {
    return null;
  }

  const protocol = words[videoIndex - 1];
  const quality = words[videoIndex + 1];
  const uuidPath = words.slice(0, 5).reverse().join("-");
  const baseHost = words.slice(5, videoIndex - 1).reverse().join(".");

  if (!protocol || !quality || !uuidPath || !baseHost) {
    return null;
  }

  return `${protocol}://${baseHost}/${uuidPath}/${quality}/${words[videoIndex]}.m3u8`;
}

function allowedDurationDrift(durationSeconds) {
  return Math.max(10, durationSeconds * 0.05);
}

function comparableVariantUris(masterPlaylist) {
  const lines = masterPlaylist.split(/\r?\n/).map((line) => line.trim());

  if (
    lines.some(
      (line) => line.startsWith("#EXT-X-MEDIA:") && /\bURI=/.test(line),
    )
  ) {
    return null;
  }

  const uris = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF:")) continue;
    for (let j = i + 1; j < lines.length; j += 1) {
      const candidate = lines[j];
      if (!candidate) continue;
      if (candidate.startsWith("#")) break;
      uris.push(candidate);
      break;
    }
  }

  return uris.length > 0 ? uris : null;
}

function sumMediaPlaylistDuration(playlist) {
  if (typeof playlist !== "string") return null;
  const lines = playlist
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim());

  if (
    lines[0] !== "#EXTM3U" ||
    !lines.includes("#EXT-X-ENDLIST") ||
    lines.some((line) => line.startsWith("#EXT-X-STREAM-INF:"))
  ) {
    return null;
  }

  let total = 0;
  let segments = 0;
  for (const line of lines) {
    if (!line.startsWith("#EXTINF:")) continue;
    const duration = line.slice("#EXTINF:".length).split(",")[0];
    if (!/^\d+(?:\.\d+)?$/.test(duration)) return null;
    const value = Number(duration);
    if (!Number.isFinite(value) || value < 0) return null;
    total += value;
    segments += 1;
  }

  if (segments === 0 || total <= 0 || !Number.isFinite(total)) return null;
  return total;
}

/**
 * Compute total VOD duration in seconds from already-captured playlist bodies.
 */
export function resolvePlaylistDurationSeconds(
  playlistUrl,
  getCapturedPlaylist,
  getFinalUrl,
) {
  const playlist = getCapturedPlaylist(playlistUrl);
  if (
    playlist === undefined ||
    playlist.trim().split(/\r?\n/)[0] !== "#EXTM3U"
  ) {
    return null;
  }

  if (playlist.includes("#EXT-X-STREAM-INF")) {
    const baseUrl = getFinalUrl?.(playlistUrl) ?? playlistUrl;
    const uris = comparableVariantUris(playlist);
    if (!uris) return null;

    const durations = [];
    for (const uri of uris) {
      if (durations.length >= MAX_COMPARED_VARIANTS) break;
      let variantUrl;
      try {
        variantUrl = new URL(uri, baseUrl).toString();
      } catch {
        continue;
      }
      const body = getCapturedPlaylist(variantUrl);
      if (body === undefined) continue;
      const duration = sumMediaPlaylistDuration(body);
      if (duration != null) durations.push(duration);
    }

    if (durations.length === 0) return null;
    if (durations.length === 1) return durations[0];

    const [first, second] = durations;
    if (
      Math.abs(first - second) > allowedDurationDrift(Math.max(first, second))
    ) {
      return null;
    }
    return Math.min(first, second);
  }

  return sumMediaPlaylistDuration(playlist);
}
