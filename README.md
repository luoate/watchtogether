<div align="center">

# 🍿 WatchTogether

普通账号登录后直接单人观看，播放进度和队列保存在当前设备。分享邀请后，第一位朋友接受时才建立多人房间。电脑端负责找片，各设备直接连接视频平台播放。

[界面截图](#界面截图) · [快速开始](#-快速开始) · [架构](#-架构) · [功能特性](#-功能特性) · [项目结构](#-项目结构) · [测试](#-测试) · [托管部署](#-托管部署) · [协议](#-协议要点)

<br>

<!-- badges -->
![Chrome MV3](https://img.shields.io/badge/Chrome%20Extension-MV3-blue?logo=googlechrome&logoColor=white)
![React 18](https://img.shields.io/badge/React-18-61dafb?logo=react&logoColor=white)
![Vite 6](https://img.shields.io/badge/Vite-6-646cff?logo=vite&logoColor=white)
![Cloudflare Worker](https://img.shields.io/badge/Cloudflare-Worker%20%2B%20D1-f38020?logo=cloudflare&logoColor=white)
![Node 22.13+](https://img.shields.io/badge/Node-22.13%2B-339933?logo=node.js&logoColor=white)
![端到端加密](https://img.shields.io/badge/端到端加密-AES--256--GCM-25c2a0)
![路线图](https://img.shields.io/badge/路线图-M2--%3E--M3-orange)

</div>

---

## 界面截图

| 单人观看播放页 | 多人房间找片面板 |
| :---: | :---: |
| <img src="docs/screenshots/solo-room.webp" width="300" alt="手机播放页，顶部有邀请一起看入口，底部可调进度或打开待播队列"> | <img src="docs/screenshots/room-discovery.webp" width="300" alt="多人房间的找片面板，已选哔哩哔哩，可按关键词搜索或将推荐视频加入待播"> |

## 视频站点与电脑端配置

打开本机控制台，在首页「各网站配置」选择站点。Chrome 扩展里可展开「分站点设置与片单 · 登录与授权」。每个站点可以单独开关，设置探索关键词、手动推荐条数和自动补片条数。留空时沿用通用值。同一电脑账号的解析端共用这些设置。

| 站点 | 找片方式 | 多人播放 |
| --- | --- | --- |
| X、YouTube | 完整链接、关键词搜索、推荐 | 同步选片与进度 |
| PeerTube | 从 Framatube、TILvids、peertube.tv 选择搜索实例，也可填片单 | 同步选片与进度 |
| 哔哩哔哩 | 完整播放页链接、本站片单、电脑端 daemon 已登录账号的首页推荐 | 同步选片，各自控制进度 |
| 抖音 | 完整播放页链接、本站片单、电脑端 daemon 已登录账号的首页推荐 | 同步选片，各自控制进度 |
| TikTok | 完整视频链接、本站片单 | 同步选片与进度 |
| Twitch | 录像和 Clips 链接、本站片单。服务端可按频道搜索录像 | 录像同步进度，Clips 同步选片 |
| Vimeo | 公开或带分享哈希的视频链接、本站片单。服务端可按关键词搜索 | 同步选片与进度 |

片单每行一个完整播放页链接，可在空格后填写标题或关键词。搜索会匹配标题，推荐和自动补片也会使用片单。

在「各网站配置」选择站点，点击「登录」并在弹出的 Edge 或 Chrome 窗口完成登录。下次点「打开并检查登录状态」即可使用同一份浏览器资料。电脑端为各站点分别保存浏览器资料，PeerTube 按实例分开。房间成员在各自的浏览器登录。

在电脑端选择哔哩哔哩时，完成扫码或网页登录后，请保持专用窗口打开，直到控制台显示「已登录 · 哔哩哔哩已确认」。旧版已经登录过可点「打开并检查登录状态」，沿用同一份本机浏览器资料。关闭窗口或重启服务后，控制台显示上次核验结果及时间。网络异常时会提示暂时无法核验，并在窗口打开期间重试。

YouTube 检查原站页面的登录标记或账号控件。抖音、TikTok、Twitch、Vimeo 和 PeerTube 根据原站页面显示的账号控件判断状态。若提示「暂未识别」，可完成原站提示的验证，展开账号菜单并保持窗口打开。X 的登录入口用于配置电脑端的解析账号。Chrome 扩展里的站点登录入口使用安装扩展的浏览器。

哔哩哔哩或抖音核验成功后，在用户端「找片」选中对应站点，再点「账号首页推荐」。daemon 从已登录账号的推荐页读取作品。若抖音提示暂未显示推荐视频，请在该专用窗口打开推荐页，等作品卡片出现后重试。关键词搜索匹配配置的片单。

播放页可隐藏简介、全屏、收藏或关注作者。哔哩哔哩首页推荐的视频可直接打开 UP 主空间。提供可选清晰度的播放器默认选 1080p 以内的最高档；若所有档位都超过 1080p，选最低可用档。哔哩哔哩和 YouTube 等由原站控制清晰度。

本机控制台从「各网站配置」进入登录或片单编辑。「推荐与房间」管理跨站默认值，「本机服务」管理连接和代理，「运行诊断」查看房间、引擎和日志。首次未配对时也可先启动控制台登录视频站点。

Twitch 和 Vimeo 还可以配置本机在线搜索授权。Twitch 填应用 Client ID 和 App Access Token，Vimeo 填有公开搜索权限的 Access Token。点击「验证并保存凭据」后，当前解析端即可使用。凭据单独保存在这台电脑的解析端。Node 服务也支持环境变量 WT_TWITCH_CLIENT_ID、WT_TWITCH_APP_TOKEN 和 WT_VIMEO_ACCESS_TOKEN。本机保存的凭据优先，移除后恢复使用可用的环境变量。播放取决于作品本身的嵌入权限和观看地区。

下图是电脑端选择 Twitch 后的登录和搜索授权入口，凭据栏为空。

![电脑端的 Twitch 分站点设置，包含原站登录、搜索凭据验证、推荐条数和片单](docs/screenshots/site-access.png)

## ✨ 为什么是 WatchTogether？

大部分"一起看"方案都要你把整台机器的屏幕共享出来，或把视频流量经一台服务器转发——又慢又费带宽。WatchTogether 反过来拆掉这条链路：

- **电脑负责解析**：装一个 Chrome 扩展（或跑 `apps/daemon`），用你自己的 X 登录态解析视频（含相关视频、关键词搜索），解析结果以加密条目传进房间。
- **服务器只当中转**：只负责加密消息的盲中继，**永远看不到明文，也不碰任何 X 视频内容**。
- **手机直接播放**：每台设备各自向 `video.twimg.com` 直接请求视频流，服务器和电脑都不挡在你和 CDN 中间。

一行命令，几台设备，一起刷不完的列表。

---

## 🚀 快速开始

### 环境要求

- **Node.js 22.13+**（需要全局 `fetch`、Web Crypto、`node --watch`、以及本地 D1 用的 `node:sqlite`）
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

`npm run dev` 会同时起 **两个进程、两个端口**：

| 服务 | 地址 | 说明 |
| --- | --- | --- |
| 🌐 Web / Vite | `http://localhost:5173` | 绑定 `0.0.0.0`，同一局域网的手机可直接访问 |
| 📡 API | `http://127.0.0.1:8787` | 直跑 `worker/index.js` + 本地 D1（`node:sqlite`） |

Vite 把 `/api` 代理到 8787，所以浏览器里前后端同源；扩展直连 `http://127.0.0.1:8787/api`。

只想起其中一个：

```bash
npm run dev:api      # 只启动 API（worker 源码 + 本地 D1，端口 8787）
npm run dev:web      # 只启动前端（Vite）
```

> 本地开发的 API 就是这个仓库唯一部署的服务端：`worker/index.js`。没有另一套 Node 服务端，也不需要先 build。本地数据存在 `.sites-local/watchtogether.sqlite`，删掉即可重置。

### 3. 第一次跑通（两台浏览器起步）

1. 打开 `http://localhost:5173`，点登录页的 **管理员入口**（`admin` / `admin`）以预设的 **电脑端** 账号登录；在管理台先给每位观众建一个普通账号（登录不会自动建号）。
2. 在主页"电脑端"卡片里填入扩展 ID 完成配对——一次性配对，之后常驻在线、自动接管所有房间。不想装扩展的话，也可以用 `apps/daemon` 的本地控制台完成同样的配对（见[电脑端后台服务](#-电脑端后台服务可选)）。
3. 在电脑的 Chrome 里登录一次 <https://x.com/home>（之后不用一直开着，扩展会自动静默打开并按需复用）。
4. 退出管理员，用普通账号登录后直接观看。在「找片」粘贴视频链接或选择推荐，将视频加入待播。
5. 点「邀请一起看」分享链接。在另一台浏览器或手机用不同账号打开并接受邀请。此时创建多人房间，两边接上同一条视频和待播队列。

> 💡 完整的步骤走查（含扩展加载、搜索、队列、批量加入）见下文 [▶️ 从零跑通](#-从零跑通)。

---

## 🏗️ 架构

```mermaid
flowchart LR
  subgraph 观众设备["手机 / 平板 / 另一台电脑"]
    W["Web 客户端 (React)<br/>加解密 · 队列 · 播放同步"]
  end
  subgraph 电脑主机["一台装着扩展的电脑"]
    E["电脑端解析<br/>Chrome 扩展 或 Node 后台服务"]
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
| 电脑端（扩展 / daemon） | 解析推文 → 直链，签 GraphQL 请求 | 播放、存消息 |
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

| 创建时的选项 | 内部 `mode` | 谁能进 | 是否同步 | 首页列表 | 密钥来源 |
| --- | --- | --- | --- | --- | --- |
| 私人房间 | `solo` | 房主 + 电脑端 | 否，一个人看 | 不列出 | 随机，`#k=` |
| 一起看 | `shared` | 持有邀请链接者（最多 3 人） | ✅ | 不列出 | 随机，`#k=` |
| 公开房间 | `public` | 知道房间号的人 | ✅ | 列出 | 由房间号本地推导 |

### 🖥️ 两种房间界面

同一份房间状态，两套外壳，随时切换且不打断播放：

| 界面 | 地址 | 长什么样 |
| --- | --- | --- |
| 剧场界面（默认） | `/s/<房间号>` | 手机竖屏是一条可上下滑动的视频流，桌面是播放器 + 队列 dock + 侧栏面板 |
| 经典界面 | `/r/<房间号>?view=classic` | 播放器在上、面板在下的传统布局 |

- 在播放器「更多」菜单里切换，选择按房间记在 `wt:room-view:<房间号>`；只记住显式选择，没选过的一律是剧场界面。
- 链接里带 `?view=classic` / `?view=stage` 可以绕过本机偏好，强制某一种界面。
- 剧场界面在桌面还有**沉浸模式**：隐藏顶栏和侧栏，需要时再临时把侧栏拉出来。

### 🧩 播放与队列

- **连续观看**：上一条 / 下一条 / 跳转 / 自动连播 / 预取；键盘方向键和按钮都能操作。播到队列末尾会停在最后一帧，而不是跳回开头。
- **搜索即插队**：关键词搜索结果插到当前视频后面，不打断正在播放的内容。
- **一键入列**：播放控制栏 ✨ 按钮一键拉 6 条探索内容插到当前之后；“视频推荐”支持单条或整批加入待播。单人混合推荐会参考近期收藏，把匹配的已存关键词与熟悉作者适度提前；多人房由观众挑选入队；"收藏当队列"整体替换队列。
- **有界同步**：小偏差靠最多 ±6% 倍速追平，不跳帧不卡顿；超过阈值才硬 seek——目标是"看起来是一起看"，不是每一帧对齐。时钟用多次 `/api/time` 往返里 RTT 最小的一次估算，进房先连发几个 ping 预热，跨网络的设备也能尽快对齐。
- **后台预热**：下一条视频在当前片子播到一定进度后开始缓冲；网络够快（非 Save-Data、4G 及以上）时再往后多预热一条，连续快进时少等一会儿。
- **两种全屏**：
  - **全屏**（四角箭头）：页面全屏并把其他栏收起来；浏览器不允许整页全屏时，退化成只隐藏界面的"影院"覆盖层。桌面和 Android 都走这个。
  - **系统全屏**（画中画图标，仅 iOS Safari）：调用 `video.webkitEnterFullscreen()`，进入 iOS 原生播放器——这才是切到别的 App 时能出现悬浮小窗的那条路。在系统全屏里按暂停/播放会同步给整个房间。
- **常驻控制栏**：播放控制条默认常驻；点视频画面可隐藏/再次点开。

### 💬 房间聊天与在线状态

- **加密聊天**：聊天和播放、队列事件走同一条信封通道，服务器看到的同样只有密文。
- **失败可重发**：消息没发出去时原文保留在输入区上方，点「重发」直接再试一次，不用重新输入。
- **在线状态**：参与者通过 `status` 信令上报播放/缓冲/静音等状态，成员菜单和顶部胶囊能看出谁在线、谁在缓冲。

### 🤖 电脑端常驻代理

- **一次配对，服务所有房间**：电脑端登记 P-256 公钥，网页把房间密钥安全包装给它，之后它自动接管一切。
- **技术栈**：ECDH P-256 + HKDF 派生 + AES-GCM，服务器只保存包装后的密文。
- **静默工作**：不开抢焦点的标签页，X 登录态按需后台复用；掉线/被回收也能自动恢复。

### 🖧 电脑端后台服务（可选）

Chrome 扩展不是唯一选择：`apps/daemon` 是一个纯 Node 后台服务，做同样的事，但平时不占用浏览器进程。

- **零浏览器常驻**：常规情况直连 X（内存约 40–60 MB），只在登录和遇到风控兜底时才用 CDP 调起系统里的 Chrome / Edge。
- **一个可执行目录**：`npm run daemon:build` 打包到 `dist/daemon`，内联 `@wt/shared` 与 `@wt/agent-core`，不需要 `node_modules`。
- **本地控制台**：`127.0.0.1:4319` 上查看配置、Cookie 状态、引擎与日志，支持安装成 Windows 登录自启任务。
- 与扩展共用 `packages/agent-core` 的房间调度逻辑，服务端协议零改动。

```bash
npm run daemon:build                 # 打包到 dist/daemon
node apps/daemon/bin/wt-daemon.js init      # 交互式初始化
node apps/daemon/bin/wt-daemon.js start     # 前台运行 + 本地控制台
node apps/daemon/bin/wt-daemon.js stop      # 经本地控制台停止正在运行的实例
```

### 👤 账号与资料库

- 用户名登录，**无密码**（用户名是标签不是凭证）；管理员入口 `admin` / `admin` 进入电脑端账号。
- 收藏、发现关键词、"看过"记录归属账号而非房间，跨设备同步。
- 资料库同样加密后上传，服务器只存密文（见 `SITES-DEPLOYMENT.md` 的说明：这里的固定密钥是混淆，不是保密）。

---

## 📁 项目结构

```
watchtogether/
├── apps/
│   ├── web/             React 18 + Vite
│   │   └── src/
│   │       ├── App.jsx            登录 / 首页 / 房间外壳
│   │       ├── room/              房间状态：hooks、事件分发、播放引擎、面板组件
│   │       │   ├── useRoomLifecycle.js   连接、轮询、信封重放与恢复
│   │       │   ├── usePlaybackEngine.js  播放状态、纠偏、暂停/播放
│   │       │   ├── handlers.js           按 seq 确定性重放各类事件
│   │       │   └── components/           Player、队列、聊天、设置等面板
│   │       ├── stage/             剧场界面的滑动、布局与空闲计时
│   │       ├── playback-sync.js   播放纠偏
│   │       ├── room-sync.js       同步协议 v2
│   │       ├── queue.js           队列纯函数
│   │       └── styles.css
│   ├── extension/       Chrome MV3（computer 账号的解析端）
│   │   ├── content/     x.com 内容脚本（ImmersiveMedia / SearchTimeline / xapi.js）
│   │   └── src/         computer 控制器、feed/discovery、syndication、polling
│   └── daemon/          电脑端 Node 后台服务（扩展的替代方案，本地控制台 + CDP）
├── worker/              Cloudflare Worker + D1 盲中继（唯一服务端，本地直接跑）
├── drizzle/             D1 迁移 0000–0008
├── packages/
│   ├── shared/          信封协议、Web Crypto、computer 密钥、推荐、seen、轮询传输
│   └── agent-core/      房间调度（RoomAgent / computer 控制器），扩展与 daemon 共用
├── scripts/             构建 / 本地 API 与托管模拟 / 验证脚本
├── ARCHITECTURE.md      架构说明（改代码前先读）
└── package.json         npm workspaces
```

> 注意：`packages/shared` 里有 7 个文件会被 `npm run sync:shared` **逐字复制**进扩展（`agent-settings`、`computer → computer-key`、`crypto`、`follows`、`polling`、`recommendation`、`seen`），`packages/agent-core` 也会被复制到 `apps/extension/src/agent-core/`（只改写 import 路径）。扩展没有打包器，跑的是副本；daemon 直接用 npm 包，不受影响。改完记得同步，细节见 ARCHITECTURE.md。

---

## ▶️ 从零跑通

普通账号默认在当前设备单人观看。生成邀请链接后可以继续看，待接受的邀请有效期为 24 小时。朋友接受时才创建私密多人房。对支持进度控制的视频，还会带上当前播放位置。旧私人房间的链接可继续使用。

已配对的新版电脑端会提前为 X 备好首播视频。在 X 或混合来源下，本机待播队列为空时会直接取出最多 4 条，第一条载入播放器，其余进入待播。取走的视频由电脑端后台补充。在本机控制台「各网站配置 → X」可查看剩余视频和补片状态。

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
https://x.com/xxx/status/1111111111111111111/video/1
```

带 `/video/1` 后缀、分享出来的 `?s=20` 参数都能识别。扩展优先用已登录的 x.com 标签页走 `TweetResultByRestId` GraphQL 解析；标签页不可用或被 X 拒绝时，再回退到公开的 syndication 接口。

### 批量加入

点击队列上方的 **批量加入**，一次粘贴最多 12 条 `/status/<id>` 链接，逐条解析并追加。

---

## 🧪 测试

项目内置了覆盖端到端、单元和托管版本的测试套件。

### 需要先跑起本地 API（`npm run dev:api`，默认 8787）

```bash
npm run m0:check         # 加密中继 + 代理通道 + 电脑端配对
npm run m2:check         # 相关视频桥 + 队列控制 + 三种房间模式
npm run m0:extension     # 真实 computer.js 控制器（mock chrome + 轮询 agent）
npm run signals:check    # 信令身份/限速/TTL（自带进程内 Worker，不需要先起 API）
```

以上脚本都接受 `BASE_URL`（默认 `http://127.0.0.1:8787`）。

### 纯单元测试（不需要服务器）

```bash
npm run crypto:check            # 局域网 HTTP 加密回退互解
npm run queue:check             # 队列插入/锚点/去重/确定性顺序
npm run playback-sync:check     # 有界同步纠偏
npm run room-sync:check         # 同步协议 v2 / 恢复包
npm run sync-state:check        # 同步状态标签
npm run polling:check           # 轮询会话生命周期
npm run recommendation:check    # 推荐去重与计划
npm run library:check           # 账号资料（收藏/关键词/看过）
npm run follows:check           # 关注列表归一化与增量判断
npm run settings:check          # 电脑端设置
npm run computer-settings:check
npm run bridge:check            # x.com 标签页桥自修复
npm run xapi:check              # queryId 查找耐改版
npm run m0:syndication          # syndication 解析（直接访问 X，不需要本地服务）
```

### 电脑端后台服务（daemon / agent-core）

```bash
npm run agent-core:check     # RoomAgent + 关注流 + 房间服务，跑在假 socket 上
npm run daemon:check         # Cookie、签名、引擎降级、HTTP 传输
npm run daemon-admin:check   # 本地控制台、请求防护、日志脱敏、自启任务
npm run daemon:build         # 打包到 dist/daemon
```

### Worker（自包含，进程内起本地 D1）

```bash
npm run sites:check      # Worker 路由 + SQL + 轮询
npm run build
npm run dev:sites        # 预览生产 bundle：http://127.0.0.1:8787
```

对着预览跑完整 M2 套件（和对着 `dev:api` 跑法一样，只是地址相同）：

```bash
BASE_URL=http://127.0.0.1:8787 npm run m2:check
```

还有几个脚本没接进 npm，直接跑：

```bash
node scripts/discovery-check.js       # 扩展发现流去重 / 洗牌
node scripts/playback-clock-check.js  # roomPositionMs
node scripts/interaction-check.js     # 队列准入 / 确认有效性
node scripts/seed-queue.js            # 建临时房间并写入 3 条密文条目，用于无扩展时检查队列 UI
```

---

## ☁️ 托管部署

服务端只有这一套：Cloudflare Worker + D1。本地开发跑的是同一份 `worker/index.js`，托管部署只是把它换成真实的 D1 和域名：

```bash
npm run build         # 打包 Worker → dist/server/index.js（前端资源已内嵌）
npm run dev:sites     # 本地预览生产 bundle：http://127.0.0.1:8787
```

- 托管版的账号、房间、资料库、HTTPS 轮询传输、管理员接口等细节见 **[SITES-DEPLOYMENT.md](SITES-DEPLOYMENT.md)**。
- 改托管域名时运行：

  ```bash
  node scripts/configure-extension-origin.js https://你的域名
  ```

  它会同步更新扩展的 `host_permissions`、`externally_connectable` 和 `src/sites-origins.js`。

- 传输层只有 HTTPS 轮询：网页同源请求 `/api/*`，扩展在 `agentUrl` 是 `http(s)` 时自动用 `PollingAgent`。没有 WebSocket。

---

## ⚙️ 配置

### 前端（写到 `apps/web/.env.local`）

```bash
# 可选。默认用 location.origin：开发时 Vite 会把 /api 代理到 127.0.0.1:8787
VITE_SERVER_URL=http://192.168.1.20:8787
```

`AGENT_URL` 由 `SERVER_URL` 推导为 `<origin>/api`，不再单独配置。

### 本地 API

```bash
API_PORT=8787 API_DB=.sites-local/watchtogether.sqlite npm run dev:api
```

### 扩展

`manifest.json` 当前只请求 `storage`、`alarms`、`scripting` 三个权限，host 权限覆盖 X 相关域名、本地回环和当前托管 Site（详见 `apps/extension/manifest.json`）。

---

## 📜 协议要点

- **账号**：`POST /api/auth/login { username }` → `{ user, token }`；`GET /api/auth/me`。无密码，同名即同账号，但账号必须先由管理员通过 `POST /api/admin/users` 创建。预设电脑账号 `computer`（显示名"电脑"）在管理员首次登录时创建；它是唯一能配对扩展的账号，且不占观众座位。
- **房间**：`POST /api/rooms { mode: 'solo'|'shared'|'public', name? }`，默认 `solo`，允许房主与电脑账号进入。房主可用 `PATCH /api/rooms/:id { mode: 'shared' }` 原地开启多人邀请。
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
- **中继**：服务器只保存每房间最近 1000 个密文信封（单个 ≤ 64 KB）；新加入者按 `seq` 重放、按 `senderId+clientSeq` 去重；房间连续 30 分钟无活动自动销毁。
- **信令**：`room:signal` 是独立的临时通道（`status`/`request`/`response` 三槽，TTL 10s，每槽 250ms 限速），不进历史日志。
- **事件溯源**：`chat` / `playback` / `item` / `queue:*` / `feed:*` / `search:*` / `recommend:*` / `follow:*` / `seen:state` / `sync:*` 全部按 `seq` 确定性重放；电脑端解析结果（`agent:*`）也以同样方式回填。

> 完整协议、模块职责与改代码指引见 **[ARCHITECTURE.md](ARCHITECTURE.md)**；改版前的设计说明在 [`README.design-backup.md`](README.design-backup.md)。

---

## 🛠️ 开发注意事项

1. **只有一份前端构建**：`npm run dev:web`（5173，Vite 热更新，`/api` 代理到 8787）；需要单端口产物时 `npm run build`（或只构建前端 `npm run build:web`）生成 `dist/`，用 `npm run dev:sites` 预览。
2. **shared / agent-core 会被复制**：改 `packages/shared/src` 或 `packages/agent-core/src` 后跑 `npm run sync:shared`，否则扩展跑的仍是旧副本；`scripts/build-sites.js` 会自动同步。
3. **只有一套服务端**：`worker/index.js`。改协议常量/加密在 `packages/shared`；改路由、认证、房间规则只改 Worker 和 D1 迁移，本地与托管同时生效。
4. **扩展有两份 `BRIDGE_VERSION`**：`src/feed.js` 与 `content/feed.js` 必须同时改。
5. **不要给播放位置建 React state**：它每秒变化多次，走外部 store；进度条拖动只改 DOM。
6. **本地房间是轮询的**：消息最多 1 秒延迟，和生产一致，不要按"瞬时"去设计交互。
7. **剧场界面的样式全部挂在 `.stage-shell` 下**：经典界面复用同一套组件，改样式时先确认作用域，别让两边互相污染。
8. **播放事件也会反向影响房间**：`<video>` 的 `pause` / `play` 既可能来自我们自己的代码，也可能来自 iOS 系统播放器；判断"这是不是用户意图"要用 `selfPauseAtRef` / `selfPlayAtRef` 时间戳，而不是事件本身。

---

## 🚧 M2 已知限制

- 相关视频 / 搜索依赖 X 的私有 GraphQL（`ImmersiveMedia`、`SearchTimeline`）与动态 queryId，X 改版后可能暂时失效。
- 必须有**一台**电脑在运行解析端：装了扩展的浏览器里要有已登录的 x.com 会话（扩展会自动静默补），或者跑着 daemon 并保存了 Cookie。
- **系统全屏只在 iOS Safari 出现**：其他浏览器没有这条 API，只能走页面全屏（隐藏界面），也不会出现系统级的悬浮小窗。
- 页面全屏被拒时的「影院」覆盖层只是页面内的效果，不是浏览器全屏；它照样收起其他栏，按 Esc 或再点一次即可退出。
- 公开房间**没有保密性**：知道房间号就能解密，仅供明确想要公开分享的场景使用。
- 账号**没有密码**：任何人输入同一个用户名都进入同一账号。用户名只用于标记，不是身份凭证。
- 账号与房间存在 D1；本地开发用的是 `.sites-local/watchtogether.sqlite`，删掉即可重置。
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
- 手机实机、跨网络、长时播放 / 直链过期 / MV3 保活验证；
- iOS 系统全屏切到后台时的暂停语义（目前系统暂停会被当成用户暂停同步给房间）。

---

## 📄 许可

[MIT](LICENSE) © 2026 luoate

---

## 🙏 相关项目

- **[x-related-video-feed](https://github.com/THEYAKUZI/x-related-video-feed)** — 本项目最早就是从它改出来的：把 X 的"上滑看更多"相关视频流带到桌面端的一款免费浏览器扩展。它直接调用 X 私有的 `ImmersiveMedia` GraphQL 接口，并依赖你现有的 x.com 登录态。本项目的电脑端扩展沿用了它调用 `ImmersiveMedia`、签名 `x-client-transaction-id`、动态读取 X 前端 queryId / feature flags 的做法。

---

*最初的可运行骨架是按内部设计文档实现的；改版前的完整设计说明保存在 [`README.design-backup.md`](README.design-backup.md)。部署细节见 [`SITES-DEPLOYMENT.md`](SITES-DEPLOYMENT.md)，代码架构见 [`ARCHITECTURE.md`](ARCHITECTURE.md)。*
