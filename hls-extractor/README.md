# hls-extractor

独立的通用 HLS (`.m3u8`) 流媒体直链提取模块，基于 Puppeteer 抓包 + 反爬伪装 + SSRF 防护。

## 目录结构

- `src/constants.js`：浏览器路径、反爬挑战特征正则、捕获预算与默认下载参数。
- `src/navigation.js`：URL 白名单校验与安全导航构造（SSRF 防护）、挑战页特征检测。
- `src/browser.js`：Puppeteer 启动参数、UA 脱敏（去除 `HeadlessChrome`）、`webdriver` 隐藏与挑战等待。
- `src/captureBudget.js`：并发安全的响应体内存与数量预算控制。
- `src/playlist.js`：候选 `.m3u8` 优先级选择器、Packer 混淆正则兜底还原、HLS 点播时长解析。
- `src/extractor.js`：主入口 `extractHlsStream()` 与 `yt-dlp` 参数构造器 `buildYtDlpArgs()`。
- `test/hls-extractor.test.js`：基于 `node:test` 的单元测试。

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

## 运行测试

```powershell
node --test hls-extractor/test/hls-extractor.test.js
```
