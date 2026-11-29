import assert from "node:assert/strict";
import test from "node:test";
import {
  PlaylistCaptureBudget,
  buildSafeNavigationTarget,
  buildYtDlpArgs,
  deriveNonHeadlessUserAgent,
  extractPackedPlaylistFromHtml,
  isChallengeHtml,
  resolvePlaylistDurationSeconds,
  selectBestPlaylistUrl,
} from "../src/index.js";

const TEST_ORIGINS = {
  "media.example.com": "https://media.example.com",
};

test("buildSafeNavigationTarget normalizes allowed hosts and rejects SSRF", () => {
  const safe = buildSafeNavigationTarget(
    "https://www.media.example.com/DM9/EN/video-123?ref=home",
    { allowedOrigins: TEST_ORIGINS },
  );
  assert.equal(safe.origin, "https://media.example.com");
  assert.equal(safe.path, "/dm9/en/video-123");
  assert.equal(safe.url, "https://media.example.com/dm9/en/video-123");

  assert.throws(
    () =>
      buildSafeNavigationTarget("https://evil.example.org/en/video-123", {
        allowedOrigins: TEST_ORIGINS,
      }),
    /SSRF protection/,
  );

  assert.throws(
    () =>
      buildSafeNavigationTarget("https://media.example.com:8443/en/video-123", {
        allowedOrigins: TEST_ORIGINS,
      }),
    /SSRF protection/,
  );
});

test("isChallengeHtml detects challenge interstitials without false positives", () => {
  assert.equal(isChallengeHtml("<title>Just a moment...</title>"), true);
  assert.equal(
    isChallengeHtml('<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>'),
    false,
  );
});

test("deriveNonHeadlessUserAgent strips HeadlessChrome token", () => {
  assert.equal(
    deriveNonHeadlessUserAgent("Mozilla/5.0 HeadlessChrome/130.0.0.0 Safari/537.36"),
    "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36",
  );
  assert.equal(deriveNonHeadlessUserAgent("Mozilla/5.0 Chrome/130.0.0.0"), null);
});

test("selectBestPlaylistUrl prefers configured CDN and master playlist", () => {
  const selected = selectBestPlaylistUrl(
    [
      "https://cdn-other.example.net/stream/240p/video.m3u8",
      "https://cdn-primary.example.com/uuid/playlist.m3u8",
      "https://cdn-primary.example.com/uuid/720p/video.m3u8",
    ],
    { preferredCdnHosts: ["cdn-primary.example.com"] },
  );
  assert.equal(selected, "https://cdn-primary.example.com/uuid/playlist.m3u8");
});

test("extractPackedPlaylistFromHtml reconstructs obfuscated playlist URL", () => {
  const html = `eval(function(){/* m3u8|dddd|cccc|bbbb|aaaa|1111|com|example|cdn|https|video|720p|playlist|source */})`;
  assert.equal(
    extractPackedPlaylistFromHtml(html),
    "https://cdn.example.com/1111-aaaa-bbbb-cccc-dddd/720p/video.m3u8",
  );
});

test("PlaylistCaptureBudget enforces per-body and total limits", () => {
  const budget = new PlaylistCaptureBudget(2, 100, 150);
  const t1 = budget.reserve(80);
  assert.ok(t1);
  assert.equal(t1.settle(80), true);
  assert.equal(budget.reserve(80), null);
  const t2 = budget.reserve(60);
  assert.ok(t2);
  assert.equal(t2.settle(60), true);
  assert.deepEqual(budget.usage, { count: 2, bytes: 140 });
});

test("resolvePlaylistDurationSeconds computes master duration from variants", () => {
  const playlists = new Map([
    [
      "https://cdn.example.com/id/playlist.m3u8",
      "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n720p/video.m3u8\n",
    ],
    [
      "https://cdn.example.com/id/720p/video.m3u8",
      "#EXTM3U\n#EXTINF:10.5,\nseg1.ts\n#EXTINF:9.5,\nseg2.ts\n#EXT-X-ENDLIST\n",
    ],
  ]);

  const duration = resolvePlaylistDurationSeconds(
    "https://cdn.example.com/id/playlist.m3u8",
    (u) => playlists.get(u),
  );
  assert.equal(duration, 20);
});

test("buildYtDlpArgs constructs global impersonate and referer flags", () => {
  const args = buildYtDlpArgs("https://cdn.example.com/id/playlist.m3u8", {
    referer: "https://media.example.com/",
    outputPath: "out.mp4",
  });
  assert.ok(args.includes("--impersonate"));
  assert.ok(args.includes("chrome"));
  assert.ok(args.includes("Referer:https://media.example.com/"));
});
