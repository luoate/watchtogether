import {
  DEFAULT_CONCURRENT_FRAGMENTS,
  DEFAULT_FRAGMENT_RETRIES,
  DEFAULT_FRAGMENT_RETRY_SLEEP,
  MAX_CAPTURED_PLAYLISTS,
  MAX_CAPTURED_PLAYLIST_BYTES,
  MAX_CAPTURED_PLAYLIST_TOTAL_BYTES,
  PLAYER_WAIT_TIMEOUT_MS,
  PLAYLIST_CAPTURE_TIMEOUT_MS,
} from "./constants.js";
import {
  configureStealthPage,
  getBrowserLaunchOptions,
  navigateAndClearChallenge,
} from "./browser.js";
import { PlaylistCaptureBudget } from "./captureBudget.js";
import { buildSafeNavigationTarget, isChallengeHtml } from "./navigation.js";
import {
  extractPackedPlaylistFromHtml,
  resolvePlaylistDurationSeconds,
  selectBestPlaylistUrl,
} from "./playlist.js";

function settleAllWithin(promises, timeoutMs) {
  if (!promises.length) return Promise.resolve();
  return Promise.race([
    Promise.allSettled(promises),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

function isPlaylistUrl(url) {
  return (
    typeof url === "string" &&
    url.includes(".m3u8") &&
    !url.includes("preview")
  );
}

function extractOpenGraphMetadata(html, targetUrl) {
  const titleMatch =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+property=["']og:title["']/i);
  const imageMatch =
    html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']*)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+property=["']og:image["']/i);

  let author = "";
  try {
    author = new URL(targetUrl).hostname.replace(/^www\./, "");
  } catch {
    // Keep empty author on invalid URL.
  }

  return {
    title: titleMatch?.[1]?.trim() || null,
    thumbnailUrl: imageMatch?.[1]?.trim() || null,
    author,
    date: new Date().toISOString().slice(0, 10).replace(/-/g, ""),
  };
}

/**
 * Extract HLS (.m3u8) stream URL and OpenGraph metadata from a protected video page.
 *
 * @param {string} rawUrl
 * @param {object} options
 * @param {Record<string, string>} options.allowedOrigins Map of allowed canonical host -> origin
 * @param {string[]} [options.preferredCdnHosts] CDN hosts prioritized during stream selection
 * @param {boolean} [options.hasFormatSort]
 * @param {string} [options.proxy] Set "" for direct connection (--no-proxy-server)
 * @param {boolean} [options.headless]
 * @param {string} [options.executablePath]
 * @param {number} [options.playerWaitTimeoutMs]
 */
export async function extractHlsStream(rawUrl, options = {}) {
  const safeTarget = buildSafeNavigationTarget(rawUrl, options);
  const puppeteerClient =
    options.puppeteer ?? (await import("puppeteer")).default;
  const browser = await puppeteerClient.launch(
    getBrowserLaunchOptions({
      proxy: options.proxy,
      headless: options.headless,
      executablePath: options.executablePath,
    }),
  );

  const candidates = [];
  const capturedPlaylists = new Map();
  const capturedFinalUrls = new Map();
  const pendingCaptures = [];
  const captureBudget = new PlaylistCaptureBudget(
    MAX_CAPTURED_PLAYLISTS,
    MAX_CAPTURED_PLAYLIST_BYTES,
    MAX_CAPTURED_PLAYLIST_TOTAL_BYTES,
  );

  let html = "";
  let navigation = { status: null, clearedChallenge: false };

  try {
    const page = await browser.newPage();
    await configureStealthPage(page);

    page.on("request", (request) => {
      const reqUrl = request.url();
      if (isPlaylistUrl(reqUrl) && !candidates.includes(reqUrl)) {
        candidates.push(reqUrl);
      }
    });

    page.on("response", (response) => {
      const resUrl = response.url();
      if (!isPlaylistUrl(resUrl)) return;
      if (response.status() !== 200 || capturedPlaylists.has(resUrl)) return;

      const headers = response.headers();
      const ticket = captureBudget.reserve(Number(headers["content-length"]));
      if (!ticket) return;

      pendingCaptures.push(
        response
          .text()
          .then((body) => {
            if (typeof body !== "string" || !ticket.settle(body.length)) {
              ticket.settle(null);
              return;
            }
            for (const hopUrl of [
              resUrl,
              ...response.request().redirectChain().map((hop) => hop.url()),
            ]) {
              capturedPlaylists.set(hopUrl, body);
              capturedFinalUrls.set(hopUrl, resUrl);
            }
          })
          .catch(() => ticket.settle(null)),
      );
    });

    try {
      navigation = await navigateAndClearChallenge(page, safeTarget.url, options);
    } catch (error) {
      if (error?.name === "TimeoutError" && candidates.length > 0) {
        // Proceed with already-captured stream candidates.
      } else {
        throw error;
      }
    }

    if (candidates.length === 0) {
      await page
        .waitForResponse((res) => isPlaylistUrl(res.url()), {
          timeout: options.playerWaitTimeoutMs ?? PLAYER_WAIT_TIMEOUT_MS,
        })
        .then((res) => {
          const u = res.url();
          if (!candidates.includes(u)) candidates.push(u);
        })
        .catch((err) => {
          if (err?.name === "TimeoutError") return;
          throw err;
        });
    }

    html = await page.content();
    await settleAllWithin(pendingCaptures, PLAYLIST_CAPTURE_TIMEOUT_MS);
  } finally {
    await browser.close().catch(() => {});
  }

  let streamUrl = selectBestPlaylistUrl(candidates, {
    hasFormatSort: Boolean(options.hasFormatSort),
    preferredCdnHosts: options.preferredCdnHosts,
  });

  if (!streamUrl) {
    if (isChallengeHtml(html)) {
      throw new Error(
        "Target page is blocked by anti-bot security verification.",
      );
    }
    const fallbackUrl = extractPackedPlaylistFromHtml(html);
    if (fallbackUrl) {
      if (!candidates.includes(fallbackUrl)) {
        candidates.push(fallbackUrl);
      }
      streamUrl = fallbackUrl;
    }
  }

  if (!streamUrl) {
    const statusHint = navigation.clearedChallenge
      ? " (after clearing challenge)"
      : navigation.status !== null
        ? ` (HTTP ${navigation.status})`
        : "";
    throw new Error(`No HLS stream URL found for page${statusHint}.`);
  }

  const metadata = extractOpenGraphMetadata(html, rawUrl);
  const durationSeconds = resolvePlaylistDurationSeconds(
    streamUrl,
    (target) => capturedPlaylists.get(target),
    (requested) => capturedFinalUrls.get(requested),
  );

  return {
    streamUrl,
    candidates,
    metadata,
    durationSeconds,
    navigation,
    referer: `${safeTarget.origin}/`,
  };
}

/**
 * Build yt-dlp CLI arguments for downloading the extracted HLS stream
 * with global browser TLS impersonation (requires curl_cffi).
 */
export function buildYtDlpArgs(streamUrl, options = {}) {
  const {
    referer,
    outputPath,
    format = "bestvideo*+bestaudio/best",
    mergeOutputFormat = "mp4",
    concurrentFragments = DEFAULT_CONCURRENT_FRAGMENTS,
    fragmentRetries = DEFAULT_FRAGMENT_RETRIES,
    retrySleep = DEFAULT_FRAGMENT_RETRY_SLEEP,
    impersonate = "chrome",
    proxy,
  } = options;

  const args = [];
  if (impersonate) {
    args.push("--impersonate", impersonate);
  }
  if (proxy === "") {
    args.push("--proxy", "");
  } else if (typeof proxy === "string" && proxy.trim()) {
    args.push("--proxy", proxy.trim());
  }
  if (referer) {
    args.push("--add-header", `Referer:${referer}`);
  }
  if (outputPath) {
    args.push("-o", outputPath);
  }
  args.push(
    "-f",
    format,
    "--merge-output-format",
    mergeOutputFormat,
    "-N",
    String(concurrentFragments),
    "--fragment-retries",
    String(fragmentRetries),
    "--retry-sleep",
    retrySleep,
    streamUrl,
  );

  return args;
}
