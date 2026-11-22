# WatchTogether 实验房间（手机剧场 `/s/:roomId`）深度优化设计文档

## 一、现状盘点：你刚完成的「原批次 A」对后续工作的影响

先回答核心问题：**你刚刚落地的原批次 A 不仅没有任何冲突，而且已经把实验房间所需的底层控制能力完成了 80% 以上**。

核对当前工作区 `git diff`（7 个文件，+289 / -31 行），你已经完成了：
1. **音量滑块与静音状态持久化**（`App.jsx`、`Player.jsx`、`usePlaybackEngine.js`、`styles.css`）：`wt:volume` / `wt:muted` 本地持久化，切视频与手势恢复时严格尊重 `userMutedRef`。
2. **全套桌面键盘快捷键**（`App.jsx:2870`）：`Space`（播放/暂停）、`← / →`（±10s）、`M`（静音）、`F`（全屏）、`↑ / ↓ / J / K`（上下条）、`Esc`（退出剧场覆盖层），**在 `/s/:roomId` 实验房间和沉浸模式下已直接生效**。
3. **进度条缓冲末端 `--buffered` 可视化**（`Player.jsx:41`、`styles.css:1609/4324`）：同时覆盖了经典 `.seek` 与实验房间 `.stage-shell .seek` 的渐变轨道。
4. **队列激活项自动居中 +「定位当前」+「移至队尾」**（`QueuePanel.jsx`、`queue.js`）。
5. **发现面板「自动续播」开关**（`RecommendationPanel.jsx:77`）。

### 原批次 A 与实验房间衔接的 3 个微调点（零返工，顺手补齐即可）

| 位置 | 现状原因 | 衔接微调方案 |
|---|---|---|
| `styles.css:4819` | 新增了 `.stage-shell .transport-group.end .volume-slider { display: none; }` 放在了桌面端通用 `.stage-shell` 作用域，导致电脑端访问 `/s/:roomId` 也看不到你刚做的音量条 | 将该隐藏规则移入 `@media (max-width: 1020px)` 移动端作用域（或桌面端 hover `.volume-control` 展开），让电脑端实验房间直接用上音量条 |
| `QueuePanel.jsx:23` | `useEffect` 监听 `[queueCursor, managing]` 自动滚动；但手机端实验房间队列在底部抽屉 `.stage-sheet` 内，切歌时抽屉是关着的，点开 `.stage-queue-pill` 时 `queueCursor` 未变化，不会触发滚动 | 给 `QueuePanel` 增加 `sheetOpen={queueSheetOpen}` prop 并加入 `useEffect` 依赖，抽屉滑出时自动定位到当前播放项 |
| `App.jsx:3277` | 手机端底部队列抽屉同时包含 `queuePanelNode` 与 `topicStripNode`；点队列项会 `setQueueSheetOpen(false)`，但点话题芯片触发搜索后抽屉未自动收起 | 在抽屉内的 `onSearchTopic` 回调里顺手 `setQueueSheetOpen(false)` |

---

## 二、实验房间（`/s/:roomId`）专属深度优化设计

以下设计全部针对 `/s/:roomId`（`<Room shell="stage" />`）的代码实现细节，按模块拆解到具体文件、行号与状态机逻辑。

---

### 模块 1：竖向手势解耦与顺滑翻页物理过渡

**涉及文件**：`apps/web/src/stage/useStageGesture.js`、`apps/web/src/stage/StageTrack.jsx`、`apps/web/src/styles.css`

#### 1.1 修复「加载中 / 播放报错时无法上下滑切歌」的阻塞 Bug（高优）
- **问题定位**：
  `useStageGesture.js:68` 在 `onPointerDown` 入口处执行了：
  ```js
  if (!video || !frame || !Number.isFinite(video.duration) || video.duration <= 0) return;
  ```
  当某条视频**正在加载**（`loadedmetadata` 尚未触发，`video.duration` 为 `NaN`）或**直链失效报错**（`mediaError` 状态）时，`onPointerDown` 直接提前返回。这导致用户在实验房间遇到慢视频或坏视频时，**竖向滑动切歌完全失效**，只能去点底栏的小按钮。
- **细化设计**：
  1. `onPointerDown` 仅校验 `if (!frame) return;`，记录 `duration: Number.isFinite(video?.duration) && video.duration > 0 ? video.duration : 0` 与 `startTime: Number(video?.currentTime) || 0`。
  2. 在 `handleMove` 判定方向时：
     - `Math.abs(dy) > Math.abs(dx) * AXIS_RATIO`（**竖滑切歌**）：无须 `video.duration > 0`，始终允许跟手拖动与翻页。
     - `Math.abs(dx) > Math.abs(dy) * AXIS_RATIO`（**横滑调进度**）：仅在 `gesture.duration > 0` 时进入 `'scrub'` 分支；若 `duration <= 0` 则忽略横滑。

#### 1.2 修复竖滑松手时的「反向回弹」视觉跳变
- **问题定位**：
  1. 用户上滑切下一条时（`dy < 0`），`gesture.offset` 为负值（例如 `-90px`，轨道被向上拉起）。
  2. 松手进入 `finish()`（`useStageGesture.js:153`）时，代码**无条件先执行 `resetTarget(gesture.target)`**（给 `.stage-track` 加上 `220ms` 动画，从 `-90px` 往 `0px` **向下移动**），紧接着同步调用 `api.onNext()`。
  3. `onNext()` 调用 `markStageGestureFlip()`，`StageTrack.jsx:45` 检测到手势翻页便跳过 `is-enter-next` 动画；而此时 React 已将中间卡片 `current` 替换为**新视频**，`.stage-track` 却还在执行从 `-90px` 到 `0px` 的向下回弹——导致**手指往上滑，新视频却从上方 `-90px` 往下滑回中心**，与物理惯性方向相反。
- **细化设计**：
  1. **区分「取消/未达阈值回弹」与「确认翻页」**：
     - 未达阈值（`Math.abs(gesture.dy) < SWIPE`）或手势取消、或位于队首/队尾无法翻页（`!hasTarget`）：调用 `resetTarget(gesture.target)`，以 `220ms` 弹性动画回弹到 `0`。
     - 确认翻页（`dy < 0 && api.canNext` 或 `dy > 0 && api.canPrev`）：
       - **不调用向下回弹的 `resetTarget`**，而是立即清空内联位移 `gesture.target.style.transition = 'none'; gesture.target.style.transform = '';`。
       - 在 `markStageGestureFlip(gesture.offset)` 中记录松手瞬间的像素偏移量 `offset`（由 `StageTrack.jsx` 消费）。
       - `StageTrack.jsx` 的 `useLayoutEffect` 消费该偏移：当切到 `next` 时，新卡片已经就位在 `current` 槽位，给 `.stage-track` 施加顺应手指惯性的入场过渡（从 `+Math.max(48, Math.abs(offset))px` 向 `0px` 向上滑入归位，`220ms cubic-bezier(0.22, 0.61, 0.36, 1)`）；切到 `prev` 时从 `-Math.max(48, Math.abs(offset))px` 向 `0px` 向下滑入归位。
  2. **适度放宽跟手行程**：将 `MAX_OFFSET_PX` 从 `132` 提升到 `180`（`MAX_OFFSET_RATIO = 0.32`），上滑时能更自然地露出下方 `next` 卡片的封面预览。

#### 1.3 队尾继续上滑「触底顺手补货」
- **问题定位**：
  `App.jsx:2608` 中 `onBlocked: (direction) => setStatus(direction === 'next' ? '已经是队列最后一条' : '已经是队列第一条')`。当用户快速刷到最后一条并继续上滑时，不会触发推荐拉取。
- **细化设计**：
  在 `App.jsx` 的 `onBlocked` 回调中：
  ```js
  onBlocked: (direction) => {
    if (direction === 'next') {
      if (agentConnectedRef.current && !recommendPendingRef.current && !searchPendingRef.current) {
        setStatus('已经是最后一条，正在为你补充新视频…');
        requestRecommendation({ origin: 'auto', mode: defaultRecommendMode });
        return;
      }
      setStatus('已经是队列最后一条');
    } else {
      setStatus('已经是队列第一条');
    }
  }
  ```

---

### 模块 2：剧场高频手势增强——长按 2× 倍速 & 推文文案展开

**涉及文件**：`apps/web/src/stage/useStageGesture.js`、`apps/web/src/stage/StageHud.jsx`、`apps/web/src/App.jsx`、`apps/web/src/styles.css`

#### 2.1 长按画面临时 2× 快进（松手即恢复）
- **交互规格**：
  - 仅在 `stage && isSoloRoom` 且视频正在播放（`!video.paused && !video.ended`）时生效。
  - `onPointerDown` 启动一个 `LONG_PRESS_MS = 380` 的定时器：
    - 若在 `380ms` 内手指移动超过 `DEAD_ZONE (10px)` 进入了横滑/竖滑，或者已经 `pointerup`，立即清除定时器。
    - 若满 `380ms` 仍未移动，进入 `gesture.axis = 'hold-rate'`：
      - 记录原倍速 `gesture.savedRate = video.playbackRate || 1`，设置 `video.playbackRate = 2`。
      - 调用 `api.onHoldRateStart?.(2)` → 通过 `StageHud` 显示顶部轻胶囊 `2.0× 快进中`（无需触发 React 重渲染）。
      - 设置 `suppressClickUntilRef.current = Infinity`，保证松手时不会误触发单击暂停。
  - 在 `finish()`（`pointerup` / `pointercancel`）时：
    - 若 `gesture.axis === 'hold-rate'`，恢复 `video.playbackRate = api.baseRate || gesture.savedRate || 1`，调用 `api.onHoldRateEnd?.()` 隐藏 `StageHud`，并将 `suppressClickUntilRef.current = performance.now() + CLICK_SUPPRESS_MS`。
- **StageHud 扩展**：
  在 `StageHud.jsx` 的 `useImperativeHandle` 增加 `showRate(rateText = '2.0× 快进中')` 方法：隐藏进度条 `.stage-hud-bar`，仅展示胶囊文字与脉冲指示点，复现主流短视频剧场的零干扰倍速反馈。

#### 2.2 底部推文卡片（`.now-playing`）点击展开/收起全文
- **问题定位**：
  `styles.css:4491` 将 `.stage-shell .now-playing p` 固定限制为 `-webkit-line-clamp: 2`。遇到长文案时，用户无法查看被截断的内容。
- **细化设计**：
  - 在 `App.jsx` 增加轻量状态 `const [captionExpanded, setCaptionExpanded] = useState(false)`，在 `currentItem?.id` 变化时自动重置为 `false`。
  - 在 `stage` 模式下点击 `.now-playing p` 时切换 `captionExpanded`（同时调用 `wakeControls()` 刷新 5 秒空闲计时，防止阅读长文时浮层突然消失）。
  - CSS 增加 `.stage-shell .now-playing.is-expanded p { -webkit-line-clamp: 8; max-height: 28dvh; overflow-y: auto; }`。

---

### 模块 3：实验房间 ↔ 经典视图 / 主页双向无缝切换

**涉及文件**：`apps/web/src/App.jsx`、`apps/web/src/room/components/Player.jsx`

#### 3.1 记住单人房间的剧场偏好，主页「我的房间」一键直达
- **问题定位**：
  `App.jsx:552` 主页「我的房间」卡片固定渲染 `<a href={`/r/${room.roomId}`}>继续观看</a>`。如果用户创建的是手机剧场房间（`/s/:roomId`），从主页再点进来会退回经典房间 `/r/:roomId`。
- **细化设计**：
  1. 当进入 `<Room shell={shell} />` 且 `isSoloRoom` 为真时，持久化该房间的壳层偏好：
     ```js
     localStorage.setItem(`wt:room-shell:${roomId}`, shell);
     ```
     （在主页 `createRoom` 选择「手机剧场（实验）」创建成功时也写入 `'stage'`）。
  2. 主页「我的房间」列表中，对 `room.mode === 'solo'` 的房间：
     - 读取 `localStorage.getItem('wt:room-shell:' + room.roomId)`，若为 `'stage'` 则主按钮「继续观看」直接指向 `/s/${room.roomId}`，并在旁边提供次要链接「经典界面」（反之若默认 `/r/`，则提供「手机剧场」快捷入口）。

#### 3.2 房间内「更多操作」一键切换视图（保留密钥）
- **细化设计**：
  在 `Player.jsx:560` 的 `.more-popover` 菜单中，当 `isSoloRoom` 为真时增加一项：
  - 当前在实验房间（`stageMode === true`）：显示 **「切换到经典界面」** → 跳转到 `/r/${roomId}${window.location.hash}`。
  - 当前在经典单人房间（`stageMode === false`）：显示 **「切换到手机剧场」** → 跳转到 `/s/${roomId}${window.location.hash}`。
  - 房间密钥已在 `window.location.hash` 或 `sessionStorage.getItem('wt:key:' + roomId)` 中，切换后免重新输入密钥、播放进度与队列无缝延续。

---

### 模块 4：连续竖滑的封面与视频预热优化

**涉及文件**：`apps/web/src/room/usePrefetch.js`、`apps/web/src/stage/StageTrack.jsx`

#### 4.1 单人剧场提早预取下一条视频
- **问题定位**：
  `usePrefetch.js:43` 要求当前视频已播放超过 `minStartSeconds`（默认 `PREFETCH_MIN_START_SECONDS = 3` 秒）且缓冲超前 `4` 秒才开始预热下一条。但在实验房间快速刷片时，用户往往在开播 1～2 秒内就决定是否上滑切走。
- **细化设计**：
  在 `App.jsx` 调用 `usePrefetch` 时，若 `stage && isSoloRoom`，传入 `minStartSeconds: 0.8`（只要当前视频首帧已出、且缓冲余量 `ahead >= 3s` 或已全部缓冲，立即开始预取 `nextItem` 的前 `6` 秒数据）。

#### 4.2 预热 `next + 1` 封面图防止快速连滑白卡
- **问题定位**：
  `StageTrack.jsx` 只挂载 `prev / current / next` 三张卡片的 `<img className="stage-card-poster">`。当用户连续快速上滑两次时，新的 `next` 卡片刚刚挂载才开始请求 `pbs.twimg.com` 封面图，在拖出瞬间会出现短暂深色空底。
- **细化设计**：
  在 `App.jsx`（或 `StageTrack.jsx`）中，当 `stage && queue[queueCursor + 2]?.poster` 存在时，利用空闲时机（`requestIdleCallback` / `setTimeout(300)`）用 `new Image().src = queue[queueCursor + 2].poster` 提前预热后一条封面进入浏览器 HTTP 缓存。

---

### 模块 5：连续刷片背后的后台补货与同步性能（原批次 B 细化）

实验房间高频刷片对「推荐拉取速度」和「每次切歌的主线程开销」最为敏感：

#### 5.1 推荐多来源受控并发（`packages/agent-core/src/agent.js:870`）
- **现状**：`handleRecommend` 对多个 `sources`（如 `topic` + `similar` + `explore`）使用 `for (const source of sources) { await ... }` 串行请求，单次补货耗时 = 各来源之和，容易逼近 `deadline - 8_000` 被截断。
- **细化设计**：
  1. 将各 `source` 的抓取封装为独立异步任务 `fetchSourcePool(source)`，通过 `Promise.allSettled(sources.map(fetchSourcePool))` 并发启动（底层 `x-provider` 已有 `maxConcurrent` 与 `minIntervalMs` 令牌桶保护，不会突破风控速率限制）。
  2. 所有任务完成后，**严格按照 `sources` 原始数组顺序**遍历结果并执行跨池 `seenIds` 去重与 `interleavePools` 交错混排，确保相同种子下输出顺序 100% 确定性不变，而总等待时间缩短 40%～55%。

#### 5.2 关注流内容过滤对齐（`packages/agent-core/src/follow-feed.js:51`）
- **现状**：`toFollowItem` 只检查了视频存在性，未应用账号设置里的 `filterSensitive`、`includeGifs`、`minDurationSeconds`、`maxDurationSeconds`。
- **细化设计**：在 `agent.js` 调用 `fetchFollowFeed` 时传入 `filters: contentFilters(followSettings)`，在 `toFollowItem` 中过滤掉不符合时长、GIF 或敏感内容偏好的推文。

#### 5.3 切歌时的云端资料库（Library）按脏字段增量上传（`apps/web/src/App.jsx:1984`）
- **现状**：每次切歌触发 `seenRevision + 1`，900ms 防抖到期后会依次调用 5 个 `pushLibraryKind`（`favorites`、`seen`、`topics`、`follows`、`follow_feed`），对完全没变的 `favorites` 和 `follow_feed` 也执行全量 `JSON.stringify` 比对。
- **细化设计**：
  维护 `dirtyLibraryKindsRef = useRef(new Set())`（或保存上次上传的引用 `lastPushedRef`），切歌只标记 `'seen'` 为 dirty，防抖到期时仅对 dirty 的 kind 执行序列化、AES-GCM 加密与 PUT 上传，主线程零多余序列化开销。

---

## 三、实施路线图与验收清单

| 阶段 | 包含内容 | 涉及文件 | 验收标准 |
|---|---|---|---|
| **阶段 1：原批次 A 衔接 + 实验房间手势与交互核心** | ① 原批次 A 3 处衔接微调（桌面剧场音量条、抽屉展开自动居中、抽屉点话题自动收起）<br>② 加载中/报错态竖滑切歌解耦<br>③ 竖滑翻页顺向惯性归位过渡<br>④ 队尾上滑自动触发推荐补货<br>⑤ 长按 380ms 临时 2× 倍速 + `StageHud` 胶囊提示<br>⑥ `.now-playing` 推文点击展开/收起<br>⑦ 单人房间 `/s/` ↔ `/r/` 双向切换与主页偏好记忆<br>⑧ 单人剧场提早预取与 `next+1` 封面预热 | `useStageGesture.js`<br>`StageTrack.jsx`<br>`StageHud.jsx`<br>`Player.jsx`<br>`QueuePanel.jsx`<br>`App.jsx`<br>`styles.css` | 1. `npm run build:web` 零报错通过<br>2. 视频未加载完或报错时仍可上下滑切歌<br>3. 上滑翻页顺畅无反向跳帧<br>4. 按住画面 2× 快进、松手恢复原速且不误触暂停<br>5. 桌面端 `/s/:roomId` 可见音量条、手机端展开队列抽屉自动居中当前项<br>6. 单人房间更多菜单与主页可无缝切 `/s/` 与 `/r/` |
| **阶段 2：刷片补货并发与增量同步** | ① `handleRecommend` 多源受控并发与确定性去重<br>② `follow-feed` 内容过滤对齐<br>③ Library 脏字段增量上传 | `packages/agent-core/src/agent.js`<br>`packages/agent-core/src/follow-feed.js`<br>`apps/web/src/App.jsx` | 1. `npm run agent-core:check` 全部单测通过<br>2. `npm run sync:shared` 同步扩展脚本<br>3. `npm run build:web` & `npm run daemon:build` 构建通过 |
