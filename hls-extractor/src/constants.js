export const PUPPETEER_MACOS_EXECUTABLE_PATHS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];

export const PUPPETEER_LINUX_EXECUTABLE_PATHS = [
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium-browser",
  "/usr/bin/chromium",
];

export const BROWSER_ACCEPT_LANGUAGE = "en-US,en;q=0.9";

export const DEFAULT_MAX_PATH_PREFIX_SEGMENTS = 2;
export const DEFAULT_PATH_PREFIX_SEGMENT_PATTERN = /^[a-z0-9_-]{1,20}$/;
export const DEFAULT_MEDIA_ID_PATTERN = /^[a-zA-Z0-9_-]{2,120}$/;

// Matches interstitial challenge markup rather than passive CDN beacon scripts.
export const CLOUDFLARE_CHALLENGE_PATTERN =
  /cf-turnstile|Just a moment|Performing security verification|_cf_chl_opt|challenge-platform\/h\/[a-z0-9]+\/orchestrate|challenge-(?:form|running|error-title)/i;

export const DEFAULT_CONCURRENT_FRAGMENTS = 4;
export const DEFAULT_FRAGMENT_RETRIES = 20;
export const DEFAULT_FRAGMENT_RETRY_SLEEP = "fragment:exp=1:20";

export const MAX_CAPTURED_PLAYLISTS = 32;
export const MAX_CAPTURED_PLAYLIST_BYTES = 4 * 1024 * 1024;
export const MAX_CAPTURED_PLAYLIST_TOTAL_BYTES = 16 * 1024 * 1024;
export const PLAYLIST_CAPTURE_TIMEOUT_MS = 5_000;
export const PLAYER_WAIT_TIMEOUT_MS = 20_000;
