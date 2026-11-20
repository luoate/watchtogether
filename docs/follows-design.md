# 关注 X 视频作者：设计文档

## 一、方案概览

一句话：**关注列表存在账号加密库里（和收藏同构），通过扩展拉取作者最新视频，结果进入房间队列。**

不新增服务端表、不新增 GraphQL 操作、不改盲中继协议——这是它最便宜的地方。

---

## 二、现状里三条决定设计的事实

1. **只有扩展能访问 x.com**。页面和 Worker 都没有登录态（`apps/extension/src/feed.js` 用已登录标签页跑 GraphQL）。
2. **搜索已经支持 X 原生操作符**。`apps/extension/content/xapi.js` 的 `searchVideos` 只是把 query 拼上 `filter:videos` 交给 `SearchTimeline`，所以 `from:alice` 天然可用，**不需要新 op**。
3. **房间事件是广播的**。`RECOMMEND_REQUEST` / `SEARCH_REQUEST` 都会以加密信封发给房间所有人，推荐来源的 topic 还会显示在结果里。**关注列表如果走房间链路，等于告诉同房间的人你关注了谁。**

第 3 点的解法已经存在：扩展 manifest 里配了 `externally_connectable`（`apps/extension/manifest.json`），`background.js` 也已经有 `onMessageExternal` 监听，目前只处理 `wt-pair`。**把这条私有通道扩成 `wt-follow-feed`，关注功能就不经过房间中继。**

---

## 三、数据模型

### 存储：复用加密账号库

在 `packages/shared/src/library.js` 的 `LIBRARY_KINDS` 加 `'follows'`：

```js
export const LIBRARY_KINDS = Object.freeze(['favorites', 'topics', 'seen', 'follows', 'followfeed']);
```

Worker 直接 import 这个 `isLibraryKind`（`worker/index.js`），**服务端一行代码都不用改**，`/api/me/library` 自动接受新 kind。

本地镜像照抄 `apps/web/src/favorites.js` 的模式：`wt:follows:v1:<userId>`。

### 条目结构

```js
{
  handle: 'alice',        // 规范化 [A-Za-z0-9_]{1,30}
  name: 'Alice',          // 显示名，可空
  avatar: 'https://pbs.twimg.com/...',  // 可空
  addedAt: 1735689600000,
  lastCheckedAt: 1735693200000,  // 上次拉取时间
  lastItemId: '1234567890',      // 上次看到的最新视频（只用于跨端合并，不过滤刷新结果）
  muted: false,           // 可选：暂不提醒
}
```

上限 **50 个**（payload 很小，主要是 UI 和拉取预算的考虑）。

### 为什么不用新表

- 关注是个人的，不是房间的；服务端不该读它。
- 不需要跨端推送：扩展本来就在每台登录设备上。
- 一旦进表，就要处理"服务端知道谁关注谁"的隐私问题，与盲中继的设计原则冲突。

> 代价要说明：以后想做"关注更新推送"时，服务端帮不上忙，只能靠扩展本地定时器。

---

## 四、视频从哪来

| 方案 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| **A. 媒体时间线（P2，首选）** | 每人一次 `UserMedia` GraphQL | 作者全部视频、严格按时间、不受搜索排序影响 | 依赖 op 发现，X 换 id 时要靠运行时查找 |
| B. 搜索（原 P1） | `from:<handle> filter:videos` | 零新 op，复用现成代码 | Top/Latest 排序会漏视频、相邻页可能重复 |
| C. syndication 端点 | 已授权 `cdn.syndication.twimg.com` | 不需要 x.com 标签页 | 只能取单条，拿不到作者时间线 |

**P2 起 A 为首选，B 是兜底**，两者都在 `apps/extension/content/xapi.js` / `apps/extension/src/follow-feed.js`：

1. `UserMedia` 与 `SearchTimeline` 一样没有可靠的 fallback queryId，由运行时在 X 自己的
   bundle 里查找；`screen_name` + `count: 20`，翻页走 `parseTimeline` 返回的 bottom cursor。
2. 桥接消息 `wt-user-media`（`handle` + `cursor`），ping 时多报一个 `hasUserMedia`，
   桥接版本升到 4，旧标签页会被自动重新注入。
3. `fetchAuthorPage` 第一次请求先走时间线；时间线一旦失败（X 拒绝、op 找不到、旧内容
   脚本），整页回退到搜索路径，一次刷新绝不混合两个来源。

**每次刷新只查一位作者**，要一页 **10 条**。

翻页用两个东西配合，而不是只靠 `exclude`：

- `cursor`：`SearchTimeline` 返回的翻页游标。这一页的未展示视频被取完时，回包带上 X 的下一页
  游标；页里还有剩余时，回包原样带回这次请求的游标（首页就是空串），表示"下次重取这一页"。
- `exclude`：本次房间会话里已经展示过的 id（最多 40 个）。重取同一页时靠它跳过已展示的卡片；
  X 在相邻页之间偶尔重复同一条，也由它兜底。

一次翻页在扩展内部最多走 `FOLLOW_PAGE_MAX_PAGES = 4` 个 `SearchTimeline` 页，凑满 10 条就停。
扩展确认没有更早的视频时标记 `exhausted`，下一次刷新回到最新一页。**空 cursor 不等于从头开始**：
只要没 `exhausted`，下一次刷新就带着 `exclude` 重取这一页。

**进入房间后的第一次刷新总是最新十条**，与看过的视频无关：分页状态只存在当前房间会话
（`useFollows` 的 `pagerRef`），进房间时为空，第一次请求不带 cursor、不带 exclude。
之后的刷新才从上一页的 cursor 继续，取更早的十条；`exhausted` 后再点一次刷新重新取最新十条。

---

## 五、传输：扩展直连 + 房间加密请求

同一台设备上装有扩展时，页面直连它，不经过房间：

```
页面 ──chrome.runtime.sendMessage(extensionId, {type:'wt-follow-feed', handles:[...]})──▶ 扩展
                                                                                          │
页面 ◀────────────────────── {ok, items:[{handle, item}]} ────────────────────────────────┘
                                                                                          │
                                                                                    x.com 标签页
```

- 扩展 ID 在配对（`wt-pair`）时一并回传，页面存 localStorage。
- 站点白名单要加部署域名（`sites-origins.js` 已有机制）。
- 降级：未安装/未配对 → 走下面的房间加密请求（在线电脑）或账号库缓存。

### 手机发起刷新（房间加密请求）

手机没有扩展也没有 x.com 登录态，但它可以让房间里那台一直在线的电脑代为读取。
请求和回包都复用房间事件，但**房间成员只看到密文**：

```
手机                                                     在线电脑（扩展）
 │ 1. GET /api/computer/key 取电脑 P-256 公钥                      │
 │ 2. 生成一次性 replyKey（32 字节）                                │
 │    request = {v:1, requestId, handles:[handle], replyKey,        │
 │               cursor, exclude:[已展示 id], limit:10}            │
 │    sealed  = ECDH(ephemeral, 电脑公钥) → HKDF(salt=requestId,    │
 │              info='wt-follow-request-v1') → AES-GCM(AAD=keyId)   │
 │ 3. room event {type:'follow:request', requestId, sealed} ──────▶ │ 4. 用自己的私钥开
 │                                                                  │ 5. fetchFollowFeed(handles)
 │                                                                  │ 6. reply = {v:1, requestId,
 │                                                                  │      fetchedAt, groups[]}
 │ 7. ◀──────────── {type:'follow:items', requestId, sealed} ────── │    sealFollowReply(replyKey)
 │ 8. openFollowReply → followPagingFromReply → applyPage            │
 │    （新 cursor 存进本次会话；只有首页写进加密库）                     │
```

- 电脑私钥只在扩展里，注册到服务器的是公钥；解不开的请求直接回 `agent:error`。
- 回包用请求里携带的 `replyKey` 密封，AAD 绑定 `requestId`，只有发起者能打开；
  同一房间的其他设备即使收到事件也读不出任何内容。
- 回包为信封体积做了裁剪：一条请求只回一位作者的一页十条、每条最多 4 个清晰度、
  文案 300 字，远低于 `MAX_ENVELOPE_BYTES`。回包带 `cursor` 和 `exhausted`，
  下一次刷新从它继续。
- 电脑端从 `RoomAgent` 的 `onEnvelope` 分支处理，串行执行（`followChain`），
  所以手机连点刷新不会并发打开多个 x.com 页面。
- 超时 50 秒；扩展不在线或电脑没登记公钥时，面板给出明确提示并显示缓存。

### 服务器数据库里的刷新结果（`followfeed`）

**只有每位作者那次"从最新开始"的首页十条会写进账号加密库**，无论刷新是本机扩展
直连还是房间里的电脑代读。更早的批次（带 cursor 的翻页结果）只留在发起刷新的那台
设备的本次房间会话里，不写库、不占 `user_library` 的体积，也不会覆盖首页。

写库的路径不变：`onCacheChange` → 合并 `followfeed` → `pushLibrary` 写进 D1 的
`user_library`；其他设备通过 `pullLibrary` 读回。所以：

- 手机刷新后立刻写库；在**下一次手机刷新之前**，其他设备打开关注面板都能直接用
  库里这份首页列表（无需再请求电脑）。
- 手机在电脑离线时也能看到上次的首页，只是新鲜度取决于上次刷新时间。
- 缓存是派生数据，按作者合并、取 `checkedAt` 较新的一份。

**明确的取舍**：作者 handle 不上房间明文。直连时不出本机；手机发起时只出现在
密封载荷里。只有入队动作会作为普通房间消息广播。

---

## 六、刷新的语义

刷新是按作者、按批次进行的，不再有"新视频"判定：

1. **每次进入房间后的第一次刷新 = 这位作者的最新十条**，不管本机看过没有，也不看
   `lastItemId`。
2. **再次刷新 = 除已展示的十条之外的更早十条**（cursor 继续 + exclude 兜底）。
3. 游标走完后再刷新，回到最新十条。分页状态只在本次房间会话内有效，刷新页面或换
   房间就重置。
4. 只有第 1 步的首页写进加密库；更早批次不写库。

**看过的视频也能入队**：入队只按"是否已在当前队列"去重，不查已看记录。所以作者
新发的视频即使之前看过，再刷出来仍然可以加入队列——这正是用户要的行为。

刷新时机：**只有用户手动点某位作者的"刷新"**。打开面板不触发抓取，只读账号库里的
首页；没有后台轮询，和上一轮性能优化的方向一致。

---

## 七、交互设计

### 1. 关注入口（三处）

- 播放器信息区 / 队列卡片上的 `@handle` 旁加关注图标；
- 发现面板搜索结果卡片右下角；
- 关注面板顶部的手动输入框（支持粘贴 `@handle` 或主页链接）。

每位作者卡片头部有「只看」按钮：只显示这一位作者的卡片（面板标题变为
「只看 @handle」），再点一次回到全部。取消关注被过滤的作者时过滤自动失效。

### 2. 新面板

侧栏和移动端 tab 加「关注」，与「收藏」「发现」并列。每位作者一张卡片，
默认预览 **1 条**视频，可展开全部十条：

```
关注                                   12 位 · 本账号

┌ 头像 @alice  3 分钟前刷新 · 10 条        ┐
│ [刷新] [这 10 条入队] [取消关注]           │
│ ┌封面┐ @alice · 2 小时前                  │
│ │    │ 标题（正文第一行）                  │
│ │    │ 简介两行…                    [入队] │
│ └────┘                                    │
│ 展开全部 10 条 ⌄                           │
└───────────────────────────────────────────┘
```

- 卡片与收藏/推荐共用 `.recommend-card`：封面、作者 + 相对时间、标题（X 没有标题，
  取正文第一行）、两行简介。
- 「入队」把视频**插到当前播放视频的下一条**（`QUEUE_ADD` 带 `afterItemId`），
  不打断正在播放的视频。连续点多个"入队"时按点击顺序依次排在这批之后。
- 单条已在本机队列里时按钮显示「已在队列」并禁用；已看过但不在队列里的视频照常可入队。
- 「这 N 条入队」一次把当前批次里还没入队的视频按顺序插入。
- 关注列表**不同步到房间**，只有入队动作会变成房间消息。
- 面板里明确写：「关注列表只保存在你的账号，不会同步给房间成员」。

### 3. 设置项

无。刷新完全由用户手动触发，避免后台轮询的耗电与 X 请求量。

---

## 八、模块与改动清单

| 文件 | 改动 | 量级 |
|---|---|---|
| `packages/shared/src/library.js` | `LIBRARY_KINDS` 加 `follows` / `followfeed` | 1 行 |
| `packages/shared/src/follows.js`（新） | 规范化 / 合并 / query / 单页切分（`pageFollowItems`）/ 请求与回包校验（含 cursor、exclude），纯函数 | ~440 行 |
| `packages/shared/src/computer.js` | 关注刷新请求/回包的 Web Crypto 密封 | ~140 行 |
| `packages/shared/src/protocol.js` | `follow:request` / `follow:items` 消息类型 | 2 行 |
| `apps/web/src/follows.js`（新） | localStorage + 加密库同步，镜像 favorites.js | ~100 行 |
| `apps/web/src/computer-key.js` | noble 版请求密封 / 回包解封 + 引擎调度 | ~70 行 |
| `apps/web/src/room/useFollows.js`（新） | 状态、单作者刷新与翻页（直连 / 房间）、首页写库、入队 | ~340 行 |
| `apps/web/src/room/handlers.js` | 分发 `follow:items` 与关注请求错误 | ~10 行 |
| `apps/web/src/room/components/FollowsPanel.jsx`（新） | 面板 UI | ~150 行 |
| `apps/web/src/App.jsx` | 关注状态、library 同步 loop 加 `follows`、入队动作、tab 注册 | ~90 行 |
| `apps/web/src/room/components/SideTabs.jsx` / `MobileTabs.jsx` | 新 tab | ~10 行 |
| `apps/web/src/room/components/Player.jsx` / 队列卡片 | 关注按钮 | ~30 行 |
| `apps/extension/content/xapi.js` | `searchVideos` 加 `product`、放宽长度 | ~10 行 |
| `apps/extension/src/follow-feed.js`（新） | 单作者分页拉取（cursor + exclude）与多作者兼容路径 | ~150 行 |
| `apps/extension/src/agent.js` | `follow:request` 分支（串行执行、回包裁剪） | ~70 行 |
| `apps/extension/background.js` | `onMessageExternal` 加 `wt-follow-feed` | ~30 行 |
| `scripts/follows-check.js`（新） | 纯函数 + 密封往返检查 | ~380 行 |

服务端 Worker：**0 行**（复用现有信封中继与 `/api/me/library`）。

---

## 九、分期

**P1（可用，已完成）**
关注/取关、加密同步、面板、**按作者刷新（每次十条，可翻到更早批次）**、单条卡片预览与
展开、插到当前视频之后入队（本机扩展直连，或手机上经房间请在线电脑代读）、
服务器加密库里的首页 `followfeed` 缓存、检查脚本。

**P2（好用，进行中）**
`UserMedia` 路径（已完成：时间线优先、搜索兜底）、只看此人（已完成）、
未读徽标（暂缓）、自动刷新（不做：默认关闭的自动轮询与性能方向冲突）。

**P3（可选）**
`chrome.alarms` + 通知的离线提醒；这需要新的 `notifications` 权限，且只在浏览器运行时可提醒。

---

## 十、动手前必须验证的三件事

1. **`(from:a OR from:b) filter:videos` 在 x.com 搜索里是否真的返回作者视频**——OR 组合和括号的行为要实测，这决定方案 A 成不成立。
2. **`product: 'Latest'` 下 `from:` 结果的时间顺序**是否稳定，以及相邻页之间是否重复条目——翻页的 cursor 与 exclude 都依赖这两点。
3. **页面拿扩展 ID 的路径**：`externally_connectable` 目前只对 localhost 和部署域名生效，本地和线上两条路径都要走通。

如果第 1 条不成立，就退回方案 B（`UserMedia`），改动集中在 `apps/extension/content/xapi.js`，其余设计不变。

---

## 十一、需要拍板的点

**关注列表是否允许"被房间看到"**。不允许明文：本机有扩展时直连；手机发起时把请求
密封给在线电脑的公钥、回包用一次性对称密钥密封，房间成员只见密文。刷新结果同时写
账号加密库 `followfeed`，在下次刷新前所有设备都直接读库，见第五节。
