# hls-extractor

独立的通用 HLS (`.m3u8`) 流媒体直链提取模块，基于 Puppeteer 抓包 + 反爬伪装 + SSRF 防护。

## 目录结构

- `src/constants.js`：浏览器路径、反爬挑战特征正则、捕获预算与默认下载参数。
- `src/navigation.js`：URL 白名单校验与安全导航构造（SSRF 防护）、挑战页特征检测。
- `src/browser.js`：Puppeteer 启动参数、UA 脱敏（去除 `HeadlessChrome`）、`webdriver` 隐藏与挑战等待。
- `src/captureBudget.js`：并发安全的响应体内存与数量预算控制。
- `src/playlist.js`：候选 `.m3u8` 优先级选择器、Packer 混淆正则兜底还原、HLS 点播时长解析。
- `src/packer.js`：完整的 Dean Edwards Packer 解码器（不执行 `eval`）、播放列表 URL 收集纯函数。
- `src/extractor.js`：主入口 `extractHlsStream()` 与 `yt-dlp` 参数构造器 `buildYtDlpArgs()`。
- `bin/unpack-hls.mjs`：命令行入口，读页面文件 / URL / stdin，输出解出的 `.m3u8`。
- `test/hls-extractor.test.js`、`test/packer.test.js`：基于 `node:test` 的单元测试。

## 使用示例

```js
import { extractHlsStream, buildYtDlpArgs } from "./hls-extractor/src/index.js";

const result = await extractHlsStream("https://media.example.com/en/video-123", {
  allowedOrigins: {
    "media.example.com": "https://media.example.com",
  },
  preferredCdnHosts: ["cdn.example.com"],
});

console.log(result.streamUrl);
console.log(result.metadata);

const ytDlpArgs = buildYtDlpArgs(result.streamUrl, {
  referer: result.referer,
  outputPath: "output.mp4",
});
```

## 解包页面里隐藏的播放列表

页面把 `.m3u8` 藏在 Packer 混淆脚本里时，不需要打开浏览器：

```powershell
# 已保存的 HTML
node hls-extractor/bin/unpack-hls.mjs page.html

# 直接抓公开页面（Cloudflare 站点请先用能过校验的客户端取回再传 -）
node hls-extractor/bin/unpack-hls.mjs https://media.example.com/watch/123 --referer https://media.example.com/

# JSON 报告，含每个混淆块的位置与词典大小
node hls-extractor/bin/unpack-hls.mjs page.html --json --blocks
```

作为库调用：

```js
import { extractPlaylistUrls, unpackPacker, findPackerBlocks } from "./hls-extractor/src/index.js";

const urls = extractPlaylistUrls(html);          // 直接静态地址 + 解包结果，已去重
const blocks = findPackerBlocks(html);           // [{ base, count, dictionary, unpacked }]
const js = unpackPacker("g='8://c.7.6/f.0';", { base: 17, dictionary });
```

`unpackPacker` 只做字符串替换，不执行页面脚本；Packer 词典里的空项会保留原 token（例如子域 `c`），与浏览器行为一致。

## 运行测试

```powershell
node --test hls-extractor/test/hls-extractor.test.js hls-extractor/test/packer.test.js
```
