# 代码拆分计划：Room 组件重构

## 当前状态

`Room` 组件 ~5760 行（已从 6266 行减少约 506 行）。

## 已完成

### ✅ 第一步：提取 sanitize.js 和 constants.js ✅
- `apps/web/src/room/constants.js`（34 行）
- `apps/web/src/room/sanitize.js`（169 行）

### ✅ 第二步：提取 usePrefetch.js ✅
- `apps/web/src/room/usePrefetch.js`（~100 行）

### ✅ 第三步：提取 useSeek.js ✅
- `apps/web/src/room/useSeek.js`（~150 行）
- Hook 拥有：所有 seek refs（seekValue/seekCommitted/pointer/seekLive/bufferedRange/fallbackTimer/keyDebounce）
- Hook 拥有：global pointer/touch/blur listeners（确保拖动中关 tab 不留脏 state）
- Room 保留：`seekingRef`（room sync gate）、`seekBroadcastTimerRef`（广播合并）
- `App.jsx` 行数减少：原始 seek 逻辑 ~130 行 → hook + 瘦 wrapper ~45 行（净减约 85 行）

### ✅ 第四步：提取 useQueue.js ✅
- `apps/web/src/room/useQueue.js`（~90 行）
- Hook 拥有：queue/cursor React state + queueRef/cursorRef/autoFeedSuppressedItemRef 三个 refs
- useLayoutEffect 保持 refs 与 state 同步
- setQueueCursor 同时写 state + ref（避免双重 render）
- Room 移除冗余 refs + 重构 `commitQueue` wrapper（hook 的 `hookCommitQueue`）

### ✅ 第五步：提取 handlers.js ✅
- `apps/web/src/room/handlers.js`（~340 行）
- `dispatchRoomEvent()` 处理 14 种消息类型（CHAT/ITEM/QUEUE_ADD/SET/EDIT/NEXT/PREV/JUMP/SEARCH_REQUEST/ITEMS/PLAYBACK/AGENT_ERROR + 推荐 4 种）
- 纯函数模式：handlers 读 refs，返回 side-effect 闭包给 App.jsx 执行
- `handleEnvelope` 从 ~340 行压至 ~47 行（净减 ~293 行）

## 最终架构

```
apps/web/src/room/
├── constants.js        ✅ 常量（预取阈值、seek 时间等）
├── sanitize.js         ✅ 数据清洗（item/queue/seen）
├── usePrefetch.js      ✅ 预取 hook（useEffect + hidden video）
├── useSeek.js          ✅ 拖动 hook（refs + global listeners）
├── useQueue.js         ✅ 队列 hook（state + synced refs）
├── handlers.js         ✅ 消息分发（纯 handlers + dispatcher）
└── App.jsx             ✅ Room 组件（~5760 行）
```

## 预期行数

| 阶段 | App.jsx 行数 |
|---|---|
| 开始 | 6266 |
| 第一步后 | ~6200 |
| 第二步后 | ~6120 |
| 第三步后 | ~5950 |
| 第四步后 | ~5900 |
| 第五步后 | ~5760 |