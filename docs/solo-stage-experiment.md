# 手机剧场：单人房间的实验入口（设计文档）

## 一、方案概览

一句话：**新增一个独立路由 `/s/:roomId`，只在单人房间里启用，复用现有 `Room` 的全部逻辑，只替换外壳、舞台手势和视觉；`/r/:roomId` 的行为一行都不变。**

- 不改同步协议、不改加密、不改队列算法、不改 Worker。
- 现有房间走不到任何新代码路径：`Room` 新增的 `shell` 参数默认 `'classic'`。
- 实验入口只出现在主页的创建区，并且只能创建「私人房间」（`mode: 'solo'`）。
- 出问题时删除路由和入口即可回滚，经典房间不受影响。

目标是把 MikMok 的「竖向刷队列 + 横向拖进度」手感搬进来，而不是把 watchtogether 改造成短视频 App。

---

## 二、决定设计的现状事实

1. **路由是手写的两个正则**。`roomIdFromPath()`（`apps/web/src/App.jsx:129`）只认 `/r/([A-Z0-9]{6})`；`App` 末尾按它决定渲染 `Home` 还是 `Room`（`App.jsx:3402`）。加 `/s/` 只需要再加一个解析函数和一个分支。
2. **房间密钥只在 hash 和 sessionStorage**。`keyFromHash()`（`App.jsx:134`）读 `#k=`，`Room` 初始化时写入 `wt:key:<roomId>`（`App.jsx:593-607`）。`/s/` 和 `/r/` 同源，密钥天然互通，不需要新的存取逻辑。
3. **单人房间已有完整判定**。`isSoloRoom = roomInfo?.mode === 'solo'`（`App.jsx:719`），`soloRoomRef`（`App.jsx:720`）用于跳过所有多人协调；服务端也会拒绝非创建者进入（`room_private`，见 `useRoomLifecycle.js:99-102`）。实验入口可以直接依赖这层保护。
4. **只有一个 `<video>` 元素**。`Player` 的 `videoRef` 是同步、seek、纠偏、预取的唯一入口（`room/components/Player.jsx:59-63`）。所以舞台只能是「当前卡真视频，前后卡海报」，不能三卡各一个 video。
5. **切歌已经有正确的出口**。`queueNext()`（`App.jsx:1915`）本地先切再广播，`queuePrev()`（`App.jsx:1947`）只广播、等回显。手势应调用它们，而不是自己改 index。
6. **预取选择器依赖 `.player` 类名**。`usePrefetch` 用 `document.querySelector('.player video')` 判断主视频是否缺缓冲（`room/usePrefetch.js:61`）。舞台根节点必须保留 `.player` 类，否则预取会退化成「主视频一直缺缓冲」。
7. **拖进度已有状态机**。`useSeek` 用 ref 持有拖动态，并在拖动时让 `applyPlayback` 跳过自动纠偏（`usePlaybackEngine.js:198` 的 `blocked: seekingRef.current`）。横滑必须复用它，否则会绕开这层保护。

---

## 三、入口设计

### 3.1 主页入口

在 `Home` 的 `entry-card` 末尾（创建房间按钮之后、密钥说明之前）加一个实验区块：

```
┌──────────────────────────────────────────────┐
│ [实验] 手机剧场                               │
│ 竖屏刷片式浏览单人房间的队列；仅自己可见。      │
│ [创建并进入手机剧场 →]                        │
└──────────────────────────────────────────────┘
```

- 虚线边框 + 「实验」徽标，视觉上明确区分于正式入口。
- 点击时**忽略**当前 `mode-picker` 的选择，强制 `mode: 'solo'`；这样不会因为用户选着「公开房间」而创建出错误的房间类型。
- 文案说明它只对单人房间开放，避免用户期待在多人房间里使用。
- 可选（P3）：`我的房间` 列表里给单人房间加一个「在手机剧场打开」的小按钮，直接跳 `/s/:id`。

### 3.2 创建流程

`createRoom` 增加一个可选参数（`room/useAdminRoom.js:197`）：

```js
async function createRoom({ stage = false } = {}) {
  const effectiveMode = stage ? 'solo' : mode;
  // POST body 用 effectiveMode；其余（ownerToken、生成密钥、投递给电脑端）不变
  const key = generateRoomKey();          // 舞台只支持私人房间，不取 publicRoomKey
  sessionStorage.setItem(`wt:key:${data.roomId}`, key);
  // …
  location.href = stage
    ? `/s/${data.roomId}#k=${key}`
    : isPublic ? `/r/${data.roomId}` : `/r/${data.roomId}#k=${key}`;
}
```

要点：**房间本身和经典模式完全一样**——同一个 `POST /api/rooms`、同样的密钥、同样的电脑端投递。区别只在落地路径。

### 3.3 路由

```js
// App.jsx:129 附近
function roomIdFromPath() { /* 不变 */ }
function stageIdFromPath() {
  const match = location.pathname.match(/^\/s\/([A-Z0-9]{6})\/?$/);
  return match ? match[1] : null;
}

// App 末尾
const stageId = stageIdFromPath();
if (stageId) return <Room roomId={stageId} account={account} onLogout={logout} shell="stage" />;
const roomId = roomIdFromPath();
if (!roomId) return <Home account={account} onLogout={logout} />;
return <Room roomId={roomId} account={account} onLogout={logout} />;
```

### 3.4 守卫：非单人房间不走舞台

`Room` 拿到 `shell="stage"` 时，在 `roomInfoState === 'ready'` 后判断：

```js
const stageBlocked = shell === 'stage' && roomInfoState === 'ready' && !isSoloRoom;
```

命中时渲染一张解释卡（复用 `.gate` 样式），提供两个按钮：

- 「用经典界面打开」→ `location.href = '/r/' + roomId + location.hash`（保留 `#k=`）
- 「返回主页」→ `location.href = '/'`

**不做自动重定向**：用户明确点进来，静默跳走会让人以为链接坏了。

---

## 四、组件边界

### 4.1 复用 `Room`，只换外壳

不新建一套房间组件。`Room` 的状态、hooks、socket、队列、同步全部保留；只在最外层 JSX 分支：

```jsx
function Room({ roomId, account, onLogout, shell = 'classic' }) {
  const stage = shell === 'stage';
  // …全部现有逻辑不变…
  return (
    <div className={stage ? 'room-shell stage-shell' : 'room-shell'}>
      {stage ? <StageTopBar … /> : <TopBar … />}
      {stage ? <StageWorkspace … /> : <Workspace … />}
      …
    </div>
  );
}
```

`StageWorkspace` 内部仍然渲染：

- `Player`（去掉外框和 transport，改为叠加式控制条）
- `StageTrack`（三卡）
- `QueuePanel`（窄屏变为底部横向 chips）
- `TopicStrip`、`now-playing`（底部信息区）
- 现有的 `aside`（桌面右侧栏 / 移动端全屏抽屉，10 个面板一个不少）
- `drawer-scrim`、`RoomDialog`、`FloatingToast` 原样保留

这样「保留 watch 的功能」是结构性保证，而不是靠逐项补。

### 4.2 新增文件

```
apps/web/src/stage/
├── useStageGesture.js    手势状态机（纯逻辑，无 DOM 依赖）
├── StageTrack.jsx        三卡轨道 + transform
├── StageCard.jsx         卡片（海报 / 视频 / 遮罩 / 角标）
├── StageHud.jsx          拖动时间 HUD、暂停徽章、实验角标
└── stage-theme.js        roomAccent(roomId)
```

---

## 五、视觉层（L0）

### 5.1 新增 token，不改现有体系

在 `styles.css` 末尾新增独立区块，**不修改** `--accent`、`--r-*`、`--border`：

```css
/* ---------- stage experiment ---------- */
.stage-shell {
  --stage-glass: rgba(6, 8, 12, .72);
  --stage-glass-soft: rgba(6, 8, 12, .34);
  --stage-hairline: rgba(255, 255, 255, .14);
  --stage-blur: 26px;
  --stage-glow-a: rgba(255, 169, 104, .34);
  --stage-glow-b: rgba(239, 125, 107, .24);
  --stage-progress: linear-gradient(90deg, #f1b868, #ef7d6b);
}
html[data-theme='light'] .stage-shell {
  --stage-glass: rgba(255, 255, 255, .78);
  --stage-glass-soft: rgba(255, 255, 255, .54);
  --stage-hairline: rgba(0, 0, 0, .08);
  --stage-glow-a: rgba(255, 169, 104, .28);
  --stage-glow-b: rgba(239, 125, 107, .16);
}
```

所有新规则以 `.stage-shell` 为前缀，保证零泄漏。

### 5.2 房间色

MikMok 按卡片索引轮换颜色；这里按房间取色——房间才是这个产品的「节目单」：

```js
// stage/stage-theme.js
const ACCENTS = ['ember', 'shore', 'canopy'];
export function roomAccent(roomId = '') {
  let hash = 0;
  for (let i = 0; i < roomId.length; i += 1) hash = (hash * 31 + roomId.charCodeAt(i)) | 0;
  return ACCENTS[Math.abs(hash) % ACCENTS.length];
}
```

只驱动舞台背景渐变、卡片占位底色、进度条；**不覆盖** `--accent`，避免和按钮、focus 环打架。

### 5.3 遮罩与玻璃

- 舞台背景：`radial-gradient` 柔光（左上）+ 竖向深色渐变，让海报/视频不是死黑一块。
- 浮层统一三件套：`background: var(--stage-glass)`、`1px solid var(--stage-hairline)`、`backdrop-filter: blur(var(--stage-blur))`。
- 胶囊只用于舞台内浮层（HUD、角标、队列 chip、右侧圆按钮）；`.side`、`.btn`、`.menu-popover` 保持现有圆角。
- light 主题下玻璃改为白色半透明，暗角减弱，文字颜色沿用现有 token。

### 5.4 响应式与安全区

```css
.stage-shell { min-height: 100dvh; }
@supports (height: 100dvh) { .stage-shell { height: 100dvh; } }
```

- 补 `visualViewport` 校正 `--stage-h`（iOS 地址栏伸缩），只在 `shell === 'stage'` 时启用。
- 顶部浮层 `env(safe-area-inset-top)`，底部信息区 `env(safe-area-inset-bottom)`。
- `1020px` 以下：舞台全屏、`aside` 变为抽屉、`QueuePanel` 变横向 chips。
- `1020px` 以上：沿用现有两栏网格（舞台 + 右侧面板），只是舞台更高。

---

## 六、舞台骨架（L1）

```
.player.stage-player
 └ .stage-track                transform: translateY(...)
    ├ .stage-card[data-role=prev]     poster + 房间色渐变
    ├ .stage-card[data-role=current]  现有 <video>
    └ .stage-card[data-role=next]     poster + 房间色渐变
```

- 数据来自队列本身：`prev = queue[queueCursor - 1]`、`next = queue[queueCursor + 1]`。
- 注意：切到下一条时 `showItem` 会把刚播完的条目从队列里移除，所以「上一条」卡在多数情况下是空的（下滑时会看到空位）。这是队列「看过即出列」的既有语义，不是轨道缺数据；从队列条跳选后，prev 才会出现。
- 前后卡只渲染 `poster`（`object-fit: cover` + `filter: brightness(.55)`）；没有 poster 时用房间色渐变 + `@handle` 文本。
- 当前卡保留 `.video-frame` 的 `--aspect` 逻辑：桌面 `object-fit: contain`，窄屏 `cover`。
- 根节点必须带 `.player` 类（见事实 6）。

**实现（P3，已落地）**：`StageTrack` 的三张卡各占轨道 1/3，轨道 `top: -100%; bottom: -100%`，位移百分比与卡片高度天然对齐；手势把 transform 直接写在轨道上。非手势导致的切换（按钮、↑↓/K J、队列自动前进、远端回显）用 `is-enter-next/prev` 的 260ms 位移淡入区分方向——方向靠「新当前项是否等于旧的 next/prev」判断，而不是索引，因为出列会让索引保持不变。视频 `opacity` 由 `onLoadStart` 清 `.is-ready`、`onCanPlay` 加回，中间露出的是当前卡的海报层，所以任何一次换源都不会出现黑帧。`prefers-reduced-motion` 下手势收尾、进场动画与首帧淡入全部瞬时。

**为什么不是三卡各一个 video**：同步引擎只认一个 `videoRef`；`usePrefetch` 只预热一条；iOS 同时活跃解码器有限；三条 `preload` 会抢带宽。前后卡用海报，切换瞬间由 220ms 动画 + 首帧淡入衔接。

**交接时序**：手势松手 → 先调 `queueNext()`（`showItem` 同步换 `currentItem`，视频开始加载）→ 同时启动 220ms 位移 → 动画结束时 `onCanPlay` 大概率已到。`StageTrack` 在 `onCanPlay` 时给视频加 `.is-ready` 做 120ms 淡入，遮住残余黑帧。

---

## 七、手势层（L2）

### 7.1 `useStageGesture`

```js
useStageGesture({
  targetRef, trackRef,
  canPrev, canNext, canScrub,
  onPrev, onNext,                       // → queuePrev() / queueNext()
  onScrubStart, onScrubMove, onScrubEnd,
  enabled,
});
// → { dragging, axis, offsetY, scrubPosition }
```

参数与 MikMok 对齐：

| 常量 | 值 | 含义 |
|---|---|---|
| `DEAD_ZONE` | 12px | 判定意图前的最小位移 |
| `AXIS_RATIO` | 1.08 | 横向占比超过才判定为 scrub |
| `SWIPE` | 72px | 翻页阈值 |
| `THROTTLE` | 360ms | 翻页节流 |
| `MAX_OFFSET` | `min(0.32 * stageHeight, 220px)` | 跟手限幅 |

### 7.2 性能：直接写 transform

MikMok 把 `dragOffsetY` 放进 state，每帧重渲染整个 Feed。这里改为：

- `pointermove` 里直接 `trackRef.current.style.transform = translateY(...)`，**不 setState**；
- 只有 `pointerup` 时 setState 一次（触发收尾动画）；
- 公开的 `offsetY` 只给 `StageHud` 使用，且 HUD 用 `position: fixed` 独立渲染。

### 7.3 三种手势的映射

| 手势 | 动作 | 说明 |
|---|---|---|
| 纵向拖动 > 72px | `queueNext()` / `queuePrev()` | 到边界时回弹，并复用 `queueNext` 的提示「已经是队列最后一条」 |
| 横向拖动 | `onScrubStart / onScrubMove / onScrubEnd` | 复用 `useSeek`，松手后 `sendSeek` |
| 点击 | 切换控制条显隐 | 保留现有语义（见 7.5） |

### 7.4 横滑复用 `useSeek`（需要一处小重构）

`useSeek` 现在只能从 `<input>` 事件进入。抽出一个纯函数：

```js
// room/useSeek.js
export function applySeekValue(seekRef, videoRef, value, { live }) {
  // 现 onSeek 主体：写 seekValueRef、--progress、按缓冲决定是否即时 currentTime
}

const onSeek = (event) =>
  applySeekValue(seekRef, videoRef, Number(event.target.value), { live: pointerActiveRef.current });

const endSeek = ({ value } = {}) => {
  // 有 value 用它；没有则照旧从 seekInputRef 回读
};
```

`App.jsx` 里的 `beginSeek / onSeek / endSeek` 包装（`App.jsx:2301-2320`）保持不变，手势只需调同一组函数，`seekingRef` 和 `correctionRef` 的副作用自动生效。

**横滑不暂停播放**：MikMok 拖动时会 `pause()`，因为单人场景无所谓；在 watchtogether 里 `publishStatus` 会广播 `video.paused`。虽然实验只做单人房间，代码仍要保持与滑块一致——拖动时不动 `paused`。

### 7.5 点击语义：先保持「切换控制条」

`onVideoClick`（`App.jsx:2285`）现在是「点画面 → 显示/隐藏控制条」。MikMok 是「点画面 → 暂停/播放」。

- **P1 保持现语义**：屏幕阅读器用户和键盘用户对「点一下暂停」不敏感，改动容易造成困惑；控制条里的播放按钮已经能暂停。
- **P3 再评估**：如果实测大家更习惯 MikMok 的手感，加一个「点击画面暂停」开关（存 `localStorage`），默认关。

### 7.6 手势启用条件

```js
enabled =
  shell === 'stage' &&
  !drawerOpen &&
  !moreOpen && !bulkOpen && !confirmation &&
  !document.querySelector('dialog[open]');
```

`pointerdown` 里再做一次 `closest('button, a, input, textarea, select, label, .side, .queue-block, [role="menu"]')` 排除，避免抢走面板内的滚动和点击。

窄屏舞台 `touch-action: none`；桌面保持 `.video-frame` 现有的 `pan-y`，避免抢页面滚动。

### 7.7 `queuePrev` 的本地先行（仅舞台模式）

`queuePrev()` 只发事件、等回显（`App.jsx:1947-1960`），一次加密往返会让手势看起来「滑了但没动」。舞台模式下先 `showItem(items, index - 1, { paused, anchorServerMs: serverNow(), updatedBy: clientIdRef.current })` 再 `sendEvent`，与 `queueNext` 对齐。

增加 `if (shell === 'stage')` 分支即可，经典房间行为不变。

---

## 八、覆盖层（L3）

| MikMok | watchtogether 落点 |
|---|---|
| `scrub-hud` | 新 `StageHud`：大字当前时间 + `-12s` 增量 + `--stage-progress` 进度条 |
| `snackbar` | 舞台顶部胶囊 toast，直接读现有 `status` 状态，1.8s 自动消失 |
| 暂停徽章 | 居中 92px 玻璃圆，`playbackPaused` 为真时显示 |
| `side-actions` | 现有 transport 右侧按钮组（收藏 / 关注 / 探索 / 静音 / 更多），窄屏改为右侧竖排 62px 圆按钮 |
| 标题/作者 | 复用 `.now-playing`，窄屏置于舞台底部信息区 |
| 手势提示 | 首次进入显示一次「上滑切换 · 横滑拖进度」，`localStorage` 记录已看 |

**Transport 在舞台模式下自动隐藏**：MikMok 是 5 秒无操作隐藏；这里播放中 5 秒后隐藏、暂停时保持显示。实现上给现有 `controlsAwake` 加一个只在舞台模式启用的计时器，不影响经典模式。

---

## 九、改动清单

### 新增

| 文件 | 作用 |
|---|---|
| `apps/web/src/stage/useStageGesture.js` | 手势状态机 |
| `apps/web/src/stage/StageTrack.jsx` | 三卡轨道 |
| `apps/web/src/stage/StageCard.jsx` | 卡片渲染 |
| `apps/web/src/stage/StageHud.jsx` | 拖动 HUD / 暂停徽章 / 提示 |
| `apps/web/src/stage/stage-theme.js` | 房间色 |

### 修改（尽量小）

| 文件 | 改动 | 风险 |
|---|---|---|
| `App.jsx` | `stageIdFromPath()`；`App` 分支；`Room` 接收 `shell`；`StageTopBar/StageWorkspace` 分支；`queuePrev` 舞台分支；`Home` 实验区块 | 中：全是分支，经典路径不变 |
| `room/useAdminRoom.js` | `createRoom({ stage })` | 低 |
| `room/components/Player.jsx` | 可选 `stageMode`：去掉外框、transport 改为叠加式 | 中：`memo` 边界不变 |
| `room/useSeek.js` | 抽出 `applySeekValue`，`endSeek({ value })` | 中：需回归现有滑块 |
| `styles.css` | 追加 `.stage-shell` 区块 | 低 |

### 不动

`useRoomLifecycle.js`、`playback-sync.js`、`room-sync.js`、`handlers.js`、`crypto.js`、`library-sync.js`、`worker/`、`packages/shared/`。

---

## 十、分阶段与验收

| 阶段 | 内容 | 验收 |
|---|---|---|
| **P0 入口** | `/s/:id` 路由、守卫卡、主页实验按钮、`shell` 参数 | 经典房间零变化；`/s/` 能打开同一个单人房间；非单人房间显示守卫卡 |
| **P1 视觉** | 舞台 token、遮罩、全屏布局、抽屉、队列 chips | 窄屏/桌面都可用；10 个面板可打开；light 主题正常 |
| **P2 手势** | 纵滑切换、横滑拖动、边界回弹、点击排除 | 上滑/下滑与按钮一致；到首尾回弹并提示；横滑松手后进度被记住 |
| **P3 轨道** | 三卡动画、远端（回显）切换动画、首帧淡入 | 切换无黑帧；快速连滑不跳多条；`prefers-reduced-motion` 下瞬时切换 |
| **P4 打磨** | HUD、自动隐藏、房间色、`visualViewport`、手势提示 | iOS Safari 地址栏伸缩不跳动 |

P4 的满屏画面与控件重排已经单独成文：见 [`stage-fullscreen-layout.md`](./stage-fullscreen-layout.md)。

每个阶段都能独立上线；P2 结束就已有 80% 的手感。

---

## 十一、风险与对策

| 风险 | 对策 |
|---|---|
| 影响经典房间 | 所有新逻辑以 `shell === 'stage'` 为条件；提交前手动回归 `/r/` 的播放、队列、seek |
| 三卡抢解码器/带宽 | 前后卡只渲染 poster |
| 预取失效 | 舞台根节点保留 `.player` 类（事实 6） |
| 横滑绕过纠偏 | 只走 `useSeek` 的 `seekingRef` 状态机 |
| `queuePrev` 延迟 | 舞台模式本地先行 |
| 手势抢页面滚动 | 仅窄屏舞台 `touch-action: none`；桌面 `pan-y` |
| 抽屉/弹窗误触 | `enabled` 与 `closest()` 双重排除 |
| iOS 视口抖动 | `visualViewport` 校正 `--stage-h` |
| 用户误入非单人房间 | 守卫卡 + 明确两个出口，不静默跳转 |
| 房间密钥丢失 | 与经典一致：hash + sessionStorage，刷新即恢复；不做额外缓存 |

---

## 十二、明确不做（本期）

- 多人房间的舞台模式（协调、选举、`waitRef` 语义都需要重新设计）。
- 三卡各装一个 video。
- 把 `Feed.tsx` 的结构或依赖引入本项目。
- 改动 `--accent` 等既有视觉 token。
- 新增服务端字段、房间类型或数据库迁移。
- 点击画面暂停（P3 再评估）、双击点赞等 MikMok 之外的交互。

---

## 十三、回滚与毕业条件

**回滚**：删除 `Home` 的实验区块、`/s/` 路由分支和 `apps/web/src/stage/` 目录；`Room` 的 `shell` 参数保留也无妨（默认 `'classic'`）。`styles.css` 删除 `.stage-shell` 区块。经典房间全程未受影响。

**毕业条件**（考虑是否推广到多人房间）：

1. 单人房间连续使用两周无回归问题；
2. 手势切换与按钮切换的成功率/误触率达到可接受水平；
3. 确认多人房间需要的差异只有「远端切片动画」和「选举逻辑不参与手势」，再单独设计。
