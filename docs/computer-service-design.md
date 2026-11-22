# 电脑端独立后台服务（方案 C：纯 Node 直连为主 + 无头浏览器兜底）：设计文档

## 一、方案概览

一句话：**将现有 Chrome 扩展（`apps/extension`）改造成一个独立的 Node.js 后台服务（`apps/daemon`），平时以纯 Node.js HTTP 直连 X（零浏览器进程、极低内存），同时提供「一键弹出本地 Chrome（缺省时用 Edge）登录抓取 Cookie」的登录助手，并在直连遭遇 X/Cloudflare 风控拦截时自动按需降级到无头浏览器兜底。**

核心约束与设计原则：

1. **服务端零改动**：完全复用现有的 `/api/auth/admin-login`、`/api/computer/key`、`/api/computer/rooms`、`/api/computer/settings`、`/api/rooms/:id/computer-join` 及房间轮询/E2EE 协议。
2. **平时零浏览器进程**：常规情况下完全不启动浏览器，常驻内存约 40–60 MB，秒级启动，不依赖用户手动开浏览器或保留 `x.com` 标签页。
3. **复用系统浏览器，零额外体积**：登录助手与无头兜底均直接调用系统已安装的 Google Chrome，找不到时再用 Microsoft Edge（Windows 自带），最后才考虑 Brave；通过原生 CDP（Chrome DevTools Protocol）通信，**无需额外下载 150MB+ 的内置 Chromium**。
4. **单一核心、双端复用**：把与浏览器无关的房间调度与协议逻辑抽到共享层（`packages/agent-core`），`apps/daemon` 与现有 `apps/extension` 共享同一套实现，避免双份维护。
5. **优雅降级与自动恢复**：直连引擎（`DirectXProvider`）与无头兜底引擎（`BrowserXProvider`）实现同一套 `XProvider` 接口，对上层 `RoomAgent` 完全透明；无头进程按需拉起、空闲自动销毁释放内存。

---

## 二、现状依赖精确拆解

梳理 `apps/extension` 现有模块后，各部分对浏览器的真实依赖如下：

| 模块 | 现有文件 | 浏览器依赖 | 迁移方式 |
| :--- | :--- | :--- | :--- |
| 常驻控制器 | `apps/extension/src/computer.js` | 仅 `chrome.storage.local/session` | 注入 `StorageAdapter`（文件 + 内存） |
| 单房间 Agent | `apps/extension/src/agent.js` | `chrome.storage.session` + `feed.js` | 注入 `StorageAdapter` + `XProvider` |
| 轮询传输 | `packages/shared/src/polling.js` | 可选 `document.visibilityState`（已有 `typeof document !== 'undefined'` 保护） | 直接复用 |
| E2EE / P-256 密钥包裹 | `packages/shared/src/crypto.js`、`computer.js` | 无（Node 20+ 原生 `crypto.subtle`） | 直接复用 |
| 公开推文解析 | `apps/extension/src/syndication.js` | 无（纯 `fetch`） | 直接复用 |
| 发现 / 推荐 / 布隆过滤 / 关注分页 | `discovery.js`、`recommendation.js`、`seen.js`、`follow-feed.js`、`follows.js` | `follow-feed.js` 依赖 `feed.js` | `follow-feed.js` 改为接收 `XProvider` |
| **X 登录态 GraphQL** | `apps/extension/src/feed.js`、`content/xapi.js`、`content/feed.js` | **核心依赖**：浏览器 Cookie（`auth_token`、`ct0`）、`DOMParser` 解析 App Shell、浏览器 TLS/代理环境 | **升级为 `HybridXProvider`（直连为主 + 无头兜底）** |
| 配对 / 状态 / 设置 UI | `background.js`、`status.html`、`status.js` | `chrome.runtime.onMessageExternal` + 扩展弹窗 | 配置文件/CLI + 可选 `127.0.0.1` 本地控制台 |

---

## 三、架构分层与目录规划

### 3.1 代码复用结构

目前 `scripts/sync-shared.js` 已经把 `packages/shared/src/*.js` 同步到 `apps/extension/src/`。在此基础上新增 `packages/agent-core` 存放运行时无关的电脑端核心逻辑：

```text
packages/
  shared/                  # 现有共享协议、加解密、轮询、推荐、设置规范化
  agent-core/              # 新增：运行时无关的电脑端核心
    package.json
    src/
      computer.js          # 改造自 apps/extension/src/computer.js（注入 storage / xProvider / logger）
      agent.js             # 改造自 apps/extension/src/agent.js（注入 storage / xProvider / settings）
      follow-feed.js       # 改造自 apps/extension/src/follow-feed.js（注入 xProvider）
      discovery.js         # 迁自 apps/extension/src/discovery.js
      syndication.js       # 迁自 apps/extension/src/syndication.js
      settings.js          # 迁自 apps/extension/src/settings.js（注入 storage）
      x-sign.js            # 从 content/xapi.js 抽出的纯 JS 签名与响应解析（无 DOM 依赖）

apps/
  extension/               # 保留：注入 chromeStorage + tabXProvider，继续可用
  daemon/                  # 新增：独立后台服务
    package.json
    bin/
      wt-daemon.js         # CLI 入口
    src/
      index.js             # 服务主循环、信号处理、优雅退出
      config.js            # 配置文件加载、校验、环境变量覆盖
      storage.js           # 持久化 JSON（原子写）+ 内存 session store
      cookie-jar.js        # X Cookie 持久化管理、多格式导入、Set-Cookie 回写
      http-transport.js    # 可插拔 HTTP 传输层（undici + 代理分流）
      cdp-client.js        # 轻量原生 CDP 客户端（查找系统 Edge/Chrome + WebSocket 通信）
      x-direct.js          # 主引擎：纯 Node X GraphQL 客户端（无浏览器进程）
      x-browser.js         # 兜底引擎：按需拉起 --headless=new 系统 Edge/Chrome + 空闲自动回收
      x-login.js           # 登录助手：临时弹出独立窗口登录 X，自动抓取 Cookie 后关闭
      x-hybrid.js          # 混合调度器：按策略在 Direct 与 Browser 之间自动切换与恢复
      admin-http.js        # 本地 127.0.0.1 状态 / Cookie 更新 / 一键登录 / 推荐设置页
      service-win.js       # Windows 任务计划程序安装 / 卸载 / 状态查询
      logger.js            # 结构化日志 + 敏感字段自动脱敏 + 按天滚动
```

### 3.2 两个核心适配器接口

#### 1. `StorageAdapter`

```js
/**
 * 抽象掉 chrome.storage.local 与 chrome.storage.session。
 * 扩展端直接包一层 chrome.storage；daemon 端用 FileStorage + Map。
 */
export interface StorageAdapter {
  local: {
    get(keys: string | string[]): Promise<Record<string, any>>;
    set(items: Record<string, any>): Promise<void>;
    remove(keys: string | string[]): Promise<void>;
  };
  session: {
    get(keys: string | string[]): Promise<Record<string, any>>;
    set(items: Record<string, any>): Promise<void>;
    remove(keys: string | string[]): Promise<void>;
  };
}
```

#### 2. `XProvider`

```js
/**
 * 抽象掉 X 登录态 GraphQL 调用。
 * DirectXProvider、BrowserXProvider、HybridXProvider 均实现同一接口。
 */
export interface XProvider {
  fetchRelated(input: { seedId: string; seedHandle?: string; cursor?: string }): Promise<{ items: any[]; cursor: string }>;
  searchVideos(input: { query: string; cursor?: string; product?: 'Top' | 'Latest' }): Promise<{ items: any[]; cursor: string }>;
  userMedia(input: { handle: string; cursor?: string }): Promise<{ items: any[]; cursor: string }>;
  fetchTweet(input: { tweetId: string }): Promise<any>;
  healthCheck(): Promise<{ ok: boolean; engine: 'direct' | 'browser'; reason?: string; checkedAt: number }>;
  close?(): Promise<void>;
}
```

---

## 四、混合 X 引擎深度设计（方案 C 核心）

```text
                       RoomAgent / FollowFeed
                                 │
                         HybridXProvider
                    (mode: auto | direct | browser)
                        ┌────────┴────────┐
                        │ 默认走主引擎     │ 仅在反爬/TLS/结构拦截时降级
                        ▼                 ▼
                DirectXProvider    BrowserXProvider
               (纯 Node + undici)  (按需 --headless=new)
                        │                 │
                        └────────┬────────┘
                                 ▼
                       共享 Cookie Jar + 代理
                         (x-cookies.json)
```

### 4.1 主引擎：`DirectXProvider`（纯 Node 直连）

#### 1. 脱离 `DOMParser` 的 App Shell 与 `x-client-transaction-id` 签名
分析 `apps/extension/content/xapi.js` 可知，它只对 `https://x.com/home` HTML 做了两处 DOM 查询：
- `<meta name="twitter-site-verification" content="...">`
- `id="loading-x-anim-0"` ~ `loading-x-anim-3` 对应 `<svg>` 内 `<g>` 下的第二个 `<path d="...">`

Node 端用零依赖正则 + 校验断言提取（兼容属性顺序与单/双引号），直接复用 `animate()` / `cubicValue()` / `crypto.subtle.digest('SHA-256', ...)` 完成签名：
- **缓存 TTL**：App Shell 与 Signer 缓存 **6 小时**，复用 in-flight promise 防并发击穿。
- **单次自愈**：遇到 HTTP `400` / `404` 时强制刷新一次 Shell + Signer + OpId 并重试 1 次。

#### 2. Operation ID 动态发现与落盘缓存
- 沿用 `chunkUrls` + `findOpInSource` 逻辑，覆盖 `ImmersiveMedia`、`TweetResultByRestId`、`SearchTimeline`、`UserMedia`。
- 扫描预算 `OP_SCAN_BUDGET_MS = 6_000`，最多兜底扫描 12 个 chunk；成功解析的 `queryId` 与 `features` 落盘到 `state.json`（保留 14 天 TTL），重启服务无需冷扫。

#### 3. 桌面 Chrome 请求头伪装
对发往 `x.com` / `abs.twimg.com` 的请求统一附带桌面 Chrome 请求头（`user-agent`、`sec-ch-ua*`、`sec-fetch-*`、`accept-language`、`referer: https://x.com/home`、`x-twitter-active-user: yes`、`x-twitter-auth-type: OAuth2Session`、`x-csrf-token: <ct0>`）。

### 4.2 兜底引擎：`BrowserXProvider`（按需无头系统浏览器）

当 `DirectXProvider` 遇到纯 HTTP 无法绕过的风控时，`BrowserXProvider` 接管请求，保证服务不断线：

1. **零额外下载，复用系统浏览器**：
   - 自动探测系统已安装的浏览器路径，优先顺序为 `chrome.exe` → `msedge.exe` → `brave.exe`（macOS / Linux 同为 Chrome → Edge → Brave）。该顺序跨所有安装目录生效——即使用户的 Chrome 装在 `%LOCALAPPDATA%`、Edge 装在 `Program Files`，也仍然优先 Chrome；想要固定某个浏览器时在 `config.json` 的 `x.browserPath` 中显式指定。
   - 启动参数：`--headless=new --disable-gpu --no-first-run --no-default-browser-check --remote-debugging-port=0 --user-data-dir=<dataDir>/browser-profile --user-agent=<桌面 UA>`（若配置了代理则附加 `--proxy-server=<proxyUrl>`）。
   - **必须覆盖 `--user-agent`**：新版无头 Chromium 的默认 UA 含 `HeadlessChrome`，x.com 的边缘会直接返回 403；不改 UA 时无头兜底完全不可用。
2. **Cookie 双向同步**：
   - 启动无头页面前，通过 CDP `Storage.setCookies` 将 `x-cookies.json` 注入浏览器上下文；
   - 每次请求后或回收进程前，通过 `Storage.getCookies` 将浏览器里可能已续期的 `ct0` / Cookie 同步回 `x-cookies.json`，确保切回 `DirectXProvider` 时依然有效（`Storage.*` 作用于整个浏览器上下文，不依赖具体页面的 Network 域）。
3. **直接复用 `content/xapi.js`**：
   - 打开单个 `https://x.com/home` 页面并注入现有 `content/xapi.js`，通过 CDP `Runtime.evaluate` 调用 `XRF_API.relatedVideos / searchVideos / userMedia / tweet`，获得 100% 真实浏览器 TLS、HTTP/2 与 JS 执行环境。
   - `xapi.js` 依赖页面里的 App Shell（`twitter-site-verification`、`loading-x-anim`、`main.*.js`）。直连引擎读取 `/home` 后若发现缺少主 bundle（未登录时 `/home` 会重定向到不含 bundle 的 `/`），会自动改读 `https://x.com/i/jf/`；该地址在未登录时也返回完整 Shell。
4. **空闲自动回收（控制内存）**：
   - 平时**不启动**无头进程（0 MB 额外内存）。
   - 触发兜底后启动并保活；连续 **10 分钟** 无 X 请求自动优雅关闭无头浏览器进程，释放约 150–250 MB 内存。

### 4.3 混合调度与降级/恢复策略（`HybridXProvider`）

支持三种运行模式（`config.json` 中 `x.mode`）：
- `auto`（**默认推荐**）：平时用 `DirectXProvider`；遇到可降级错误自动切到 `BrowserXProvider` 并重试本次请求。
- `direct`：强制纯 Node（适合无浏览器的精简 Linux / Docker 容器）。
- `browser`：强制无头浏览器（适合直连在当前网络环境持续被 Cloudflare 拦截的场景）。

**精确的降级判定规则（避免误降级）**：

| 错误类型 | 典型特征 | 是否降级到无头浏览器 | 处理动作 |
| :--- | :--- | :--- | :--- |
| **反爬 / TLS / Cloudflare 拦截** | HTTP 403/503 且响应含 CF Challenge / `cf-mitigated`；或 `fetchShell` 刷新后仍缺失 `twitter-site-verification` / `ondemand.s` | **是** | 立即拉起 `BrowserXProvider` 重试当前请求，并将默认路由切至兜底态 |
| **HTML 结构变更** | `shell_parse_failed`（正则表达式无法提取签名素材） | **是** | 交由真实浏览器 `DOMParser` 解析，同时记录告警日志提醒更新正则 |
| **登录态失效** | HTTP 401 或明确返回未登录错误 | **否** | 触发 `xAuthState = 'expired'` 熔断，快速提示用户重新登录 X（无头浏览器拿过期 Cookie 同样会失败） |
| **触发限流** | HTTP 429 | **否** | 读取 `x-rate-limit-reset` 进入冷却窗口（默认 3 分钟），不重试不降级，保护账号 |
| **本地网络/代理不通** | `ECONNREFUSED`、`ETIMEDOUT` | **否** | 直接上报网络/代理错误 |

**自动回切（Probe Recovery）**：
- 进入兜底态后，每 **6 小时**（或用户手动触发「重置为直连」/更新 Cookie 后）在后台做一次轻量 `DirectXProvider.healthCheck()`；
- 探测通过后自动切回纯 Node 直连模式，并关闭无头浏览器进程，恢复极低内存占用。

### 4.4 一键登录助手：`x-login.js`（`wt-daemon login-x`）

彻底解决手动 F12 复制 Cookie 麻烦且容易漏字段的问题：

1. 运行 `wt-daemon login-x`（或在本地管理页点「弹出浏览器登录 X」）。
2. 通过 `cdp-client.js` 拉起本地 Chrome（缺省时 Edge）的**可见窗口**（使用独立临时 `user-data-dir`，不关闭、不干扰用户正在用的浏览器），自动打开 `https://x.com/i/flow/login`。
3. 用户正常完成 X 登录（支持密码、二步验证、通行密钥，以及 **Sign in with Google** 等第三方登录）。
   - **刻意规避自动化特征**：CDP 启动的浏览器默认 `navigator.webdriver === true`，Google 登录页会直接拒绝并提示「This browser or app may not be secure」。登录窗口因此固定附加 `--disable-blink-features=AutomationControlled`，使 `navigator.webdriver` 为 `false`。
   - **登录窗口不覆盖 UA**：`--user-agent` 只改 UA 字符串、不改 User-Agent Client Hints，会造成「UA 说 Chrome/131、客户端提示说 158」的矛盾，Google 同样会判定浏览器不安全。登录窗口保留浏览器真实 UA；只有无头兜底引擎才做 UA 覆盖，且改为运行时读取 `Browser.getVersion` 推导，UA 与客户端提示版本保持一致。
   - 注意：Google 自身对自动化浏览器的限制仍可能变化；若第三方登录基继续被拦截，可改用 X 账号密码登录，或在本机 Chrome 登录后用 `wt-daemon set-cookie` 导入。
4. 后台每 1 秒通过 CDP `Storage.getCookies` 检测 `x.com` 域名下是否同时出现 `auth_token` 与 `ct0`：
   - 检测到后，自动做一次轻量登录校验确认有效；
   - 提取完整相关 Cookie（`auth_token`、`ct0`、`twid`、`kdt`、`guest_id` 等）原子写入 `x-cookies.json`；
   - **自动关闭临时登录窗口**，清除 `xAuthState = 'expired'` 熔断状态。
5. 如果运行环境没有桌面（如远程 Linux / Docker），依然完整保留手动导入通道（支持键值对、`Cookie:` Header 字符串、EditThisCookie JSON、Netscape `cookies.txt` 四种格式）。

### 4.5 Cookie Jar、代理分流与全局限流

1. **Cookie 自动保活**：
   - `DirectXProvider` 每次收到 `Set-Cookie`（尤其是轮换的 `ct0`）立即更新内存 Jar 并防抖原子写回 `x-cookies.json`；
   - `x-csrf-token` 始终动态读取最新 `ct0`。
2. **代理支持与分流（Windows / 国内环境关键）**：
   - 优先级：`config.json` `proxy.url` > `WT_PROXY` > `HTTPS_PROXY` / `HTTP_PROXY` >（Windows 可选自动读取系统代理注册表 `HKCU\...\Internet Settings`）。
   - 支持 `http://`、`https://`、`socks5://`。
   - `proxy.scope`：
     - `x-only`（**默认**）：仅 `*.x.com`、`*.twitter.com`、`*.twimg.com` 走代理，WatchTogether 服务端直连（更低延迟）。
     - `all`：全部请求走代理。
   - 当降级到 `BrowserXProvider` 或启动 `x-login.js` 时，自动将同一份代理参数透传给浏览器 `--proxy-server`。
3. **全局并发控制与限流保护**：
   - 跨房间共享全局 X 请求队列：最大并发 `2`，连续请求最小间隔 `250ms`（带随机抖动），总请求预算 `20s`（匹配网页端 `45s` 超时）。
   - 收到 HTTP `429` 时记录冷却截止时间，冷却期内直接快速拒绝，避免多房间并发雪崩。

---

## 五、数据持久化、安全与日志

### 5.1 数据目录结构

- **Windows 默认**：`%LOCALAPPDATA%\WatchTogether\daemon\`
- **Linux / macOS 默认**：`~/.config/watchtogether-daemon/`
- **自定义**：`--data-dir <path>` 或环境变量 `WT_DATA_DIR`（Docker 挂载 `/data`）。

| 路径 | 内容 | 敏感级别 | 说明 |
| :--- | :--- | :--- | :--- |
| `config.json` | 站点地址、代理、X 引擎模式、管理端口、日志配置 | 低 | 用户可编辑 |
| `state.json` | `computerToken`、ECDH P-256 `keyPair`、`ops` 缓存、`settings` 缓存 | **高** | 原子写入 |
| `x-cookies.json` | X 登录 Cookie 及更新时间 | **极高** | 原子写入，双引擎共享 |
| `browser-profile/` | 仅在触发无头兜底时创建的独立浏览器 Profile | 中 | 随时可删，不污染日常浏览器 |
| `logs/daemon-YYYY-MM-DD.log` | 滚动运行日志（保留 7 天） | 低（脱敏） | 持续追加 |

### 5.2 安全与可靠性细节

1. **原子写入**：所有状态/Cookie 文件均采用「写 `.tmp.<pid>` → `rename` 替换」模式，防止断电或强杀导致 JSON 损坏。
2. **权限与脱敏**：Linux/macOS 下敏感文件权限 `0600`；日志统一脱敏 `auth_token`、`ct0`、`authorization`、`computerToken`、`roomKey`、`privateKey`。
3. **本地管理接口防护**：默认仅监听 `127.0.0.1:4319`，写接口校验 `Host` / `Origin` 为本机回环地址，防止网页跨站访问。

---

## 六、配置、CLI 与本地管理页

### 6.1 配置文件示例（`config.json`）

```json
{
  "serverUrl": "https://watchtogether.flaredpond2.chatgpt.site",
  "proxy": {
    "url": "http://127.0.0.1:7890",
    "scope": "x-only"
  },
  "x": {
    "mode": "auto",
    "browserPath": "",
    "browserIdleMs": 600000,
    "probeIntervalMs": 21600000,
    "maxConcurrent": 2,
    "minIntervalMs": 250
  },
  "adminHttp": {
    "enabled": true,
    "host": "127.0.0.1",
    "port": 4319
  },
  "log": {
    "level": "info",
    "keepDays": 7
  }
}
```

### 6.2 CLI 命令（`wt-daemon`）

| 命令 | 说明 |
| :--- | :--- |
| `wt-daemon init` | 交互式初始化：配置站点地址、电脑账号登录换取 `computerToken`、代理设置、选择弹出 Edge 登录 X 或粘贴 Cookie |
| `wt-daemon start` | 前台启动后台服务（调试或由系统服务管理器拉起） |
| `wt-daemon status` | 查看在线状态、`keyId`、当前 X 引擎（`direct` / `browser`）、无头进程状态、活跃房间列表与最近错误 |
| `wt-daemon login-x` | 临时弹出本地 Chrome（缺省时 Edge）登录 X，自动抓取保存 Cookie 后立即关闭窗口 |
| `wt-daemon set-cookie` | 手动导入/更新 X Cookie（支持键值对、Header 字符串、JSON、`cookies.txt`） |
| `wt-daemon test-x [tweetId]` | 独立测试 X 连通性：分别验证直连与兜底引擎的签名、单条解析、搜索与相关推荐 |
| `wt-daemon service install [--task\|--startup]` | 注册 Windows 后台开机自启（无黑框窗口、崩溃自动拉起）；无计划任务权限时自动降级到启动文件夹 |
| `wt-daemon service uninstall` | 卸载 Windows 后台自启（两种方式都会清理） |
| `wt-daemon service status` | 查看自启方式与运行状态 |

### 6.3 可选本地管理页（`http://127.0.0.1:4319`）

平时**无需打开**，仅在排查、更新 X 登录态或修改推荐设置时使用，采用零构建单页 HTML：

- **运行总览**：服务端连接状态、`keyId`、当前 X 引擎状态（`纯 Node 直连` / `无头浏览器兜底中` + 降级原因）、无头进程存活与内存占用、代理状态。
- **X 登录态管理**：
  - 「弹出浏览器登录 X」按钮（触发 `x-login.js`，有桌面环境可用）；
  - 手动粘贴 Cookie 输入框；
  - 「测试 X 连通性」与「切换回直连引擎」按钮。
- **活跃房间列表**：房间号、模式、人数、连接状态、最近解析/推荐耗时与报错。
- **推荐设置**：直接读写 `/api/computer/settings`（探索话题、相似推荐开关、探索推荐开关）。
- **日志与控制**：最近 100 行脱敏日志、手动重连按钮。

---

## 七、后台常驻与部署方案

### 7.1 Windows（主力桌面场景）

推荐 **Windows 任务计划程序（Task Scheduler）+ 静默启动包装**：
- 运行在当前用户会话内，天然支持读取 `%LOCALAPPDATA%`、用户级本地代理，并且可以在点击「登录 X」或触发无头兜底时正常拉起系统 Edge；
- 触发器 `AtLogOn`，通过无窗口脚本静默运行 `node bin/wt-daemon.js start`，任务栏无黑框占位；
- 开启 `RestartOnFailure` 自动拉起，取消交流电源与运行时长限制；
- 内置时钟跳跃检测（休眠唤醒后主动重连服务端与各房间，并刷新已过期的 Shell 缓存）。
- 创建计划任务在部分机器上要求管理员权限；`service install` 检测到拒绝访问时会自动改用当前用户的「启动」文件夹（`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup`），同样能做到登录后零操作自动上线，但没有崩溃自动拉起。需要崩溃拉起时，用管理员身份运行 `wt-daemon service install --task`。

### 7.2 Linux / NAS / Docker（7×24 挂机场景）

- **轻量模式（`x.mode = "direct"`）**：基于 `node:22-alpine`，镜像 < 120MB，零浏览器依赖，通过 `wt-daemon set-cookie` 导入 Cookie 即可 7×24 运行。
- **完整兜底模式（`x.mode = "auto"`）**：宿主机或容器安装 Chromium 并在 `config.json` 指定 `browserPath`，即可同时获得无头兜底能力。
- 附带 `systemd` unit 文件模板与 `docker-compose.yml`。

---

## 八、兼容性与注意事项

1. **网页端关注刷新（`apps/web/src/room/useFollows.js`）**：
   - 未启用浏览器扩展时，网页端已自动走房间内 E2EE `follow:request` 通道（与手机端一致），服务端和同房间成员均无法解密关注列表。停用旧扩展后关注功能无缝继续可用。
2. **不要与旧 Chrome 扩展同时在线**：
   - 服务端同一电脑账号只维护一个 `public_key_id`，两者同时运行会互相覆盖 `/api/computer/key` 导致密钥反复刷新。启用 `apps/daemon` 后请在浏览器中禁用或卸载旧扩展。
3. **优雅退出**：
   - 监听 `SIGINT` / `SIGTERM`，依次停止轮询、并发退出各 `RoomAgent`（发送 `/leave`，超时上限 2s）、关闭可能存活的无头浏览器子进程、刷盘 Cookie/状态后退出，避免残留孤儿浏览器进程。

---

## 九、分阶段实施与验收计划

### 阶段 1：X 混合引擎验证（风险前置）
- 实现 `cookie-jar.js`、`http-transport.js`、`x-sign.js`、`x-direct.js`、`cdp-client.js`、`x-login.js`、`x-browser.js`、`x-hybrid.js` 与 `wt-daemon test-x`。
- **验收标准**：
  1. `wt-daemon login-x` 能弹出系统 Edge、登录 X 后自动保存 Cookie 并关闭窗口；
  2. 纯 Node `DirectXProvider` 脱离浏览器跑通 `fetchTweet`、`fetchRelated`、`searchVideos`、`userMedia` 及 `Set-Cookie` 写回；
  3. 模拟直连被拦截时，`HybridXProvider` 自动拉起 `BrowserXProvider` 完成请求，并在空闲超时后自动回收无头进程。

**阶段 1 实施状态（2026-11-21）**：引擎文件、`wt-daemon login-x / set-cookie / test-x / status / start` 与离线检查（`npm run daemon:check`，89 项断言）已完成。真机验证：直连引擎可从 `https://x.com/i/jf/` 读取 Shell、下载 `ondemand.s` 并实时发现操作 ID；登录后四个操作（`fetchTweet` / `fetchRelated` / `searchVideos` / `userMedia`）均通过，登录态校验走签名 `Viewer` 查询得到账号名；`UserMedia` 现在需要 `userId`，实现改为先经 `UserByScreenName` 解析并缓存，失败时退回 `from:<作者> filter:videos` 搜索。无头 Chrome 兜底引擎在同一会话下四个操作同样通过，冷启动 `health` 约 28 秒，其 `UserMedia` 失败时也回退到搜索。未登录时直连被 403 拦截会触发降级，浏览器返回的未登录错误被正确归类为 `auth_expired`（不循环降级）。浏览器探测已改为 Chrome 优先，并关闭 `AutomationControlled` 自动化特征、统一 UA 与客户端提示版本（修复 Google 登录「浏览器不安全」拦截）；`login-x` 已在本机实际走完 Google 登录，拿到包含 `auth_token` / `ct0` 的完整 Cookie。唯一未验证项是 10 分钟空闲后无头进程自动回收。

### 阶段 2：抽离 `packages/agent-core` 并跑通 `apps/daemon`
- 将 `computer.js`、`agent.js`、`follow-feed.js`、`discovery.js`、`syndication.js`、`settings.js` 抽象为依赖注入形式，`apps/extension` 同步适配保持可用。
- 确保现有全部检查脚本（`m0:check`、`m2:check`、`bridge:check`、`xapi:check`、`computer-settings:check`、`follows:check`、`sites:check` 等）全部通过。
- **验收标准**：完全不打开浏览器扩展，仅运行 `wt-daemon start`，手机端与网页端建房后能看到「电脑端在线」，完成单条解析、相似推荐、关键词搜索、自动推荐与私密关注刷新。

### 阶段 3：CLI、本地管理页与 Windows 自启
- 完成 `init` / `status` / `set-cookie` / `service install`、`127.0.0.1:4319` 本地控制台、休眠唤醒重连与脱敏滚动日志。
- **验收标准**：安装后台自启后重启电脑或注销重登，零手动操作自动上线；平时任务管理器中无 Edge/Chrome 残留进程，仅单 Node 进程常驻。

**阶段 3 实施状态（2026-11-21）**：`wt-daemon init`（交互式补全站点/账号/代理，验证电脑账号并保存 token）、`status`（含控制台实时状态与自启情况）、`service install / uninstall / status` 与 `127.0.0.1:4319` 本地控制台已完成，离线检查 `npm run daemon-admin:check` 101 项断言通过。控制台只监听回环地址，校验 `Host`（防 DNS rebinding）与写请求的 `Origin`，写接口强制 JSON（阻断跨站表单），并提供运行总览、X 登录态管理（弹出登录 / 粘贴 Cookie / 连通性测试 / 切回直连）、活跃房间、推荐设置与最近 100 行脱敏日志。`start` 内置休眠检测（30 秒心跳，超过 2 分钟的空档视为唤醒），唤醒后清空 Shell 缓存、回收无头浏览器并让控制器立即重连。控制台在电脑端登记公钥之前绑定端口，因此第二个实例会直接以退出码 1 结束并提示端口占用，不会顶掉已在线实例的 `keyId`。自启在任务计划程序可用时注册 `WatchTogetherDaemon`（登录触发、隐藏窗口、崩溃后 1 分钟重试、不因电池停止）；本机当前账号不是管理员、`schtasks` 返回拒绝访问，已验证会自动降级为「启动文件夹」方式（无需管理员权限，但没有崩溃拉起）。真机验证：本地控制台可读到电脑端在线、keyId、引擎与房间列表，`/api/reconnect` 可让控制器重新登记；两种自启方式的安装/卸载均在本机走通。计划任务方式本身因需要管理员权限，尚未在本机实际注册。

### 阶段 3 附加：绿色发布包（`dist/daemon`）

`npm run daemon:build` 用 esbuild 把 `apps/daemon/bin/wt-daemon.js` 连同 `@wt/shared`、`@wt/agent-core` 打成一个 `wt-daemon.mjs`，输出到 `dist/daemon/`：

| 文件 | 说明 |
| :--- | :--- |
| `wt-daemon.mjs` | 单文件 Bundle（约 280 KB），无 `node_modules` 依赖 |
| `xapi.js` | 无头兜底引擎注入页面的脚本；`x-browser.js` 会优先读取与 Bundle 同目录的副本 |
| `node.exe` | 从构建机当前 Node 复制的运行时（`--system-node` 可跳过，改用系统 Node） |
| `wt-daemon.cmd` | 启动包装脚本，优先用同目录 `node.exe`，并把控制台切到 UTF-8 |
| `README.txt` | 中文使用说明 |

整个文件夹可以直接复制到任意机器运行，不需要源码仓库或安装 Node.js。配置与数据仍然保存在 `%LOCALAPPDATA%\WatchTogether\daemon`，与发布包位置无关；但自启脚本记录的是发布包里 `node.exe` 与 `wt-daemon.mjs` 的绝对路径，移动文件夹后需要重新执行 `service install`。已验证：Bundle 的 `help / status / start` 与本地控制台正常，`service install --startup` 生成的 VBS 指向发布包内的可执行文件，由 `wscript` 拉起后电脑端自动上线。

---

## 十、4319 本地控制台全量参数配置系统设计（阶段 4）

### 10.1 设计目标与两层配置边界

在不改动服务端（Cloudflare Worker / D1 表结构与鉴权边界）的前提下，将原本散落在 `apps/daemon/src/config.js`、`packages/shared/src/{recommendation,follows,protocol,agent-settings}.js`、`packages/agent-core/src/{discovery,agent,follow-feed,computer}.js` 以及 `apps/web/src/room/{useRecommendation,constants}.js` 中的硬编码常量统一收敛到 `http://127.0.0.1:4319` 本地控制台可视化管理。

按参数的作用范围，严格拆分为**两层**：

| 层级 | 存储载体 | 规范化模块 | 作用范围 | 4319 接口 |
| :--- | :--- | :--- | :--- | :--- |
| **第一层：本机服务与 X 引擎配置** | `%LOCALAPPDATA%\WatchTogether\daemon\config.json` | `apps/daemon/src/config.js`（`normalizeConfig`） | 仅当前这台电脑上的 `wt-daemon` 进程（代理、X 引擎、并发/限流、轮询心跳、日志、端口） | `GET /api/config`<br>`PUT /api/config`<br>`POST /api/config/reset` |
| **第二层：账号与房间推荐策略** | 服务端 D1 `users.computer_settings` JSON 列 + 本地 `state.json` 缓存 | `packages/shared/src/agent-settings.js`（`normalizeAgentSettings`） | 绑定当前电脑账号，所有房间、`RoomAgent`、网页端与手机端共用 | `GET /api/settings`<br>`PUT /api/settings`<br>`POST /api/settings/reset` |

---

### 10.2 第一层：本机服务与 X 引擎配置（`config.json`）

在 `apps/daemon/src/config.js` 现有字段基础上补齐风控冷却、Shell 缓存与控制器轮询参数。所有数值均通过 `clamp(val, min, max, fallback)` 强校验：

#### 1. 网络与代理（`proxy` & `computer`）

| 字段路径 | 类型 | 默认值 | 允许范围 / 枚举 | 说明 | 生效方式 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `serverUrl` | `string` | `""` | `http(s)://...` | WatchTogether 站点地址（4319 只读展示，切换站点走 `wt-daemon init`） | 只读 |
| `proxy.url` | `string` | `""` | `""` 或 `http(s)/socks5://host:port` | 本地代理地址；留空表示直连 | **热重建传输层**（无需重启进程，同时通知无头浏览器下次启动应用新代理） |
| `proxy.scope` | `string` | `"x-only"` | `"x-only"` \| `"all"` | `x-only`：仅 X / Twimg 走代理，WatchTogether 服务端直连；`all`：全部走代理 | **热重建传输层** |
| `computer.pollMs` | `number` | `4000` | `2000 – 15000`（毫秒） | 在线时轮询 `/api/computer/rooms` 的间隔 | **立即生效**（下一拍定时器应用） |
| `computer.retryMs` | `number` | `10000` | `5000 – 60000`（毫秒） | 离线或网络报错时的重试退避间隔 | **立即生效** |
| `computer.apiTimeoutMs` | `number` | `10000` | `5000 – 30000`（毫秒） | 请求 WatchTogether 服务端的单次 HTTP 超时 | **立即生效** |

#### 2. X 混合引擎与反爬限流（`x`）

| 字段路径 | 类型 | 默认值 | 允许范围 / 枚举 | 说明 | 生效方式 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `x.mode` | `string` | `"auto"` | `"auto"` \| `"direct"` \| `"browser"` | `auto`：纯 Node 直连为主，遇拦截自动降级无头浏览器；`direct`：强制纯 Node；`browser`：强制无头浏览器 | **立即生效**（切到 `direct` 时若无头进程在跑则立即回收） |
| `x.maxConcurrent` | `number` | `2` | `1 – 4` | 跨所有房间共享的 X GraphQL 最大并发请求数 | **立即生效**（动态更新 `Gate.max`） |
| `x.minIntervalMs` | `number` | `250` | `0 – 5000`（毫秒） | 连续两次 X 请求之间的最小发车间隔（防瞬时并发触发风控） | **立即生效**（动态更新 `Gate.minIntervalMs`） |
| `x.requestTimeoutMs` | `number` | `20000` | `5000 – 60000`（毫秒） | 单次 X GraphQL / 页面请求超时 | **立即生效** |
| `x.rateLimitCooldownMs` | `number` | `180000` | `30000 – 1800000`（0.5–30 分钟，默认 3 分钟） | 收到 X HTTP 429 后的全局冷却保护时长 | **立即生效** |
| `x.shellTtlMs` | `number` | `21600000` | `1800000 – 86400000`（0.5–24 小时，默认 6 小时） | 直连引擎缓存 `x.com` App Shell 与签名器的有效时长 | **立即生效** |
| `x.browserIdleMs` | `number` | `600000` | `60000 – 21600000`（1–360 分钟，默认 10 分钟） | 无头兜底浏览器连续无请求后自动关闭释放内存的空闲时长 | **立即生效**（重设 `BrowserXProvider` 空闲计时器） |
| `x.probeIntervalMs` | `number` | `21600000` | `300000 – 86400000`（5 分钟–24 小时，默认 6 小时） | 处于无头兜底态时，后台自动探测直连是否恢复的间隔 | **立即生效**（重设 `HybridXProvider` 探测定时器） |
| `x.browserPath` | `string` | `""` | 本地可执行文件路径 | 留空时按 `Chrome → Edge → Brave` 自动探测；可显式指定固定浏览器 | 下次拉起浏览器生效 |
| `x.userAgent` | `string` | `DEFAULT_USER_AGENT` | 长度 `<= 300` | 直连引擎使用的桌面 Chrome User-Agent | **立即生效** |

#### 3. 控制台与日志（`adminHttp` & `log`）

| 字段路径 | 类型 | 默认值 | 允许范围 / 枚举 | 说明 | 生效方式 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `adminHttp.port` | `number` | `4319` | `1024 – 65535` | 本地控制台监听端口（固定绑定 `127.0.0.1`） | **需重启服务**（页面顶部高亮提示新端口号） |
| `log.level` | `string` | `"info"` | `"debug"` \| `"info"` \| `"warn"` \| `"error"` | 日志级别；排障时可临时切到 `debug` 查看详细请求链路 | **立即生效**（动态更新 `logger` 过滤阈值） |
| `log.keepDays` | `number` | `7` | `1 – 90`（天） | `logs/daemon-YYYY-MM-DD.log` 历史日志文件保留天数 | **立即生效** |

> **安全约束**：`GET /api/config` 返回的 JSON 中剔除 `account.password` 与 `computerToken`（仅返回 `account.username` 和 `hasComputerToken: true/false`）；`PUT /api/config` 只合并白名单可编辑字段，绝不覆盖账号密码与 `computerToken`。

---

### 10.3 第二层：账号与房间推荐策略（`computer_settings`）

统一在 `packages/shared/src/agent-settings.js` 的 `DEFAULT_AGENT_SETTINGS` 与 `normalizeAgentSettings()` 中定义与校验。所有旧客户端或缺省字段自动回退到与当前线上完全一致的默认值，保证 100% 向后兼容。

#### 1. 推荐来源、话题与混合权重

| 字段名 | 类型 | 默认值 | 允许范围 / 枚举 | 对应代码位置 | 作用说明 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `relatedEnabled` | `boolean` | `true` | `true` \| `false` | `agent-settings.js` | 是否允许根据当前播放视频抓「相似推荐」（`ImmersiveMedia`） |
| `exploreEnabled` | `boolean` | `true` | `true` \| `false` | `agent-settings.js` | 是否允许「探索推荐」与话题搜索 |
| `exploreTopics` | `string[]` | `[]` | 最多 `30` 个，单个 `<= 40` 字符 | `agent-settings.js` | 自定义探索关键词池；留空时使用内置 18 个通用安全词（`cats`、`music`、`anime` 等） |
| `defaultRecommendMode` | `string` | `"mixed"` | `"mixed"` \| `"similar"` \| `"explore"` | `useRecommendation.js` | 房间内默认选中的推荐模式（混合 / 偏相似 / 偏探索） |
| `mixedInterestWeight` | `number` | `40` | `0 – 100` | `recommendation.js` `planRecommendationSources` | 混合模式下「兴趣话题」来源权重（三项权重自动按比例归一化，全 0 时回退 `40:30:30`） |
| `mixedRelatedWeight` | `number` | `30` | `0 – 100` | `recommendation.js` `planRecommendationSources` | 混合模式下「当前视频相似」来源权重 |
| `mixedExploreWeight` | `number` | `30` | `0 – 100` | `recommendation.js` `planRecommendationSources` | 混合模式下「随机探索」来源权重 |
| `searchProduct` | `string` | `"Top"` | `"Top"` \| `"Latest"` | `agent.js` `handleSearch` / `recommendSource` | X 关键词搜索与话题探索的排序方式：`Top`（热门优先）或 `Latest`（最新优先） |

#### 2. 每次推送条数与单次抓取规模

| 字段名 | 类型 | 默认值 | 允许范围 | 对应原常量 | 作用说明 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `manualLimit` | `number` | `6` | `1 – 20` | `RECOMMEND_MANUAL_LIMIT` | 点击一次「推荐 / 换一批」推入或展示的视频条数 |
| `autoLimit` | `number` | `6` | `1 – 20` | `RECOMMEND_AUTO_LIMIT` | 播放队列即将耗尽时，自动补充的视频条数 |
| `exploreNextLimit` | `number` | `6` | `1 – 20` | `RECOMMEND_EXPLORE_NEXT_LIMIT` | 播放栏「探索下一批（插到当前视频后）」单次推送条数 |
| `initialTopics` | `number` | `3` | `1 – 6` | `RECOMMEND_INITIAL_TOPICS` | 新建空房间首次自动推荐时抽取的话题个数 |
| `initialPerTopic` | `number` | `3` | `1 – 6` | `RECOMMEND_INITIAL_PER_TOPIC` | 首次推荐每个话题抽取的视频条数（首推总条数 = `initialTopics × initialPerTopic`，默认 `9`，上限 `36`） |
| `discoveryPageLimit` | `number` | `12` | `4 – 24` | `discovery.js` `LIMIT` | 单次「找相似」或「关键词搜索」从 X 过滤后返回的候选上限 |
| `discoveryMaxPages` | `number` | `2` | `1 – 4` | `discovery.js` `page < 2` | 当第一页全是已看过的重复视频时，最多自动往后翻几页寻找新视频 |

#### 3. 队列容量、自动补队与预加载

| 字段名 | 类型 | 默认值 | 允许范围 | 对应原常量 / 位置 | 作用说明 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `autoRecommendDefault` | `boolean` | `true` | `true` \| `false` | `useRecommendation.js` | 进房时「自动续播推荐」开关的默认初始状态 |
| `autoQueueThreshold` | `number` | `2` | `0 – 15` | `useRecommendation.js:538`（`remaining > 2`） | 队列剩余未播视频 `<= N` 条时自动触发下一批推荐（`0` 表示播到最后一条无待播时才补） |
| `maxQueueItems` | `number` | `100` | `20 – 200` | `MAX_QUEUE_ITEMS` | 房间播放队列允许容纳的最大视频总条数 |
| `prefetchTargetSeconds` | `number` | `10` | `0 – 30`（秒） | `PREFETCH_TARGET_SECONDS` | 后台提前缓冲下一条视频的媒体秒数（设为 `0` 关闭下一条预加载） |
| `prefetchMinStartSeconds` | `number` | `3` | `1 – 15`（秒） | `PREFETCH_MIN_START_SECONDS` | 当前视频播放满多少秒后，才开始在后台预加载下一条视频 |

#### 4. 多样性控制、内容过滤与去重冷却

| 字段名 | 类型 | 默认值 | 允许范围 | 对应原常量 / 位置 | 作用说明 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `maxPerHandle` | `number` | `2` | `1 – 10` | `RECOMMEND_MAX_PER_HANDLE` | 单次推荐批次中，同一个 X 作者最多允许入选几条视频（防单一账号刷屏） |
| `filterSensitive` | `boolean` | `false` | `true` \| `false` | `agent.js` `toFeedItem` | 在发现与推荐中自动过滤 X 标记为 `possibly_sensitive` 的敏感视频（不影响用户手动粘贴推文链接解析） |
| `includeGifs` | `boolean` | `true` | `true` \| `false` | `agent.js` `toFeedItem` | 推荐与搜索结果中是否包含 X 动图（`isGif === true` 的无声短循环视频） |
| `minDurationSeconds` | `number` | `0` | `0 – 600`（秒） | `agent.js` `toFeedItem` | 推荐/搜索视频最短时长过滤（`0` 为不限制；如设为 `5` 可过滤掉 1–4 秒的超短水帖视频） |
| `maxDurationSeconds` | `number` | `0` | `0 – 7200`（秒） | `agent.js` `toFeedItem` | 推荐/搜索视频最长时长过滤（`0` 为不限制） |
| `exposureTtlMinutes` | `number` | `15` | `5 – 240`（分钟） | `RECOMMEND_EXPOSURE_TTL_MS` | 曝光冷却：曾推荐展示但未播放的视频，在多少分钟内不再重复推荐 |
| `rejectTtlMinutes` | `number` | `120` | `10 – 1440`（分钟） | `RECOMMEND_REJECT_TTL_MS` | 跳过冷却：被手动跳过/切走的视频，在多少分钟内不再重复出现 |
| `batchTtlMinutes` | `number` | `10` | `3 – 60`（分钟） | `RECOMMEND_BATCH_TTL_MS` | 房间推荐批次有效窗口 |
| `roomHistoryLimit` | `number` | `1500` | `300 – 5000`（条） | `discovery.js` `HISTORY_LIMIT` | 单个房间会话在电脑端内存中维护的已推送去重 ID / 媒体指纹上限 |

#### 5. 私密关注列表拉取（`follows`）与扩展兼容

| 字段名 | 类型 | 默认值 | 允许范围 | 对应原常量 | 作用说明 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `followsLimit` | `number` | `50` | `10 – 200` | `FOLLOWS_LIMIT` | 房间关注列表允许保存/同步的最大 X 作者人数 |
| `followPageSize` | `number` | `10` | `3 – 25` | `FOLLOW_PAGE_SIZE` | 点击刷新单个关注作者时，每次拉取的最新视频条数 |
| `followMaxPages` | `number` | `4` | `1 – 8` | `FOLLOW_PAGE_MAX_PAGES` | 刷新某个关注作者时，为凑够未看过的视频最多连续向后翻几页时间线 |
| `autoOpenXTab` | `boolean` | `true` | `true` \| `false` | `agent-settings.js` | 仅对旧 Chrome 扩展生效（无 `x.com` 标签页时自动后台打开）；`wt-daemon` 无需标签页，保留字段兼容 |

---

### 10.4 跨端实时同步机制（推荐方案：房间加密的专用 `agent:settings` 消息）

#### 1. 为什么走房间加密消息而不是改 Worker HTTP 接口？
- `worker/index.js` 中 `/api/computer/settings` 严格限制了 `computer_only` 角色（网页端用户 Token 访问会返回 403）。
- 房间内不仅有房主，还有一起看的成员与手机端，他们都需要遵循统一的队列上限（`maxQueueItems`）、预加载参数和推荐批次大小。
- `RoomAgent` 本来就在进房握手时向房间发送 E2EE 加密消息（`packages/agent-core/src/agent.js` `report()`）。账号设置走专用类型 `agent:settings`（`MSG.AGENT_SETTINGS`），既不会污染 `agent:status` 的成员/机房状态语义，也能在连上房间的瞬间送达。

#### 2. 同步数据流（4 秒内全端热生效）

```text
[用户在 127.0.0.1:4319 点击保存推荐设置]
                │
                ▼
  PUT /api/settings (admin-http.js)
                │
                ▼
  controller.saveComputerSettings(next)
  ├── 1. PUT /api/computer/settings 写入 Worker D1 持久化
  ├── 2. 更新本地 settingsStore 缓存 (state.json)
  └── 3. 立即触发 controller.broadcastSettings(saved)
                │
                ▼
  遍历当前所有在线 RoomAgent → agent.onSettingsChanged(saved)
  └── 发送加密消息 { type: 'agent:settings', settings: toClientAgentSettings(saved) }
                │
                ▼
  网页端 / 手机端收到 `agent:settings`
  └── 更新房间内 `agentSettings` 状态（立即刷新推荐条数、补队阈值、队列上限、预加载秒数）
```

- `toClientAgentSettings(settings)` 只挑出客户端 UI 与推荐规划需要的纯配置字段（不含任何凭证或本机路径），体积约 250 字节。
- 当你在网页端还没连上 `RoomAgent`（或电脑端离线）时，网页端自动回退到 `@wt/shared` 中的 `DEFAULT_AGENT_SETTINGS` 默认常量，行为无缝衔接。

---

### 10.5 `127.0.0.1:4319` 控制台界面与 API 设计

#### 1. 本地 HTTP API 汇总（`apps/daemon/src/admin-http.js`）

所有写接口继续强制校验回环 `Host`、`Origin` 与 `Content-Type: application/json`：

| 方法与路径 | 请求体 | 返回体 | 说明 |
| :--- | :--- | :--- | :--- |
| `GET /api/state` | — | `{ daemon, x, computer, configSummary }` | 运行总览（新增返回当前是否等待重启 `restartRequired` 及原因） |
| `GET /api/config` | — | `{ config, defaults, restartRequired }` | 获取脱敏后的本机 `config.json` 与默认值对照 |
| `PUT /api/config` | `Partial<DaemonConfig>` | `{ ok, config, hotApplied, restartRequired }` | 保存 `config.json`；能热更新的立即应用，需重启的在 `restartRequired` 数组返回字段名 |
| `POST /api/config/reset` | `{}` | `{ ok, config, restartRequired }` | 将本机服务与 X 引擎参数恢复默认（**保留** `serverUrl`、`account`、`computerToken`、`proxy.url`） |
| `GET /api/settings` | — | `{ settings, defaults }` | 获取当前账号的 `computer_settings` 及默认值对照 |
| `PUT /api/settings` | `Partial<AgentSettings>` | `{ ok, settings }` | 保存到服务端并立即向所有活跃房间广播 `agent:settings` |
| `POST /api/settings/reset` | `{ keepTopics?: boolean }` | `{ ok, settings }` | 一键将所有推荐与队列参数恢复默认（默认保留已填的探索话题，也可勾选一并清空） |

#### 2. 页面布局（`apps/daemon/src/admin-page.js`）

保持零构建、单文件内联 HTML/CSS/JS，采用**「常用直出 + 高级折叠（`<details>`）+ 状态徽章」**布局，既清爽又能改全部参数：

1. **顶部状态栏**：
   - 当修改了 `adminHttp.port` 等需重启才生效的字段时，顶部浮动黄色提示条：`已保存配置，以下修改需重启后台服务后生效：控制台端口`。
2. **卡片一：运行总览** + **卡片二：X 登录态与引擎控制** + **卡片三：活跃房间列表**（保持现有直观布局）。
3. **卡片四：推荐与房间策略设置（同步到账号与所有房间）**：
   - **常用设置（默认展开）**：
     - 相似推荐开关、探索推荐开关、进房默认开启自动续播开关、默认推荐模式（混合 / 相似 / 探索）、搜索排序（热门 `Top` / 最新 `Latest`）；
     - 每次手动推荐条数（`manualLimit`）、每次自动补队条数（`autoLimit`）、探索下一批条数（`exploreNextLimit`）、自动补队触发阈值（`autoQueueThreshold`）；
     - 探索话题标签输入区。
   - **高级推荐参数（`<details>` 折叠面板）**：
     - **首推与混合权重**：首推话题数（`initialTopics`）× 每话题条数（`initialPerTopic`）、混合权重（兴趣 / 相似 / 探索占比）、单次发现候选上限（`discoveryPageLimit`）与最大翻页数（`discoveryMaxPages`）；
     - **多样性与内容过滤**：单作者每次最多入选条数（`maxPerHandle`）、最短/最长视频时长（秒）、过滤敏感视频开关、包含 GIF 开关；
     - **去重冷却与队列**：曝光冷却（分钟）、跳过冷却（分钟）、批次有效期（分钟）、单房间去重历史容量（`roomHistoryLimit`）、房间队列上限（`maxQueueItems`）、下一条预加载目标秒数（`prefetchTargetSeconds`）与起播延迟秒数（`prefetchMinStartSeconds`）；
     - **私密关注拉取**：关注作者上限（`followsLimit`）、单作者每次刷新条数（`followPageSize`）、单作者最大翻页数（`followMaxPages`）。
   - **操作栏**：「保存推荐设置」主按钮 + 「恢复默认参数（保留话题）」次按钮。
4. **卡片五：本机服务与 X 引擎配置（`config.json`）**：
   - 每个字段旁标注绿标 `实时生效` 或黄标 `需重启`。
   - 分三组：**代理与服务端轮询**（`proxy.url`、`proxy.scope`、`pollMs`、`retryMs`、`apiTimeoutMs`）、**X 引擎与风控限流**（`x.mode`、`maxConcurrent`、`minIntervalMs`、`requestTimeoutMs`、`rateLimitCooldownMs`、`shellTtlMs`、`browserIdleMs`、`probeIntervalMs`、`browserPath`）、**日志与端口**（`log.level`、`log.keepDays`、`adminHttp.port`）。
   - **操作栏**：「保存本机配置」主按钮 + 「恢复默认本机参数」次按钮。
5. **卡片六：最近 100 行脱敏日志**。

---

### 10.6 热更新实现要点（零重启改动落盘即生效）

为了让第一层（`config.json`）绝大多数字段修改后**无需重启 `wt-daemon`**，在 `apps/daemon/src/index.js` 中提供 `applyRuntimeConfig(nextConfig)` 钩子：

1. **`Gate` 与 `DirectXProvider`**：
   - 将 `Gate.max`、`Gate.minIntervalMs`、`requestTimeoutMs`、`rateLimitCooldownMs`、`shellTtlMs`、`userAgent` 改为从实例 `this.config.x` 动态读取（并提供 `direct.updateConfig(nextConfig.x)` 唤醒可能因 `maxConcurrent` 调大而排队的 `waiters`）。
2. **`HybridXProvider` 与 `BrowserXProvider`**：
   - `hybrid.updateConfig(nextConfig.x)`：当 `x.mode` 在 `auto / direct / browser` 之间切换时立即更新 `this.mode` 与 `this.engine`；若切到 `direct` 则立刻调用 `browser.close()` 回收无头进程并停掉 `probeTimer`；若修改了 `probeIntervalMs` 或 `browserIdleMs` 则立即重设定时器。
3. **代理热切换（`http-transport.js`）**：
   - 当 `proxy.url` 或 `proxy.scope` 发生变化时，重建内部 `undici` dispatcher 并替换引用；若无头浏览器当前存活，标记在下一次空闲或立即重启无头进程以携带新的 `--proxy-server`。
4. **日志与控制器轮询**：
   - `logger.setLevel(nextConfig.log.level)`、`logger.setKeepDays(nextConfig.log.keepDays)` 立即切换；
   - `controller.updatePolling({ pollMs, retryMs, apiTimeoutMs })` 在下一次 `tick()` 时立即按新周期调度。

---

### 10.7 分步实施与验收计划

1. **阶段 4.1：第一层本机服务配置（`apps/daemon`）**
   - 扩展 `apps/daemon/src/config.js`，支持新增字段与 `redactConfigForAdmin()`；
   - 为 `x-direct.js`、`x-browser.js`、`x-hybrid.js`、`http-transport.js`、`logger.js`、`computer.js` 增加 `updateConfig` 热更新支持；
   - 在 `admin-http.js` 与 `admin-page.js` 中实现 `GET/PUT /api/config`、`POST /api/config/reset` 及「本机服务与 X 引擎配置」面板；
   - 扩充 `scripts/daemon-admin-check.js` 覆盖本机配置读写、越界 clamp、敏感字段保护与热更新断言。
2. **阶段 4.2：第二层账号推荐策略与全端联动（`shared` + `agent-core` + `web` + `daemon`）**
   - 扩展 `packages/shared/src/agent-settings.js`、`recommendation.js`、`follows.js`，让规划、筛选与去重函数支持接收动态 `settings`（缺省回退原常量）；
   - 更新 `packages/agent-core/src/{agent,discovery,follow-feed,computer}.js`，消费动态设置并通过房间加密的 `agent:settings` 将 `toClientAgentSettings(settings)` 实时广播给房间；
   - 更新 `apps/web/src/room/useRecommendation.js` 与 `App.jsx`，接收 `agent:settings` 中的动态配置（更新手动/自动条数、补队阈值、队列上限、默认模式、预加载秒数）；
   - 更新 `admin-page.js` 的「推荐与房间策略设置」卡片（常用 + 高级折叠 + 一键恢复默认）；
   - 执行 `npm run sync:shared`、`npm run build:web`、`npm run daemon:build` 更新扩展端、网页端构建产物与 `dist/daemon` 绿色包，并跑通全套 `*:check` 验收脚本。

