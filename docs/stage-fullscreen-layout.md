# 手机剧场：满屏画面与控件重排（设计文档）

> 承接 `docs/solo-stage-experiment.md` 的 P4。P0–P2 已经落地（入口、视觉层、手势），
> 这份文档解决两个问题：**画面尽量占满屏幕**，以及**控件摆放参照 MikMok**。

## 一、方案概览

一句话：**把 `/s/` 舞台从「一张视频卡片 + 下方一堆面板」改成「一整块画面 + 悬浮控件」**，DOM 基本不动，靠 CSS 重排 + 少量状态（控件显隐、画面填充模式）实现；`/r/` 经典房间依旧零改动。

- 画面层：视频按「不裁剪前提下放到最大」铺满舞台；剩余空间由同帧虚化背景和玻璃信息层填满，不出现死黑边。
- 控件层：进度条、播放键、右侧竖排动作、信息卡、队列胶囊条、底部 Tab 都浮在画面上，播放中 5 秒自动隐藏。
- 布局参照 MikMok 的下述位置（数值见第三节），但**保留 watchtogether 的全部功能**（同步、校准、队列管理、10 个面板、画质/倍速、邀请、管理）。
- 桌面不急着实全屏：保留右侧面板栏，先把舞台列做成整列满高，再给一个「沉浸」开关把面板也收起来。

**不变量**：不改同步协议、加密、队列算法、Worker；只有一个 `<video>`；`.player` 类名保留（预取依赖）；`shell === 'stage'` 之外不生效。

---

## 二、P0–P2 之后的现状

### 2.1 结构

`Room`（`apps/web/src/App.jsx:628`）在舞台模式的根节点是 `.app.stage-shell`（`App.jsx:2997`），内部仍是经典结构：

```
.topbar                         固定 56px，文档流
.workspace                      grid: 1fr 352px（桌面），20px padding
  .stage
    <Player>                     .player > .video-frame + .transport
    <QueuePanel>                 视频下方卡片
    <TopicStrip>
    <article.now-playing>
  .side                         桌面常驻 / 窄屏抽屉
.mobile-tabbar                  窄屏固定 56px
```

### 2.2 手机上实测（375×812，P1 样式）

| 区域 | 高度 | 说明 |
|---|---|---|
| `.topbar` | 56px | 顶部整条占位 |
| `.video-frame` | 62dvh ≈ 503px | `width: min(100%, 62dvh × aspect)` |
| `.transport` | ≈ 120px | 进度条 + 一行按钮 + 换行后的动作按钮 |
| `.queue-block` | 126px | 队列 chips 卡片 |
| `.now-playing` | 136px | 作者 + 正文 |
| `.mobile-tabbar` | 56px + safe | 固定底部 |

画面实际只占约 **62%** 的视口高度，其余都是面板；这正是这次要改的。

### 2.3 已有的可复用件

- `controlsAwake` / `wakeControls` / `toggleControls`（`apps/web/src/room/usePlaybackEngine.js:228-234`）已经存在，只是没有空闲计时。
- `onVideoClick`（`App.jsx:2333`）现在是「切换控制条显隐」。
- 手势 `useStageGesture`（`apps/web/src/stage/useStageGesture.js`）已经接管纵滑/横滑，并在拖动后抑制点击。
- `.stage-shell` 的 token 与玻璃样式（`apps/web/src/styles.css:4106-4361`）可以直接复用。

---

## 三、MikMok 控件布局测绘

以下数值取自 `MikMok/frontend/src/styles/global.css`。

| 元素 | 位置与尺寸 |
|---|---|
| 画面 | `.feed-stage` 绝对铺满视口，三卡各 100%，视频 `object-fit: cover` |
| 顶部 snackbar | `top: 18px + safe`，居中，胶囊，`blur(24px)`，1.8s 自动消失 |
| 拖动 HUD | `top: 72px + safe`，宽 `min(100vw-32px, 340px)`，圆角 24，时间 1.35rem + 增量 + 5px 渐变条 |
| 暂停/状态徽章 | 画面正中 92px 玻璃圆（≤600px 时 84px），`pointer-events: none` |
| 右侧动作栏 | `right:16px`（≤600: 10px），`bottom: 132px + safe`（≤600: 112px），竖排，圆按钮 62px（≤600: 56px），间距 14/12 |
| 底部信息面板 | 宽 `min(100% - 100px, 640px)`（≤600: `100% - 88px`），底部 padding `112px + safe`，玻璃、圆角 28 |
| 底部导航 | 固定胶囊，宽 `min(100vw-16px, 560px)`，`bottom: 14px + safe`，圆角 24，控件隐藏时整体上滑消失 |
| 自动隐藏 | 播放中 5 秒后隐藏；暂停时保持显示；任何操作重新计时 |
| 点击语义 | 控件隐藏 → 只显示；控件可见 → 播放/暂停 |
| 手势 | 纵滑翻页、横滑拖进度（与 P2 一致） |

右侧栏 + 底部信息面板左右分栏、给拇指留出「不遮挡正文」的 100px 右边界，是这次要照搬的核心构图。

---

## 四、画面填充策略

### 4.1 三种做法

| 方案 | 效果 | 代价 |
|---|---|---|
| A. `cover` 裁剪铺满 | 真·满屏 | 16:9 视频在 9:19.5 手机上左右裁掉约 **68%** 画面 |
| B. `contain` + 虚化背景 | 画面完整，四周由同帧模糊图填满，无死黑边 | 不是像素级满屏 |
| C. 按视频比例切舞台 | 竖屏视频满屏；横屏视频变成「大画面 + 下方信息区」 | 布局高度随视频变化，控件位置跳动 |

**已定：默认 B（不裁剪 + 虚化背景），A 作为开关**：

- X 上大量是 16:9 或 1:1，默认裁剪会毁掉构图，比留边更糟。
- 虚化背景用当前 `poster`（没有 poster 时用房间色渐变），视觉上仍是「整屏都是画面」。
- 「更多」菜单里加一项 **裁剪铺满**，写入 `localStorage: wt:stage:fill`，按设备记住。
- 竖屏原生视频（aspect < 1）在 B 下本来就高度顶满，等于满屏，不需要开关。

### 4.2 各比例下的结果

| 视频比例 | 竖屏 9:19.5 | 横屏 19.5:9 |
|---|---|---|
| 9:16 竖屏 | 高度顶满，满屏 | 高度顶满，两侧虚化 |
| 1:1 方形 | 宽度顶满，上下虚化 | 高度顶满，两侧虚化 |
| 16:9 / 1.85:1 | 宽度顶满，剩余高度给信息层 + 虚化 | 几乎满屏（高度顶满） |

### 4.3 视口模型

```css
.stage-shell {
  --stage-h: 100dvh;          /* JS 用 visualViewport 校正 */
  height: var(--stage-h);
  overflow: hidden;
}
.stage-shell .stage { position: absolute; inset: 0; display: block; }
.stage-shell .player { position: absolute; inset: 0; border: 0; border-radius: 0; }
.stage-shell .video-frame {
  width: 100%; height: 100%;
  aspect-ratio: auto;
  background: transparent;
}
.stage-shell .video-frame video { object-fit: contain; }
.stage-shell[data-fill="cover"] .video-frame video { object-fit: cover; }
.stage-shell .stage::before {   /* 虚化底 */
  content: ""; position: absolute; inset: -24px;
  background: var(--stage-poster, none) center / cover no-repeat, var(--stage-bg);
  filter: blur(28px) saturate(1.1) brightness(0.55);
  transform: scale(1.08);
}
.stage-shell[data-fill="cover"] .stage::before { display: none; }
```

`--stage-poster` 由 `Room` 在 `<section className="stage">` 上内联写入：

```jsx
style={stage ? { '--stage-poster': currentItem?.poster ? `url("${currentItem.poster}")` : 'none' } : undefined}
```

不新增组件，不复制视频元素。

### 4.4 桌面

- `@media (min-width: 1021px)`：`.workspace` 高度改成 `calc(var(--stage-h) - 56px)`，去掉 20px 上下 padding；`.stage` 满高；画面在舞台列内 contain 铺满。
- 右侧 `.side` 保持常驻（10 个面板需要大面积），舞台列的悬浮控件只覆盖舞台列。
- 额外给一个「沉浸」按钮：隐藏 `.side` 与 `.topbar`，舞台列占满窗口；面板改由顶栏胶囊里的「面板」按钮以抽屉打开。默认关闭，记住偏好。

---

## 五、新布局

### 5.1 窄屏（≤1020px，竖屏手机）

```
┌──────────────────────────────────────────┐ ← safe-area-top
│ ⌐ L4FJ3K · 单人 · 实验 ⌐   ●已连接·解析端  分享  ▾ │  顶部悬浮胶囊（随控件隐现）
│                                          │
│                                          │
│                                          │
│              [ 视频 contain ]             │  画面层：不裁剪放到最大
│         （四周为同帧虚化背景）              │
│                                          │
│                                ┌──────┐  │
│                                │ 收藏  │  │  右侧竖排 56px 玻璃圆
│                                │ 关注  │  │
│                                │ 探索  │  │
│                                │ 静音  │  │
│                                │ 更多  │  │
│                                │ 全屏  │  │
│                                └──────┘  │
│  ⌐队列 2/3⌐  [01][02][03]                │  队列胶囊条（可横滑）
│ ┌──────────────────────────────┐         │
│ │ @gabiwata53          已收藏    │         │  信息卡：作者 + 2 行正文，点开
│ │ 正文……                        │         │
│ └──────────────────────────────┘         │
│ ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬              │  进度条（全宽）
│  ‹  ‹‹        0:12 / 0:14        ››  ›    │  紧凑控制行
│    发现   收藏   看过   关注   聊天   设置   │  底部玻璃胶囊 Tab
└──────────────────────────────────────────┘ ← safe-area-bottom
```

- 队列条与信息卡整体宽 `calc(100% - 88px)`，右边留给竖排动作栏（照抄 MikMok 的 100px 构图）。
- 播放键不在底部行：它变成画面正中 92px 玻璃圆，**只在暂停时出现**。
- 控件隐藏时，以上全部淡出，只剩画面（手势照常）。

### 5.2 桌面（≥1021px）

```
┌──────────────────────────────────────────┬────────────────┐
│ ⌐房间码 单人 实验⌐     ●已连接 · 解析端  ▾  │  发现 收藏 …   │  顶栏 56px（暂不隐藏）
├──────────────────────────────────────────┤  （现有 aside） │
│                                          │                │
│              [ 视频 contain ]             │  面板滚动区     │
│                                          │                │
│                                ┌──────┐  │                │
│                                │ 收藏  │  │                │
│                                │ …     │  │                │
│  ⌐队列 2/3⌐ [01][02][03]       └──────┘  │                │
│ ┌──────────────────────────┐             │                │
│ │ @gabiwata53  正文…        │             │                │
│ └──────────────────────────┘             │                │
│ ▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬▬              │                │
│  ‹ ‹‹          0:12 / 0:14        ›› ›    │                │
└──────────────────────────────────────────┴────────────────┘
```

- 舞台列高度 = `100dvh - 56px`，画面可用的高度从现在的 `min(76vh, 840px)` 提升到整列。
- 面板栏不动，所有现有面板行为与位置保持。
- 打开「沉浸」后顶栏与面板栏隐藏，画面占满窗口；退出按钮固定在右上。

---

## 六、控件映射（一个都不能少）

| 现有控件 | 现在位置 | 舞台新位置 |
|---|---|---|
| 房间码 / 单人 / 实验 | 顶栏左 | 顶部悬浮胶囊，合并成 `L4FJ3K · 单人 · 实验` |
| 成员（1/1） | 顶栏左 | 胶囊内，点开仍是座位表；单人房显示 1/1 |
| 已连接 / 解析端离线 / 重试 | 顶栏右 | 胶囊右侧「● 已连接 · 解析端」，点开弹出重试与「跟上房间进度」 |
| 邀请链接 | 顶栏右 | 胶囊右侧分享圆按钮 |
| 账户 / 退出 / 主题 | 顶栏右 | 窄屏收进胶囊「▾」菜单；桌面保留在右侧面板栏 |
| 上一条 / 下一条 | transport 左 | 底部行两端 `‹` `›`（键盘 ↑↓ / K J 不变） |
| 快退 / 快进 10 秒 | transport | 底部行 `‹‹` `››` |
| 播放 / 暂停 | transport 中 | 画面正中 92px 玻璃圆（暂停时显示）；点击画面同样切换 |
| 进度条 / 时间码 | transport 顶 / 中 | 画面底部全宽进度条 + 行中央时间 |
| 校准 / 跟上房间 | transport 右 | 「● 已连接」胶囊内（状态色沿用现在的 `syncTone`） |
| 关注作者 / 收藏 / 探索下一条 | transport 右 | 右侧竖排圆按钮 |
| 静音 / 更多（画质·倍速·批量·调试）/ 全屏 | transport 右 | 右侧竖排圆按钮；「更多」sheet 复刻 MikMok 的圆角浮层 |
| 队列 chips / 批量加入 / 管理队列 | 视频下方卡片 | 信息卡上方胶囊条；点「队列 2/3」展开为底部 sheet，QueuePanel 全部行为不变 |
| 关键词 TopicStrip | 视频下方 | 队列条下方一行小胶囊，无关键词时隐藏（同现状） |
| 作者 / 正文 / 收藏 | now-playing 卡片 | 左下信息卡，正文默认 2 行，点卡展开 |
| 6 个面板 Tab | 底部 tabbar | 底部玻璃胶囊 Tab，随控件隐现 |
| Toast | 底部浮动条 | 顶部中央胶囊（MikMok snackbar 位置） |

---

## 七、交互规则

### 7.1 控件显隐

| 条件 | 行为 |
|---|---|
| 正在播放 | 5 秒无操作后隐藏 |
| 已暂停 | 常驻显示 |
| 指针按下 / 键盘 / 拖动进度 / 手势达到阈值 | 立即显示并重新计时 |
| 面板抽屉、更多菜单、对话框打开 | 暂停计时并保持显示 |

实现：`usePlaybackEngine` 增加一个只在舞台模式启用的计时器，`controlsAwake` 仍是唯一状态；根节点根据 `stage && !controlsAwake` 加 `stage-controls-idle`，CSS 统一淡出顶栏/右侧栏/队列/信息卡/Tab（220ms）。

### 7.2 点击画面

沿用 MikMok 的两段式，替换现状「切换控制条」：

```js
function onVideoClick(event) {
  if (stage) {
    if (stageGesture.consumeClickSuppression()) return;   // P2 已有
    if (!controlsAwake) { wakeControls(); return; }        // 隐藏时只唤醒
    togglePlay();                                          // 可见时切换播放
    return;
  }
  toggleControls();                                        // 经典模式不变
}
```

不再需要单独「隐藏控件」的点击路径：播放中 5 秒自动隐藏，暂停时本来也不该隐藏。

### 7.3 手势

P2 的纵滑/横滑保持不变，仅两处调整：

- 手势判定成立时调用 `wakeControls()`，避免控制条在滑动中途突然消失。
- 拖动进度的 HUD 从顶部 72px 处显示（MikMok 位置），内容为 `当前时间`、`±秒数`、5px 渐变进度条；松手后 400ms 淡出。

### 7.4 键盘与可达性

- 居中播放键始终在 DOM 中：暂停时可见；播放时 `opacity: 0; pointer-events: none`，但 `:focus-visible` 恢复可见，Tab 仍能到达。
- 底部行保留上一条/下一条/±10 秒的真实按钮，触屏用户不依赖手势。
- `prefers-reduced-motion` 下所有淡入淡出改为瞬时。

---

## 八、实现方式：CSS 重排，不重写 DOM

这是本方案风险最低的一点——**Player 的 JSX 保持原样**，只做以下增量：

1. `Player` 在 `stageMode` 时给根节点加 `.stage-player`，并在暂停时加 `.is-paused`（`playbackPaused` 已经在 props 里）。
2. `.stage` 上内联 `--stage-poster`（4.3 已有代码）。
3. CSS 把 `.transport` 绝对定位到画面底部，`.transport-group.end` 变成右侧竖排，`.play-button` 移到画面中心；用 `order` / `position` 重排，不改按钮顺序。
4. `QueuePanel`、`TopicStrip`、`.now-playing` 由 `.stage` 的绝对定位接管（宽度 `calc(100% - 88px)`，底部依次上推）。
5. 新增状态仅两项：`controlsAwake` 的舞台计时（hook 内）、`data-fill`（`localStorage`）。

需要新增的 DOM 只有一处：顶栏在窄屏的「▾」菜单（账户/主题/退出）。它可以直接复用现有的 `.menu-popover` 样式。

---

## 九、改动清单

| 文件 | 改动 | 风险 |
|---|---|---|
| `apps/web/src/styles.css` | 新增 `.stage-shell` 满屏区块：视口、画面层、虚化底、控件绝对定位、空闲淡出、桌面满高、沉浸态 | 中低：全部 `.stage-shell` 前缀 |
| `apps/web/src/room/components/Player.jsx` | `stageMode` 时加 `.stage-player` / `.is-paused` 类 | 低 |
| `apps/web/src/room/usePlaybackEngine.js` | 舞台模式 5 秒空闲计时（替换 `wakeControls` 的固定行为，经典模式不计时） | 中：`controlsAwake` 是共享状态，需按 `stage` 分支 |
| `apps/web/src/App.jsx` | `.stage` 的 `--stage-poster`；`onVideoClick` 舞台分支；`data-fill`；窄屏「▾」菜单；toast 位置类名 | 中低 |
| `apps/web/src/stage/useStageViewport.js`（新） | `visualViewport` 校正 `--stage-h`；可选，桌面可退化为 `100dvh` | 低 |

不动：`useRoomLifecycle.js`、`playback-sync.js`、`room-sync.js`、`handlers.js`、`crypto.js`、`worker/`、`packages/shared/`。

---

## 十、分阶段与验收

| 阶段 | 内容 | 验收 |
|---|---|---|
| **P4a 画面** | 视口模型、`.stage` 绝对铺满、虚化底、`contain/cover` 开关、桌面满高 | 手机画面高度 ≥ 85% 视口；无死黑边；`/r/` 零变化；旋转不跳动 |
| **P4b 控件** | 底部进度条与紧凑行、右侧竖排、居中播放键、信息卡与队列胶囊、顶部胶囊、自动隐藏、点击语义、toast 上移 | 每个原有控件都能在新布局找到且可用；播放 5 秒后只剩画面；暂停时常驻 |
| **P4c 打磨** | 队列 sheet、桌面「沉浸」、横屏、手势 HUD、`reduce-motion`、iOS 视口 | 横屏满屏；抽屉与 sheet 不互相打架；低端机 60fps 拖动 |

---

## 十三、实现记录

### P4a（已落地）

- `.stage-shell` 固定 `height: 100dvh` + `overflow: hidden`，`--stage-h` 留好 `@supports` 回退；
  `.workspace` / `.stage` / `.player` / `.video-frame` 全部绝对铺满，页面不再滚动。
- 画面**不**为底部控件预留高度：视频分区始终是整块舞台（375×812 下 760px，占视口 93.6%），
  控件浮在画面上。虚化底是当前卡片的 poster（`blur(26px)` + `scale(1.14)`）加底部渐变 scrim，
  所以 contain 时的留白是同帧的柔光而不是黑边。
- `contain`（默认）/ `cover` 开关写在「更多」菜单，落 `localStorage: wt:stage:fill`，即时生效。
- 队列 / 话题 / 信息卡包在 `.stage-dock` 里（经典模式下 `display: contents`，不影响 `/r/`）；
  `useStageLayout` 量出悬浮 transport 的上边缘，写 `--stage-dock-bottom`，dock 始终悬在它上方。
  钩子接收的是元素本身（回调 ref + state），因为房间在加入前会先渲染 gate，
  ref 在 `enabled` 翻转时还是空的，effect 会错过挂载。
- 桌面（≥1021px）舞台列满高、面板栏 340px 常驻，transport 全宽、dock 限宽 580。
- 横屏下 dock 会被舞台顶部裁掉一部分，属于 P4c 的横屏布局范围。

顺序建议：**先做 P4a 再做原计划的 P3（三卡轨道）**。三卡轨道需要「画面占满视口」这个容器，先有视口再谈前后卡。

---

## 十一、风险与对策

| 风险 | 对策 |
|---|---|
| 影响经典房间 | 全部规则挂 `.stage-shell`；`onVideoClick`、`controlsAwake` 都按 `stage` 分支；提交前回归 `/r/` |
| 画面糊/黑边 | 虚化底用 poster + 房间色双保险；poster 缺失时不至于纯黑 |
| 用户误以为是「没铺满」 | 首次进入的一次性提示说明可在「更多」里切换裁剪铺满 |
| 自动隐藏误伤 | 暂停常驻、任何输入唤醒、面板打开时暂停计时 |
| 控件遮挡正文 | 队列与信息卡右边界固定留 88px；正文默认 2 行 |
| 桌面面板被悬浮层盖住 | 桌面只覆盖舞台列，`.side` 不在舞台内 |
| 预取失效 | `.player`、`.video-frame` 类名与 DOM 结构不变 |
| iOS 地址栏伸缩 | `visualViewport` 写入 `--stage-h`，`overflow: hidden` |
| 裁剪模式用户后悔 | 开关即时生效，记忆在本地，随时切回 |

---

## 十二、明确不做（本期）

- 三卡前后预览（属于 P3，在 P4a 之后）。
- 把信息卡做成可滑动的评论区；正文只在卡内展开。
- 修改同步、队列、加密与服务端任何字段。
- 桌面默认隐藏面板栏（只提供开关）。
- 点击画面之外的新手势（双击点赞、长按倍速等）。

### P4b（已落地）

- **顶部**：≤1020px 时顶栏变成悬浮胶囊（绝对定位、8px 边距、48px 高、毛玻璃），
  藏起品牌、账号文字、退出登录和主题按钮；账号、退出登录、切换主题收进右侧 `chevron-down`
  的「账户与设置」菜单（`.stage-topbar-menu`）。桌面保持原顶栏，该菜单不显示。
- **transport**：进度条保持全宽；下面一行改成紧凑网格 `‹ ‹‹｜时间｜›› ›`，
  transport 自己的播放键在舞台模式隐藏，改由画面中央的 `.stage-play-badge`（84px 深色玻璃圆）承担；
  只在暂停时画出，播放时留在 DOM 里给键盘，不占位。
- **右侧竖排**：关注进度 / 关注作者 / 收藏 / 探索入列 / 静音 / 更多 / 全屏 收进
  `.transport-group.end`，绝对定位在 transport 上方（`right: -2px; bottom: calc(100% + 10px)`），
  42px 圆钮、竖排 `order` 1–7。`.stage-dock` 右边界固定留 74px，队列与信息卡不会钻到竖排下面。
- **自动隐藏**（`stage/useStageIdle.js`）：播放中 5 秒无输入后 `.stage-controls-idle` 落到 `.app`，
  transport / dock / 移动 tab 栏 / 顶栏一起淡出，只剩画面；暂停不睡，
  按下暂停（画面点击、媒体键、播完）时还会把已经睡着的控件叫醒。
  任何 `pointerdown` / `keydown` / `input`（捕获阶段）都会重新计时；
  抽屉、更多菜单、账户菜单、管理队列、确认框、自动播放拦截、播放错误都会暂停计时。
  基础样式里 `.player.controls-idle .transport { display: none }` 在舞台模式被改成 `display: flex`，
  否则淡出动画跑不起来。
- **点击语义**（MikMok 两段式）：控件藏起来时第一次点画面只把控件叫回来；
  控件在场时再点才是播放/暂停。滑动手势压掉的点击继续走 `consumeClickSuppression()`。
- **居中播放键与面板**：任何面板打开时（`.stage-panel-open`）隐藏中央播放键，
  避免它压在管理队列或更多菜单的按钮上。
- **暂停判定**改读媒体元素自己的 paused（`mediaSample.paused`），不再读房间回包；
  `Player` 新增 `onPause` 刷新采样，媒体键或播完都能立刻让控件常驻。
- **toast** 变成胶囊，贴在顶部胶囊下方 8px，不再压住画面中央。
- **移动 tab 栏**变成悬浮玻璃胶囊（8px 边距、52px 高、22px 圆角），
  和顶部胶囊上下呼应；藏控件时一起淡出。

量到的关键盒子（375×812）：顶栏 `8,8 359×48`，transport `8,648 359×100`，
竖排 `324,283 44×356`，dock 右边界 301（离右 74），tab 栏 `8,752 359×52`，
播放键 `146,364 84×84`。桌面 1440×900：舞台 `0,56 1100×844`，
transport `18,806 1064×78`，dock `22,633 580×163`，竖排 `1041,455 42×342`。

回归：`/r/` 下 `.app` 没有 `stage-shell`，播放键仍在 transport 里（44×44），
`.stage-dock` 仍是 `display: contents`，竖排按钮回到静态行内，没有中央播放键和 move tab 栏。

已知遗留（非 P4b 引入）：单人房间最后一支播完会把自己从队列删掉，队列变空的那一刻
`duration` 被重置成 0，时间码显示 `0:00 / 0:00`；经典房间同一状态也一样，留待后面单独处理。

### P4c（已落地）

- **队列 sheet（≤1020px）**：dock 里的队列块在手机上换成一颗 `.stage-queue-pill`
  （玻璃胶囊，`film` 图标 + 「队列」+ `n/m` + chevron），点开底部 sheet，话题条一起移进 sheet。
  sheet 渲染在 `<main>` 之外（`.stage-sheet` / `.stage-sheet-scrim`），
  z-index 150/160 高过移动 tab 栏（130），否则会被它压住；`max-height: min(72vh, 560px)`，
  内部独立滚动（`overscroll-behavior: contain`）。sheet 里的队列块去掉标题和内边距，
  头部只留收起按钮，避免出现两行「队列」。
- **抽屉 / sheet 互斥**：打开抽屉时自动收起 sheet；两者同时存在时不叠加；
  Escape 的关闭顺序是 sheet → 沉浸面板 → 退出沉浸。
- **桌面「沉浸」**：transport 竖排新增 `.stage-immersive-button`（≥1021px 才显示），
  开启后 `.stage-immersive` 隐藏整个顶栏和 340px 面板栏，舞台吃掉整屏；
  右上角留一颗「面板」胶囊，打开时 `.side` 变成 1100→1440 的覆盖层（scrim z 44，面板 z 45），
  点 scrim 或 Escape 收起。偏好落 `localStorage: wt:stage:immersive`，刷新保留。
  手机不显示这个按钮，`.stage-immersive` 的规则也只在 ≥1021px 生效。
- **横屏**：`(orientation: landscape) and (max-height: 560px)` 下 dock 只留队列胶囊
  （隐藏信息卡和话题条）；右侧原本的 7 颗竖排按钮在 375px 高的视口里高 342px，会顶出舞台被裁，
  改成 transport 上方的**一排** 38px 圆钮、右对齐。量到 812×375：舞台 `0,0 812×375`，
  transport `8,234 796×78`，dock `10,181 728×42`，队列胶囊 `10,181 136×42`，
  竖排 `503,186 302×38` —— 全部落在舞台内。
- **手势 HUD**（`stage/StageHud.jsx`）：拖动进度时在顶部胶囊下方浮现时间码与 `±n 秒`，
  进度写进 CSS 变量 `--hud-progress`，用 `classList` 直接开关 `is-on`（出现 140ms / 消失 400ms），
  拖动过程不经过 React state，避免每帧重渲染。手势被识别为横/竖滑时调用 `onGestureStart`
  唤醒控件，滑到一半控件不会消失。
- **iOS 视口**（`stage/useStageViewport.js`）：读 `visualViewport` 的高度写 `--stage-h`，
  rAF 合并 resize/scroll；`innerHeight - visualViewport.height > 140px` 视为键盘弹出，
  不跟随，sheet 自己滚动。不支持的浏览器继续吃 `100dvh`。
- **断点响应**（`stage/useMediaQuery.js`）：`matchMedia('(max-width: 1020px)')` 决定 dock 还是 pill；
  除 `change` 外也监听 `resize` / `orientationchange`，因为部分内置浏览器和
  devtools 视口模拟只改尺寸不发 `change`（本轮预览里确认过事件确实不来）。
- **`reduce-motion`**：HUD、sheet、scrim 的过渡在 `prefers-reduced-motion: reduce` 下直接关闭；
  手势回弹本来就走 `reduceMotion` 分支。

验证（预览，`/s/JP9Z3C`）：375×812 下行列与 sheet 几何正确，pill→sheet→关闭按钮/Escape 都能收；
812×375 横屏满屏、竖排整排可见；1440×900 沉浸开/关、面板覆盖层、偏好刷新保留、Escape 只收一层；
`/r/JP9Z3C` 仍是经典布局（`.app` 无 `stage-shell`、dock `display: contents`、无 pill 和沉浸按钮）；
`npm run build` 通过。断点的**实时**切换没能在预览里模拟出来（视口模拟不发 resize 事件），
真机旋转由新增的 `resize` 监听兜底。

### 全屏观影模式（P4c 之后）

点右侧竖排的全屏键（`toggleFullscreen`）后，舞台进入观影状态：`.app` 多一个 `stage-fullscreen`
（`isFullscreen || theater`，原生全屏与 iOS 覆盖层两条路径都覆盖）。

- 顶栏胶囊、dock（队列/信息卡/话题）、移动 tab 栏一并淡出，画面上只剩画面、中央播放键和右侧竖排。
- transport 从悬浮玻璃卡变成一个贴底进度条：`left/right/bottom: 0`，去掉边框、圆角和背景，
  `padding: 0 10px env(safe-area-inset-bottom)`；`‹ ‹‹ 时间 ›› ›` 整行和时间码都不再渲染，
  保留的只有 `.seek`。
- 进度条变小：18px 高、3px 轨道、12px 滑块，`min-height: 0` 压掉手机上 44px 的触控热区；
  轨道底色改成 32% 白，亮画面上也看得清。实测底边间隙 0（桌面 1440×900 与手机 375×812）。
- 竖排仍在进度条上方 14px，42px 圆钮不缩水；`.player.theater` 在舞台模式下改成 `position: fixed`，
  否则会被 `.stage-shell .player` 的 `absolute` 规则压回舞台列、超出视口 56px。
- 播放/暂停仍走画面中央的播放键，切上/下一条仍可用上下滑。

### 舞台上下滑：刷观看记录

舞台里的上下滑不再切队列，改成刷「看过」列表（`seen-history.js` 里的最近 100 条）：

- 上滑 = 往更早的观看记录走，下滑 = 往更新的一条走；两侧预览卡（`stagePrevItem` /
  `stageNextItem`）也取自同一份列表，滑到哪条、卡片就预告哪条。队列的上/下一条仍可用
  transport 的 `‹` `›` 按钮，两条路径互不影响。
- 切过去时用和 `queueNext` 一样的「先本地后广播」：`showItem` 立即切卡，
  再发一条 `QUEUE_ADD + selectItemId` 让队列在房间里对齐；目标已在队列里就复用那一条，
  播放状态跟随当前（播放中→继续播，暂停→仍暂停）。
- 浏览表在开始滑动的那一刻**快照**（`historyFeedRef`）。每次重看会把该条记录重新记到列表顶部，
  若每步都按实时列表取下标，下一次上滑会退回刚离开的视频；快照让顺序在本次浏览中保持不变。
  手动换片（队列、面板、点播）后快照失效，下一次滑动重新取当前视频在列表中的位置。
- 上滑的次序以**本次会话看过的顺序**为准（`stageTrailRef`，`showItem` 每切一条就往末尾记一次），
  轨迹走完才接上「看过」列表里更早的记录。观看记录只收播满 1 秒的视频，暂停房间里的换台、
  进房时房间带来的视频都不入库；只按列表取下标时 `findIndex` 返回 -1，
  `list[-1 + 1]` 正好落回最新一条 —— 这就是线上「上滑跳到一条无关视频」的来源。
- 接上历史时不按下标硬接，而是取「轨迹里最旧、且仍在列表中的那条」作锚点，从它的下一条继续；
  整段轨迹都没入库（找不到锚点）才从最新一条开始。于是刷新后从历史中段续看时，
  上滑仍然走向更早的一条，而不会被拉回列表开头。
- 到头时 toast：`没有更早的观看记录` / `没有更新的观看记录`。
- 只改舞台手势；`/r/` 经典房间没有手势层，队列行为不变。

验证（预览，`/s/JP9Z3C`、`/s/54542J`，种三条观看记录）：上滑从当前视频 → 更早一条 → 最旧一条，
预览卡的上下邻居同步；再上滑弹「没有更早的观看记录」；下滑逐条回到较新的记录；
播放中滑动后新视频继续播放；`/r/` 仍是经典布局、unqueue 行为未受影响。
补测（暂停房间，从队列里连跳两条从未播放的视频）：上滑先回到刚离开的那两条，再按轨迹接回更早的
记录，到头弹出「没有更早的观看记录」；这两条未播视频都没有写进观看记录 —— 改前同样的操作会
直接跳到最新一条，即线上反馈的「随机一条」。
