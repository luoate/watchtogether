# WatchTogether 架构说明

写给要在这个仓库里改代码的人。README 讲"怎么用"，这里讲"代码是怎么搭起来的、改一个功能该动哪里"。

先读第 2、3 节（运行时拓扑 + 加密信封），那是理解其余部分的前提。第 10 节是速查表，改东西之前可以先翻。

---

## 0. 一句话版本

一个**端到端加密的盲中继**：浏览器用 URL `#` 片段里的 32 字节房间密钥把消息加密，服务器只按 `seq` 存储和转发不透明信封、从不解密。视频不经过服务器——一台电脑上的解析端（Chrome 扩展，或可选的 Node 后台服务）用 X 的登录态帮房间把推文解析成直链，播放器直接拉 `video.twimg.com`。

---

## 1. 仓库地图

npm workspaces 单仓库，根目录 `watchtogether-m0`。

```
apps/
  web/           React 18 + Vite 前端（房间、播放器、队列、发现、管理台）
  extension/     Chrome MV3 扩展：computer 账号的解析端
  daemon/        电脑端 Node 后台服务（扩展的替代方案，含本地控制台）
packages/
  shared/        协议常量、加密、信封校验、轮询传输、共享算法（@wt/shared）
  agent-core/    房间调度与 computer 控制器（@wt/agent-core），扩展与 daemon 共用
worker/          Cloudflare Worker 服务端（唯一实现；本地直接跑，托管部署换真 D1）
drizzle/         D1 迁移 0000–0007
scripts/         构建、本地 API 与托管模拟、以及一批 *:check 验证脚本
```

关键事实：

- **服务端只有一套**：`worker/index.js` + `drizzle/`。本地开发用 `scripts/dev-api.js` 直跑 Worker 源码、用 `node:sqlite` 模拟 D1；托管部署换的只是 `env.DB` 和域名。不存在第二套 Node 实现，也就不存在"两边都要改"。
- **传输也只有一种**：HTTPS 轮询（`packages/shared/src/polling.js`）。网页和扩展都用它，没有 WebSocket / Socket.IO。
- `packages/shared` 不是唯一真相源——其中 7 个文件会被**逐字复制**进扩展，`packages/agent-core` 也会被复制过去（见 6.1）。改了 shared 必须 `npm run sync:shared`。

---

## 2. 运行时拓扑

### 2.1 本地开发（`npm run dev`）

```
浏览器 (localhost:5173, Vite)
   │  HTTPS 轮询 /api/*  →  Vite 代理  →  :8787  worker/index.js + node:sqlite（D1 模拟）
   │                                       │
Chrome 扩展 (computer) ── HTTPS 轮询 ──────┘   （agentUrl = http://127.0.0.1:8787/api）
   │  GraphQL / 会话
   ▼
x.com
```

- 两个进程、两个端口：Vite `5173`（`0.0.0.0`，局域网手机可访问）+ API `127.0.0.1:8787`。
- `npm run dev` 用 `concurrently` 起 `dev:api` 和 `dev:web`；Vite 把 `/api` 代理到 8787，浏览器视角同源，所以 CORS / cookie / Web Crypto 行为与托管版一致。
- **不需要先 build**：`worker/index.js` 只 import `packages/shared`，Node 能直接加载。本地数据在 `.sites-local/watchtogether.sqlite`（`API_DB` 可改），删掉即重置。

### 2.2 托管部署（Cloudflare Sites + D1）

```
浏览器 ──HTTPS 轮询──►  Cloudflare Worker (dist/server/index.js)
                          ├─ /api/*  → worker/index.js（D1）
                          └─ 其余    → 内嵌的静态资源表（apps/web/dist）
Chrome 扩展 ──HTTPS 轮询──┘   （agentUrl 是 http(s) 时自动切 PollingAgent）
```

- 单一 Worker 产物，无 Durable Object / KV / R2 / WebSocket；唯一状态存储是 D1（`env.DB`）。
- 没有常驻进程，房间清理是惰性的（每个 isolate 里节流触发），不是 `setInterval`。
- 本地跑同一产物：`npm run build` → `npm run dev:sites`（`127.0.0.1:8787`）。详见 `SITES-DEPLOYMENT.md`。

### 2.3 传输层

只有一种：HTTPS 轮询。差别只在包装的"形状"：

| 场景 | 客户端入口 | 服务端对应 |
|---|---|---|
| Web（本地 / 托管） | `pollingRoom()`（Socket.IO 形状的适配器） | `GET /api/rooms/:id/poll` |
| 扩展（本地 / 托管） | `PollingAgent`（WebSocket 形状的适配器） | `/api/rooms/:id/join|messages|poll` |

两个适配器都来自 `packages/shared/src/polling.js`，`on/off/emit` 与原来的 Socket.IO 一致，所以 `useRoomLifecycle` 和 `RoomAgent` 不需要知道自己在用什么传输。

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
- 每个房间最多保留 `ENVELOPE_LOG_LIMIT = 1000` 条，超出丢最旧。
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

## 5. 服务端（Cloudflare Worker + D1）

一份实现：`worker/index.js`（单文件，约 1000 行）+ `drizzle/` 迁移。本地和托管跑的是同一份源码，区别只在 `env.DB` 是真 D1 还是 `node:sqlite` 垫片。

### 5.1 房间记录与生命周期

房间存在 `rooms` 表：`id, mode, visibility, name, owner_user_id, owner_token_hash, created_at, last_active, computer_key, computer_key_id`。

- **没有内存房间对象、没有常驻进程。** 参与者是 `sessions` 表里的行，带 **90s 租约**（`LEASE_MS`）：每次请求按 `last_seen > now - LEASE_MS` 过滤，掉线的席位自然消失。
- 空闲房间靠查询条件 `last_active > now - ROOM_IDLE_MS`（30 分钟）惰性排除，并在 isolate 内节流清理，不是 `setInterval`。
- 房间只能由房主关闭（`X-Owner-Token` 哈希匹配，或房主账号令牌）；`public` 房没有房主令牌时按空闲清理。
- 客户端看到关闭的方式是轮询拿到 `404`：`PollSession` 把它映射成 `room:closed`。服务端不保留墓碑，所以"房主销毁"和"空闲过期"在客户端看起来一样。

### 5.2 HTTP 路由

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/time` | 服务器时间，客户端用来测时钟偏移/RTT |
| GET | `/api/health` | `{ ok, transport: 'https-polling' }` |
| GET | `/api/config` | 座位数、信封上限、日志上限 |
| POST | `/api/auth/login` | 用户名登录（账号必须已存在） |
| POST | `/api/auth/admin-login` | 管理员登录，`admin`/`admin` 映射到 preset `computer` 账号 |
| GET | `/api/auth/me` | 当前身份 |
| POST | `/api/rooms` | 建房（需账号） |
| GET | `/api/rooms/public` | 公开房列表 |
| GET/PATCH/DELETE | `/api/rooms/:id` | 房间信息 / 改名（仅 public）/ 销毁 |
| POST | `/api/rooms/:id/join` | web 席位（`sessionToken`）或 agent 席位（`roomToken`） |
| GET | `/api/rooms/:id/poll` | 增量拉取（`after=<seq>`），轮询的核心 |
| GET/POST | `/api/rooms/:id/messages` | 历史拉取 / 追加信封 |
| POST | `/api/rooms/:id/signals` | 信令 |
| POST | `/api/rooms/:id/activity` | 续租 |
| POST | `/api/rooms/:id/leave` | 释放席位 |
| POST | `/api/rooms/:id/agent-token` | 生成 24h 扩展配对令牌（仅 computer 账号） |
| PUT | `/api/rooms/:id/computer-key` | 存放被包裹的房间密钥（仅房主） |
| POST | `/api/rooms/:id/computer-join` | computer 账号加入并拿 agent 会话 |
| GET | `/api/me/rooms` | 我的房间 |
| GET/PUT | `/api/me/library` | 加密资料库（收藏/主题/已看） |
| GET/POST | `/api/computer/key` | computer 公钥登记 / 读取 |
| GET/PUT | `/api/computer/settings` | computer 设置 |
| GET | `/api/computer/rooms` | computer 待处理房间（含包裹密钥） |
| GET/POST | `/api/admin/users` | 用户列表 / 创建（管理员） |
| GET | `/api/admin/rooms` | 房间管理（管理员） |

房间路径正则是
`/^\/api\/rooms\/([A-Z0-9]{6})(?:\/(join|poll|messages|signals|activity|agent-token|computer-key|computer-join|leave))?$/`，
`/api/rooms/public` 在它之前单独匹配（"PUBLIC" 也符合 6 位规则）。

**账号没有密码。** 用户名只是座位和显示名，不是安全边界（见 `protocol.js` 顶部注释）。隐私来自房间密钥，不来自登录。Worker 也**不会自动建号**：未知用户名登录返回 `404 account_not_found`，必须由管理员先创建。

### 5.3 轮询通道上的事件

`pollingRoom()` 把 HTTP 包成 Socket.IO 形状，事件名和语义不变。客户端 → 服务端：

- `room:join` `{ roomId, clientId, sessionId, name, sessionToken }` → ack `{ ok }` + `room:snapshot`（历史信封 + 房间信息）
- `room:msg` `{ envelope }` → 校验、去重、append、扇出 `room:msg`
- `room:signal` `{ envelope }` → 限速、TTL 校验、扇出
- `agent:token:request` → 生成扩展令牌
- `time:ping` → ack `{ t0, tServer }`
- `presence:update`、`disconnect` → 席位续租 / 释放

服务端 → 客户端：`room:msg`、`room:signal`、`presence:update`、`agent:status`、`room:closed`、`room:reconnecting` / `room:recovered`。

同步与扇出集中在 Worker 的 append / poll 路径。**改消息语义永远不要动服务器**——服务器只搬箱子；语义在 `packages/shared` 和 `handlers.js`。

### 5.4 扩展通道

扩展用 `PollingAgent` 连同一个房间：
- `agent:hello` `{ roomId, roomToken }` → 取得 agent 席位（同一房间可以有多个 agent，最长 20 个令牌）
- `agent:msg` `{ envelope }` → 走和 `room:msg` 相同的 append 路径
- 房间里的信封通过 poll 发给 agent，所以**扩展看起来就是一个特殊客户端**，只是它发的 `agent:fetch` 请求需要它自己解密、自己回包。

### 5.5 构建

`scripts/build-sites.js`：

1. `sync:shared`
2. `vite build`
3. 把 `apps/web/dist` 每个文件 base64 塞进一个资源表
4. esbuild 把资源表 + `worker/index.js` 打成 `dist/server/index.js`

生成的包装层：`/api/*` → Worker 的 `fetch`；其他 GET/HEAD → 资源表；`/` 和 `/r/:id` 回落 `index.html`；`/assets/*` 长缓存不可变；其余 `no-cache` + `nosniff`；非 GET/HEAD 405。

### 5.6 D1 表（`drizzle/0000–0007`）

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

### 5.7 轮询客户端（`packages/shared/src/polling.js`）

- `PollSession`：`join` 一次 → `GET poll?after=<cursor>`，成功间隔 1s，失败指数退避到 10s（`401` 清令牌重新 join，`404/403/409` 视为房间关闭）。
- `send()` 串行队列，5xx 重试 3 次（退避 500ms×n）；`signals` 只试一次。
- `pollingRoom()` 把上述包装成 Socket.IO 形状（`on/off/emit`），所以 `useRoomLifecycle` 无需分支。
- `PollingAgent()` 是给扩展的 WebSocket 形状适配器。
- 服务端对轮询响应统一 `Cache-Control: no-store`。

需要一起改的常量（都在 `worker/index.js` 或 `packages/shared/src/protocol.js`）：30 分钟空闲、90s 租约、500 条日志、3 个座位、20 个 agent token、信令 TTL/限速、`computerKeyId` 哈希方式。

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

注意：`polling.js` 由 `index.js` 统一再导出，`import { pollingRoom, PollingAgent } from '@wt/shared'` 即可；扩展那边是复制副本，用相对路径 `./polling.js`。

### 6.1 逐字复制到扩展的七个文件（外加 agent-core）

`scripts/sync-shared.js` 做的是 `fs.copyFileSync`：

| shared 源 | 扩展目标 |
|---|---|
| `crypto.js` | `apps/extension/src/crypto.js` |
| `agent-settings.js` | `apps/extension/src/agent-settings.js` |
| `computer.js` | `apps/extension/src/computer-key.js` ← **改名了** |
| `follows.js` | `apps/extension/src/follows.js` |
| `polling.js` | `apps/extension/src/polling.js` |
| `recommendation.js` | `apps/extension/src/recommendation.js` |
| `seen.js` | `apps/extension/src/seen.js` |

同一脚本还会把 `packages/agent-core/src/*.js` 复制到 `apps/extension/src/agent-core/`，只把 `@wt/shared` 改写成 `../shared.js`。扩展里**只有相对路径 import，没有 `@wt/shared`**——MV3 的 service worker 不参与 workspace 解析。所以：

- 改 shared 或 agent-core 之后跑 `npm run sync:shared`。
- 改 `apps/extension/src/{crypto,agent-settings,computer-key,follows,polling,recommendation,seen}.js` 或 `src/agent-core/*` 会被覆盖。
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

config.js            SERVER_URL / AGENT_URL 推导（AGENT_URL = <origin>/api）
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

新增一个消息类型需要动的地方：`protocol.js`（加常量）→ `handlers.js`（加分派）→ 发送侧 → 服务端**不用改**（它不认类型）。但如果新类型改变了连接/重放语义，还要看 `useRoomLifecycle` 和共享的 `room-sync.js`。

### 7.5 队列的确定性

队列是同步的核心状态，规则是"所有人用同一串事件算出同一个结果"：

- 事件里带意图版本 `(counter, actor)`（`room-sync.js: createIntentClock / version / compareVersion`）。
- 每个字段（`queue` / `selection` / `playback`）独立版本，避免改队列把播放版本也顶掉。
- `queue.js` 里全是纯函数：`insertQueue`、`insertNext`、`editQueue`、`moveToFront`、`trimPlayed`。**不要在这些函数里读时钟、读随机数、读本地状态**，否则回放会分叉。
- 队列是「只追加 + 游标」：切到下一条只移动 `queueCursor`，已播条目留在数组里（`showItem` 里由 `trimPlayed` 保留最近 20 条，`MAX_QUEUE_ITEMS = 100` 仍是总数上限）。`QUEUE_NEXT` / `QUEUE_PREV` 的事件按 `fromItemId` / `toItemId` 定位，不依赖数组下标，漏收一条也能在后续事件里追上。
- 晚加入或断线重连时，客户端用 `RECOVERY_MS = 2000` 内的 `SYNC_REQUEST` / `SYNC_STATE` 拿到别人的完整快照（`validRecovery` / `recoveryWins` 判定），再用它覆盖本地。恢复包只带最近 10 条已播前缀，避免撞上 46KB 的信号大小上限。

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

- `SERVER_URL = VITE_SERVER_URL || location.origin`
- `AGENT_URL = new URL('/api', SERVER_URL).toString()`

开发时 `location.origin` 是 5173，Vite 把 `/api` 代理到 8787；托管时就是 Worker 自己的源。两者都是同源轮询，不需要额外开关。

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
| `src/syndication.js` | 公共 syndication 接口（无需登录，作为兜底） |
| `status.html/js` | 工具栏弹窗，显示状态、改设置 |

### 8.2 解析一条推文的完整链路

```
1. Web 房间发 agent:fetch { requestId, tweetId, mode }（加密信封）
2. 服务器 append + fanout → agent:msg → RoomAgent.onmessage
3. cipher.open 解密 → handleFetch
4. 先走 fetchTweetFromTab（登录态，能解年龄限制/敏感内容）；失败 → syndication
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
- 关闭码由 `polling.js` 从 HTTP 状态映射：`404` → 4004（房间已关，停止重试）、`403` → 4003（认证失败，重新取 agent token）、其余 → 4005（正常重连）。
- 没有可用的 x.com 标签页时，明确提示用户打开并登录，而不是静默超时。

---

## 9. 电脑端后台服务（`apps/daemon`）

Chrome 扩展之外的第二条解析端：一个纯 Node 进程，平时不启动浏览器。两者共用同一套房间调度（`packages/agent-core`）和同一套服务端协议，**服务端零改动**。

### 9.1 为什么有两个解析端

扩展的瓶颈在浏览器：MV3 service worker 会被回收，必须维持一个 x.com 标签页，内存随浏览器走。daemon 把与浏览器无关的部分（房间通道、解析请求、推荐/关注/去重）抽到 `packages/agent-core`，再给 daemon 配一套自己的存储和 X 访问方式：

| | Chrome 扩展 | daemon |
|---|---|---|
| 房间调度 | `apps/extension/src/agent-core/`（同步副本） | `packages/agent-core`（npm 包） |
| 存储 | `chrome.storage.local/session` | `state.json` + 进程内存 |
| X 访问 | 标签页里的内容脚本（`content/xapi.js`） | 直连 HTTPS 为主，无头浏览器兜底 |
| 登录态 | 用户现有的 x.com 会话 | 自维护的 Cookie 罐 |
| 常驻形态 | 浏览器后台 service worker | Node 进程 + 本地控制台 |

### 9.2 目录与职责

```
apps/daemon/
├── bin/wt-daemon.js      CLI：init / login-x / set-cookie / test-x / status / start / service
└── src/
    ├── index.js          房间服务装配：电脑账号登录 → 每个房间一个 RoomAgent
    ├── config.js         config.json、默认值、范围钳制、可编辑字段
    ├── storage.js        JsonFileStore（state.json）+ 内存 MemoryStore → chrome.storage 子集
    ├── logger.js         写日志文件
    ├── logs.js           给控制台读最近若干行
    ├── admin-http.js     仅回环的控制台 HTTP 服务（防护见 9.7）
    ├── admin-page.js     控制台单页（配置、Cookie、引擎、日志）
    ├── service.js        Windows 任务计划程序自启（生成 VBS 启动器）
    ├── clock-watch.js    休眠/时钟跳跃检测
    ├── process-info.js   内存占用采样
    ├── x-hybrid.js       引擎路由：直连 ⇄ 浏览器兜底
    ├── x-direct.js       直连引擎（无浏览器）
    ├── x-browser.js      无头浏览器兜底（CDP）
    ├── x-sign.js         请求签名、app shell 解析、queryId 发现、时间线归一化
    ├── x-login.js        一次性登录助手（弹出可见窗口抓 Cookie）
    ├── x-errors.js       XError 与"能否降级"的错误码表
    ├── cookie-jar.js     四种 Cookie 格式导入、重放、ct0 回写
    ├── http-transport.js node:https HTTP/1.1，CONNECT 隧道 + SOCKS5，按跳重放 Cookie
    └── cdp-client.js     原生 CDP 客户端，复用系统 Chrome / Edge
```

`packages/agent-core/src`：`computer.js`（常驻控制器）、`agent.js`（单房间 `RoomAgent`）、`discovery.js`、`follow-feed.js`、`settings.js`、`syndication.js`、`storage.js`（内存 StorageAdapter）。

### 9.3 启动链路

```
1. wt-daemon start
2. ensureComputerToken：config.json 里的 token → state.json 里的旧 token → 用 account 调 /api/auth/admin-login
3. createComputerController：生成/复用 ECDH P-256 密钥对，公钥 POST /api/computer/key
4. 轮询 GET /api/computer/rooms（默认 4s）→ 拿到房间列表
5. 每个房间：GET room snapshot → 用私钥解包房间密钥 → 起一个 RoomAgent
6. RoomAgent 走轮询通道收 agent:fetch / search:request / feed:request / recommend:request，
   经 XProvider 解析后把 item / *:items 事件加密回传
7. 控制台 127.0.0.1:4319 同时启动（可用 --no-admin 关闭）
```

`RoomAgent` 与扩展里跑的是**同一份代码**，差别只在注入的存储和 XProvider（见 `agent.js` 顶部注释）。

`wt-daemon stop` 不直接杀进程：先读 `config.json` 找到控制台地址，`GET /api/state` 确认 `dataDir` 是同一个，再 `POST /api/shutdown`；进程收到后走和 Ctrl+C 相同的退出路径（`service.stop()` 离开所有房间 → 关控制台 → 落盘），计划任务方式下 `wscript.exe` 也会随之正常结束。控制台被关闭（`adminHttp.enabled=false` 或 `--no-admin`）时 stop 会明确报错，而不是盲杀 `node.exe`。

### 9.4 XProvider 抽象与混合路由

两个引擎实现同一个接口，`HybridXProvider` 按 `x.mode` 决定用哪个：

| 模式 | 行为 |
|---|---|
| `auto`（默认） | 从直连开始；只有**可降级**错误才切到浏览器，之后按 `probeIntervalMs`（默认 6h）探测直连是否恢复 |
| `direct` | 永远直连，失败就报错 |
| `browser` | 永远走无头浏览器 |

可降级的只有三种：`x_blocked`、`shell_parse_failed`、`browser_required`。登录失效（401）和限流（429）**不降级**——浏览器看到的是同一个答案，降级只会多开一个浏览器。错误码是路由唯一依赖的字段（`x-errors.js`）。

浏览器进程按需拉起，空闲 `browserIdleMs`（默认 10 分钟）后关闭，内存还给系统。

### 9.5 直连引擎（`x-direct.js` + `x-sign.js`）

不启动浏览器，但仍是"像浏览器一样"访问 X：

1. 抓 x.com 的 app shell（15s 超时），从中解析 bearer、feature flags、ondemand 资源哈希和 chunk 地址。
2. 在 X 自己的 bundle 里扫当前 GraphQL `queryId`（最多 12 个 chunk、6s 预算）；结果按 `wtOp:<Name>` 缓存 14 天，shell 本身缓存 6 小时。
3. 复现 `x-client-transaction-id` 签名。
4. 调用与内容脚本相同的操作：`TweetResultByRestId`、`ImmersiveMedia`、`SearchTimeline`、`UserByScreenName` / `UserMedia`、`Viewer`、`CreateBookmark` / `DeleteBookmark`。

传输走 `node:https` 的 HTTP/1.1：支持 gzip/deflate/br、HTTP(S) CONNECT 隧道与 SOCKS5（`proxy.url` / `proxy.scope`），重定向时每一跳都重放 Cookie。**没有第三方 HTTP 依赖。**

### 9.6 浏览器兜底（`x-browser.js` + `cdp-client.js`）

被 X 风控或页面结构变化挡住时，用原生 CDP 启动系统的 Chrome（找不到用 Edge），在真实页面里加载**扩展同款的 `content/xapi.js`**——TLS 指纹、HTTP/2、X 自己的 JS 全都和真人浏览器一致。Cookie 每分钟最多同步一次，空闲后关闭进程。

### 9.7 本地控制台

daemon 手里有电脑账号 token、房间密钥和 X Cookie，所以这个 HTTP 服务刻意收得很窄：

- 只绑 `127.0.0.1`（默认 4319）。
- `Host` 必须是回环名，挡 DNS rebinding；写请求的 `Origin` 必须是控制台自己（无 Origin 的 CLI/curl 放行）。
- 只接受 JSON body，上限 64 KB——跨站表单无法触发操作。
- 路由见 `admin-http.js`：`/api/state`、`/api/logs`、`/api/settings`、`/api/config`、`/api/reconnect`、`/api/x/*`、`/api/shutdown`。`shutdown` 先回 200，再延迟触发退出，避免请求方拿不到响应。
- 可编辑字段白名单在 `EDITABLE_CONFIG_PATHS`；`serverUrl`、`account`、`computerToken` 不在其中，要改必须重跑 `wt-daemon init`（会重新登记公钥）。
- 只有 `adminHttp.{enabled,host,port}` 需要重启，其余改动运行时生效；数值统一由 `CONFIG_LIMITS` 钳制。

### 9.8 数据目录

默认位置：Windows `%LOCALAPPDATA%\WatchTogether\daemon`，macOS `~/Library/Application Support/WatchTogether/daemon`，Linux `$XDG_CONFIG_HOME/watchtogether-daemon`；可用 `--data-dir` 或 `WT_DATA_DIR` 覆盖。

| 文件 | 内容 |
|---|---|
| `config.json` | 配置（写入时 `0600`），含电脑账号密码与签发的 token |
| `state.json` | 持久状态：电脑 token 与 P-256 密钥对（`wtComputer`）、房间密钥、`wtOp:*` queryId 缓存（同样 `0600`） |
| `x-cookies.json` | X Cookie 罐（`ct0` 轮换会回写，`0600`） |
| `logs/` | 按天滚动的日志，保留 `log.keepDays` 天 |
| `browser-login-profile/` | `login-x` 用的独立浏览器配置目录 |
| `browser-profile/` | 兜底无头浏览器用的配置目录 |

`state.json` 损坏时会被改名成 `.corrupt-<时间戳>` 并从空状态启动，不会直接覆盖掉现场。

### 9.9 休眠、自启与自检

- **休眠/时钟跳跃**：`clock-watch.js` 每 30s 检查一次，定时器迟到超过 90s 就判定为休眠，主动重连并丢弃缓存（服务器连接和 CDP socket 这时都已经失效）。
- **Windows 自启**：`service install` 默认写任务计划程序条目，登录后 20s 用隐藏窗口的 VBS 启动 `wt-daemon start`，进程活着任务就是 Running，崩溃后由 RestartOnFailure 拉起。权限不够时退回启动文件夹方式（同样隐藏窗口，但没有崩溃自动拉起）。跑在用户交互会话里，所以 `%LOCALAPPDATA%`、代理设置和 `login-x`/兜底用的浏览器都可用。
- **自检**：`wt-daemon status --check` 看配置、Cookie、引擎与控制台状态；`test-x` 分别测直连与浏览器兜底（`--skip-direct` / `--skip-browser` 可跳过）。

```bash
node apps/daemon/bin/wt-daemon.js init --server-url https://… --username computer
node apps/daemon/bin/wt-daemon.js login-x        # 或 set-cookie 导入
node apps/daemon/bin/wt-daemon.js test-x
node apps/daemon/bin/wt-daemon.js start
node apps/daemon/bin/wt-daemon.js stop         # 经控制台通知退出；不要用 schtasks /End
npm run daemon:build                              # dist/daemon，内联 shared + agent-core
```

---

## 10. "我要改 X" 速查

| 想做的事 | 主要文件 | 别忘 |
|---|---|---|
| 加一种房间消息 | `packages/shared/src/protocol.js`（`MSG`）→ `room/handlers.js` → 发送侧 | 服务器不用改；扩展如果要处理，记得 `sync:shared` |
| 改队列行为 | `apps/web/src/queue.js` → `room/useQueue.js` | 纯函数保持确定性；跑 `queue:check` |
| 改播放纠偏 | `apps/web/src/playback-sync.js` → `room/usePlaybackEngine.js` | 跑 `playback-sync:check` |
| 改进度条/控制条 | `room/components/Player.jsx` + `room/useSeek.js` + `styles.css` | 一条 track、非受控 input、不要引入 overlay |
| 改房间/加入流程 | `App.jsx` + `RoomDialog.jsx` + `room/useRoomLifecycle.js` | 服务端看 `worker/index.js` 的 join/poll |
| 改加密/信封 | `packages/shared/src/crypto.js` | `npm run sync:shared`；`crypto:check`；AAD 改了就破坏兼容 |
| 改推文解析（扩展） | `apps/extension/src/agent.js` / `xapi.js` / `syndication.js` | `xapi:check`、`m0:syndication` |
| 改房间调度（两端共用） | `packages/agent-core/src/agent.js`、`computer.js` | `npm run sync:shared`（扩展跑的是副本）；`agent-core:check` |
| 改 daemon 的 X 访问 | `apps/daemon/src/x-hybrid.js` → `x-direct.js` / `x-browser.js` / `x-sign.js` | 降级只认 `x-errors.js` 的三个码；`daemon:check` |
| 改 daemon 控制台/配置 | `apps/daemon/src/admin-http.js`、`admin-page.js`、`config.js` | `EDITABLE_CONFIG_PATHS` 白名单；`daemon-admin:check` |
| 改服务端 | `worker/index.js` + `drizzle/`（新迁移） | `sites:check`、`signals:check` |
| 改账号/资料库 | `worker/index.js`、`apps/web/src/library-sync.js` | `library:check`、`sites:check` |
| 改样式/主题 | `apps/web/src/styles.css`、`theme.js` | 看 5173；单端口产物要 `npm run build` 后 `dev:sites` |

---

## 11. 陷阱

1. **本地是轮询，不是实时。** 消息最多 1 秒延迟，和生产一致；别按"瞬时"去设计交互或写测试断言。
2. **共享文件被复制，不是被引用。** 改 `packages/shared/src/{crypto,computer,agent-settings,follows,polling,recommendation,seen}.js` 之后必须 `npm run sync:shared`，否则扩展跑的是旧代码。注意 `computer.js → computer-key.js` 改过名。
3. **服务端只有一份。** 路由、认证、租约、限速都在 `worker/index.js`；本地 `dev:api` 跑的就是它，改完立即对本地和托管同时生效。
4. **服务器看不到消息类型。** 不要试图在服务端做业务校验；那会要求服务器解密，破坏整个模型。校验放 `sanitize.js`（客户端，输入不可信）。
5. **不要给播放位置建 React state。** 它每秒变化多次；用外部 store。同理，进度条拖动只改 DOM。
6. **不要叠加进度条图层。** 一条原生 track + CSS 变量渐变就够。
7. **`solo` 分支到处都有。** 改同步逻辑时确认 solo 是否需要同样行为（通常不需要）。
8. **扩展有两份 `BRIDGE_VERSION`。** `src/feed.js` 和 `content/feed.js` 必须同时改。
9. **`public` 房间没有秘密。** 密钥由房间号推导；别把私密内容放进公开房。
10. **不要提交 `apps/extension/src/{crypto,computer-key,polling,...}.js` 的手工改动**——它们会被同步覆盖。
11. **房间关闭没有墓碑。** 客户端只能从轮询 `404` 得知，所以文案统一为"已过期或被销毁"。
12. **`packages/agent-core` 也是复制的。** 扩展里跑 `apps/extension/src/agent-core/` 的副本（只改写 import），daemon 直接用 npm 包；改完公共调度必须 `sync:shared`，否则扩展和 daemon 行为不一致。
13. **daemon 的控制台只绑回环。** 新增路由要同时满足 `Host`/`Origin` 检查和可编辑字段白名单；`serverUrl`、`account`、`computerToken` 故意不可热改（改服务器要重新登记公钥）。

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

其余：`polling:check`、`bridge:check`、`xapi:check`、`recommendation:check`、`settings:check`、`computer-settings:check`、`library:check`、`follows:check`、`m0:extension`、`m0:syndication`、`signals:check`。

daemon / agent-core（不需要服务端，也不启动浏览器）：

```bash
npm run agent-core:check     # RoomAgent + 关注流 + 房间服务（假 socket）
npm run daemon:check         # Cookie、签名、引擎降级、HTTP 传输
npm run daemon-admin:check   # 控制台、请求防护、日志脱敏、自启任务
npm run daemon:build         # 打包到 dist/daemon
```

需要服务端的脚本默认连 `http://127.0.0.1:8787`（先 `npm run dev:api`），可用 `BASE_URL` 覆盖；`signals:check` 自带进程内 Worker，不需要先起 API：

```bash
npm run dev:api &
BASE_URL=http://127.0.0.1:8787 npm run m2:check
```

单端口产物（`npm run build` 之后）：

```bash
npm run dev:sites
BASE_URL=http://127.0.0.1:8787 npm run m2:check
```

---

## 附：读代码的顺序建议

1. `packages/shared/src/protocol.js` —— 5 分钟知道有哪些消息和能力边界。
2. `packages/shared/src/crypto.js` —— 理解 AAD 与信封。
3. `worker/index.js` 的 `validateEnvelope` / append / poll 扇出 —— 服务器到底有多"笨"。
4. `apps/web/src/room/handlers.js` —— 客户端如何把事件变成状态。
5. `apps/web/src/room/usePlaybackEngine.js` + `playback-sync.js` —— 同步最难的部分。
6. `apps/extension/src/agent.js` 的 `handleFetch` —— 视频从哪来。
