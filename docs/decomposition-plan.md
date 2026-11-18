# App.jsx 重构后续规划

## 当前状态

`App.jsx` 3042 行，29 个 `useEffect`，53 个组件内顶层函数。已从 6266 行减少 3224 行。

已完成 Step 6 / 7 / 8 / 9 / 10 / 11 / 12 / 13：播放引擎进 `room/usePlaybackEngine.js`，推荐系统进 `room/useRecommendation.js`，发现/搜索进 `room/useDiscovery.js`，管理台进 `room/useAdminRoom.js` + `room/components/AdminConsole.jsx`，播放器 JSX 进 `room/components/Player.jsx`，房间生命周期进 `room/useRoomLifecycle.js`，侧边栏各 panel 进 `room/components/` 下的独立组件，status 提示进 `room/useStatus.js`。

计划中的九个步骤全部完成。`App.jsx` 现在是组合层：持有根状态、组合所有 hook、渲染 panel 组件。

---

## 提取顺序（共 9 步，全部完成；实际减少约 3220 行 → 3042 行）

---

### Step 6：`usePlaybackEngine.js`（已完成，309 行）

**大小**：~650 行（含一个巨大的 useEffect）

**负责**：
- `playVideo()` / `resumeFromGesture()`
- `sampleMedia()` — 从 video element 读缓冲/位置采样
- `applyPlayback()` — 核心播放器状态机（seek 同步、clock 校正、DOM 更新）
- `followRoom()` — 跟进房间进度
- 所有视频 `useEffect`：timeupdate / play / pause / seeking / ended / loadedmetadata / waiting / canplay / error
- `showItem()` 的播放器侧（positionMs/duration/buffering 归零、graceUntil 计时器、watchProgress 重置）
- `togglePlay()` / `toggleMute()` / `toggleFullscreen()`
- Controls awake 逻辑：`wakeControls` / `toggleControls` / 5 个相关 useEffect
- Controls timer ref

**App.jsx 保留**：seek wrapper、showItem 的 queue 侧调用（commitQueue + cursor）、player overlay JSX

**提取难点**：`applyPlayback` 依赖 `acceptIntent`（room-sync 层）、多个 room sync refs、sanitize 函数。需要传入完整 ctx（videoRef/playbackRef/seekingRef + clock setters + serverNow）。

---

### Step 7：`useRecommendation.js`（已完成，799 行）

**大小**：~600 行（实际 799 行）

**负责**：
- `recommendClock()`（intent clock 实例）
- Recommendation state reducer + `updateRecommendation()`
- `clearRecommendTimeout()` / `finishRecommendRequest()`
- 所有推荐相关 refs：`recommendQuickRef`、`recommendInitialRef`、`recommendAttemptsRef`
- `requestRecommendation()`
- `requestExploreNext()`
- `requestInitialQueue()`
- `handleRecommendRequestEvent()` / `handleRecommendItemsEvent()`
- `applyRecommendAction()`
- `handleRecommendActionEvent()` / `handleRecommendSettingsEvent()`
- 推荐 UI：candidates 列表渲染 + accept/dismiss/reorder 操作
- `toggleAutoRefill()`
- `recommendCandidateAction()` / `acceptAllCandidates()`

**App.jsx 保留**：`useRecommendation` 调用与 deps bag、JSX 推荐 panel 渲染（`RecommendationPanel.jsx`）

**完成情况**：hook 返回 `recommendation` 等状态，App 通过 `depsRef` 传参；`room/handlers.js` 的 RECOMMEND_* 分支继续调用 hook 暴露的 `handleRecommend*`，无需改动 handlers 协议。

---

### Step 8：`useDiscovery.js`（已完成，245 行）

**大小**：~490 行（实际 245 行）

**负责**：
- Discovery refs：`lastDiscoveryRef`、`searchPendingRef`、`searchTimeoutRef`、`searchRequestIdRef`
- `seenRequestFields()` / seen intent 相关
- `broadcastSeenState()` + `scheduleSeenBroadcast()` + `saveSeenHistory()` — seen state 上报（每 30s 轮询 + 事件触发）
- `notePlaybackProgress(video)` — 记录播放进度到 seenBloom
- 自动补仓 `useEffect`（auto feed 触发 requestRecommendation）
- `canRequestDiscovery()` / `retryDiscovery()`
- `requestSearch()` — 发送 SEARCH_REQUEST 到 agent
- `randomSearch()` / `searchTopic()`
- 所有 discovery refs 归入 hook
- Discovery panel JSX（topic preset、search input、results list、queue chips）

**App.jsx 保留**：discovery state（topics / topicDraft / searchQuery 等已有 state）

**提取难点**：topic/topicDraft state 是否移到 hook 还是留在 App；search results 直接渲染在 App.jsx（需要确认 state 归属）。

**完成情况**：`searchQuery` / `searchBusy` / `requestFeedback` 和全部 discovery refs 移入 hook；见 `useDiscovery.js`。自动补仓 effect 留在 App（它还依赖 `recommendPendingRef` 和 `recommendation.autoRefill`），通过 hook 暴露的 `canRequestDiscovery` / `searchPendingRef` 与 discovery 交互。topics / topicDraft 按原计划留在 App。

---

### Step 9：`useAdminRoom.js`（已完成：hook 320 行 + `AdminConsole.jsx`）

**大小**：~380 行

**负责**：
- Admin panel refs：`adminRoomsRef`
- 所有 admin 函数：`createManagedUser()` / `deleteManagedUser()` / `destroyAdminRoom()`
- `pairComputer()`
- `createRoom()`（单人房间和公开房间的创建）
- `joinRoom(event)` — 键盘/扫码入口
- `joinPublic(room)`
- Admin panel JSX（创建房间 / 公开入口 / 配对按钮 / 管理列表 / 删除按钮）
- Admin 相关 state：`adminRooms`

**App.jsx 保留**：Room 主流程（join logic 保留在 App），Admin JSX 几乎全部移出

---

### Step 10：`useRoomLifecycle.js`（已完成，559 行）

**大小**：~420 行（实际 559 行）

**负责**：
- Room 连接 refs：`roomClosedRef`、`joinConnectingRef`、`initialQueueRoomRef`、`discoveryRequestsRef`、`ignoredDiscoveryRef`
- `retryRoomConnection()` / `joinRoom()`（socket 重连 + 首次加入）
- `stampIntent()` — intent 签名
- `sendEvent()` — 发送加密消息
- `sendSignal()` — 发送 signal
- `recoveryBundle()` / `requestRecovery()`
- `handleSignal()`
- `publishStatus()`
- `tickCoordination()` — coordination clock 触发
- `broadcastPlayback()` / `sendSeek()`（广播 throttling）

**App.jsx 保留**：socket 初始创建（`roomConnection()`）已在组件外部；JSX 状态无关部分；handlers 中的 room sync refs（`roomSyncRef`、`intentClockRef`）

**提取难点**：`sendEvent` 返回 Promise，多处调用方需要 `await` 结果。需要暴露一个 `sendEvent` 函数引用。

**完成情况**：hook 返回 `joinRoom` / `retryRoomConnection` / `stampIntent` / `sendEvent` / `broadcastPlayback` / `sendSeek` / `publishStatus` / `tickCoordination` / `handleRoomClosed`；`sendSignal` / `recoveryBundle` / `requestRecovery` / `handleSignal` 为内部函数。自动加入 effect、`sendChainRef`、`signalIngressRef`、`statusSentRef`、`clientSeqRef` 等连接相关 refs 一并移入。`useDiscovery` / `useRecommendation` 比本 hook 先调用，它们的 `sendEvent` / `stampIntent` 通过 `roomLifecycleRef` 在调用时解析；其余调用方直接使用返回值。

---

### Step 11：`components/Player/`（已完成：`room/components/Player.jsx`，memo 化）

**大小**：~400 行 JSX

**负责**：
- 视频区播放器 JSX（player container、overlay controls、seek bar、volume/mute/caption/fullscreen 按钮）
- 播放器控制栏 `PlayerControls`（transport buttons、time display、buffer indicator）
- 播放错误/重试 UI（error overlay、unmute prompt）
- 从 App.jsx 的超长 JSX return 中逐块移出

---

### Step 12：`components/SidePanels/`（已完成：`room/components/` 下 10 个组件）

**大小**：~600 行 JSX

**负责**：
- Chat panel（消息列表、input）
- Queue manager（列表管理、up/down/next/remove 按钮）
- Discovery panel（search input、results、queue chips）
- Recommendation panel（candidates、acceptAll、action buttons）
- Members panel（参与者列表）
- Admin panel（管理界面）
- 每个 panel 提取为独立组件（`ChatPanel`、`QueueManager`、`DiscoveryPanel` 等），通过 props 接收数据和回调

**完成情况**：拆为 `SideTabs`、`MobileTabs`、`MembersMenu`、`QueuePanel` + `TopicStrip`、`DiscoveryPanel`、`FavoritesPanel`、`ParsePanel`、`SettingsPanel`、`ManagePanel`、`ChatPanel`、`RoomInfoPanel`，统一放在 `apps/web/src/room/components/`（未再建 `SidePanels/` 子目录，与已有 `Player.jsx` / `AdminConsole.jsx` 平级）。组件只收数据和回调；`hidden={…}` 的可见性语义保持不变，所以切 tab 时 panel 仍常驻挂载，`chatListRef` 等 ref 不受影响。`ChatPanel` 的时间格式化改用 `utils/time.js` 新增的 `formatClock`（原先定义在 App.jsx）。`RecommendationPanel` 未重拆，继续由 `DiscoveryPanel` 直接渲染；admin panel 早在 Step 9 已拆出为 `AdminConsole.jsx`。App.jsx 的 JSX return 从 ~1055 行降到 ~415 行。

---

### Step 13：`useStatus.js`（已完成，25 行）

**大小**：~90 行

**负责**：
- `setStatus` 的所有调用合并为 `useStatus` hook
- `statusMessageRef`（最后一条 status 的时间戳，5s 内不重复显示）
- status 相关 state：`statusRef`、`statusVisible`
- 自动消失逻辑（3s 后 clear）、队列确认弹窗的 status 特殊处理

**备注**：此 hook 规模小，可以在任何时候并行提取。

**完成情况**：`useStatus()` 返回 `{ statusMessage, setStatus }`，内部持有本轮唯一的 toast 文本和自动消失 effect（>120 字的提示 3.6s，其余 2.4s）。例行状态（“正在…/已连接/已暂停/…”）依旧清空 popup 而不替换。原计划里的 5s 去重没有落地：现有调用方没有重复触发的场景，加上去反而会让连续两次“已收藏”之类的提示只显示一次，属于行为变化，故保持原语义。

---

## 执行顺序建议

```
Step 6  usePlaybackEngine     ✔ 已完成
Step 7  useRecommendation     ✔ 已完成
Step 11 components/Player     ✔ 已完成
Step 9  useAdminRoom          ✔ 已完成
Step 8  useDiscovery          ✔ 已完成
Step 10 useRoomLifecycle      ✔ 已完成
Step 12 components/SidePanels ✔ 已完成
Step 13 useStatus             ✔ 已完成
```

---

## 提取模式

已验证的模式（适用于所有步骤）：

**Hook 模式**（适用于有状态 + 有 effects 的模块）：
```js
// 所有 refs 用 useRef 创建
// 所有 effects 在 hook 内部
// 返回：state 对象、setter 引用、暴露给 App 的回调
// App.jsx 只负责调用 hook 并在 JSX 中消费返回值
```

**纯函数模块模式**（适用于无状态逻辑）：
```js
// handlers.js 已示范：dispatchRoomEvent()
// 每个 handler 读 refs，返回 side-effect 闭包
// App.jsx 执行闭包（保证 setState 在 React 更新路径内）
```

**UI 组件模式**（适用于 JSX 拆分）：
```jsx
// 每个 panel 作为一个 React 组件
// props 传递：data对象 + action callbacks
// 回调通过 React context 或 App.jsx 透传
```

---

## 预期最终状态（已完成）

| 指标 | 起点 | 最终 |
|---|---|---|
| App.jsx 行数 | 6266 | 3042 |
| 单文件顶层函数数 | — | 53 |
| `room/` 下 hook 文件数 | 5 | 9 |
| JSX return 行数 | ~1055 | ~415 |

App.jsx 已从 6266 行降到 3042 行，本质上是一个**组合层**：持有根状态、组合所有 hook、渲染 panel 组件。