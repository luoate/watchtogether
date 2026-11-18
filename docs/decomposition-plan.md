# App.jsx 重构后续规划

## 当前状态

`App.jsx` 5761 行，106 个顶层函数/块。已从 6266 行减少 505 行。

剩余臃肿集中在两个维度：

1. **单个巨大 `useEffect`**（视频播放器，~650 行）：timeupdate/play/pause/seeking/ended/loadedmetadata/waiting/canplay/error 全部堆在一起
2. **推荐系统**（~600 行）：recommendClock + state reducer + request/accept/UI 逻辑混在一起
3. **JSX return**（~2010 行）：一个超长 return，40+ 个条件分支，渲染全部 UI panel

---

## 提取顺序（共 9 步，预计再减少约 1400 行 → 约 4360 行）

---

### Step 6：`usePlaybackEngine.js`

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

### Step 7：`useRecommendation.js`

**大小**：~600 行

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

**App.jsx 保留**：recommendation state（已有）、JSX 推荐 panel 渲染

**提取难点**：recommendation state 仍在 App.jsx，需要改成由 hook 返回 `recommendation`、`updateRecommendation`、`candidates` 等，JSX 只消费不变的部分（`recommendation` 对象由 hook 内部管理 via `updateRecommendation`）。已有 handlers 移入 `room/handlers.js`（step 5），需要从 handlers 移回 hook 或保持现状让 handler 调 hook。

---

### Step 8：`useDiscovery.js`

**大小**：~490 行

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

---

### Step 9：`useAdminRoom.js`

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

### Step 10：`useRoomLifecycle.js`

**大小**：~420 行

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

---

### Step 11：`components/Player/`（UI 拆分）

**大小**：~400 行 JSX

**负责**：
- 视频区播放器 JSX（player container、overlay controls、seek bar、volume/mute/caption/fullscreen 按钮）
- 播放器控制栏 `PlayerControls`（transport buttons、time display、buffer indicator）
- 播放错误/重试 UI（error overlay、unmute prompt）
- 从 App.jsx 的超长 JSX return 中逐块移出

---

### Step 12：`components/SidePanels/`（UI 拆分）

**大小**：~600 行 JSX

**负责**：
- Chat panel（消息列表、input）
- Queue manager（列表管理、up/down/next/remove 按钮）
- Discovery panel（search input、results、queue chips）
- Recommendation panel（candidates、acceptAll、action buttons）
- Members panel（参与者列表）
- Admin panel（管理界面）
- 每个 panel 提取为独立组件（`ChatPanel`、`QueueManager`、`DiscoveryPanel` 等），通过 props 接收数据和回调

---

### Step 13：`useStatus.js`（清理）

**大小**：~90 行

**负责**：
- `setStatus` 的所有调用合并为 `useStatus` hook
- `statusMessageRef`（最后一条 status 的时间戳，5s 内不重复显示）
- status 相关 state：`statusRef`、`statusVisible`
- 自动消失逻辑（3s 后 clear）、队列确认弹窗的 status 特殊处理

**备注**：此 hook 规模小，可以在任何时候并行提取。

---

## 执行顺序建议

```
Step 6  usePlaybackEngine     （最大最复杂，先拆打样）
Step 7  useRecommendation     （state + handlers 交叉多，排第二）
Step 11 components/Player     （与 usePlaybackEngine 强耦合，同步做）
Step 8  useDiscovery          （discovery 是独立功能域）
Step 9  useAdminRoom          （admin UI 独立，最干净）
Step 10 useRoomLifecycle      （需要 sendEvent 暴露，影响面广）
Step 12 components/SidePanels （各 panel 独立，依赖上面多个 hook）
Step 13 useStatus             （扫尾，随时做）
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

## 预期最终状态

| 指标 | 现在 | 最终 |
|---|---|---|
| App.jsx 行数 | 5761 | ~4360 |
| 单文件函数数 | 106 | ~40 |
| modules/hooks | 6 | ~15 |
| JSX return 行数 | ~2010 | ~400 |

单文件行数降到 4360（约 70% 原始大小）后，App.jsx 本质上变成一个**组合层**：持有根状态、组合所有 hook、渲染 panel 组件。