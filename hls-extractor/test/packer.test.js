import assert from "node:assert/strict";
import test from "node:test";
import {
  encodePackerIndex,
  extractPlaylistUrls,
  extractPlaylistUrlsFromHtml,
  extractPlaylistUrlsFromText,
  findPackerBlocks,
  unpackPacker,
} from "../src/packer.js";

// A synthetic page in the same shape as the real ones, with example.com
// stand-ins so no site or CDN name leaks into the test data.
const DICTIONARY = [
  "m3u8", "111111111111", "2222", "3333", "4444", "55555555", "com", "example",
  "https", "video", "1080p", "source1280", "", "720p", "source842", "playlist", "source",
].join("|");

const PAYLOAD =
  "g=\\'8://c.7.6/5-4-3-2-1/f.0\\';"
  + "e=\\'8://c.7.6/5-4-3-2-1/d/9.0\\';"
  + "b=\\'8://c.7.6/5-4-3-2-1/a/9.0\\';";

function packedPage(payload = PAYLOAD, dictionary = DICTIONARY) {
  return `<html><script>
    eval(function(p,a,c,k,e,d){return p}('${payload}',17,17,'${dictionary}'.split('|'),0,{}))
  </script></html>`;
}

test("unpackPacker rebuilds the URLs and keeps empty-entry tokens literal", () => {
  const blocks = findPackerBlocks(packedPage());
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].base, 17);
  assert.equal(blocks[0].count, 17);

  const urls = extractPlaylistUrlsFromText(blocks[0].unpacked);
  assert.deepEqual(urls.sort(), [
    "https://c.example.com/55555555-4444-3333-2222-111111111111/1080p/video.m3u8",
    "https://c.example.com/55555555-4444-3333-2222-111111111111/720p/video.m3u8",
    "https://c.example.com/55555555-4444-3333-2222-111111111111/playlist.m3u8",
  ]);
});

test("extractPlaylistUrls collects packed and direct URLs without duplicates", () => {
  const direct = "https://media.example.com/v/master/playlist.m3u8";
  const html = `${packedPage()}<a href="${direct}">x</a><video src="${direct}"></video>`;
  const urls = extractPlaylistUrls(html);
  assert.equal(new Set(urls).size, urls.length);
  assert.equal(urls.filter((url) => url === direct).length, 1);
  assert.equal(urls.length, 4);
});

test("extractPlaylistUrlsFromHtml reports decoded blocks", () => {
  const report = extractPlaylistUrlsFromHtml(packedPage());
  assert.equal(report.blocks.length, 1);
  assert.equal(report.blocks[0].depth, 0);
  assert.ok(report.blocks[0].unpackedLength > 0);
  assert.equal(report.urls.length, 3);
});

test("unpackPacker honours a custom radix", () => {
  // Indexes written in base 36: 8 -> 'https', 10 -> 'example', 16 -> 'com'.
  const words = { 0: "m3u8", 8: "https", 10: "example", 15: "playlist", 16: "com" };
  const dictionary = Array.from({ length: 36 }, (_, index) => words[index] ?? "");
  const unpacked = unpackPacker("u='8://a.g/f.0';", { base: 36, dictionary });
  assert.equal(unpacked, "u='https://example.com/playlist.m3u8';");
});

test("encodePackerIndex switches to uppercase above 35", () => {
  assert.equal(encodePackerIndex(0, 62), "0");
  assert.equal(encodePackerIndex(35, 62), "z");
  assert.equal(encodePackerIndex(36, 62), "A");
  assert.equal(encodePackerIndex(61, 62), "Z");
  assert.equal(encodePackerIndex(62, 62), "10");
});

test("extractPlaylistUrlsFromText decodes entities and ignores non-playlists", () => {
  const text = '<video src="https://cdn.example.com/a/playlist.m3u8?token=1&amp;x=2"></video>'
    + '<img src="https://cdn.example.com/cover.jpg">';
  assert.deepEqual(extractPlaylistUrlsFromText(text), [
    "https://cdn.example.com/a/playlist.m3u8?token=1&x=2",
  ]);
});

test("handles empty and malformed input", () => {
  assert.deepEqual(extractPlaylistUrls(null), []);
  assert.deepEqual(extractPlaylistUrls(""), []);
  assert.deepEqual(extractPlaylistUrls("<html>no streams here</html>"), []);
  assert.deepEqual(unpackPacker("", { base: 17, dictionary: ["x"] }), "");
  assert.deepEqual(findPackerBlocks("eval(function(p,a,c,k,e,d){"), []);
});
