<div align="center">

# 🍿 WatchTogether

> 跟朋友一起看 X 上的视频 —— 你的电脑负责解析，服务器只为你们当中转加密消息，视频直接从 CDN 流到你手机上。

一个电脑主机 + 任意多台设备，在同一个加密房间里连续观看 X（Twitter）视频。**一台电脑的 Chrome 扩展解析视频流，服务器只加密中继房间消息，所有设备直接播放 CDN 内容。**

[快速开始](#-快速开始) · [架构](#-架构) · [功能特性](#-功能特性) · [项目结构](#-项目结构) · [测试](#-测试) · [托管部署](#-托管部署) · [协议](#-协议要点)

<br>

<!-- badges -->
![Chrome MV3](https://img.shields.io/badge/Chrome%20Extension-MV3-blue?logo=googlechrome&logoColor=white)
![React 18](https://img.shields.io/badge/React-18-61dafb?logo=react&logoColor=white)
![Vite 6](https://img.shields.io/badge/Vite-6-646cff?logo=vite&logoColor=white)
![Express 5](https://img.shields.io/badge/Express-5-black)
![Socket.IO 4](https://img.shields.io/badge/Socket.IO-4-fff?logo=socket.io)
![Cloudflare Worker](https://img.shields.io/badge/Cloudflare-Worker%20%2B%20D1-f38020?logo=cloudflare&logoColor=white)
![Node 22+](https://img.shields.io/badge/Node-22%2B-339933?logo=node.js&logoColor=white)
![端到端加密](https://img.shields.io/badge/端到端加密-AES--256--GCM-25c2a0)
![路线图](https://img.shields.io/badge/路线图-M2--%3E--M3-orange)

</div>

---

## ✨ 为什么是 WatchTogether？

大部分"一起看"方案都要你把整台机器的屏幕共享出来，或把视频流量经一台服务器转发——又慢又费带宽。WatchTogether 反过来拆掉这条链路：

- **电脑负责解析**：装一个 Chrome 扩展，用你自己的 X 登录态解析视频（含相关视频、关键词搜索），解析结果以加密条目传进房间。
- **服务器只当中转**：只负责加密消息的盲中继，**永远看不到明文，也不碰任何 X 视频内容**。
- **手机直接播放**：每台设备各自向 `video.twimg.com` 直接请求视频流，服务器和电脑都不挡在你和 CDN 中间。

一行命令，几台设备，一起刷不完的列表。

---

## 🚀 快速开始

### 环境要求

- **Node.js 22+**（需要全局 `fetch`、Web Crypto、`node --watch`）
  - 只想跑托管版本地预览（`npm run dev:sites`）时需要 **22.13+**（`node:sqlite`）
- **Chrome / Edge 116+**（MV3 module service worker）— 装扩展用
- 网络可达 `cdn.syndication.twimg.com` 和 `video.twimg.com`

### 1. 克隆并安装

```bash
git clone https://github.com/luoate/watchtogether.git
cd watchtogether
npm install
```

### 2. 启动开发环境

```bash
npm run dev
```

`npm run dev` 会同时起 **两个进程、三个端口**：

| 服务 | 地址 | 说明 |
| --- | --- | --- |
| 🌐 Web / Vite | `http://localhost:5173` | 绑定 `0.0.0.0`，同一局域网的手机可直接访问 |
| 📡 API / Socket.IO | `http://localhost:8080` | 房间与消息中继；同时托管 `apps/web/dist` |
| 🖥️ Agent 代理 | `ws://localhost:8081/agent` | 电脑端扩展的代理通道 |

只想起其中一个：

```bash
npm run dev:server   # 只启动 API / Socket.IO / Agent 通道
npm run dev:web      # 只启动前端（Vite）
```

> ⚠️ **5173 和 8080 是两份不同的东西。** 5173 是 Vite 实时编译的源码；8080 托管的是 `apps/web/dist` 构建产物。改完前端如果要在 8080 上验证，必须先 `npm run build:web`。日常开发请看 5173。

### 3. 第一次跑通（两台浏览器起步）

1. 打开 `http://localhost:5173`，输入用户名登录（**没有密码**），选一种房间模式。
2. 电脑上点登录页的 **管理员入口**（`admin` / `admin`），这会以预设的 **电脑端** 账号登录；在主页"电脑端"卡片里填入扩展 ID 完成配对——一次性配对，之后常驻在线、自动接管所有房间。
3. 在电脑的 Chrome 里登录一次 <https://x.com/home>（之后不用一直开着，扩展会自动静默打开并按需复用）。
4. 用任一普通账号创建房间，粘贴一条推文链接，点 **解析并载入**。
5. 用另一台浏览器（或手机）打开带密钥的邀请链接，加入一起看。

> 💡 完整的步骤走查（含扩展加载、搜索、队列、批量加入）见下文 [▶️ 从零跑通](#-从零跑通)。

---

## 🏗️ 架构

```mermaid
flowchart LR
  subgraph 观众设备["手机 / 平板 / 另一台电脑"]
    W["Web 客户端 (React)<br/>加解密 · 队列 · 播放同步"]
  end
  subgraph 电脑主机["一台装着扩展的电脑"]
    E["Chrome 扩展 (computer)<br/>用 X 登录态解析推文"]
  end
  S["盲中继服务器<br/>只存密文 · 按 seq 重放"]
  X["x.com"]
  C["video.twimg.com (CDN)"]

  W -->|加密信封| S
  S -->|密文扇出| W
  E -->|GraphQL| X
  E -->|加密条目| S
  S -->|解析请求| E
  W -.->|视频直链，不经过服务器| C
```

三层职责：

| 层 | 负责 | 不负责 |
| --- | --- | --- |
| 浏览器 | 加解密、房间状态、队列、播放同步 | 解析推文 |
| 电脑扩展 | 解析推文 → 直链，签 GraphQL 请求 | 播放、存消息 |
| 服务器 | 存/转发不透明信封、房间生命周期、账号 | **任何解密**、视频流量 |

**完整的架构说明（模块划分、事件流、同步算法、改代码该动哪里、陷阱清单）见 [ARCHITECTURE.md](ARCHITECTURE.md)。**

---

## 🎯 功能特性

### 🗝️ 加密与隐私优先

- **端到端加密房间**：房间消息用 AES-256-GCM 加密，服务器只转发密文信封，**看不到任何明文**。
- **盲中继服务器**：不碰 X 视频、没有 Twitter 解析逻辑，也无法看到你的视频流量。
- **密钥在链接里**：房间密钥走 URL `#k=` 片段，不经过服务器；公开房间由房间号本地推导。
- **局域网自动回退**：`localhost`/HTTPS 走浏览器 Web Crypto，局域网 HTTP 自动切到纯 JS 加密（`@noble`），线格式完全一致。

### 📺 三种房间模式

| 模式 | 谁能进 | 是否同步 | 首页列表 | 密钥来源 |
| --- | --- | --- | --- | --- |
| `solo` 单人 | 房主 + 电脑端 | 否，一个人看 | 不列出 | 随机，`#k=` |
| `shared` 一起看 | 持有邀请链接者（最多 3 人） | ✅ | 不列出 | 随机，`#k=` |
| `public` 公开 | 知道房间号的人 | ✅ | 列出 | 由房间号本地推导 |

### 🧩 播放与队列

- **连续观看**：上一条 / 下一条 / 跳转 / 自动连播 / 预取；键盘方向键和按钮都能操作。
- **搜索即插队**：关键词搜索结果插到当前视频后面，不打断正在播放的内容。
- **一键入列**：播放控制栏 ✨ 按钮一键拉 6 条探索内容插到当前之后；"随机推荐"支持候选、全部入列；"收藏当队列"整体替换队列。
- **有界同步**：小偏差靠最多 ±6% 倍速追平，不跳帧不卡顿；超过阈值才硬 seek——目标是"看起来是一起看"，不是每一帧对齐。
- **常驻控制栏**：播放控制条默认常驻；点视频画面可隐藏/再次点开。全屏与影院模式保留覆盖式控制条。

### 🤖 电脑端常驻代理

- **一次配对，服务所有房间**：电脑端登记 P-256 公钥，网页把房间密钥安全包装给它，之后它自动接管一切。
- **技术栈**：ECDH P-256 + HKDF 派生 + AES-GCM，服务器只保存包装后的密文。
- **静默工作**：不开抢焦点的标签页，X 登录态按需后台复用；掉线/被回收也能自动恢复。

### 👤 账号与资料库

- 用户名登录，**无密码**（用户名是标签不是凭证）；管理员入口 `admin` / `admin` 进入电脑端账号。
- 收藏、发现关键词、"看过"记录归属账号而非房间，跨设备同步。
- 资料库同样加密后上传，服务器只存密文（见 `SITES-DEPLOYMENT.md` 的说明：这里的固定密钥是混淆，不是保密）。

---

## 📁 项目结构

```
watchtogether/
├── apps/
│   ├── server/          Node 本地服务端（内存状态）
│   │                    index.js   HTTP + Socket.IO + Agent WS
│   │                    accounts.js 用户名账号
│   │                    library.js  账号资料库
│   ├── web/             React 18 + Vite
│   │   └── src/
│   │       ├── App.jsx            登录 / 首页 / 房间外壳
│   │       ├── room/              hooks + 事件分发 + 面板组件
│   │       ├── playback-sync.js   播放纠偏
│   │       ├── room-sync.js       同步协议 v2
│   │       ├── queue.js           队列纯函数
│   │       └── styles.css
│   └── extension/       Chrome MV3（computer 账号的解析端）
│       ├── content/     x.com 内容脚本（ImmersiveMedia / SearchTimeline / xapi.js）
│       └── src/         agent、computer 控制器、feed/discovery、syndication、polling
├── worker/              Cloudflare Worker + D1 盲中继（托管部署）
├── drizzle/             D1 迁移 0000–0007
├── packages/
│   └── shared/          信封协议、Web Crypto、computer 密钥、推荐、seen、轮询传输
├── scripts/             构建 / 本地托管模拟 / 验证脚本
├── ARCHITECTURE.md      架构说明（改代码前先读）
└── package.json         npm workspaces
```

> 注意：`packages/shared` 里有 6 个文件会被 `npm run sync:shared` **逐字复制**进扩展（`crypto`、`agent-settings`、`computer → computer-key`、`polling`、`recommendation`、`seen`）。改完 shared 记得同步，细节见 ARCHITECTURE.md。

---

## ▶️ 从零跑通

> 单人看 / 多人一起看，都从这个流程开始。

### 加载扩展

```bash
# 1. 打开 chrome://extensions
# 2. 打开右上角"开发者模式"
# 3. "加载已解压的扩展程序"，选择仓库里的 apps/extension
# 4. 复制扩展卡片上的 ID（32 位字母）
# 5. 确认卡片上版本是 0.6.6
```

如果之前加载过旧版，点 **重新加载**；已打开的 x.com 标签页会在下一次请求时自动补注入 content script，不需要手动刷新。

### 解析一条视频

在输入框粘贴推文 ID 或完整链接，例如：

```
https://x.com/Tessatosx/status/2121133119130751111/video/1
```

带 `/video/1` 后缀、分享出来的 `?s=20` 参数都能识别。扩展先走公开 syndication 接口；遇到游客不可见的推文（年龄限制、敏感内容等）会自动切到已登录的 x.com 标签页，走 `TweetResultByRestId` GraphQL 解析。

### 批量加入

点击队列上方的 **批量加入**，一次粘贴最多 12 条 `/status/<id>` 链接，逐条解析并追加。

---

## 🧪 测试

项目内置了覆盖端到端、单元和托管版本的测试套件。

### 需要先跑起本地服务（`npm run dev:server`）

```bash
npm run m0:check         # 加密中继 + 代理通道 + 电脑端配对
npm run m2:check         # 相关视频桥 + 队列控制 + 三种房间模式
npm run m0:extension     # 真实 computer.js 控制器（mock chrome + Node ws）
```

### 纯单元测试（不需要服务器）

```bash
npm run crypto:check           # 局域网 HTTP 加密回退互解
npm run queue:check            # 队列插入/锚点/去重/确定性顺序
npm run playback-sync:check     # 有界同步纠偏
npm run room-sync:check        # 同步协议 v2 / 恢复包
npm run sync-state:check       # 同步状态标签
npm run polling:check          # 轮询会话生命周期
npm run recommendation:check   # 推荐去重与计划
npm run library:check          # 账号资料（收藏/关键词/看过）
npm run settings:check         # 电脑端设置
npm run computer-settings:check
npm run bridge:check           # x.com 标签页桥自修复
npm run xapi:check             # queryId 查找耐改版
npm run m0:syndication         # syndication 解析（直接访问 X，不需要本地服务）
```

### 托管版本（自包含，起本地 D1）

```bash
npm run sites:check      # Worker 路由 + SQL + 轮询
npm run build
npm run dev:sites        # 预览 http://127.0.0.1:8787
```

对着预览跑完整 M2 套件：

```bash
SITES_MODE=1 BASE_URL=http://127.0.0.1:8787 AGENT_URL=http://127.0.0.1:8787/api npm run m2:check
```

还有几个脚本没接进 npm，直接跑：

```bash
node scripts/discovery-check.js       # 扩展发现流去重 / 洗牌
node scripts/playback-clock-check.js  # roomPositionMs
node scripts/interaction-check.js     # 队列准入 / 确认有效性
node scripts/node-signals-check.js    # 临时起服务验证信令限速
node scripts/seed-queue.js            # 建临时房间并写入 3 条密文条目，用于无扩展时检查队列 UI
```

---

## ☁️ 托管部署

托管版本（Cloudflare Sites + D1）是同一套前端的另一个运行时，不需要那三个端口：

```bash
npm run build         # 打包 Worker → dist/server/index.js（前端资源已内嵌）
npm run dev:sites     # 本地预览 http://127.0.0.1:8787
npm run start         # 或者：只跑 Node 服务端（需先 npm run build:web）
```

- 托管版的账号、房间、资料库、HTTPS 轮询传输、管理员接口等细节见 **[SITES-DEPLOYMENT.md](SITES-DEPLOYMENT.md)**。
- 改托管域名时运行：

  ```bash
  node scripts/configure-extension-origin.js https://你的域名
  ```

  它会同步更新扩展的 `host_permissions`、`externally_connectable` 和 `src/sites-origins.js`。

- 托管版没有 WebSocket：前端构建时设 `VITE_TRANSPORT=polling`，扩展在 `agentUrl` 是 `http(s)` 时自动切到 `PollingAgent`。

---

## ⚙️ 配置

### 前端（写到 `apps/web/.env.local`）

```bash
VITE_SERVER_URL=http://192.168.1.20:8080
VITE_AGENT_URL=ws://192.168.1.20:8081/agent
VITE_TRANSPORT=polling   # 可选：改用 HTTPS 轮询而非 Socket.IO
```

> `VITE_TRANSPORT=polling` 只对 **Worker 托管版**有效；Node 本地服务端没有实现 `/poll`、`/join`、`/messages` 等轮询端点（它只提供 Socket.IO）。

### 服务器

```bash
PORT=8080 AGENT_PORT=8081 npm run start
```

### 扩展

`manifest.json` 当前只请求 `storage`、`alarms`、`scripting` 三个权限，host 权限覆盖 X 相关域名、本地回环和当前托管 Site（详见 `apps/extension/manifest.json`）。

---

## 📜 协议要点

- **账号**：`POST /api/auth/login { username }` → `{ user, token }`；`GET /api/auth/me`。无密码，同名即同账号。预设电脑账号 `computer`（显示名"电脑"）在 Node 启动时预置，在托管版首次管理员登录时创建；它是唯一能配对扩展的账号，且不占观众座位。
- **房间**：`POST /api/rooms { mode: 'solo'|'shared'|'public', name? }`；`solo` 只允许房主与电脑账号进入。
- **加密**：32 字节随机房间密钥放 `#k=`，不发给服务器；`HKDF-SHA256(roomKey, salt=roomId, info="wt-room-v1")` 派生 → AES-256-GCM。
- **信封**（服务器可见的只有这个）：
  ```json
  {
    "v": 1, "roomId": "ABC234", "senderId": "c-...", "clientSeq": 42,
    "nonce": "base64url(12B)", "ciphertext": "base64url(...)",
    "seq": 7, "serverTime": 1760000000000
  }
  ```
- **AAD**：普通历史 `v1|roomId|senderId|clientSeq`；信令为 JSON 数组 `[1, roomId, senderId, clientSeq, "signal", slot, sessionId]`。
- **中继**：服务器只保存每房间最近 500 个密文信封；新加入者按 `seq` 重放、按 `senderId+clientSeq` 去重；房间连续 30 分钟无活动自动销毁。
- **信令**：`room:signal` 是独立的临时通道（`status`/`request`/`response` 三槽，TTL 10s，每槽 250ms 限速），不进历史日志。
- **事件溯源**：`item` / `queue:add` / `queue:set` / `queue:next` / `queue:prev` / `queue:jump` / `queue:edit` / `feed:*` / `search:*` / `recommend:*` / `seen:state` / `sync:*` 全部按 `seq` 确定性重放。

> 完整协议、模块职责与改代码指引见 **[ARCHITECTURE.md](ARCHITECTURE.md)**；改版前的设计说明在 [`README.design-backup.md`](README.design-backup.md)。

---

## 🛠️ 开发注意事项

1. **前端两种构建**：`npm run dev:web`（5173，实时）与 `npm run build:web`（→ `apps/web/dist`，8080 托管）。改完要在 8080 看到效果必须重新构建。
2. **shared 会被复制**：改 `packages/shared/src` 后跑 `npm run sync:shared`，否则扩展跑的仍是旧副本；`scripts/build-sites.js` 会自动同步。
3. **两套服务端实现**：`apps/server/src/index.js`（内存）与 `worker/index.js`（D1）是平行实现，互不 import。改协议常量/加密只改 shared；改路由、认证、房间规则要**两边都改**。差异清单见 ARCHITECTURE.md 第 9.5 节。
4. **扩展有两份 `BRIDGE_VERSION`**：`src/feed.js` 与 `content/feed.js` 必须同时改。
5. **不要给播放位置建 React state**：它每秒变化多次，走外部 store；进度条拖动只改 DOM。

---

## 🚧 M2 已知限制

- 相关视频 / 搜索依赖 X 的私有 GraphQL（`ImmersiveMedia`、`SearchTimeline`）与动态 queryId，X 改版后可能暂时失效。
- 必须有**一台**电脑在运行扩展、且浏览器里有已登录的 x.com 会话（扩展会自动静默补）。
- 公开房间**没有保密性**：知道房间号就能解密，仅供明确想要公开分享的场景使用。
- 账号**没有密码**：任何人输入同一个用户名都进入同一账号。用户名只用于标记，不是身份凭证。
- 账号与房间默认只存内存（Node），重启即清空；托管版本存 D1。
- 默认管理员口令 `admin` / `admin` 是占位符，公开部署前必须替换。
- 没有密钥轮换、成员移除、转发前向保密；局域网默认无 TLS，公网必须上 HTTPS/WSS。
- 应用层加密不改变这一点：ISP/网络审查者仍能看到 `video.twimg.com` 的域名、SNI 与视频流量。

---

## 🗺️ 路线图（M3）

- 用真实登录态验证 `ImmersiveMedia` 兼容路径；
- 把完整状态机抽到 `packages/shared` 便于单测；
- 服务器侧限流、消息大小/频率统计；
- 密钥轮换、成员移除、可选 HMAC join proof；
- 生产 TLS 反向代理与 Docker Compose；
- 手机实机、跨网络、长时播放 / 直链过期 / MV3 保活验证。

---

## 📄 许可

[MIT](LICENSE) © 2026 luoate

---

## 🙏 相关项目

- **[x-related-video-feed](https://github.com/THEYAKUZI/x-related-video-feed)** — 本项目最早就是从它改出来的：把 X 的"上滑看更多"相关视频流带到桌面端的一款免费浏览器扩展。它直接调用 X 私有的 `ImmersiveMedia` GraphQL 接口，并依赖你现有的 x.com 登录态。本项目的电脑端扩展沿用了它调用 `ImmersiveMedia`、签名 `x-client-transaction-id`、动态读取 X 前端 queryId / feature flags 的做法。

---

*最初的可运行骨架是按内部设计文档实现的；改版前的完整设计说明保存在 [`README.design-backup.md`](README.design-backup.md)。部署细节见 [`SITES-DEPLOYMENT.md`](SITES-DEPLOYMENT.md)，代码架构见 [`ARCHITECTURE.md`](ARCHITECTURE.md)。*
