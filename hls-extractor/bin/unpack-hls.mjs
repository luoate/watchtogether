#!/usr/bin/env node
// Callable front end for the Packer decoder.
//
//   node bin/unpack-hls.mjs page.html
//   node bin/unpack-hls.mjs https://example.com/watch/123 --referer https://example.com/
//   curl -s ... | node bin/unpack-hls.mjs -
//
// Exit codes: 0 = at least one playlist found, 2 = none, 1 = error.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { extractPlaylistUrlsFromHtml } from "../src/packer.js";
import { isChallengeHtml } from "../src/navigation.js";

const HELP = `Usage: unpack-hls <page.html | https://... | -> [options]

Reads a saved page, a URL, or stdin, decodes any Packer-obfuscated blocks and
prints the .m3u8 URLs hidden in them. Nothing is executed.

Options:
  --referer <url>       Referer header for --fetch
  --user-agent <ua>     User-Agent header for --fetch
  --json                Print a JSON report instead of one URL per line
  --blocks              Also print a short summary of decoded blocks
  --pick                Print only the first playlist URL
  -h, --help            Show this help

Cloudflare-protected pages need a browser-like TLS stack. Fetch the HTML with a
tool that clears the challenge and pipe it in with '-'.`;

function parseArgs(argv) {
  const options = {
    input: "",
    referer: "",
    userAgent: "",
    json: false,
    blocks: false,
    pick: false,
    help: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--blocks") {
      options.blocks = true;
    } else if (arg === "--pick") {
      options.pick = true;
    } else if (arg === "--referer") {
      options.referer = argv[++i] || "";
    } else if (arg === "--user-agent") {
      options.userAgent = argv[++i] || "";
    } else if (arg.startsWith("--")) {
      throw new Error(`未知参数: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  options.input = positional[0] || "";
  if (positional.length > 1) throw new Error("一次只能处理一个输入");
  return options;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function isUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

async function loadInput(options) {
  const { input, referer, userAgent } = options;
  if (!input) throw new Error("缺少输入：文件名、URL 或 -");
  if (input === "-") return { html: await readStdin(), source: "stdin", status: null };

  if (isUrl(input)) {
    const headers = {};
    if (referer) headers.Referer = referer;
    if (userAgent) headers["User-Agent"] = userAgent;
    const response = await fetch(input, { headers, redirect: "follow" });
    const html = await response.text();
    return { html, source: input, status: response.status };
  }

  const filePath = path.resolve(input);
  return { html: fs.readFileSync(filePath, "utf8"), source: filePath, status: null };
}

function summarizeBlocks(blocks) {
  return blocks.map((block) => ({
    depth: block.depth,
    base: block.base,
    count: block.count,
    unpackedLength: block.unpackedLength,
  }));
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || !options.input) {
    process.stdout.write(`${HELP}\n`);
    process.exit(options.help ? 0 : 1);
  }

  const { html, source, status } = await loadInput(options);
  const blocked = isChallengeHtml(html);
  const { urls, blocks } = extractPlaylistUrlsFromHtml(html);
  const playlists = options.pick ? urls.slice(0, 1) : urls;

  if (options.json) {
    process.stdout.write(`${JSON.stringify({
      source,
      status,
      challenge: blocked,
      blockCount: blocks.length,
      playlists,
      blocks: options.blocks ? summarizeBlocks(blocks) : undefined,
    }, null, 2)}\n`);
  } else {
    for (const url of playlists) process.stdout.write(`${url}\n`);
    if (options.blocks) {
      for (const block of blocks) {
        process.stderr.write(
          `# block depth=${block.depth} base=${block.base} count=${block.count} unpacked=${block.unpackedLength}B\n`,
        );
      }
    }
  }

  if (playlists.length === 0) {
    process.stderr.write(blocked
      ? "# 页面是 Cloudflare 挑战页：请先用能过校验的客户端取 HTML，再通过 '-' 传入\n"
      : "# 没有找到 .m3u8 地址\n");
    process.exit(2);
  }
}

main().catch((error) => {
  process.stderr.write(`unpack-hls: ${error?.message || error}\n`);
  process.exit(1);
});
