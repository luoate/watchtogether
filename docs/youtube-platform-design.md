# YouTube 平台接入设计文档

## 一、背景与目标

当前 WatchTogether 已完成「**电脑端解析（`apps/daemon` / `apps/extension`） + Cloudflare Worker 盲中继（`worker/index.js`） + 多端 E2EE 同步观看（`apps/web`）**」的完整链路，但全栈目前深度绑定了 X（Twitter）平台：

- 视频 ID 强校验 `/^\d{5,25}$/`（散落在 24 个文件中）；
- 媒体 URL 强白名单 `https://video.twimg.com/` 与 `https://pbs.twimg.com/`；
- 播放器直接操作原生 `<video>` 元素（依赖公开、无 IP 绑定的直链 MP4）；
- 解析层仅注入单一 `xProvider`。

本文档设计在**不破坏现有端到端加密（E2EE）、盲中继架构及既有 X 平台数据兼容性**的前提下，将 WatchTogether 扩展为多平台架构并接入 **YouTube（含常规视频与 Shorts）**，覆盖：

1. **链接解析与多人同步播放**（含经典模式与剧场模式）；
2. **关键词搜索与相似推荐**（经电脑端解析）；
3. **频道关注与更新流**（复用加密 `follow:request` 与个人资料库）；
4. **收藏、观看历史、已看去重（BloomFilter）** 的无缝兼容。

---

## 二、核心架构决策：播放方案选型

X 与 YouTube 在视频分发机制上存在本质差异，这是本设计最关键的决策点。

### 2.1 方案对比

| 维度 | 方案 A：YouTube IFrame Player API（推荐主方案） | 方案 B：Daemon 提取 `googlevideo.com` 直链（`yt-dlp` / InnerTube） |
| :--- | :--- | :--- |
| **跨设备 / 跨网络播放** | **原生支持**，每台观看设备直连最近的 YouTube CDN | **不可行（403）**：`googlevideo.com` 直链强绑定解析端 IP，手机与电脑不在同一出口 IP 时无法播放，除非由电脑端中转视频流（违背零中转带宽架构） |
| **清晰度与音画** | 原生 ABR 自适应（最高 4K/60fps）、多音轨、字幕 | 仅 `itag=18`（360p）为音画合一 MP4；720p+ 为音视频分离 DASH，需要前端 MSE/Shaka 拼接或后端转封装 |
| **链接时效与风控** | 无直链过期问题，无需处理 PoToken / n-sig / SABR 对抗 | 直链约 6 小时过期，需持续跟进反爬对抗与 `yt-dlp` 更新 |
| **同步精度与控制** | `YT.Player` 提供完整播放/暂停/seek/状态/进度 API；倍速为离散档位（需适配同步策略） | 原生 `<video>`，支持连续倍速微调（`0.95x–1.05x`） |
| **局限性** | 1. 少数作者禁用了外站嵌入（Error `101`/`150`）<br>2. 无 Premium 账号时可能出现片头广告<br>3. `<iframe>` 会拦截手势事件，剧场模式需覆盖层适配 | 维护成本极高、跨公网需中转流量、存在明显合规风险 |

### 2.2 结论

- **默认采用方案 A（YouTube IFrame Player API，`https://www.youtube-nocookie.com/embed/<videoId>`）**。
- 电脑端 Daemon **不下载、不中转任何视频流字节**，仅负责：
  1. 元数据解析（标题、频道、时长、宽高比、是否 Shorts、**是否允许嵌入 `playableInEmbed`**）；
  2. 关键词搜索、相似视频推荐、频道视频列表抓取。
- 服务端 `worker/index.js` 与 D1 数据库 **零改动**，继续作为纯盲中继。
- 播放层抽象出统一的 **`MediaAdapter`** 接口，X 走 `HtmlVideoAdapter`，YouTube 走 `YouTubeIframeAdapter`，房间同步与队列状态机对平台透明。

---

## 三、统一数据模型与向后兼容设计

### 3.1 跨平台 Item ID 命名空间

为避免与现有 100% 存量数据（`localStorage`、加密 `user_library`、`BloomFilter`、旧版协议消息）冲突：

- **X 平台**：保持原有纯数字 ID 不变，如 `"1892345678901234567"`（省略 `platform` 时默认 `'x'`）。
- **YouTube 平台**：统一采用前缀命名空间 **`"yt:<11位videoId>"`**，如 `"yt:dQw4w9WgXcQ"`。

**带前缀 ID 的收益**：
- 所有仅传递 `itemId` 的结构（队列去重、收藏集合、已看历史、`BloomFilter`、`excludeIds`、`insertAfterId`、`selectItemId`、`seedId`）**无需改变数据结构**即可零冲突兼容多平台；
- 任意层拿到一个 `id` 就能通过 `parseItemId(id)` 直接判定归属平台。

在 `packages/shared/src/media.js`（新增，统一收口原分散在 `follows.js`、`agent.js`、`favorites.js` 的 3 份重复校验）定义：

```js
export const PLATFORMS = Object.freeze(['x', 'youtube']);

const X_ID_RE = /^\d{5,25}$/;
const YT_RAW_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YT_ITEM_ID_RE = /^yt:([A-Za-z0-9_-]{11})$/;

export function parseItemId(value) {
  const id = String(value || '');
  if (X_ID_RE.test(id)) return { platform: 'x', id, rawId: id };
  const yt = id.match(YT_ITEM_ID_RE);
  if (yt) return { platform: 'youtube', id, rawId: yt[1] };
  return null;
}

export function isValidItemId(value) {
  return Boolean(parseItemId(value));
}
```

### 3.2 统一 URL 解析器（`extractMediaTargets`）

替代 `apps/web/src/room/sanitize.js` 中的 `extractTweetIds`，支持单条与批量粘贴混排 X 与 YouTube 链接：

| 平台 | 支持格式 | 解析结果 |
| :--- | :--- | :--- |
| **X** | `https://x.com/user/status/<id>`、`twitter.com/.../status/<id>`、纯数字 ID | `{ platform: 'x', id: '<id>', rawId: '<id>' }` |
| **YouTube** | `https://www.youtube.com/watch?v=<11位>`<br>`https://youtu.be/<11位>`<br>`https://www.youtube.com/shorts/<11位>`<br>`https://m.youtube.com/watch?v=<11位>`<br>`https://music.youtube.com/watch?v=<11位>`<br>`https://www.youtube.com/embed/<11位>`<br>`https://www.youtube.com/live/<11位>` | `{ platform: 'youtube', id: 'yt:<11位>', rawId: '<11位>', isShort?: boolean }` |

### 3.3 统一 `FeedItem` 结构与安全白名单

`cleanFeedItem(raw)` 迁入 `packages/shared/src/media.js`（`follows.js` 与 `favorites.js` 复用同一实现，消除当前三处重复代码）：

```ts
interface FeedItem {
  id: string;                        // X: "189..." | YouTube: "yt:dQw4w9WgXcQ"
  platform: 'x' | 'youtube';         // 默认 'x'（兼容旧数据）
  playback: 'video' | 'youtube-iframe'; // 默认 'video'
  handle: string;                    // X: screenName | YouTube: channelHandle (如 "mkbhd") 或 channelId
  name?: string;                     // 频道/作者显示名
  channelId?: string;                // YouTube 专属：UC...（供关注/RSS 使用）
  text: string;                      // X: 推文文案 | YouTube: 视频标题（必要时第二行附简短简介）
  poster: string;                    // 按平台校验白名单域名
  aspect: number;                    // 宽高比（Shorts 为 9/16 ≈ 0.5625，常规 16/9 ≈ 1.7778）
  durationMs?: number;               // 时长（毫秒）
  isShort?: boolean;                 // YouTube Shorts 标记
  createdAt?: number;                // 发布时间戳（ms）
  variants: Array<{                  // X: 必填非空；YouTube iframe: 允许为空数组 []
    url: string;
    bitrate: number;
    contentType: 'video/mp4';
  }>;
}
```

**按平台严格收口的 URL 白名单**：
- **X**：`variants[].url` 仅允许 `https://video.twimg.com/...`；`poster` / `avatar` 仅允许 `https://pbs.twimg.com/...`。
- **YouTube**：`playback === 'youtube-iframe'` 时不依赖 `variants`（强制 `variants = []`）；`poster` 仅允许 `https://i.ytimg.com/...`、`https://i9.ytimg.com/...`；`avatar` 仅允许 `https://yt3.ggpht.com/...`、`https://yt3.googleusercontent.com/...`。

### 3.4 `seen.js` 已看去重兼容

`packages/shared/src/seen.js` 当前仅接收 `/^\d{5,25}$/`：
- `seenKeysForItem(item)`：改用 `isValidItemId(item?.id)`，YouTube 条目写入 `yt:<rawId>`（YouTube 同视频不存在多条推文复用同一媒体的情况，无需 `mediaKey`）；
- `seenExclusionIds(values, extra)`：改用 `isValidItemId`，并支持按 `platform` 过滤（发给 X 的搜索只带 X 的 `excludeIds`，发给 YouTube 的只带 `yt:` 前缀 ID，避免浪费 2500 条额度）。

---

## 四、协议扩展设计（零破坏、服务端零改动）

所有业务消息均在房间 AES-GCM 密文信封内流转，`worker/index.js` 无需修改。对现有 `MSG` 消息做**向后兼容的可选字段扩展**：

| 消息类型 | 现有字段 | 扩展字段 | 兼容策略 |
| :--- | :--- | :--- | :--- |
| `agent:fetch` | `{ requestId, tweetId, mode }` | 新增可选 `platform`、`itemId`（如 `"yt:dQw4w9WgXcQ"`） | 若 `itemId` 存在则按 `parseItemId` 路由；否则回退 `tweetId` 走 X |
| `item` | `{ requestId, item, mode }` | `item` 含 `platform`、`playback` | 旧客户端若收到 `variants: []` 会被 `cleanFeedItem` 安全丢弃，不崩溃 |
| `search:request` | `{ requestId, query, cursor, excludeIds, ... }` | 新增可选 `platform: 'x' \| 'youtube'` | 缺省为 `'x'` |
| `search:items` | `{ requestId, query, items, ... }` | 回传 `platform` | 缺省为 `'x'` |
| `feed:request` | `{ requestId, seedId, seedHandle, ... }` | `seedId` 支持 `yt:<id>` | 直接从 `seedId` 推断平台，无需冗余字段 |
| `recommend:request` | `{ requestId, sources: [...] }` | `source` 可带 `platform`（或由 `seedId` 推断） | 缺省为 `'x'`；支持单次推荐混合 X 与 YouTube 来源 |
| `follow:request` | 密封 `{ handles, cursor, exclude }` | 新增可选 `channels: [{ platform, handle, channelId }]` | 保留 `handles` 给 X；`channels` 支持多平台 |
| `like:set` | `{ requestId, tweetId, liked }` | 保持 X 专属 | 前端仅对 `item.platform === 'x'` 发送 `like:set`；YouTube 收藏仅存本地与加密 `user_library` |

---

## 五、电脑端解析引擎设计（`packages/agent-core` & `apps/daemon`）

### 5.1 Provider 抽象升级：从单一 `xProvider` 到多平台 `providers` 注册表

当前 `RoomAgent` 与 `createComputerController` 只接收 `xProvider`。重构为可插拔的 `MediaProvider` 接口：

```ts
export interface MediaProvider {
  readonly platform: 'x' | 'youtube';
  fetchItem(input: { rawId: string }): Promise<RawMediaItem>;
  searchVideos(input: { query: string; cursor?: string; product?: string }): Promise<{ items: RawMediaItem[]; cursor: string }>;
  fetchRelated(input: { seedId: string; seedHandle?: string; cursor?: string }): Promise<{ items: RawMediaItem[]; cursor: string }>;
  userMedia(input: { handle?: string; channelId?: string; cursor?: string }): Promise<{ items: RawMediaItem[]; cursor: string }>;
  healthCheck(): Promise<{ ok: boolean; engine: string; reason?: string; checkedAt: number }>;
  close?(): Promise<void>;
}
```

- `RoomAgent` 构造函数接收 `providers = { x: xProvider, youtube: ytProvider }`（同时保留 `xProvider` 参数向后兼容，自动映射为 `providers.x`）。
- 根据请求的目标平台分发至 `this.requireProvider(platform)`。
- `toFeedItem(raw, filters)` 按 `raw.platform` 调用统一规范化与时长/敏感/可嵌入过滤。

### 5.2 YouTube 数据抓取方案：`YouTubeInnerTubeProvider`

选择 **YouTube InnerTube Web API（`https://www.youtube.com/youtubei/v1/*`）** 作为主引擎，原因如下：

1. **无官方 API 配额瓶颈**：YouTube Data API v3 免费配额仅 10,000 units/天，而 `search.list` 单次消耗 100 units（每天仅够搜 100 次），极易触顶；InnerTube 无配额限制。
2. **无需登录 Cookie**：公开视频解析、搜索、相关推荐、频道视频列表均可匿名请求，用户零配置即用。
3. **零外部二进制依赖**：纯 Node HTTPS，直接复用 `apps/daemon/src/http-transport.js`（支持 HTTP CONNECT / SOCKS5 代理），不引入 `yt-dlp` 或额外浏览器进程。

各能力对应的接口与解析路径：

| 能力 | 主接口 | 兜底 / 加速接口 | 关键提取字段 |
| :--- | :--- | :--- | :--- |
| **单视频解析 (`fetchItem`)** | `POST /youtubei/v1/player`（`clientName: 'WEB'`） | `GET https://www.youtube.com/oembed?url=...&format=json`（仅需基础信息时零风控、极快） | `videoDetails`（title、author、channelId、lengthSeconds、thumbnail）、`playabilityStatus.playableInEmbed`、判断是否 Shorts（`microformat` 或宽高比 `< 1`） |
| **关键词搜索 (`searchVideos`)** | `POST /youtubei/v1/search`（`params: 'EgIQAQ%3D%3D'` 仅视频） | — | `videoRenderer` / `reelItemRenderer`（videoId、title、ownerText、channelId、lengthText、thumbnail）+ `continuationItemRenderer` 翻页 token |
| **相似推荐 (`fetchRelated`)** | `POST /youtubei/v1/next`（传入 `videoId`） | — | `secondaryResults.results` 中的 `compactVideoRenderer` + continuation token |
| **频道更新 (`userMedia`)** | `GET https://www.youtube.com/feeds/videos.xml?channel_id=<UC...>`（最新 15 条，极快、无风控） | `POST /youtubei/v1/browse`（`browseId` + Videos/Shorts tab，用于 `@handle` 转 `channelId` 与翻更早历史） | 视频 ID、标题、发布时间、缩略图；自动将 `@handle` 解析并缓存 `channelId` |

**重要过滤与缓存策略**：
- **嵌入可用性过滤**：`fetchItem` 若检测到 `playabilityStatus.playableInEmbed === false` 或 `status !== 'OK'`，明确返回中文错误（如「该 YouTube 视频作者禁止外部嵌入播放」），避免推入房间后所有观众看到黑屏错误；
- **直播流处理**：`isLiveContent === true` 且 `lengthSeconds === '0'` 的正在直播流，在搜索/推荐中默认过滤（直播进度无法常规 seek 同步），手动粘贴链接时允许播放但标记 `isLive: true` 禁用进度条拖拽；
- **短 TTL 内存缓存**：视频元数据缓存 15 分钟，`@handle -> channelId` 映射缓存 24 小时，减少重复请求。

### 5.3 Daemon 配置、代理与本地控制台

1. **代理分流（`apps/daemon/src/config.js`）**：
   - 现有 `proxy.scope` 值为 `'x-only' | 'all'`。在 `proxied-fetch.js` / `http-transport.js` 中将 YouTube 域名（`youtube.com`、`www.youtube.com`、`i.ytimg.com`）与 X 归入同一「受限站点」集合，无需用户重新配置代理即可直接走现有代理。
   - 新增可选配置节 `youtube`：
     ```json
     "youtube": {
       "enabled": true,
       "hl": "zh-CN",
       "gl": "US",
       "maxConcurrent": 2,
       "requestTimeoutMs": 15000,
       "includeShorts": true
     }
     ```
2. **本地控制台（`apps/daemon/src/admin-http.js` & `admin-page.js`）**：
   - 在 `127.0.0.1:4319` 状态页增加「YouTube 解析状态」卡片（连通性自检、启用开关、最近解析记录），与 X 引擎状态并列展示。
3. **Chrome 扩展（`apps/extension`）兼容**：
   - 若 `YouTubeInnerTubeProvider` 放在 `packages/agent-core/src/youtube-innertube.js`（仅依赖标准 `fetch`），扩展端只需在 `manifest.json` 的 `host_permissions` 增加 `https://www.youtube.com/*` 即可共享同一套 YouTube 解析能力。

---

## 六、前端播放与同步引擎设计（`apps/web`）

这是前端改造的核心，重点在于**解耦 `<video>` 与同步逻辑**，并妥善处理 IFrame 的所有边界情况。

### 6.1 统一 `MediaAdapter` 抽象

当前 `Player.jsx`、`usePlaybackEngine.js`、`usePlayerControls.js`、`useSeek.js`、`useDiscovery.js` 直接读写 `videoRef.current` 的 DOM 属性（`currentTime`、`paused`、`duration`、`playbackRate`、`muted`、`volume`、`buffered`、`readyState`）。

引入轻量适配器层 `apps/web/src/room/media-adapter.js`：

```ts
export interface MediaAdapter {
  readonly kind: 'video' | 'youtube-iframe';
  readonly supportsContinuousRate: boolean; // video: true, youtube: false
  readonly supportsBufferedRanges: boolean; // video: true, youtube: false (loadedFraction)

  // 命令
  play(): Promise<void>;
  pause(): void;
  seek(seconds: number): void;
  setMuted(muted: boolean): void;
  setVolume(volume: number): void;          // 0..1
  setPlaybackRate(rate: number): void;
  load(item: FeedItem, variant?: Variant): void;
  destroy(): void;

  // 状态读取（同步快照）
  getCurrentTime(): number;
  getDuration(): number;
  isPaused(): boolean;
  isSeeking(): boolean;
  isEnded(): boolean;
  isMuted(): boolean;
  getVolume(): number;
  getPlaybackRate(): number;
  getBufferedFraction(): number;            // 0..1
  getReadyState(): number;                  // 映射为 0..4，复用现有逻辑
}
```

- `HtmlVideoAdapter`：零开销薄封装现有 `<video>` 元素，X 视频体验与行为 100% 不变。
- `YouTubeIframeAdapter`：
  - 按需懒加载 `https://www.youtube.com/iframe_api`（仅当房间出现首条 YouTube 视频时加载，不影响纯 X 房间的首屏性能）；
  - 使用 `host: 'https://www.youtube-nocookie.com'` 减少隐私追踪；
  - 同一房间连续播放多条 YouTube 视频时，复用同一个 `YT.Player` 实例调用 `loadVideoById` / `cueVideoById`，避免反复销毁重建 `<iframe>` 导致的闪烁与重新触发自动播放限制；
  - 用 250ms 定时器补齐 `timeupdate` 语义（YouTube IFrame API 不提供原生 `timeupdate` 事件），驱动 `positionStore`、观看 1 秒计入已看（`notePlaybackProgress`）以及进度条更新。

### 6.2 关键技术坑点与解决方案

#### 坑点 1：`referrerPolicy` 冲突（致命！）
- `apps/web/index.html` 第 13 行全局设置了 `<meta name="referrer" content="no-referrer" />`（因为 `video.twimg.com` 遇到 `localhost` Referer 会返回 403）。
- **但 YouTube IFrame 嵌入在缺失 `Referer` / `Origin` 时会直接触发 Error 153 / 150 拒绝播放！**
- **解决方案**：保持页面全局 `<meta name="referrer" content="no-referrer" />` 不变，在创建 YouTube `<iframe>` 时显式设置属性 `referrerPolicy="strict-origin-when-cross-origin"`（HTML 规范中元素级 `referrerpolicy` 优先级高于文档级 `<meta>`），并传入 `playerVars.origin = window.location.origin`。

#### 坑点 2：同步算法与离散倍速（`playback-sync.js`）
- 现有 `playbackCorrection` 在偏差 `0.25s–2.5s` 之间会下发 `0.95x` / `1.05x` 微调追赶。
- YouTube `YT.Player.setPlaybackRate()` **只接受离散档位**（`0.25, 0.5, 0.75, 1, 1.25, 1.5, 2`），传入 `1.05` 会被静默忽略或跳到 `1.25`。
- **解决方案**：在 `playbackCorrection(drift, opts)` 增加 `supportsContinuousRate` 参数：
  - 当 `supportsContinuousRate === false`（YouTube）时，禁用微调倍速，采用**加宽死区 + 阶梯 Seek**策略：`|drift| <= 1.2s` 保持 `1.0x` 不动（避免频繁 seek 导致缓冲卡顿），`|drift| > 1.2s` 直接 `seekTo(targetSec, true)`，并加大 seek 冷却时间（如 `2500ms`）。

#### 坑点 3：剧场模式（Stage）手势与 IFrame 事件穿透
- 剧场模式依赖 `StageTrack.jsx` + `useStageGesture.js` 的上下滑动切视频、单击显隐 HUD、双击收藏/暂停。
- `<iframe>` 是独立文档，会吞掉所有 pointer/touch 事件，导致手指划在视频区域无法上下切换。
- **解决方案**：
  - 在 `YouTubeIframeAdapter` 容器上方叠加一层透明手势捕获层（`stage-yt-shield`），将滑动与点击交给现有的 `useStageGesture` 和自定义底栏控制条；
  - **例外情况**：当处于 `autoplayBlocked`（浏览器要求用户直接点击 IFrame 内播放按钮解锁声音）或播放报错时，临时将遮罩层设为 `pointer-events: none`，让用户可以直接点击 YouTube 原生按钮，点击触发 `PLAYING` 后立即恢复遮罩层。

#### 坑点 4：YouTube 专属错误码与降级体验
在 `onError(event)` 中映射清晰提示，避免误走 X 的「重解析直链」重试逻辑：
- `2`：视频 ID 无效；
- `5`：HTML5 播放器异常（可尝试重建一次实例）；
- `100`：视频已被删除或设为私享；
- `101` / `150`：视频作者禁止在外部网站嵌入播放 → 在错误卡片中提供「在 YouTube 打开」外链按钮与「跳过下一条」按钮（避免阻塞队列）。

#### 坑点 5：预加载（`usePrefetch.js`）与全屏（iOS Safari）
- `usePrefetch.js`：当 `nextItem.platform === 'youtube'` 时跳过隐藏 `<video>` 预加载（IFrame 无法通过 `<video preload>` 预缓冲），改为触发一次 `iframe_api` 脚本预加载即可。
- 全屏控制：YouTube `<iframe>` 需携带 `allow="autoplay; fullscreen; picture-in-picture"` 与 `allowFullScreen`，`playerRef.current.requestFullscreen()` 可在桌面端与 Android 保持自定义 HUD；iPhone Safari 则交由 YouTube IFrame 自身全屏或页面剧场模式处理。

---

## 七、前端交互、播放源切换与功能适配清单

### 7.1 播放源选择器（X / YouTube 切换）

支持用户主动选择 **X** 或 **YouTube** 作为当前播放源，避免双平台入口割裂：

- **切换入口与持久化**：
  - 在房间侧边栏顶部（桌面端）及移动端抽屉/发现页顶部提供常驻的分段切换器 **`[ X | YouTube ]`**，并可选在建房弹窗（`RoomDialog.jsx`）提供初始播放源选择；
  - 选中值持久化到 `localStorage`（`wt:platform`，默认 `'x'`），刷新或进新房保持上次偏好。
- **单视图选择 + 统一混排队列（不互斥）**：
  - 切换播放源只决定**接下来从哪个平台发现、搜索、推荐和浏览关注**，**不会清空当前房间队列**；
  - 队列本身是平台无关的统一列表：成员 A 选择 YouTube 搜歌入队、成员 B 选择 X 搜歌入队互不干扰，播到哪一条时前端自动切换对应的 `MediaAdapter`（`HtmlVideoAdapter` / `YouTubeIframeAdapter`）同步播放。
- **各面板与当前播放源的联动规则**：
  - **发现 / 搜索 / 随便看看 / 自动补队**：直接按当前选中的播放源发起 `search:request` 与 `recommend:request`（携带 `platform: 'x' | 'youtube'`）；若用户对某条正在播放的视频点「相似推荐」，则按该视频自身的 `item.platform` 拉取相似内容。
  - **解析台与批量导入**：输入框占位提示随当前播放源变化（X 示例或 YouTube 示例），输入纯 ID 时按当前播放源解析；但粘贴完整 URL 时始终自动识别平台，即使当前选着 X 粘贴 YouTube 链接也能直接解析入队，减少误操作。
  - **关注页**：顶部提供 `当前源 / 全部` 筛选（默认跟随当前播放源），添加关注输入框的提示与校验随所选平台切换。
  - **收藏与观看历史**：保留 `全部 / X / YouTube` 筛选标签（默认「全部」），确保切换播放源后仍可随时找到另一平台的收藏。
  - **电脑端能力感知**：若电脑端当前仅启用了某一个平台（或 YouTube/X 某个引擎离线），切换器对应选项显示离线状态圆点并提示原因。

### 7.2 各模块改动清单

| 模块 / 文件 | 改动点 |
| :--- | :--- |
| **播放源状态 `useRoomPlatform`（新增）** | 管理 `platform`（`'x' \| 'youtube'`）状态、`localStorage` 持久化及各平台在线状态展示；透传给发现、解析、关注与推荐模块。 |
| **解析台 `ParsePanel.jsx` & 批量导入** | 占位文案随当前播放源联动；调用 `extractMediaTargets` 自动识别完整 URL 平台并展示小标签，纯 ID 按当前播放源兜底。<br>**离线增强（可选）**：即使电脑端不在线，用户粘贴 YouTube 链接时仍可直接构造最小占位 `FeedItem`（`id: 'yt:xxx'`, `poster: 'https://i.ytimg.com/vi/xxx/hqdefault.jpg'`）入队播放，电脑端在线时则优先走 `agent:fetch` 获取完整标题/频道/时长与可嵌入校验。 |
| **发现页 `DiscoveryPanel.jsx`** | 顶部挂载 `X \| YouTube` 播放源切换器，切换后 `search:request` / 关键词快捷按钮 /「随便看看」/ 推荐流均以所选平台为准；YouTube 模式下提供「仅 Shorts / 全部」筛选（可选）。 |
| **关注页 `FollowsPanel.jsx` & `follows.js`** | `FollowEntry` 新增 `platform: 'x' \| 'youtube'`、`channelId?: string`；支持粘贴 `https://www.youtube.com/@ChannelName` 或 `https://www.youtube.com/channel/UC...` 添加关注；卡片展示平台小图标并支持按播放源筛选。 |
| **队列 / 收藏 / 历史 / 剧场 HUD** | 卡片标题区增加平台徽标（X / YouTube 图标）；外部链接按钮按 `platform` 分别指向 `x.com/i/status/<id>` 或 `youtube.com/watch?v=<rawId>`；收藏/历史支持 `全部 / X / YouTube` 筛选；收藏按钮对 YouTube 视频只更新个人资料库、不发 `like:set`。 |
| **推荐系统 `recommendation.js`** | `recommend:request` 的 `sources` 携带当前选中的 `platform`；「相似推荐」按钮根据当前播放视频的 `platform` 自动调用 X 或 YouTube 的 `fetchRelated`。 |

---

## 八、分阶段实施路线与验证计划

建议按三个可独立交付、风险递增的阶段落地：

### Phase 1：MVP — 链接解析、同步播放、队列与收藏（最小闭环）
- **Shared**：新增 `packages/shared/src/media.js`（统一 ID / URL / `cleanFeedItem`），更新 `seen.js`、`follows.js`、`favorites.js` 复用统一校验；运行 `npm run sync:shared` 同步扩展副本。
- **Agent / Daemon**：引入 `providers` 注册表，实现 `YouTubeInnerTubeProvider.fetchItem()`（InnerTube `/player` + `oEmbed` 兜底），接入 `RoomAgent.handleFetch()`；更新 `http-transport.js` 代理分流规则。
- **Web**：实现 `useRoomPlatform` 与常驻 `[ X | YouTube ]` 播放源切换器；实现 `MediaAdapter`（`HtmlVideoAdapter` + `YouTubeIframeAdapter`），改造 `Player.jsx`、`usePlaybackEngine.js`、`usePlayerControls.js`、`playback-sync.js`、`usePrefetch.js`；更新 `ParsePanel.jsx` 与批量导入；在剧场模式接入透明手势遮罩层。
- **验收标准**：
  1. 粘贴 YouTube 常规链接与 Shorts 链接均能正常解析、显示标题与封面；
  2. 双端（桌面 + 手机）同步播放、暂停、拖拽进度条，偏差稳定收敛；
  3. 同一队列内 X 视频与 YouTube 视频交替切换无残留音频、无黑屏、无 `video.twimg.com` Referer 回归问题；
  4. 收藏与观看历史可正常保存并在刷新/跨设备同步后恢复。

### Phase 2：搜索与相似推荐
- **Agent / Daemon**：实现 `YouTubeInnerTubeProvider.searchVideos()` 与 `fetchRelated()`，过滤直播与不可嵌入视频，接入 `handleSearch`、`handleFeed`、`handleRecommend`。
- **Web**：`DiscoveryPanel.jsx` 增加 `X / YouTube` 平台切换，支持在房间内直接搜索 YouTube 视频并一键入队或触发相似推荐。
- **验收标准**：搜索翻页、已看去重（BloomFilter + excludeIds）、相似推荐连续补队正常工作。

### Phase 3：频道关注与可观测性
- **Shared & Agent / Daemon**：扩展 `follows.js` 支持 YouTube 频道（`@handle` 与 `UC...`），实现 `YouTubeInnerTubeProvider.userMedia()`（RSS 优先 + InnerTube `/browse` 翻页）。
- **Web & Admin Console**：`FollowsPanel.jsx` 支持添加/刷新 YouTube 频道；Daemon 本地控制台（`127.0.0.1:4319`）新增 YouTube 引擎状态与在线试解析。
- **验收标准**：手机端通过加密 `follow:request` 刷新 YouTube 关注频道更新，桌面端/手机端共享刷新缓存。

---

## 九、已确认决策与待确认事项

**已确认**：
- 支持在前端显式选择 **X** 或 **YouTube** 播放源（常驻切换器 + 记忆偏好），同时房间队列天然支持双平台视频混排同步播放。

**实施前仍建议确认的 2 个细节**：

1. **电脑端离线时的降级行为**：当电脑端未在线时，是否允许前端直接通过 YouTube 链接构造占位条目并立即用 IFrame 播放（优点：手机端随时能看 YouTube；缺点：缺少准确时长与可嵌入预检）？
2. **YouTube Shorts 定位**：搜索和推荐中是否默认包含 Shorts，还是将其作为独立开关（默认开启，类似当前的 `includeGifs`）？
