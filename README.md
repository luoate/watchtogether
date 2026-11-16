<div align="center">

# 🍿 WatchTogether

> 跟朋友一起看 X 上的视频 —— 你的电脑负责解析，服务器只为你们当中转加密消息，视频直接从 CDN 流到你手机上。

一个电脑主机 + 任意多台设备，在同一个加密房间里连续观看 X（Twitter）视频。**一台电脑的 Chrome 扩展解析视频流，服务器只加密中继房间消息，所有设备直接播放 CDN 内容。**

[快速开始](#-快速开始) · [功能特性](#-功能特性) · [项目结构](#-项目结构) · [测试](#-测试) · [部署](#-部署) · [协议](#-协议要点)

<br>

<!-- badges -->
![Chrome MV3](https://img.shields.io/badge/Chrome%20Extension-MV3-blue?logo=googlechrome&logoColor=white)
![React 18](https://img.shields.io/badge/React-18-61dafb?logo=react&logoColor=white)
![Vite 6](https://img.shields.io/badge/Vite-6-646cff?logo=vite&logoColor=white)
![Express 5](https://img.shields.io/badge/Express-5-black)
![Socket.IO 4](https://img.shields.io/badge/Socket.IO-4-fff?logo=socket.io)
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

- **Node.js 22+**（需要全局 `fetch`、Web Crypto、`--watch`）
- **Chrome / Edge 116+**（MV3 module service worker）— 装扩展用
- 网络可达 `cdn.syndication.twimg.com` 和 `video.twimg.com`

### 1. 安装并启动

```bash
npm install
npm run dev
```

这会同时启动三个服务：

| 服务 | 地址 | 说明 |
| --- | --- | --- |
| 🌐 Web / Vite | `http://localhost:5173` | 绑定 `0.0.0.0`，手机可访问 |
| 📡 API / Socket.IO | `http://localhost:8080` | 房间与消息中继 |
| 🖥️ Agent 代理 | `ws://localhost:8081/agent` | 电脑端扩展的代理通道 |

只想起其中一个？

```bash
npm run dev:server   # 只启动 API / Socket.IO
npm run dev:web      # 只启动前端
```

### 2. 第一次跑通（两台浏览器起步）

1. 打开 `http://localhost:5173`，输入用户名登录（**没有密码**），选一种房间模式。
2. 电脑上用 **电脑** 账号登录，把扩展 ID 配对进"电脑端"卡片——一次性配对，之后常驻在线、自动接管所有房间。
3. 在电脑的 Chrome 里登录一次 <https://x.com/home>（之后不用一直开着，扩展会自动静默打开并按需复用）。
4. 用任一账号创建房间，粘贴一条推文链接，点 **解析并载入**。
5. 用另一台浏览器（或手机）打开带密钥的邀请链接，加入一起看。

> 💡 完整的步骤走查（含扩展加载、搜索、队列、批量加入）见下文 [▶️ 从零跑通](#-从零跑通单人看--多人一起看看这一节)。

---

## 🎯 功能特性

### 🗝️ 加密与隐私优先

- **端到端加密房间**：房间消息用 AES-256-GCM 加密，服务器只转发密文信封，**看不到任何明文**。
- **盲中继服务器**：不碰 X 视频、没有 Twitter 解析逻辑，也无法看到你的视频流量。
- **密钥在链接里**：房间密钥走 URL `#k=` 片段，不经过服务器；公开房间由房间号本地推导。
- **局域网自动回退**：`localhost`/HTTPS 走浏览器 Web Crypto，局域网 HTTP 自动切到纯 JS 加密（`@noble`），格式完全一致。

### 📺 三种房间模式

| 模式 | 谁能进 | 是否同步 | 首页列表 | 密钥来源 |
| --- | --- | --- | --- | --- |
| `solo` 单人 | 房主 + 电脑 | 否，一个人看 | 不列出 | 随机，`#k=`，本机另存 |
| `shared` 一起看 | 持有邀请链接者（最多 3 人） | ✅ | 不列出 | 随机，`#k=` |
| `public` 公开 | 知道房间号的人 | ✅ | 列出 | 由房间号本地推导 |

### 🧩 播放与队列

- **连续观看**：上一条 / 下一条 / 跳转 / 自动连播 / 预取；键盘方向键和按钮都能操作。
- **搜索即插队**：关键词搜索结果插到当前视频后面，不打断正在播放的内容。
- **一键入列**：播放控制栏 ✨ 按钮一键拉 6 条探索内容插到当前之后；"随机推荐"支持候选、全部入列；"收藏当队列"整体替换队列。
- **有界同步**：小偏差靠最多 ±6% 倍速追平，不跳帧不卡顿；超过阈值才硬 seek——目标是"看起来是一起看"，不是每一帧对齐。
- **全屏与防误触**：视频可全屏且保留控制条；手机触摸不当作切条/暂停。

### 🤖 电脑端常驻代理

- **一次配对，服务所有房间**：电脑端登记 P-256 公钥，网页把房间密钥安全包装给它，之后它自动接管一切。
- **技术栈**：公钥加密 + HKDF 派生 + AES-GCM，服务器只保存包装后的密文。
- **静默工作**：不开抢焦点的标签页，X 登录态按需后台复用；掉线/被回收也能自动恢复。

---

## 📁 项目结构

```
watchtogether/
├── apps/
│   ├── server/       Express 5 + Socket.IO 4 + ws 代理通道
│   │                 │  accounts.js  用户名账号
│   │                 └  library.js   账号资料库
│   ├── web/          React 18 + Vite —— 登录/房间 + 播放器 + 队列 + 发现面板
│   │                  favorites.js / topics.js / seen.js 数据模块
│   │                  library-sync.js 加密与账号库同步
│   └── extension/    Chrome MV3
│       ├── content/  x.com 内容脚本（ImmersiveMedia / SearchTimeline / xapi.js）
│       └── src/      Agent、computer 控制器、syndication、feed/discovery、seen、polling
├── worker/           Cloudflare Sites Worker + D1 盲中继（账号/房间/资料库/管理员）
├── drizzle/          D1 迁移：0001 账号 · 0002 房间模式 · 0003 电脑端 · 0004 管理员 · 0005 资料库
├── packages/
│   └── shared/       信封协议、Web Crypto、资料信封校验、Bloom 过滤器、轮询传输
├── scripts/          端到端 / 单元 / 托管版本测试搭建脚本
└── package.json      npm workspaces
```

---

## ▶️ 从零跑通

> 单人看 / 多人一起看，都从这个流程开始。

### 加载扩展

```bash
# 1. 打开 chrome://extensions
# 2. 打开右上角"开发者模式"
# 3. "加载已解压的扩展程序"，选择
C:\Users\admin\Desktop\videotogether\watchtogether\apps\extension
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

项目内置了覆盖端到端、单元和托管版本的完整测试套件：

```bash
# 端到端 + 扩展回归（需要先 npm run dev:server）
npm run m0:check         # 加密中继 + 代理通道 + 电脑端配对
npm run m2:check         # 相关视频桥 + 队列控制 + 三种房间模式
npm run m0:extension     # 真实 computer.js 控制器（mock chrome + Node ws）

# 单元测试（不需要服务器）
npm run queue:check      # 队列插入/锚点/去重/确定性顺序
npm run crypto:check     # 局域网 HTTP 加密回退互解
npm run bridge:check     # x.com 标签页桥自修复
npm run xapi:check       # queryId 查找耐改版
npm run library:check    # 账号资料（收藏/关键词/看过）
npm run recommendation:check  # 推荐去重与计划
npm run playback-sync:check   # 有界同步

# 托管版本（本地 D1）
npm run sites:check
npm run dev:sites        # 本地预览 http://127.0.0.1:8787
```

更多脚本见 `package.json`（`sync-state:check`、`room-sync:check`、`polling:check`、`settings:check`、`computer-settings:check`、`discovery-check`、`playback-clock-check` 等）。

> 手工走查辅助：`node scripts/seed-queue.js` 会建一个临时房间并写入 3 条密文条目，用它 + 房间链接即可在无扩展的情况下检查队列 UI。

---

## ☁️ 托管部署（Cloudflare Sites + D1）

同一套前端也能部署成托管版本，本地开发时不需要那三个端口：

```bash
npm run build         # 打包 Worker → dist/server/index.js（前端已内嵌）
npm run dev:sites     # 本地预览 http://127.0.0.1:8787
```

- 托管版本的账号、房间、资料库、HTTPS 轮询传输细节见 **[SITES-DEPLOYMENT.md](SITES-DEPLOYMENT.md)**。
- 改托管域名时运行 `node scripts/configure-extension-origin.js https://你的域名`，它会同步更新扩展的 `host_permissions`、`externally_connectable` 和站点来源。

---

## ⚙️ 配置

### 前端（写到 `apps/web/.env.local`）

```bash
VITE_SERVER_URL=http://192.168.1.20:8080
VITE_AGENT_URL=ws://192.168.1.20:8081/agent
VITE_TRANSPORT=polling   # 可选：改用 HTTPS 轮询而非 Socket.IO
```

### 服务器

```bash
PORT=8080 AGENT_PORT=8081 npm run start
```

### 扩展权限

`manifest.json` 当前只请求 `storage`、`alarms`、`scripting` 三个权限，host 权限覆盖 X 相关域名、本地回环和当前托管 Site（详见 `apps/extension/manifest.json`）。

---

## 📜 协议要点

- **账号**：`POST /api/auth/login { username }` → `{ user, token }`；`GET /api/auth/me`。无密码，同名即同账号。预设电脑账号 `computer` 在首次登录自动创建，且是唯一能配对扩展的账号。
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
- **中继**：服务器只保存每房间最近 500 个密文信封；新加入者按 `seq` 重放、按 `senderId+clientSeq` 去重；房间连续 30 分钟无活动自动销毁。
- **队列事件溯源**：`item` / `queue:add` / `queue:set` / `queue:next` / `queue:prev` / `queue:jump` / `queue:edit` / `feed:*` / `search:*` / `seen:state` 全部按 `seq` 确定性重放。

> 更多协议细节、信封格式与事件定义见原设计文档（`.design-backup.md`）。

---

## 🚧 M2 已知限制

- 相关视频 / 搜索依赖 X 的私有 GraphQL（`ImmersiveMedia`、`SearchTimeline`）与动态 queryId，X 改版后可能暂时失效。
- 必须有**一台**电脑在运行扩展、且浏览器里有已登录的 x.com 会话（扩展会自动静默补）。
- 公开房间**没有保密性**：知道房间号就能解密，仅供明确想要公开分享的场景使用。
- 账号**没有密码**：任何人输入同一个用户名都进入同一账号。用户名只用于标记，不是身份凭证。
- 账号与房间默认只存内存（Node），重启即清空；托管版本存 D1。
- 没有密钥轮换、成员移除、转发前向保密；局域网默认无 TLS，公网必须上 HTTPS/WSS。
- 应用层加密不改变这一点：ISP/网络审查者仍能看到对 `video.twimg.com` 的域名、SNI 与视频流量。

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

*最初的可运行骨架是按内部设计文档实现的；改版前的完整设计说明保存在 [`README.design-backup.md`](README.design-backup.md)。部署细节见 [`SITES-DEPLOYMENT.md`](SITES-DEPLOYMENT.md)。*