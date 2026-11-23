# WatchTogether 优化建议与功能扩展规划

本文档基于当前仓库现状（`apps/web`、`apps/extension`、`apps/daemon`、`packages/agent-core`、`worker`）整理后续可落地的**优化项**与**功能扩展方向**，按投入产出比和依赖关系分组。

---

## 一、现有系统优化项

### 1. 工程与代码结构

| 项 | 现状与问题 | 优化方案 | 涉及文件 |
| --- | --- | --- | --- |
| **拆分前端巨型文件** | `App.jsx` 约 4,189 行、`styles.css` 约 5,430 行，登录页、主页、经典壳层、剧场壳层和编排胶水仍集中在同一文件，维护与定位成本高 | 按视图拆出 `LoginView` / `HomeView` / `StageRoomShell` / `ClassicRoomShell`；CSS 按作用域拆分为 `base.css`、`classic.css`、`stage.css`（Vite 原生支持按模块 import） | `apps/web/src/App.jsx`<br>`apps/web/src/styles.css` |
| **聚合测试与防漂移检查** | 仓库已有 20+ 个独立 `*:check` 脚本，缺少统一入口；修改 `packages/shared` 或 `packages/agent-core` 后容易漏跑 `npm run sync:shared` | 新增聚合 `npm test` 一键执行所有纯单测与进程内 Worker 测试；新增 `sync:check` 校验 `apps/extension` 副本与源码一致 | `package.json`<br>`scripts/sync-shared.js` |

### 2. 稳定性与边缘场景

| 项 | 现状与问题 | 优化方案 | 涉及文件 |
| --- | --- | --- | --- |
| **视频直链过期 / 播放报错自动恢复** | 长时间观看或暂停后，`video.twimg.com` 直链可能失效或某清晰度分片失败，目前触发 `mediaError` 后仅显示错误提示 | 报错时先自动降档切换 `variant` 重试；仍失败则静默发送 `agent:fetch` 重新解析当前 `tweetId` 并原位替换直链，长队列观看无感恢复 | `apps/web/src/room/components/Player.jsx`<br>`apps/web/src/room/usePlaybackEngine.js` |
| **iOS 系统全屏切后台误暂停全房** | iPhone Safari 在 `webkitEnterFullscreen` 下切到其他 App 时系统触发 `pause` 事件，目前会被当作用户主动暂停同步给房间 | 广播暂停前检查 `document.visibilityState === 'hidden'`（或短暂延迟确认页面仍可见），区分主动暂停与系统切后台 | `apps/web/src/room/usePlaybackEngine.js`<br>`apps/web/src/room/components/Player.jsx` |
| **解析端短 TTL 内存缓存** | `handleFetch` / `handleSearch` 每次都会重新请求 X，重复点播、多人同搜或报错重试均会产生冗余请求 | 在 `RoomAgent` / `XProvider` 增加轻量 LRU 缓存（如 `tweetId` 缓存 15 分钟、作者信息缓存 10 分钟），加快响应并降低 X 风控 / 429 概率 | `packages/agent-core/src/agent.js` |

### 3. 安全与服务端健壮性

| 项 | 现状与问题 | 优化方案 | 涉及文件 |
| --- | --- | --- | --- |
| **管理员口令环境化** | `/api/auth/admin-login` 硬编码了 `admin` / `admin`，公网部署容易遗漏修改 | 优先读取 `env.ADMIN_USERNAME` / `env.ADMIN_PASSWORD`，仅本地未配置时回退默认值 | `worker/index.js` |
| **服务端基础限流与 D1 写放大优化** | 仅 `room_signals` 有 250ms 槽位限速，登录与发消息缺少限流；每次写信封都会顺带执行一条 `DELETE FROM envelopes` 裁剪旧日志 | 为 `/api/auth/admin-login`、`/api/rooms/:id/messages` 增加基础限流；将信封裁剪改为按 `seq % 50 === 0` 定期执行，减少每次发消息的 D1 写开销 | `worker/index.js` |

### 4. 移动端体验细节

- **PWA + Media Session API**：补充 `manifest.webmanifest` 与桌面图标，接入 `navigator.mediaSession`（将当前推文作者、文案、封面写入系统媒体中心，并绑定耳机 / 锁屏的暂停与上下曲按钮），让手机端“添加到主屏幕”后接近原生体验。

---

## 二、功能扩展方向

以下方向均延续「**电脑解析 + 盲中继 + 手机直连 CDN**」架构，无需破坏现有端到端加密与盲中继模型。

### 1. 增强「一起看」互动体验（高价值、低改造成本）

- **实时表情反应与轻量弹幕**
  - 复用现有 `room:signal` 临时通道（TTL 10s、不占 1,000 条历史日志、同样走 AES-GCM 加密）。
  - 剧场全屏模式下，观众点击快捷表情（😂 / 🔥 / ❤️）即可在全房屏幕飘起动效；新聊天消息可选以半透明弹幕划过画面，无需退出沉浸模式切到聊天面板。
- **聊天时间戳跳转**
  - 聊天输入支持「附带当前进度」发出带 `[01:23]` 标记的消息，同伴点击即可直接 seek 到对应画面讨论。
- **多人房间控制权模式**
  - 建房或房间设置中提供协作模式切换：
    - **自由协作（默认）**：所有人均可切歌、拖进度；
    - **房主主控 / 投票切歌**：仅房主可直接切歌，其他观众可「投稿到队尾」或发起「投票跳过当前视频」。

### 2. 扩展解析能力与内容源（复用 `agent-core` / `XProvider`）

- **X 书签与列表直连片源**
  - `apps/daemon/src/x-direct.js` 已具备 `CreateBookmark` / `DeleteBookmark` 能力，可补齐拉取 **Bookmarks（书签）** 与 **Lists（列表）**，一键把日常收藏的视频导入房间队列，并支持收藏时双向同步回 X 书签。
- **多视频推文与线程（Thread）批量展开**
  - 当单条推文含多个视频、或引用推文附带视频时，解析端一次返回全部视频，前端提示「展开全部入列」。
- **插件化多平台视频源**
  - `RoomAgent` 回传的 `item` 本身是平台无关结构（`variants` / `poster` / `duration` / `author` / `text`），可沿 `XProvider` 抽象扩展：
    - **任意直链 `.mp4` / HLS (`.m3u8`)**：前端按需加载轻量 `hls.js` 即可直接播放；
    - **多站点解析插件（B 站 / YouTube / 小红书等）**：daemon 侧接入独立 provider 或调用 `yt-dlp`，观众端依然直连 CDN；
    - **局域网本地视频推流**：daemon 启动临时 HTTP Range 服务，将电脑硬盘中的本地视频生成局域网直链发进房间，手机和平板同步观看本地片源。

### 3. 队列与个人资料库增强

- **多播放单（Playlists）与加密分享**
  - 将当前单一扁平的「收藏」扩展为多个命名片单（如「搞笑合集」「下饭视频」），支持整单导入房间、单曲循环 / 列表循环 / 随机打乱播放，并支持导出加密分享码给朋友。
- **房间队列快照 / 断线续看**
  - 目前房间 30 分钟无活动会自动销毁；可为 `solo` 或常驻房间提供离开前自动保存队列与游标到账号加密 `user_library` 的能力，下次进新房一键「恢复上次队列」。

### 4. Daemon 控制台与可观测性

- **本地控制台运行面板增强**（`127.0.0.1:4319`）：
  - 展示实时解析统计（直连成功率 vs 浏览器兜底次数、平均解析耗时、最近失败原因）；
  - 提供「在线试解析」输入框，粘贴推文链接即可在控制台直接验证解析链路；
  - X Cookie 失效或即将过期时，通过 `agent:settings` / 系统通知主动提醒电脑端重新登录，避免观众端突然批量报错却无法定位原因。

---

## 三、建议落地优先级

1. **近期（稳健性优先）**：视频报错自动降档 + 重解析、解析端短 TTL 缓存、管理员口令环境变量化、iOS 全屏切后台防误暂停。
2. **中期（体验与互动）**：剧场实时表情/轻量弹幕、PWA + Media Session API、X 书签导入、房间队列续看。
3. **长期（架构与生态）**：拆分 `App.jsx` / `styles.css`、多平台视频源插件（HLS / `yt-dlp` / 局域网本地视频）、多播放单与控制权模式。
