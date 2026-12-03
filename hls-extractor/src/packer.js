// Dean Edwards "Packer" decoder plus playlist URL harvesting.
//
// Front ends for some HLS sites protect the real stream address by keeping the
// page HTML free of any `http...m3u8` literal. The address is assembled at run
// time by a packed script:
//
//   eval(function(p,a,c,k,e,d){...}('g=\'8://...\'',17,17,'m3u8|...'.split('|'),0,{}))
//
// where `a` is the radix used to encode dictionary indexes and the leading
// string is the packed payload. This module reproduces the substitution without
// ever calling eval(), so it is safe to run on untrusted HTML, and it walks the
// result for `.m3u8` URLs.

const DICTIONARY_DIGITS = "0123456789abcdefghijklmnopqrstuvwxyz";

export const MAX_UNPACK_DEPTH = 3;
export const MAX_PACKER_BLOCKS = 32;
export const MAX_PACKED_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_DICTIONARY_WORDS = 2_048;
const MAX_DECODE_WORK = 24 * 1024 * 1024;

// `function(p,a,c,k,e,d){ ... }('payload',A,C,'dict'.split('|'),0,{})`
// The two trailing variants (`r` instead of `d`) exist in the wild.
const PACKER_CALL_PATTERN =
  /function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,\s*[a-z]\s*\)\s*\{[\s\S]*?\}\s*\(\s*'((?:[^'\\]|\\.)*)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'((?:[^'\\]|\\.)*)'\s*\.split\s*\(\s*'\|'\s*\)\s*,\s*0\s*,\s*\{\}\s*\)/g;

// URLs never contain unescaped quotes, whitespace or backslashes. Trailing
// punctuation is stripped later because packed code often ends with `';`.
const URL_PATTERN = /https?:\/\/[^\s"'<>\\]+/g;

const HTML_ENTITIES = Object.freeze({
  "&amp;": "&",
  "&quot;": "\"",
  "&#39;": "'",
  "&#x27;": "'",
  "&lt;": "<",
  "&gt;": ">",
});

function decodeHtmlEntities(value) {
  return value.replace(/&(?:amp|quot|#39|#x27|lt|gt);/g, (entity) => HTML_ENTITIES[entity] || entity);
}

function unescapeJsString(value) {
  return value
    .replace(/\\u0026/gi, "&")
    .replace(/\\u002F/gi, "/")
    .replace(/\\\//g, "/")
    .replace(/\\'/g, "'")
    .replace(/\\"/g, "\"")
    .replace(/\\\\/g, "\\");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Packer emits indexes in base `base`, using 0-9a-z and then A-Z (index + 29).
function digitCharacter(index) {
  if (index < 0) return "";
  if (index < DICTIONARY_DIGITS.length) return DICTIONARY_DIGITS[index];
  return String.fromCharCode(index + 29);
}

export function encodePackerIndex(value, base) {
  if (!Number.isInteger(value) || value < 0) return "";
  if (!Number.isInteger(base) || base < 2) return String(value);
  if (value < base) return digitCharacter(value);
  return encodePackerIndex(Math.floor(value / base), base) + digitCharacter(value % base);
}

/**
 * Apply the packer substitution to a payload.
 *
 * Mirrors the original loop: walk the dictionary from the end, and replace each
 * non-empty entry's encoded index when it appears as a whole word. Empty entries
 * are skipped, which is exactly why a token such as `c` can remain in the
 * output as a literal subdomain label.
 *
 * @param {string} payload
 * @param {{ base?: number, dictionary?: string[] }} options
 * @returns {string}
 */
export function unpackPacker(payload, { base = 36, dictionary = [] } = {}) {
  if (typeof payload !== "string" || !payload) return "";
  if (!Array.isArray(dictionary) || dictionary.length === 0) return payload;
  if (dictionary.length > MAX_DICTIONARY_WORDS || payload.length > MAX_PACKED_PAYLOAD_BYTES) return "";

  let text = payload;
  let work = 0;
  for (let index = dictionary.length - 1; index >= 0; index -= 1) {
    const word = dictionary[index];
    if (!word) continue;
    work += text.length;
    if (work > MAX_DECODE_WORK) return "";
    const token = encodePackerIndex(index, base);
    if (!token) continue;
    const pattern = new RegExp(`\\b${escapeRegExp(token)}\\b`, "g");
    // Function replacement keeps `$&`, `$1` and friends in the word literal.
    let length = text.length;
    try {
      text = text.replace(pattern, () => {
        length += word.length - token.length;
        if (length > MAX_PACKED_PAYLOAD_BYTES) throw new RangeError("Packed output exceeds limit.");
        return word;
      });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return "";
    }
  }
  return text;
}

/**
 * Find every packer call in a chunk of text. Does not execute anything.
 *
 * @param {string} source
 * @returns {Array<{ payload: string, base: number, count: number, dictionary: string[], unpacked: string }>}
 */
export function findPackerBlocks(source) {
  if (typeof source !== "string" || !source) return [];
  const blocks = [];
  PACKER_CALL_PATTERN.lastIndex = 0;
  let match;
  while ((match = PACKER_CALL_PATTERN.exec(source)) !== null) {
    if (blocks.length >= MAX_PACKER_BLOCKS) break;
    const [, rawPayload, rawBase, rawCount, rawDictionary] = match;
    if (rawPayload.length > MAX_PACKED_PAYLOAD_BYTES) continue;

    const payload = unescapeJsString(rawPayload);
    const base = Number(rawBase);
    const count = Number(rawCount);
    const dictionary = rawDictionary.split("|").map(unescapeJsString);

    let unpacked = unpackPacker(payload, { base, dictionary });
    // A handful of packer builds encode indexes with toString(36) no matter
    // what `a` says. When the first attempt yields no URL, try that variant.
    if (!containsPlaylistUrl(unpacked) && base !== 36) {
      const fallback = unpackPacker(payload, { base: 36, dictionary });
      if (containsPlaylistUrl(fallback)) unpacked = fallback;
    }

    blocks.push({ payload, base, count, dictionary, unpacked });
  }
  return blocks;
}

/**
 * Pull `.m3u8` URLs out of a piece of text (HTML or unpacked JavaScript).
 *
 * @param {string} text
 * @returns {string[]}
 */
export function extractPlaylistUrlsFromText(text) {
  if (typeof text !== "string" || !text) return [];
  const found = new Set();
  const normalized = decodeHtmlEntities(text);
  for (const raw of normalized.match(URL_PATTERN) || []) {
    const url = raw.replace(/[),.;'"]+$/, "");
    if (!/\.m3u8(?:[?#].*)?$/i.test(url)) continue;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      found.add(parsed.toString());
    } catch {
      // Not a URL after cleanup; keep scanning.
    }
  }
  return [...found];
}

function containsPlaylistUrl(text) {
  return extractPlaylistUrlsFromText(text).length > 0;
}

/**
 * Recurse through nested packer calls (some pages pack the packer itself) and
 * collect every playlist URL they produce.
 *
 * @param {string} text
 * @param {number} depth
 * @param {Set<string>} found
 * @param {Array<object>} blocks
 */
function collectFromText(text, depth, found, blocks) {
  if (typeof text !== "string" || !text || depth > MAX_UNPACK_DEPTH) return;
  for (const url of extractPlaylistUrlsFromText(text)) found.add(url);
  if (blocks.length >= MAX_PACKER_BLOCKS) return;

  for (const block of findPackerBlocks(text)) {
    blocks.push({ depth, base: block.base, count: block.count, unpackedLength: block.unpacked.length });
    collectFromText(block.unpacked, depth + 1, found, blocks);
    if (blocks.length >= MAX_PACKER_BLOCKS) return;
  }
}

/**
 * Harvest playlist URLs from a page: direct literals first, then everything the
 * packed scripts assemble.
 *
 * @param {string} html
 * @param {{ includeDirectUrls?: boolean }} options
 * @returns {{ urls: string[], blocks: Array<object> }}
 */
export function extractPlaylistUrlsFromHtml(html, { includeDirectUrls = true } = {}) {
  const found = new Set();
  const blocks = [];
  if (typeof html !== "string" || !html) return { urls: [], blocks };

  if (includeDirectUrls) {
    for (const url of extractPlaylistUrlsFromText(html)) found.add(url);
  }

  for (const block of findPackerBlocks(html)) {
    blocks.push({ depth: 0, base: block.base, count: block.count, unpackedLength: block.unpacked.length });
    for (const url of extractPlaylistUrlsFromText(block.unpacked)) found.add(url);
    collectFromText(block.unpacked, 1, found, blocks);
  }

  return { urls: [...found], blocks };
}

/**
 * Convenience wrapper returning just the URLs.
 *
 * @param {string} html
 * @returns {string[]}
 */
export function extractPlaylistUrls(html) {
  return extractPlaylistUrlsFromHtml(html).urls;
}
