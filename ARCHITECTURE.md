# WatchTogether 架构说明

写给要在这个仓库里改代码的人。README 讲"怎么用"，这里讲"代码是怎么搭起来的、改一个功能该动哪里"。

先读第 2、3 节（运行时拓扑 + 加密信封），那是理解其余部分的前提。第 10 节是速查表，改东西之前可以先翻。

---

## 0. 一句话版本

一个**端到端加密的盲中继**：浏览器用 URL `#` 片段里的 32 字节房间密钥把消息加密，服务器只按 `seq` 存储和转发不透明信封、从不解密。视频不经过服务器——Chrome 扩展用 `x.com` 的会话帮房间把推文解析成直链，播放器直接拉 `video.twimg.com`。

---

## 1. 仓库地图

npm workspaces 单仓库，根目录 `watchtogether-m0`。

```
apps/
  server/        Node 本地版服务端：Express 5 + Socket.IO 4 + ws（端口 8080 / 8081）
  web/           React 18 + Vite 前端（房间、播放器、队列、发现、管理台）
  extension/     Chrome MV3 扩展：computer 账号的解析端
packages/
  shared/        协议常量、加密、信封校验、轮询传输、共享算法（@wt/shared）
worker/          Cloudflare Worker 版服务端（托管部署用，单文件）
drizzle/         D1 迁移 0000–0007
scripts/         构建、本地托管模拟、以及一批 *:check 验证脚本
```

关键事实：

- **同一个产品有两套服务端实现**：`apps/server/src/index.js`（内存版，本地开发）和 `worker/index.js`（D1 版，托管）。路由和规则是镜像的，改协议行为时**两边都要改**（见 9.5）。
- 前端只有一套。本地开发走 Socket.IO，托管构建走 HTTP 长轮询，差别被 `transport.js` 藏起来了。
- `packages/shared` 不是唯一真相源——其中 6 个文件会被**逐字复制**进扩展（见 6.1）。改了 shared 必须 `npm run sync:shared`。

---

## 2. 运行时拓扑

### 2.1 本地开发（`npm run dev`）

```
浏览器 (localhost:5173, Vite)
   │  Socket.IO  ───────────────►  服务端 :8080  (Express + Socket.IO)
   │  HTTP /api/* ─────────────►    同上，同时托管 apps/web/dist
   │                                 │
Chrome 扩展 (computer)  ◄── ws :8081 ┘  (Agent 通道：解析请求/结果)
   │  GraphQL / 会话
   ▼
x.com
```

- 端口：`8080` 房间 API + 静态资源，`8081` 扩展的 agent WebSocket。
- `npm run dev` 用 `concurrently` 同时起 server 和 web；Vite 在 5173，`config.js` 会自动把手写地址指到 `localhost:8080`。
- 生产形态下 server 直接托管 `apps/web/dist`，**所以前端改动必须 `npm run build:web` 才会在 8080 生效**。看 5173 是看不到 dist 的，这两个是不同的东西。

### 2.2 托管部署（Cloudflare Sites + D1）

```
浏览器 ──HTTPS 轮询──►  Cloudflare Worker (dist/server/index.js)
                          ├─ /api/*  → worker/index.js（D1）
                          └─ 其余    → 内嵌的静态资源表（apps/web/dist）
Chrome 扩展 ──HTTPS 轮询──┘   （agentUrl 是 http(s) 时自动切 PollingAgent）
```

- 单一 Worker 产物，无 Durable Object / KV / R2 / WebSocket；唯一状态存储是 D1（`env.DB`）。
- 没有常驻进程，房间期清理是惰性的（每个 isolate 里节流触发），不是 `setInterval`。
- 本地可跑：`npm run build` → `npm run dev:sites`（`127.0.0.1:8787`，用 `node:sqlite` 模拟 D1）。详见 `SITES-DEPLOYMENT.md`。

### 2.3 传输层的选择

| 场景 | 前端入口 | 服务端对应 |
|---|---|---|
| 本地 dev / 自托管 | `socket.io-client` | Socket.IO 事件 |
| 托管构建 | `pollingRoom()`（Socket.IO 形状的适配器） | `GET /api/rooms/:id/poll` |
| 扩展本地 | `RoomAgent` 的 WebSocket | `ws://…/agent` |
| 扩展托管 | `PollingAgent` | `/api/rooms/:id/*` |

`apps/web/src/transport.js` 只做一件事：`VITE_TRANSPORT === 'polling'` 就返回 `pollingRoom`，否则 `io()`。两者暴露同一套 `on/off/emit`，所以**上层的 `useRoomLifecycle` 完全不需要知道自己在哪种传输上**。

---

## 3. 加密与信封协议（核心）

这是本项目最需要先理解的一层。协议实现集中在 `packages/shared/src/crypto.js` + `protocol.js`。

### 3.1 房间密钥

- 建房时 `generateRoomKey()` 生成 32 字节随机值，base64url 成 43 字符，放进邀请链接的 **`#k=` 片段**。
- 片段**永远不会发给服务器**（浏览器不发 `#` 之后的内容），服务器日志里也看不到。没有密钥的人访问 `/r/ABCDEF` 只能看到"需要房间密钥"。
- 服务器只存房间 ID、所有者令牌哈希、以及（可选的）被公钥包裹的房间密钥副本——用于让 computer 账号解包，见 8.3。

### 3.2 密钥派生与 AEAD

```js
HKDF-SHA256(roomKey, salt = roomId, info = "wt-room-v1") → AES-256-GCM 密钥
```

`createCipher(roomKeyB64, roomId)` 返回 `{ seal, open }`。关键点：

- **AAD 绑定上下文**，防止信封被搬到别的房间/别的发送者/别的序号上重放：
  - 普通历史：`"v1|{roomId}|{senderId}|{clientSeq}"`
  - 信令：JSON 数组 `[1, roomId, senderId, clientSeq, "signal", slot, sessionId]`
- nonce 每次随机 12 字节，随信封明文传输（GCM 不需要保密 nonce，但**绝不能重用**）。
- 明文是一个 JSON 事件对象，形状 `{ type, ... }`，`type` 取自 `MSG`。

`apps/web/src/crypto.js` 在**非安全上下文**（局域网 `http://192.168.x.x`，没有 `crypto.subtle`）时切到 `@noble` 实现，线格式逐字节一致。改动加密代码必须保持这个兼容。

### 3.3 信封（服务器看到的东西）

```json
{
  "v": 1,
  "roomId": "ABCDEF",
  "senderId": "c_xxx",        // 客户端自造的 3–64 字符 ID
  "clientSeq": 17,            // 每个发送者单调递增，用于去重
  "nonce": "…",               // base64url，12 字节
  "ciphertext": "…"           // base64url，AES-GCM 输出（含 tag）
}
```

服务器在 `validateEnvelope()` 里**重建**对象（只保留上述字段），任何多余字段不会转发给别的客户端。上限 64 KiB（`MAX_ENVELOPE_BYTES`）。

存储时服务器会补两个字段：`seq`（房间内自增，用于重放游标）和 `serverTime`。

### 3.4 服务器做什么、不做什么

能做的：

- 校验信封外壳（长度、字符集、序号类型），存进房间日志，按 `seq` 扇出。
- 按 `senderId + clientSeq` 去重。
- 每个房间最多保留 `ENVELOPE_LOG_LIMIT = 500` 条，超出丢最旧。
- 房间 30 分钟无活动就销毁（`ROOM_IDLE_MS`）。
- 新客户端加入时按 `seq` 重放历史（这就是"晚进来也能看到聊天记录和队列"的实现方式）。

不做的：

- 看不到消息类型、聊天内容、队列、播放状态、推文链接。
- 不能校验消息业务合法性——那是客户端的活（`handlers.js` + `sanitize.js`）。

### 3.5 信令通道（临时、不落盘）

除历史日志外，还有一条 `room:signal` 通道，用于"正在缓冲 / 请求同步 / 状态应答"这类**过期就没意义**的信息。

- 三个槽位：`status` / `request` / `response`，每个 `(senderId?, slot)` 只保留最新一条。
- 同样的加密和 AAD，但带 `channel: 'signal'`、`slot`、`sessionId`，服务器按 `sessionId` 配对请求和应答（只允许同一会话里的对端应答）。
- TTL 10 秒（`SIGNAL_TTL_MS`），每槽 250 ms 限速（`SIGNAL_INTERVAL_MS`）。
- **不进入 `envelopes` 日志**，晚加入的客户端看不到，也不需要看到。

写代码时的判断标准：这条信息 10 秒后还有用吗？没用就走信令，有用就走历史。

---

## 4. 三种房间模式

`rooms.mode`（以及前端 `room.mode`）：

| 模式 | 密钥来源 | 谁能进 | 是否同步播放 | 是否出现在首页 |
|---|---|---|---|---|
| `solo` | 随机房间密钥（在 URL 里） | 房主 + computer | **否**，各自独立播放 | 否 |
| `shared` | 随机房间密钥（邀请链接） | 拿到链接的人，`ROOM_CAPACITY = 3` 座位 | 是 | 否 |
| `public` | **本地派生**，`publicRoomKey(roomId)` | 任何人 | 是 | 是（`GET /api/rooms/public`） |

`public` 模式没有秘密——密钥由房间号推导（加盐 `wt-public-room-v1:`），知道房号就能解码。这是有意为之，因为房间本来就公开列出。**但依然走完整的 AEAD 路径**，所以中继服务器同样看不到明文。

写代码时注意：`solo` 分支在同步逻辑里到处存在（`soloRoomRef`），播放纠正、信令、恢复都直接跳过。新增同步行为时先问一句"solo 要不要也这样"。

---

## 5. Node 服务端（`apps/server/src`）

三个文件：`index.js`（几乎全部）、`accounts.js`（登录/用户）、`library.js`（账号资料库）。

### 5.1 房间对象

`createRoom()` 出来的房间是纯内存对象，大致含：

```
id, mode, ownerHash/ownerUserId, createdAt, lastActive,
seq, envelopes[], dedupe:Set(senderId+clientSeq),
participants(Map clientId → {socketId/…}), signals(Map slot → {…, expiresAt}),
sockets[], agents[], agentTokens[], computerKey{wrapped,keyId}, …
```

没有数据库。进程重启 = 所有房间消失。这是本地版刻意的取舍。

### 5.2 HTTP 路由

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/time` | 服务器时间，客户端用来测时钟偏移/RTT |
| GET | `/api/config` | 运行时开关 |
| POST | `/api/auth/login` | 用户名登录（无密码，见下） |
| POST | `/api/auth/admin-login` | 管理员登录（硬编码） |
| GET | `/api/auth/me` | 当前身份 |
| POST | `/api/rooms` | 建房 |
| GET | `/api/rooms/public` | 公开房列表 |
| GET/PATCH/DELETE | `/api/rooms/:id` | 房间信息 / 改名改模式 / 销毁 |
| POST | `/api/rooms/:id/join` | 进入房间，拿到会话令牌 |
| GET/POST | `/api/rooms/:id/messages` | 历史拉取 / 追加信封 |
| POST | `/api/rooms/:id/signals` | 信令 |
| POST | `/api/rooms/:id/activity` | 刷新活跃时间 |
| POST | `/api/rooms/:id/leave` | 离开 |
| POST | `/api/rooms/:id/agent-token` | 生成 24h 的扩展配对令牌 |
| PUT | `/api/rooms/:id/computer-key` | 存放被包裹的房间密钥 |
| POST | `/api/rooms/:id/computer-join` | computer 账号加入并拿 agent 会话 |
| GET | `/api/me/rooms` | 我的房间 |
| GET/PUT | `/api/me/library` | 加密资料库（收藏/主题/已看） |
| GET/POST | `/api/computer/key` | computer 公钥登记 |
| GET/PUT | `/api/computer/settings` | computer 设置 |
| GET | `/api/computer/rooms` | computer 待处理房间 |
| GET/POST/DELETE | `/api/admin/users`, `/api/admin/rooms` | 用户 / 房间管理 |

**账号没有密码。** 用户名只是座位和显示名，不是安全边界（见 `protocol.js` 顶部注释）。隐私来自房间密钥，不来自登录。

### 5.3 Socket.IO 事件

客户端 → 服务端：

- `room:join` `{ roomId, clientId, name, token }` → 回 `room:snapshot`（含历史信封 + 房间信息）
- `room:msg` `{ envelope }` → 校验、去重、append、扇出 `room:msg`
- `room:signal` `{ envelope }` → 限速、TTL 校验、扇出
- `agent:token:request` → 生成扩展令牌
- `time:ping` → `time:pong`（时钟同步）
- `disconnect` → 清理参与者、信令、广播 presence

服务端 → 客户端：`room:msg`、`room:signal`、`presence:update`、`agent:status`、`room:closed`、`time:pong`。

同步与扇出集中在 `appendEnvelope()` / `fanout()`。**改消息语义永远不要动服务器**——服务器只搬箱子；语义在 `packages/shared` 和 `handlers.js`。

### 5.4 Agent WebSocket（`:8081`）

扩展连接后：

- `agent:hello` → 服务器认领房间（可多个），回 `agent:snapshot`
- `agent:msg` `{ envelope }` → 走和 `room:msg` 相同的 append/fanout 路径
- `agent:ping` / `agent:pong` 心跳

反过来，房间里的信封也会通过 `fanout()` 推给房间的 agent。所以**扩展看起来就是一个特殊客户端**，只是它发的 `agent:fetch` 请求需要它自己解密、自己回包。

### 5.5 生命周期

- 心跳 `setInterval` 检测断线 socket。
- 清扫 `setInterval`：`now - room.lastActive > 30min` 就 `closeRoom(room, 'idle_timeout')`，通知所有人。
- 房间只能由房主（`X-Owner-Token` 哈希匹配）关闭；`public` 房没有房主令牌则按空闲清理。

---

## 6. `packages/shared`（`@wt/shared`）

| 文件 | 内容 |
|---|---|
| `protocol.js` | `MSG` 类型表、各类上限、`isValidRoomId/ClientId`、`cleanName/cleanUsername`、`COMPUTER_*` 常量、`publicRoomKey()` |
| `crypto.js` | base64url、随机数、`createCipher`（HKDF + AES-GCM）、`cipherAad` |
| `polling.js` | `PollSession` / `pollingRoom` / `PollingAgent`——Socket.IO 和 WebSocket 形状的 HTTP 适配器 |
| `computer.js` | computer 密钥：ECDH P-256 包裹/解包房间密钥、`computerKeyId` |
| `agent-settings.js` | computer 设置的信封校验与合并 |
| `recommendation.js` | 推荐算法（纯函数，前端与扩展共用） |
| `seen.js` | 已看/去重的 Bloom 过滤器与状态合并 |
| `library.js` | 账号资料库信封校验 |
| `index.js` | 统一再导出 |

注意：`polling.js` **不在** `index.js` 的再导出里，需要显式 `import … from '@wt/shared/src/polling.js'` 或相对路径（各端实际用法不同）。

### 6.1 逐字复制到扩展的六个文件

`scripts/sync-shared.js` 做的是 `fs.copyFileSync`：

| shared 源 | 扩展目标 |
|---|---|
| `crypto.js` | `apps/extension/src/crypto.js` |
| `agent-settings.js` | `apps/extension/src/agent-settings.js` |
| `computer.js` | `apps/extension/src/computer-key.js` ← **改名了** |
| `polling.js` | `apps/extension/src/polling.js` |
| `recommendation.js` | `apps/extension/src/recommendation.js` |
| `seen.js` | `apps/extension/src/seen.js` |

扩展里**只有相对路径 import，没有 `@wt/shared`**——MV3 的 service worker 不参与 workspace 解析。所以：

- 改 shared 之后跑 `npm run sync:shared`。
- 改 `apps/extension/src/{crypto,agent-settings,computer-key,polling,recommendation,seen}.js` 会被覆盖。
- `scripts/build-sites.js` 会自动调用一次 `sync:shared`，托管构建不会漏。

---

## 7. Web 客户端（`apps/web/src`）

React 18，没有状态管理库——共享状态用 hook + ref + `useSyncExternalStore` 组合。

### 7.1 目录

```
App.jsx              登录、首页、建房/加入、房间外壳（~3000 行，最大文件）
RoomDialog.jsx       建房/加入对话框
RecommendationPanel.jsx  独立推荐面板
main.jsx             入口

transport.js         Socket.IO ↔ 轮询切换
config.js            SERVER_URL / AGENT_URL 推导
crypto.js            Web Crypto ↔ @noble 切换
computer-key.js      前端侧的 computer 密钥包裹

playback-sync.js     播放纠偏决策（纯函数 + 常量）
playback-clock.js    roomPositionMs()
room-sync.js         同步协议 v2：版本号、意图时钟、恢复包判定
sync-state.js        给 UI 用的状态标签（"同步中 / 卡顿 / 已追平"）
queue.js             队列纯函数（插入、移动、编辑）
interaction.js       发送事件 / 队列准入 / 确认仍有效
library-sync.js  favorites.js  seen.js  topics.js  account.js   账号侧
utils/

room/
  useRoomLifecycle.js   连接、加入、重放、发送、意图时钟
  usePlaybackEngine.js  播放器状态、refs、playVideo/applyPlayback
  useSeek.js            拖动进度条状态机（全部在 ref 里，不触发渲染）
  useQueue.js           队列状态与队列事件
  useDiscovery.js       发现/搜索请求
  useRecommendation.js  推荐请求与设置
  usePrefetch.js        预取下一段/下一个视频
  useStatus.js          状态文案
  useAdminRoom.js       管理台
  useEvent.js           稳定回调（避免闭包过期）
  handlers.js           收到信封后的**事件分发表**
  sanitize.js           不可信输入清洗（推文条目、URL 主机白名单）
  envelope-log.js       去重 + 按 seq 排序的日志
  position-store.js     createValueStore()（useSyncExternalStore 用）
  constants.js
  components/           Player、ChatPanel、QueuePanel、DiscoveryPanel、……（13 个）
```

### 7.2 组件与 hook 的层级

```
Room (App.jsx)
├── useRoomLifecycle        —— 连接、房间身份、收发信封
├── usePlaybackEngine       —— 播放器（含 transport 栏显隐）
├── useSeek                 —— 进度条交互
├── useQueue                —— 队列
├── useDiscovery            —— 发现
├── useRecommendation       —— 推荐
├── usePrefetch             —— 预取
├── useStatus               —— 状态文案
└── components/
    ├── Player              视频 + transport 栏（只在播放器子树订阅 position store）
    ├── ChatPanel / QueuePanel / DiscoveryPanel / FavoritesPanel
    ├── SettingsPanel / ManagePanel / ParsePanel / MembersMenu
    └── RoomInfoPanel / SideTabs / MobileTabs / AdminConsole
```

原则：**Room 负责编排，hook 负责一块领域的逻辑，component 只拿 props。** 新增面板优先做成 `components/` 里的组件 + 一个 hook，而不是往 `App.jsx` 里塞。

### 7.3 一条消息的旅程

以"我在队列里点了一首歌"为例：

```
用户点击
  → useQueue 构造事件 { type: MSG.QUEUE_JUMP, index, … }
  → stampIntent(event)            打上 Lamport 意图时钟 (counter, actor)
  → cipher.seal(senderId, clientSeq, event, options)
  → transport.emit('room:msg', { envelope })
  → 服务器存 seq、扇出
  → 自己的客户端也从服务器收回来（无本地回显）
  → envelope-log 去重、按 seq 排序
  → cipher.open(envelope) → JSON 事件
  → handlers.js 分发表 → 对应 handler 返回一个副作用闭包
  → 执行闭包（更新队列、applyPlayback、……）
```

**没有本地先行更新。** 所有状态变化都由"服务器回显"驱动，这是为了保证所有人的事件顺序一致——队列结果必须确定。代价是感觉上多一次往返；本地要"立刻有反应"的地方（进度条拖动）走的是 DOM，不是状态。

### 7.4 事件分发表（`room/handlers.js`）

所有解密后的事件都在这里分派。约定：**每个 handler 是纯读取，最多返回一个副作用闭包**，由调用方统一执行。这样 handler 可以单测，也避免处理过程中再次触发发送。

覆盖的类型（对应 `MSG`）：

- 聊天 `CHAT`
- 播放 `PLAYBACK`
- 队列 `QUEUE_ADD / SET / NEXT / PREV / JUMP / EDIT`
- 解析 `ITEM`、`AGENT_FETCH`、`AGENT_ERROR`
- 发现/搜索/推荐 `FEED_REQUEST/ITEMS`、`SEARCH_REQUEST/ITEMS`、`RECOMMEND_*`
- 同步 `SYNC_REQUEST`、`SYNC_STATE`、`SEEN_STATE`

新增一个消息类型需要动的地方：`protocol.js`（加常量）→ `handlers.js`（加分派）→ 发送侧 → 两套服务端**都不用改**（它们不认类型）。但如果新类型改变了连接/重放语义，还要看 `useRoomLifecycle` 和共享的 `room-sync.js`。

### 7.5 队列的确定性

队列是同步的核心状态，规则是"所有人用同一串事件算出同一个结果"：

- 事件里带意图版本 `(counter, actor)`（`room-sync.js: createIntentClock / version / compareVersion`）。
- 每个字段（`queue` / `selection` / `playback`）独立版本，避免改队列把播放版本也顶掉。
- `queue.js` 里全是纯函数：`insertQueue`、`insertNext`、`editQueue`、`selectQueueItem`、`moveToFront`。**不要在这些函数里读时钟、读随机数、读本地状态**，否则回放会分叉。
- 晚加入或断线重连时，客户端用 `RECOVERY_MS = 2000` 内的 `SYNC_REQUEST` / `SYNC_STATE` 拿到别人的完整快照（`validRecovery` / `recoveryWins` 判定），再用它覆盖本地。

### 7.6 播放同步

`playback-sync.js` 的 `playbackCorrection()` 是纯函数，输入是（服务端时间、当前播放位置、目标位置、ready/blocked/clockFresh 等），输出是 `{ rate, action, target, delta }`。策略常量：

| 常量 | 值 | 含义 |
|---|---|---|
| `NOOP_DRIFT_MS` | 1200 | 死区，±1.2s 内不动 |
| `NUDGE_SAMPLE_MS` | 1600 | 微调采样间隔 |
| `SEEK_FORWARD_MS` | 6000 | 落后超过 6s → 前跳 |
| `SEEK_BACKWARD_MS` | 12000 | 领先超过 12s → 后跳（后跳更明显，所以阈值更大） |
| `EMERGENCY_SEEK_MS` | 30000 | 超过 30s 直接跳，不做微调 |
| `SEEK_COOLDOWN_MS` | 10000 | 两次 seek 之间至少 10s |
| `PAUSED_SEEK_MS` | 2000 | 暂停态阈值更严 |
| `START_GRACE_MS` | 2500 | 启动后 2.5s 内不纠正（视频还在起播） |
| `END_GUARD_MS` | 1000 | 结尾 1s 内不纠偏（避免和 `ended` 打架） |
| `CLOCK_TTL_MS` | 45000 | 时钟样本 45s 过期 |

微调是改 `video.playbackRate`（约 ±6%），不是跳。改这些数字前先读 `playbackCorrection` 的注释和对应的 `playback-sync:check`。

**`solo` 房间完全跳过这一套**（`soloRoomRef` 分支在 `applyPlayback` 开头）。

### 7.7 时钟

服务器时间通过 `time:ping` / `time:pong` 估算偏移和 RTT。`playbackClock` 的 `roomPositionMs(playback, now)` 把 `(anchorServerMs, position, paused)` 换算成"现在应该在第几秒"。所有纠偏都基于这个值，**不要直接比较两端的 `video.currentTime`**。

时钟样本过期（>45s）会标记 `stale`，此时只做保守纠正。

### 7.8 渲染约定（性能相关，容易踩）

进度条每秒更新多次，如果走 React state 会把整个 Room 重渲染。项目里的约定：

- **播放位置存在外部 store**（`position-store.js` 的 `createValueStore` + `useSyncExternalStore`），只有 `Player` 子树订阅。
- **进度条是原生 `<input type="range">`，非受控**。拖动时 `useSeek` 直接改 DOM（`input.value` 和 `--progress` CSS 变量），松手才提交 `currentTime`。这样拖动不会触发渲染。
- **只画一条 track**：`.seek::-webkit-slider-runnable-track` 上一个 `linear-gradient(to right, accent 0 var(--progress), rest var(--progress) 100%)`。不要再叠第二层 `.seek-buffer` 之类的绝对定位元素——历史上就是这么漂的。
- **事件处理器用 `useEvent`** 拿稳定引用，避免 effect 依赖频繁失效。
- 面板组件 `memo` 化；新增高频状态时先问"它需要进 React state 吗"。

### 7.9 transport 栏（播放控制条）

要求是"常驻；点视频画面隐藏/显示"。

- `usePlaybackEngine` 里只有 `controlsAwake` 状态和 `wakeControls` / `toggleControls`，**没有空闲计时器**。
- `Player` 的 `.video-frame` 上只有 `onClick`（没有 `touchstart`）——滚动不会产生 click，所以从画面上开始滑动不会误触。
- 类名 `.player.controls-idle` 控制显隐：内联布局 `display: none`（把高度还给视频）；全屏/影院是 `opacity: 0` 覆盖层（保留布局）。
- 键盘快捷键触发播放/暂停时会 `wakeControls()`，避免"看不见的按钮却在生效"。

### 7.10 传输与地址

`config.js`：

- `SERVER_URL = VITE_SERVER_URL || (5173 ? 同协议 :8080 : location.origin)`
- `AGENT_URL = VITE_AGENT_URL || (polling ? url('/api') : ws://host:8081/agent)`

托管构建只设置 `VITE_TRANSPORT=polling`，所以线上是同源轮询。

---

## 8. Chrome 扩展（`apps/extension`）

MV3，`minimum_chrome_version: 116`。**它代表 `computer` 账号**，不是每个观众都装。

### 8.1 角色

| 文件 | 职责 |
|---|---|
| `background.js` | service worker 路由：外部 `wt-pair`、内部设置、重连；keep-alive alarm（1 分钟） |
| `src/computer.js` | 常驻控制器：轮询 `GET /api/computer/rooms`，每个房间起一个 `RoomAgent` |
| `src/agent.js` | `RoomAgent`：一条房间加密通道，处理解析请求并回包 |
| `src/feed.js` | service worker 侧：维护 x.com 标签页、注入/修复内容脚本、跨标签页请求 |
| `content/xapi.js` | 页面世界里的 GraphQL 客户端 + 请求签名 |
| `content/feed.js` | 内容脚本，把 `XRF_API` 暴露给 worker |
| `src/syndication.js` | 公共 syndication 接口（无需登录，优先） |
| `status.html/js` | 工具栏弹窗，显示状态、改设置 |

### 8.2 解析一条推文的完整链路

```
1. Web 房间发 agent:fetch { requestId, tweetId, mode }（加密信封）
2. 服务器 append + fanout → agent:msg → RoomAgent.onmessage
3. cipher.open 解密 → handleFetch
4. 先试 syndication（无 cookie）；失败/无视频 → fetchTweetFromTab
5. fetchTweetFromTab → askXTabs → ensureXTab（必要时自动开一个 inactive 的 x.com 标签页）
6. 内容脚本收到 wt-tweet → XRF_API.tweet → GraphQL TweetResultByRestId（带签名）
7. 回包归一化成 feed item（变体、海报、宽高比）
8. RoomAgent 用 cipher.seal 包成 item 事件发回房间 → 所有人解密入队
```

搜索、发现、推荐分别走 `search:request` / `feed:request` / `recommend:request`，用各自的链（`searchChain` / `discoveryChain`）。

### 8.3 配对与 computer 密钥

- 只有 `computer` 账号（`COMPUTER_USERNAME = 'computer'`，显示名"电脑"）能配对扩展。
- 网页调 `pairComputerExtension()`，向扩展 ID 发 `{ type:'wt-pair', mode:'computer', serverUrl, agentUrl, computerToken }`；`background.js` 校验来源（本地只允许 localhost/127.0.0.1；托管必须同源）。
- 扩展生成 **ECDH P-256** 密钥对，`computerKeyId = SHA-256("P-256|x|y")`。公钥 POST 到 `/api/computer/key`。
- 网页把房间密钥用这个公钥包裹（`wt-computer-key-v1`）后 PUT 到 `/api/rooms/:id/computer-key`；扩展用私钥解包，才能解密房间。
- 服务器全程只存**包裹后的**副本。

存储：`chrome.storage.local` 放配对信息/密钥对/设置缓存；`chrome.storage.session` 放运行时状态、每房间序号。

### 8.4 降级与恢复

- Query ID 会轮换：`xapi.js` 先查缓存（`wtOp:<Name>`，14 天），再从 X 的 bundle 里扫，仍失败才报错。
- 标签页被丢弃：自动 reload；桥接失效：重新注入内容脚本（`BRIDGE_VERSION` 在 `src/feed.js` 和 `content/feed.js` 各有一份，**两个都要改**）。
- 服务器关闭码：4004 = 房间已关，停止重试；4003 = 认证失败，重新取 agent token；4005 = 正常重连。
- 没有可用的 x.com 标签页时，明确提示用户打开并登录，而不是静默超时。

---

## 9. Cloudflare Worker + D1（`worker/`、`drizzle/`）

### 9.0 两套服务端是**平行的两份实现**

`worker/index.js` 不从 `apps/server` 导入任何东西，`apps/server` 也不从 `worker` 导入。两者唯一的共同依赖是 `packages/shared`：

```
apps/server/src/index.js  ──┐
                            ├──► packages/shared/src/*  （协议、加密、校验、算法）
worker/index.js          ──┘

apps/server  ⇄  worker      互相不 import
```

所以"改了内存版要不要再改托管版"，取决于改的是哪一层：

| 改的东西 | 要不要改 worker | 为什么 |
|---|---|---|
| `MSG` 类型、加密、信封字段、`isValidRoomId` 之类 | **不用** | 都在 `packages/shared`，两边同时生效 |
| 队列 / 推荐 / 已看 / 资料库信封 / 轮询客户端 | **不用** | 同上（轮询是客户端共享代码） |
| Web 前端、扩展 | **不用** | 它们不依赖服务端实现 |
| 路由、认证、房间生命周期、座位/租约、限速、上限常量、`computer` 配对流程 | **要改两处** | 这些是各自实现的，没有共享 |

判断标准一句话：**"房间怎么被存起来、谁能进来、什么时候过期"属于服务端实现，"客户端之间发什么"属于 shared。**

`worker/index.js` 只有 650 行，而 `apps/server/src` 有 1162 行，不是托管版功能少——是它把账号/房间/资料库全塞进一个文件、且用 SQL 代替内存对象，行数不能直接比。路由是镜像的：Node 有 26 条，Worker 全部覆盖。

快速查有没有漂移：

```bash
grep -oE "app\.(get|post|put|patch|delete)\('[^']*'" apps/server/src/index.js | wc -l
grep -oE "'/api/[a-zA-Z0-9/:_-]+'" worker/index.js | sort -u | wc -l
```

（数字不严格相等——Worker 用一条正则处理 `/api/rooms/:id/*`，Node 逐条注册。）

### 9.1 构建

`scripts/build-sites.js`：

1. `sync:shared`
2. `vite build`（`VITE_TRANSPORT=polling`）
3. 把 `apps/web/dist` 每个文件 base64 塞进一个资源表
4. esbuild 把资源表 + `worker/index.js` 打成 `dist/server/index.js`

生成的包装层：`/api/*` → Worker 的 `fetch`；其他 GET/HEAD → 资源表；`/` 和 `/r/:id` 回落 `index.html`；`/assets/*` 长缓存不可变；其余 `no-cache` + `nosniff`；非 GET/HEAD 405。

### 9.2 路由

与第 5.2 节逐条对应（auth / rooms / me / computer / admin）。房间路径正则是
`/^\/api\/rooms\/([A-Z0-9]{6})(?:\/(join|poll|messages|signals|activity|agent-token|computer-key|computer-join|leave))?$/`，
`/api/rooms/public` 在它之前单独匹配（"PUBLIC" 也符合 6 位规则）。

### 9.3 D1 表（`drizzle/0000–0007`）

| 表 | 内容 |
|---|---|
| `rooms` | 房间记录、模式/可见性、computer 包裹密钥、时间戳 |
| `sessions` | 房间内的 web/agent 座位，令牌哈希，90s 租约 |
| `agent_tokens` | 24h 扩展配对令牌（哈希） |
| `envelopes` | 追加式加密日志（`seq` 自增，`room/sender/client_seq/nonce` 去重，保留 500） |
| `users` | 账号、`is_computer`、P-256 公钥、computer 设置 |
| `account_tokens` | 登录令牌哈希、`is_admin` |
| `user_library` | 每账号加密资料库，主键 `(user_id, kind)` |
| `room_signals` | 三槽信令，`expires_at`，级联删除 + 接管触发器 |

`drizzle/meta/_journal.json` 只到 `0004`；`local-d1.js` 不看 journal，直接按文件名排序执行 `drizzle/*.sql`。

### 9.4 轮询（`packages/shared/src/polling.js`）

- `PollSession`：`join` 一次 → `GET poll?after=<cursor>`，成功间隔 1s，失败指数退避到 10s（`401` 清令牌重新 join，`404/403/409` 视为房间关闭）。
- `send()` 串行队列，5xx 重试 3 次（退避 500ms×n）；`signals` 只试一次。
- `pollingRoom()` 把上述包装成 Socket.IO 形状（`on/off/emit`），所以 `useRoomLifecycle` 无需分支。
- `PollingAgent()` 是给扩展的 WebSocket 形状适配器。

### 9.5 与 Node 版的已知差异（改动时逐个确认）

| 方面 | Node | Worker |
|---|---|---|
| 状态 | 内存 Map | D1 |
| 推送 | Socket.IO | 1s 轮询 |
| 扩展通道 | WebSocket | 同一套 `/api/rooms/:id/*` 轮询 |
| 轮询端点 | **缺** `/api/time`、`/poll`、`/join`、`/messages`、`/signals`、`/activity`、`/leave`、`/agent-token` | 有（轮询客户端只能连 Worker） |
| 登录 | 不存在则自动建用户 | 用户必须预先存在（`account_not_found` 404） |
| 普通登录用 `admin` | 404 `account_not_found` | 401 `bad_credentials`（前端文案会不同） |
| `POST /api/rooms` | 返回 `roomToken` | 不返回（客户端都不用） |
| 消息 `senderId` | 不校验是否等于会话 clientId | 校验（`validateEnvelope` 传入 senderId）→ **Node 上同房间成员可伪造成员身份** |
| 扩展 agent token | 无有效期，随房间销毁 | 24 小时 |
| 非法信封 | 返回 `null` 丢弃 | 抛 `bad_envelope` 400 |
| 清理 | 30s 定时清扫并广播 `room:closed` | isolate 内惰性节流 + 查询时过滤；客户端轮询拿到 404 视为关闭 |
| CORS | 反射 origin | 同源，`OPTIONS *` 204 |
| `/api/health`、`/api/config` 字段 | `rooms/uptime`、`agentPort` | `transport` 等 |
| 管理员路由 | 有（`SITES-DEPLOYMENT.md` 里说不存在，已过时） | 有 |

**两边的常量必须一起改**：30 分钟空闲、90s 租约、500 条日志、3 个座位、20 个 agent token、信令 TTL/限速、`computerKeyId` 哈希方式。

本地验证托管版：

```bash
npm run build
npm run dev:sites
```

---

## 10. "我要改 X" 速查

| 想做的事 | 主要文件 | 别忘 |
|---|---|---|
| 加一种房间消息 | `packages/shared/src/protocol.js`（`MSG`）→ `room/handlers.js` → 发送侧 | 服务器不用改；扩展如果要处理，记得 `sync:shared` |
| 改队列行为 | `apps/web/src/queue.js` → `room/useQueue.js` | 纯函数保持确定性；跑 `queue:check` |
| 改播放纠偏 | `apps/web/src/playback-sync.js` → `room/usePlaybackEngine.js` | 跑 `playback-sync:check` |
| 改进度条/控制条 | `room/components/Player.jsx` + `room/useSeek.js` + `styles.css` | 一条 track、非受控 input、不要引入 overlay |
| 改房间/加入流程 | `App.jsx` + `RoomDialog.jsx` + `room/useRoomLifecycle.js` | 两套服务端都要看 |
| 改加密/信封 | `packages/shared/src/crypto.js` | `npm run sync:shared`；`crypto:check`；AAD 改了就破坏兼容 |
| 改推文解析 | `apps/extension/src/agent.js` / `xapi.js` / `syndication.js` | `xapi:check`、`m0:syndication` |
| 改托管服务端 | `worker/index.js` + `drizzle/`（新迁移） | 对照 Node 版；`sites:check` |
| 改账号/资料库 | `apps/server/src/accounts.js` / `library.js`、`worker/index.js`、`apps/web/src/library-sync.js` | `library:check` |
| 改样式/主题 | `apps/web/src/styles.css`、`theme.js` | `npm run build:web` 后 8080 才看得到 |

---

## 11. 陷阱

1. **`apps/web/dist` 不会自动更新。** 本地 8080 服务的是构建产物；改源码后看 5173，或者先 `npm run build:web`。
2. **共享文件被复制，不是被引用。** 改 `packages/shared/src/{crypto,computer,agent-settings,polling,recommendation,seen}.js` 之后必须 `npm run sync:shared`，否则扩展跑的是旧代码。注意 `computer.js → computer-key.js` 改过名。
3. **两套服务端。** 任何"服务器要记得/要校验"的行为变化，都要在 `apps/server/src/index.js` 和 `worker/index.js` 各做一次，并检查 9.5 的差异表。
4. **服务器看不到消息类型。** 不要试图在服务端做业务校验；那会要求服务器解密，破坏整个模型。校验放 `sanitize.js`（客户端，输入不可信）。
5. **不要给播放位置建 React state。** 它每秒变化多次；用外部 store。同理，进度条拖动只改 DOM。
6. **不要叠加进度条图层。** 一条原生 track + CSS 变量渐变就够。
7. **`solo` 分支到处都有。** 改同步逻辑时确认 solo 是否需要同样行为（通常不需要）。
8. **扩展有两份 `BRIDGE_VERSION`。** `src/feed.js` 和 `content/feed.js` 必须同时改。
9. **`public` 房间没有秘密。** 密钥由房间号推导；别把私密内容放进公开房。
10. **不要提交 `apps/extension/src/{crypto,computer-key,polling,...}.js` 的手工改动**——它们会被同步覆盖。

---

## 12. 验证脚本

不需要浏览器，直接跑（根目录）：

```bash
npm run queue:check
npm run playback-sync:check
npm run room-sync:check
npm run sync-state:check
npm run crypto:check
npm run m0:check
npm run m2:check
npm run sites:check
```

其余：`polling:check`、`bridge:check`、`xapi:check`、`recommendation:check`、`settings:check`、`computer-settings:check`、`library:check`、`m0:extension`、`m0:syndication`。

托管版本的端到端：

```bash
SITES_MODE=1 BASE_URL=http://127.0.0.1:8787 AGENT_URL=http://127.0.0.1:8787/api npm run m2:check
```

---

## 附：读代码的顺序建议

1. `packages/shared/src/protocol.js` —— 5 分钟知道有哪些消息和能力边界。
2. `packages/shared/src/crypto.js` —— 理解 AAD 与信封。
3. `apps/server/src/index.js` 的 `validateEnvelope` / `appendEnvelope` / `fanout` —— 服务器到底有多"笨"。
4. `apps/web/src/room/handlers.js` —— 客户端如何把事件变成状态。
5. `apps/web/src/room/usePlaybackEngine.js` + `playback-sync.js` —— 同步最难的部分。
6. `apps/extension/src/agent.js` 的 `handleFetch` —— 视频从哪来。
