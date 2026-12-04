# iOS 第三方 HLS 播放设计：daemon 中转 + 可配置站点模板

写给要落地这个功能的人。目标：让已经存在的 iOS App 在 **不把整部视频下载到本地** 的前提下，在线播放需要 `Referer` / `Origin` 且带 TLS 指纹校验的第三方 HLS 流。

本文不写入任何具体站点或 CDN 域名，所有位置统一用 `<site-host>` / `<cdn-host>` 占位。真实值由用户在电脑端 daemon 的配置里填写，或通过本地控制台编辑。

---

## 0. 结论摘要

| 问题 | 结论 |
|---|---|
| 网址和 CDN 写死在代码里，还是做成配置？ | **做成 daemon 配置**（`streaming.profiles[]`），代码与文档只保留占位符。iOS 端不保存任何站点信息，只保存中转地址和配对令牌 |
| iOS App 能不能直连 CDN？ | 可以尝试，但只适合**仅校验 `Referer`** 的 CDN；遇到 Cloudflare TLS 指纹校验会 `403`。作为降级路径保留，不作为主路径 |
| 主路径是什么？ | **daemon 流式中转（HLS relay）**：daemon 用 TLS 伪装拉上游，iOS 只拉 daemon，边下边播、可拖动、不落盘 |
| 需要下载到本地吗？ | 不需要。中转按分片流转发；可选再提供一个"缓存为 MP4"的后备模式 |
| 服务端（Worker）要改吗？ | **不用改**。中转是 iOS ↔ daemon 之间的旁路，房间协议与 E2E 加密不受影响 |

---

## 1. 背景与约束

### 1.1 现状

- 房间播放已经走：房间信封加密 → 电脑端解析 → 客户端拉直链。服务端只搬加密信封，视频不经过服务器。
- `apps/daemon` 已有可复用的基础设施：
  - 代理隧道（HTTP CONNECT / SOCKS5）：`apps/daemon/src/http-transport.js`
  - 系统 Chrome 的 CDP 客户端：`apps/daemon/src/cdp-client.js`、`x-browser.js`
  - 回环控制台与配置白名单：`apps/daemon/src/admin-http.js`、`config.js`
  - 配置持久化与热更新：`loadConfig` / `applyConfigPatch` / `EDITABLE_CONFIG_PATHS`
- 仓库根目录的 `hls-extractor/` 已经做过一次脱敏的通用 HLS 提取（SSRF 校验、挑战页识别、`m3u8` 选择、Packer 正则兜底、时长解析）。其中的**纯函数**可以直接复用。

### 1.2 实测得到的硬约束

对目标 CDN 的探测结果（已脱敏，规律通用）：

1. 请求必须携带源站 `Referer`（缺失直接 `403`）。
2. 响应**没有** `Access-Control-Allow-Origin`，网页端 `hls.js` 跨域会被浏览器拦。
3. TLS/JA3 指纹与真实浏览器不一致时，Cloudflare 直接返回拦截页（`Sorry, you have been blocked`）。
4. 每个视频分片（不只是 `.m3u8`）都会重新校验 `Referer` 与指纹。

结论：**"只伪造 Referer、不转发视频流量"在纯浏览器里不可行**。要么客户端自己具备浏览器级 TLS 栈并且能加请求头（原生播放器可以），要么由一台能伪装的机器转发。

---

## 2. 三种播放模式对比

| 模式 | 链路 | 在线秒开 | 需要中转 | iOS 纯原生可行 | 适用 |
|---|---|---|---|---|---|
| **A. 直连 + 自定义请求头** | iOS → CDN | 是 | 否 | 是（`AVURLAsset` 头字段） | CDN 只查 `Referer`、不查 TLS 指纹 |
| **B. daemon 中转（推荐主路径）** | iOS → daemon → CDN | 是 | 是（局域网/隧道） | 是 | 任何有 `Referer`/指纹校验的站点 |
| **C. 预下载为 MP4** | daemon 下载 → 静态文件 | 否（需等下载） | 是（或本地缓存目录） | 是 | 网络不稳、想离线看、兼容性兜底 |

设计上三个模式共用同一份「站点配置」，iOS 端按 `resolve` 返回的 `mode` 选择播放方式；默认 `relay`，配置里可以强制 `direct` 或 `download`。

---

## 3. 总体架构

```
┌──────────────┐   1. 配对（一次性）        ┌────────────────────────────┐
│   iOS App    │ ─────────────────────────▶ │ daemon 本地控制台 :4319     │
│              │    扫码 / 6 位配对码        │  POST /api/stream/pairing   │
│              │ ◀───────────────────────── │  → { baseUrl, token }      │
│              │                            └────────────────────────────┘
│              │   2. 解析                   ┌────────────────────────────┐
│              │ ─────────────────────────▶ │ daemon relay :4320          │
│              │   POST /v1/resolve         │  按 profile 匹配 pageHosts  │
│              │ ◀───────────────────────── │  解析器（http / browser）   │
│              │   { playbackUrl, title }   └─────────────┬──────────────┘
│              │                                          │ 3. 拉上游
│              │   4. 播放（HLS）                          ▼
│              │ ─────────────────────────▶ ┌────────────────────────────┐
│              │   GET /v1/media/{sid}      │ upstream 引擎               │
│              │   + 分片（带签名）          │  curl-cffi / basic / browser│
│              │ ◀───────────────────────── │  注入 Referer/Origin/UA     │
└──────────────┘   5. 边下边播              └─────────────┬──────────────┘
                                                          ▼
                                                  第三方页面 / CDN
```

要点：

- iOS 只认识 **relay 地址**，不认识站点，也不认识 CDN。
- 每次播放一个 `sessionId`，签名 URL 只在该会话内有效，进程重启即失效。
- daemon 不缓存媒体到磁盘（可选开启只读内存缓存），不做转码。

---

## 4. daemon 配置设计（推荐）

### 4.1 为什么放 daemon 配置

- 站点与 CDN 是**部署环境相关**的，写进 App 或仓库源码会让每次变更都要发版。
- daemon 本来就持有电脑账号 token、房间密钥、X Cookie，再持有站点规则不增加新的信任边界。
- 配置已经有一套成熟机制：`config.json` + 环境变量覆盖 + 控制台白名单编辑 + 数值钳制（`CONFIG_LIMITS`）。

### 4.2 `config.json` 新增 `streaming` 段

```jsonc
{
  "streaming": {
    "enabled": false,
    "listen": {
      "host": "0.0.0.0",                          // 0.0.0.0 供局域网手机访问；只想本机用就填 127.0.0.1
      "port": 4320,
      "publicBaseUrl": "http://<daemon-lan-ip>:4320" // 写进播放 URL；反向隧道时换成 https 地址
    },
    "pairing": {
      "requireToken": true,
      "codeTtlMs": 300000
    },
    "relay": {
      "engine": "curl-cffi",        // curl-cffi | basic | browser
      "maxConcurrentUpstream": 8,
      "playlistMaxBytes": 4194304,
      "segmentMaxBytes": 67108864,
      "sessionTtlMs": 21600000,     // 6 小时
      "upstreamTimeoutMs": 20000,
      "corsAllowOrigin": ""         // 留空不加 CORS 头；给网页播放器用时可填 *
    },
    "profiles": [
      {
        "id": "profile-1",
        "label": "示例站点",
        "enabled": false,
        "mode": "relay",            // relay | direct | download
        "pageHosts": ["<site-host>"],
        "streamHosts": ["<cdn-host>", "*.cdn-host"],
        "resolver": "browser",      // http | browser
        "referer": "https://<site-host>/",
        "origin": "https://<site-host>",
        "userAgent": "",             // 留空用默认；需要时填完整 UA
        "headers": {},               // 额外请求头，键值都为字符串
        "preferredHosts": ["<cdn-host>"], // 多候选 m3u8 时的优先 CDN
        "hasFormatSort": false,
        "download": {
          "container": "mp4",
          "concurrentFragments": 4,
          "fragmentRetries": 20
        }
      }
    ]
  }
}
```

规则：

- `profiles` 默认空数组、`enabled: false`。仓库和文档里**永远不出现**真实域名。
- `pageHosts` 决定"哪些页面链接允许被解析"；`streamHosts` 决定"哪些 CDN 允许被中转"。两者都支持 `*.` 通配。
- `mode` 可在 profile 级别覆盖全局，用来给某些站点固定走 `direct` 或 `download`。
- 所有 URL 字段在保存时做归一化：必须是 `http(s)`，禁止账号密码、显式端口（除非 profile 里显式允许），禁止私有地址。

### 4.3 配置入口

| 方式 | 说明 |
|---|---|
| 文件 | `<dataDir>/config.json`，`0600`；Windows 默认 `%LOCALAPPDATA%\WatchTogether\daemon` |
| 环境变量 | `WT_STREAMING_ENABLED`、`WT_STREAMING_PORT`、`WT_STREAMING_ENGINE`、`WT_STREAMING_BASE_URL` |
| 控制台 | `http://127.0.0.1:4319` 新增「流中转」页：开关、端口、引擎、profile 增删改、配对二维码、一键自测 |

控制台可编辑字段需要加进 `EDITABLE_CONFIG_PATHS`（`apps/daemon/src/config.js`）：

```js
'streaming.enabled': ['on', 'off'],  // 或用 boolean 转换
'streaming.listen.host': 'string',
'streaming.listen.port': 'number',
'streaming.listen.publicBaseUrl': 'string',
'streaming.relay.engine': ['curl-cffi', 'basic', 'browser'],
'streaming.relay.maxConcurrentUpstream': 'number',
'streaming.relay.sessionTtlMs': 'number',
```

`profiles` 是数组，不适合塞进现有「点路径 → 标量」的白名单，建议单独提供：

- `GET /api/stream/profiles`
- `PUT /api/stream/profiles`（整表替换，带校验）
- `POST /api/stream/profiles/test`（用一条页面链接做解析自测，不落库）

控制台仍只绑回环；`Host` / `Origin` 防护沿用 `admin-http.js` 现有逻辑。

---

## 5. daemon 模块设计

### 5.1 新增文件

```
apps/daemon/src/stream-relay/
├── server.js         relay HTTP 服务（监听 streaming.listen）
├── sessions.js       会话表：sid → profile、上游 URL、签名密钥、过期时间
├── signing.js        HMAC 签名 / 校验（timing-safe）
├── playlist.js       播放列表重写（纯函数，单测重点）
├── upstream/
│   ├── index.js      引擎选择与降级
│   ├── basic.js      复用 http-transport.js（支持现有代理配置）
│   ├── curlCffi.js   启动并调用 Python sidecar
│   └── browser.js    复用 cdp-client.js（只建议用于 resolve）
└── tools/
    └── curl_cffi_relay.py   TLS 伪装取流 sidecar
```

`hls-extractor/` 建议迁到 `packages/hls-extractor` 并作为 workspace 包 `@wt/hls-extractor`，daemon 只复用其中的纯函数：

- `selectBestPlaylistUrl`
- `extractPackedPlaylistFromHtml`
- `resolvePlaylistDurationSeconds`
- `buildSafeNavigationTarget`（作为 SSRF 的第二道校验）

页面驱动（Puppeteer）不复用，改用 daemon 已有的 CDP 方案，避免在 daemon 里再打包一份 Chromium。

### 5.2 HTTP 路由（relay :4320）

| 方法 | 路径 | 鉴权 | 作用 |
|---|---|---|---|
| GET | `/v1/health` | 无 | `{ ok, version, engine }` |
| POST | `/v1/pair` | 配对码 | 用 6 位码换长期令牌（存 iOS Keychain） |
| POST | `/v1/resolve` | Bearer 令牌 | 入参 `{ url }`，返回 `{ sessionId, playbackUrl, title, poster, durationSeconds, mode, profileId, expiresAt }` |
| GET | `/v1/media/{sid}` | 会话 | 返回重写后的 master/media playlist |
| GET | `/v1/media/{sid}?u=<b64url>&s=<sig>` | 会话 + 签名 | 转发子播放列表、分片、密钥、init segment |
| DELETE | `/v1/sessions/{sid}` | 会话 | 主动结束会话（iOS 退出播放时调） |
| POST | `/v1/download` | 仅 `mode=download` 的 profile | 触发后台下载任务，返回任务 ID（可选阶段） |

### 5.3 解析（resolve）

```
POST /v1/resolve { "url": "https://<site-host>/<path>" }
  1. 令牌校验
  2. 按 pageHosts 选 profile；没有匹配 → 404 profile_not_found
  3. profile.mode === 'download' → 交给下载队列，返回 mode=download
  4. 否则按 resolver 解析：
     - http    : upstream.basic / curl-cffi 拉 HTML → hls-extractor 纯函数提取 m3u8
     - browser : CDP 打开页面，拦截 .m3u8 请求（hls-extractor 的选择器规则）
  5. 校验提取出的流 URL 主机 ∈ streamHosts
  6. 建会话，生成 sessionSecret（32 字节随机）
  7. 返回 playbackUrl = `${publicBaseUrl}/v1/media/${sid}`
```

解析结果里同时返回 `title` / `poster` / `durationSeconds`（来自 `og:` 标签与播放列表），供 iOS 列表展示；`durationSeconds` 只用于显示，不参与同步纠偏。

### 5.4 上游抓取引擎

| 引擎 | 实现 | 能力 | 说明 |
|---|---|---|---|
| `basic` | 现有 `createTransport`（`http-transport.js`） | 支持 CONNECT / SOCKS5 代理 | 无 TLS 伪装；用于不查指纹的 CDN |
| `curl-cffi` | Python sidecar（本机已具备 Python 3.12 + curl_cffi） | Chrome/Safari JA3 伪装 | 主路径；Node 自身无法改 JA3 |
| `browser` | `cdp-client.js` 打开系统 Chrome，在页面上下文 fetch | 真实浏览器指纹 | 每分片走页面太慢，只用于 resolve 或极少数兜底 |

**curl-cffi sidecar 约定**：

- daemon 启动时若 `engine === 'curl-cffi'`，以子进程方式拉起 `python -I tools/curl_cffi_relay.py`，监听 `127.0.0.1:<临时端口>`，只接受本机连接。
- daemon 把当前 profile 规则写到 `<dataDir>/streaming-profiles.json`（`0600`），sidecar 按 mtime 热加载。
- 请求协议：`GET /fetch`，头 `X-Profile-Id`、`X-Upstream-Url`（base64url），可选 `Range`；sidecar 用对应 profile 的 `headers` 发送，并透传上游 `Content-Type`、`Content-Length`、`Content-Range`、`Accept-Ranges`、`ETag`。
- 失败时返回 JSON 错误码；daemon 映射为 `upstream_403` / `upstream_timeout` / `engine_unavailable`。
- Python 不存在或 `curl_cffi` 缺失：记录警告，自动降级到 `basic`，控制台显示「引擎降级」。

> 为什么不用 `yt-dlp` 取流：`yt-dlp --impersonate` 只解决下载，不支持"按请求范围转发 + 浏览器式流式响应"，做中转要额外套一层进程间协议，复杂度不低于 sidecar，还多了对可执行文件路径的依赖。

### 5.5 播放列表重写（纯函数）

输入：上游播放列表文本、最终 URL（处理重定向）、`publicBaseUrl`、`sid`、签名函数。

规则：

1. 非空、非 `#` 开头的行 → 相对 URL 解析为绝对 URL → 校验主机 ∈ `streamHosts` → 生成 `?u=<b64url>&s=<sig>` → 替换为该行。
2. 改写这些标签中的 `URI="..."`：
   - `#EXT-X-KEY`
   - `#EXT-X-MAP`
   - `#EXT-X-MEDIA`
   - `#EXT-X-I-FRAME-STREAM-INF`
   - `#EXT-X-SESSION-KEY`
3. 其余标签原样保留；保留行序与 CRLF/LF 风格。
4. 体积超过 `playlistMaxBytes` → 拒绝，返回 `playlist_too_large`。
5. 子播放列表同样走 `GET /v1/media/{sid}`，递归重写（只支持一层 master）。

签名：

```
sig = base64url(HMAC-SHA256(sessionSecret, "u:" + upstreamUrl))
```

校验用 `crypto.timingSafeEqual`；会话过期或 `sid` 不存在 → `401 session_expired`。

### 5.6 鉴权与配对

- daemon 首次开启中转时生成 `relayToken`（32 字节随机），存 `state.json`（`wtStreaming`，`0600`）。
- 控制台点击「配对新设备」→ `POST /api/stream/pairing` 生成 6 位一次性码（TTL 5 分钟），控制台渲染二维码：
  `wt-relay://pair?base=<publicBaseUrl>&code=<code>&fp=<token 指纹前 8 位>`
- iOS `POST /v1/pair { code }` → `{ token }`，存 Keychain；后续所有请求带 `Authorization: Bearer <token>`。
- 控制台可「撤销全部设备」：轮换 `relayToken`，旧令牌立即失效。

### 5.7 SSRF 与资源限额

- 只允许 `https:`（本地开发的 `http:` 需 profile 显式允许）。
- `pageHosts` / `streamHosts` 匹配失败一律拒绝，**不做 DNS 解析后再判断**以外的放行。
- 拒绝回环、私有网段、链路本地、`169.254.169.254` 等地址（解析后校验）。
- 并发上限 `maxConcurrentUpstream`，超出排队或 429。
- 单响应体上限、总带宽软限（可选）。
- 客户端断开时立刻 `abort()` 上游请求，避免挂死连接。
- 日志只记录 profile id、主机名、状态码、耗时、字节数；不记录完整 URL 的查询串。

### 5.8 错误码（iOS 展示用）

| code | HTTP | 含义 |
|---|---|---|
| `profile_not_found` | 404 | 链接不属于任何已启用 profile |
| `resolve_failed` | 502 | 页面里没找到流 |
| `blocked` | 502 | 上游返回挑战页/拦截页 |
| `upstream_403` | 502 | 上游拒绝（Referer/指纹/地区） |
| `engine_unavailable` | 503 | 上游引擎不可用（Python 缺失等） |
| `session_expired` | 401 | 会话过期，需要重新 resolve |
| `url_not_allowed` | 403 | 主机不在白名单或签名错误 |

---

## 6. iOS App 设计

### 6.1 配对与配置

- 设置页新增「流中转」：扫码或输入 `baseUrl + 6 位码`。
- Keychain 保存：`relayBaseUrl`、`relayToken`、`relayFingerprint`。
- 「测试连接」调 `GET /v1/health`。

### 6.2 解析

```
POST {relayBaseUrl}/v1/resolve
Authorization: Bearer <relayToken>
Content-Type: application/json

{ "url": "https://<site-host>/<path>" }
```

响应：

```json
{
  "sessionId": "s_xxx",
  "mode": "relay",
  "playbackUrl": "http://<daemon-lan-ip>:4320/v1/media/s_xxx",
  "title": "...",
  "poster": "https://<poster-host>/...",
  "durationSeconds": 7421,
  "profileId": "profile-1",
  "expiresAt": "2026-12-03T12:00:00.000Z"
}
```

### 6.3 播放（relay 模式）

```swift
let asset = AVURLAsset(url: URL(string: resolve.playbackUrl)!)
let item = AVPlayerItem(asset: asset)
player.replaceCurrentItem(with: item)
```

- `AVPlayer` 原生支持 HLS master playlist，会按带宽自适应选码率。
- 分片 URL 由 relay 在 playlist 里改写为带签名的绝对地址，iOS 不需要额外头。
- 退出播放时调用 `DELETE /v1/sessions/{sid}`（失败可忽略）。
- 拖动进度条：relay 透传 `Range`，无需额外实现。
- ATS：局域网 `http://` 需要在 `Info.plist` 加 `NSAppTransportSecurity → NSAllowsLocalNetworking = true`；跨公网请走 HTTPS 隧道（Cloudflare Tunnel / Tailscale Funnel），不要为公网开 `NSAllowsArbitraryLoads`。

### 6.4 直连降级（direct 模式）

当 profile 配置为 `direct`，resolve 直接返回上游 `streamUrl` 与 `headers`，iOS 用：

```swift
let asset = AVURLAsset(url: streamURL, options: [
  "AVURLAssetHTTPHeaderFieldsKey": [
    "Referer": profile.referer,
    "Origin": profile.origin,
    "User-Agent": profile.userAgent
  ]
])
```

注意：

- 该 key 是 Apple 未公开文档化的常用写法，App Store 审核存在风险；
- 只能解决 `Referer`，**解决不了 TLS 指纹**；失败时 iOS 应自动回退到 `relay` 模式并提示用户。

### 6.5 与房间同步的关系

- 中转只影响「视频字节从哪里来」，不改变播放位置、队列、纠偏逻辑。
- 如果 iOS App 也加入房间：拿到 relay `playbackUrl` 后照常参与 `playback-sync`；服务端与信封协议不需要任何改动。
- 如果只是单人看：不加入房间，直接用 relay 播放，同样不需要服务端参与。

---

## 7. 实施步骤

| 阶段 | 内容 | 产出 | 估时 |
|---|---|---|---|
| **M1** | 配置 schema、`streaming.profiles` 校验、relay 骨架（health / session / 签名） | `stream-relay/server.js` + 单测 | 1–2 天 |
| **M2** | `basic` 引擎 + 播放列表重写 + 用本地 mock 播放列表跑通 | 单测 + `npm run relay:check` | 1–2 天 |
| **M3** | `curl-cffi` sidecar、`resolver: http`、真实站点连通 | 端到端脚本 | 1–2 天 |
| **M4** | `resolver: browser`（CDP）、profile 自测接口 | 控制台「测试解析」按钮 | 1–2 天 |
| **M5** | iOS 配对、resolve、AVPlayer 播放、错误码与重试 | App 内可用 | 2 天 |
| **M6** | 控制台 UI（profile 增删改、二维码、日志）、文档与部署说明 | 可交付 | 1–2 天 |

### 7.1 集成点（改哪里）

| 位置 | 改动 |
|---|---|
| `apps/daemon/src/config.js` | 新增 `DEFAULT_CONFIG.streaming`、`CONFIG_LIMITS` 项、`EDITABLE_CONFIG_PATHS` 项、`normalizeConfig` 校验 |
| `apps/daemon/bin/wt-daemon.js` | `start` 时若 `streaming.enabled` → `startRelayServer()`；退出时关闭；`status` 显示 relay 地址 |
| `apps/daemon/src/admin-http.js` | 新增 `/api/stream/*` 路由（profiles、pairing、test、revoke） |
| `apps/daemon/src/admin-page.js` | 新增「流中转」页 |
| `apps/daemon/src/stream-relay/*` | 新模块（见 5.1） |
| `packages/hls-extractor` | 由根目录 `hls-extractor/` 迁移而来，成为 workspace 包 |
| `package.json`（根） | 新增 `relay:check` 脚本 |
| iOS App | 新增配对页、resolve 客户端、播放器接入、直连降级 |

### 7.2 部署注意

- daemon 部署在第二台机器（`C:\Users\lo\Desktop\daemon`）时，`publicBaseUrl` 必须填**手机能访问到的地址**，例如 `http://192.168.x.x:4320`；用隧道时填隧道域名。
- Windows 防火墙需放行 relay 端口（仅专用网络）；或改 `listen.host` 为回环并用隧道暴露。
- 代理：`basic` 引擎会复用 `proxy.url` / `proxy.sites`；`curl-cffi` sidecar 需要在启动参数里拿到同样的代理（`--proxy`），否则中转和房间解析会走不同出口。

---

## 8. 测试与验收

### 8.1 单元测试

- `playlist.js`：master/media 重写、`EXT-X-KEY` / `EXT-X-MAP` / `EXT-X-MEDIA` URI、相对/绝对路径、CRLF、超限拒绝。
- `signing.js`：签名正确、篡改 URL 失败、过期会话失败、timing-safe。
- profile 校验：通配符主机、非法端口、私有地址、空数组。
- 会话：TTL、并发上限、重复 sid。

### 8.2 `npm run relay:check`（无需真实站点）

1. 启动 relay，profile 指向本地 mock CDN（`node:http` 起一个假站点，校验 `Referer` 后返回固定 m3u8）。
2. 调 `/v1/resolve` → 拿到 `playbackUrl`。
3. 依次拉 master → 子列表 → 3 个分片，断言：
   - 分片请求都带上了配置的 `Referer`；
   - 响应 `Content-Type` / `Content-Range` 正确；
   - 篡改 `s` 参数 → 403；
   - 会话过期 → 401；
   - 非白名单主机 → 403。

### 8.3 真机验收

- iPhone 与 daemon 同 Wi-Fi：播放、拖动、暂停继续、切后台回来；
- 分辨率自适应（master 多档）；
- 断开 daemon → iOS 有明确错误提示与重试；
- 6 位配对码一次有效、过期失效；
- 控制台「撤销设备」后旧令牌 401；
- 连续播放 30 分钟，daemon 内存与句柄无增长（重点看 abort）。

---

## 9. 风险与边界

1. **合规**：中转会绕过第三方站点的反爬与区域限制，可能违反其服务条款；仅在用户自己拥有访问权限、个人设备上使用。不要把该功能接入公开房间或分发给他人。
2. **与既有决策的边界**：房间公开播放仍按既有约定走**经授权的自托管 MP4**；本中转默认关闭，且不改变 Bilibili 等站点的房间播放路径。
3. **Cloudflare 变化**：指纹规则与挑战页面会变；`curl-cffi` 需随版本升级，控制台要能看到「403/挑战页」的实际状态，避免把问题误判成配置错误。
4. **App Store**：使用 `AVURLAssetHTTPHeaderFieldsKey` 的直连模式有审核风险，默认关闭；主路径不依赖它。
5. **局域网暴露**：relay 绑定 `0.0.0.0` 时，同网段任何设备都能访问（有令牌保护，但令牌被截图泄露就等于放行）。建议默认 `127.0.0.1` + 隧道，或在控制台提供「仅本机 / 局域网」二选一。
6. **带宽与耗电**：所有分片都经过 daemon，上行带宽成为瓶颈；iOS 端建议开启低码率上限（relay 可按 `MAX-BANDWIDTH` 过滤 master，后续可加）。
7. **不落盘**：默认不写磁盘；如需「缓存后离线看」，走 C 模式并明确提示占用空间。

---

## 10. 待确认问题

1. iOS App 是否加入房间？如果加入，relay 只负责媒体，同步照旧；如果不加入，需要单独决定「谁解析、谁控制播放」。
2. 是否需要「只允许局域网」的默认值？（建议默认回环 + 控制台显式开启局域网）
3. 是否需要下载/离线模式（C）在第一个版本就提供？建议放到 M7。
4. `curl-cffi` sidecar 是否接受随 daemon 分发 Python 运行时，还是要求用户自备 Python？（当前机器已具备，但分发要考虑）
5. profile 的 `headers` 是否需要支持模板变量（如 `{{referer}}`），还是保持纯字符串？（建议第一版纯字符串）

## 仅启用 A 方案

### 电脑端配置

这一版借用已有的加密单人解析通道。daemon 只请求播放页并返回清单地址与必要的请求头，视频由 iOS 原生 AVPlayer 向媒体服务器请求。

打开 daemon 本机网页的「HLS 站点」可读取、编辑和保存配置。也可以将下面的 JSON 保存为 daemon 数据目录下的 `streaming.json`。该目录与现有 `config.json` 相同，支持 `--data-dir` 和 `WT_DATA_DIR`。文件应当只保存在电脑端。替换示例域名和页面后保存，新请求会读取修改后的配置。

```json
{
  "enabled": true,
  "profiles": [
    {
      "name": "我的视频站",
      "pageHosts": ["player.example.test"],
      "mediaHosts": ["media.example.test"],
      "network": "inherit",
      "headers": {
        "referer": "page"
      },
      "entries": [],
      "catalog": {
        "url": "https://player.example.test/videos",
        "linkSelector": ".video-card a[href]",
        "nextSelector": "a[rel~=next][href]"
      }
    }
  ]
}
```

- `pageHosts` 列出允许访问的播放页完整域名，`mediaHosts` 列出允许返回给播放器的 HLS 清单域名。子域单独列出。
- 在「本机服务与诊断」保存 daemon 电脑可访问的代理地址，再将 HLS 站点的「网页请求网络」设为「强制走代理」。对应配置为 `"network": "proxy"`。列表页和播放页请求都会走代理，由代理解析目标域名。默认 `inherit` 跟随全局范围，`direct` 强制直连。iOS 原生播放器仍按手机的网络访问媒体 CDN。
- `headers.referer` 设为 `page` 时使用解析后的播放页地址（包含路径），也可以设置同一白名单里的固定 HTTPS 地址。仅在站点有要求时添加 `headers.origin` 或 `headers.userAgent`。
- daemon 会从普通 HTTPS 播放页静态提取 HLS 地址，支持纯文本方式解析 Packer 脚本。站点要求浏览器验证时会返回提示。对已获授权且已知清单地址的条目，可在 `entries` 写入 `pageUrl`、`playlistUrl` 和可选的 `title`。地址过期时更新映射。
- iOS 会话内复用解析结果。同步到个人资料库的是播放页地址和标题。重新打开收藏或历史会向 daemon 重新解析。

升级后使用原来的账号和数据目录启动 daemon。若从源码安装，执行 `npm run daemon:build -- --system-node` 可生成使用系统 Node 的发行目录。在同一 WatchTogether 站点登录 App，从「搜索与关键词」粘贴已配置的播放页地址。

### 电脑端网页列表方案

现有 X 的电脑端承担找片和推荐，App 按批次收结果。HLS 站点列表现在也走同一条加密单人通道。daemon 获取配置的 HTTPS 列表页，从返回的 HTML 中提取视频链接。每批最多返回 20 条，并在配置更新后使用新配置。

在 daemon 控制台打开「HLS 站点」，编辑现有站点的「视频列表」。

1. 填写能看到视频卡片的列表页地址。该地址必须属于「播放页域名」。
2. 填写选中卡片内播放页链接的 CSS 选择器。它应选中带 `href` 的链接。下一页可填同类选择器，留空时读取 `rel=next`。
3. 选择列表读取方式。默认「读取网页 HTML」使用所选的网页请求网络访问列表。如果卡片由网页 JavaScript 加载，选择「Chrome／Edge」。点「预览列表」会在运行 daemon 的电脑上打开专用浏览器窗口。代理需要账号密码时使用「读取网页 HTML」。
4. 在 App 的「搜索与关键词 → HLS 站点列表」选择站点，可逐页加载。点视频即进入独立单人剧场，上下滑在已加载的站点列表中切换。选中视频时才解析 HLS 清单。

预览成功后点「保存」，标题、播放页和下一页状态可用于核对选择器。预览草稿时不会修改本机文件。手动编辑 JSON 时可以在 `catalog` 内设置 `"mode": "browser"`。这个选项用于列表读取，选中视频后的清单解析仍按 A 方案处理。浏览器模式使用电脑桌面会话及单独的浏览器资料目录。
