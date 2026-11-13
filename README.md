# WatchTogether M2

一个可运行的 M2 骨架：**一台电脑的 Chrome 扩展解析 X 视频和相关视频流，服务器只做加密消息和房间的盲中继，浏览器/手机直接从 X CDN 播放，并在共享队列里连续观看**。

这是 `../DESIGN.md` 里 M2 的可运行实现。当前已验证：

1. 电脑端扩展能在 background 里取到 `cdn.syndication.twimg.com` 的 MP4 变体；
2. 电脑端扩展能通过已登录的 x.com 标签页请求 `ImmersiveMedia` 相关视频流、`SearchTimeline` 关键词搜索；
3. 房间消息用 AES-256-GCM 加密：`localhost`/HTTPS 走浏览器 Web Crypto，局域网 HTTP 自动走 `@noble` 纯 JS 回退，服务器只转发密文；
4. 手机/另一个浏览器能用 URL fragment 里的房间密钥解密，同步播放状态和共享队列；公开房间没有 `#k=`，密钥由房间号本地推导；
5. 队列支持上一条/下一条/跳转/自动连播/预取，方向键和按钮都能操作；“更多这类”和搜索会把结果插到当前视频后面；手机端不把纵向滑动当作切条，避免误触。
6. 播放同步允许有界漂移：小偏差靠调速追上，只有超过 4 秒才硬跳，不为了“严格一致”牺牲播放流畅度；
7. 手机端单击视频不再暂停（只认鼠标/触控笔），播放器可全屏，全屏内保留上一条/播放/下一条，以及“更多这类”和“补充推荐”；底部为手机手势条留出安全距离；
8. 房主可以在房间内重命名公开房间或销毁房间；销毁会通知所有客户端、关闭解析端连接并删除房间记录；
9. MV3 service worker 用原生 WebSocket 连接代理通道，不依赖 x.com 标签页保活。

## 目录

```
watchtogether/
├── apps/
│   ├── server/       Express 5 + Socket.IO 4 + ws 代理通道
│   ├── web/          React 18 + Vite，播放器 + 共享队列 + 发现面板
│   └── extension/    Chrome MV3
│       ├── content/  x.com 内容脚本（ImmersiveMedia / SearchTimeline / xapi.js）
│       └── src/      Agent、syndication、feed 标签页桥
├── packages/
│   └── shared/       信封协议、Web Crypto、常量、公开房间密钥派生
├── scripts/
│   ├── check-syndication.js
│   ├── m0-check.js
│   ├── m0-extension-check.js
│   ├── m2-check.js
│   ├── crypto-check.js
│   ├── queue-check.js
│   ├── seed-queue.js
│   └── sync-shared.js
└── package.json      npm workspaces
```

## 环境

- Node.js **22+**（需要全局 `fetch`、Web Crypto、`--watch`）
- Chrome / Edge 116+（MV3 module service worker）
- 能访问 `cdn.syndication.twimg.com` 和 `video.twimg.com`

```bash
cd C:\Users\admin\Desktop\videotogether\watchtogether
npm install
npm run dev
```

`npm run dev` 会同时启动：

- Web/Vite：`http://localhost:5173`（绑定 `0.0.0.0`，手机可访问）
- API/Socket.IO：`http://localhost:8080`
- 电脑端代理 WebSocket：`ws://localhost:8081/agent`

如果只想启动其中一个：

```bash
npm run dev:server
npm run dev:web
```

## 第一次跑通（单机 / 两台浏览器）

1. 打开 `http://localhost:5173`，点“创建私人房间”；也可以勾选“公开房间”并填一个名称，房间会出现在主页列表里，凭 6 位房间号加入，不需要密钥。
2. 私人房间的地址会变成 `/r/ABC234#k=...`。页面立即把 `#k=` 从地址栏移除，密钥存进 `sessionStorage`；点“复制邀请链接”可以得到带密钥的完整链接。公开房间的地址只有 `/r/ABC234`，密钥由房间号在本地推导。
3. **加载扩展**：
   - Chrome 打开 `chrome://extensions`
   - 打开右上角“开发者模式”
   - “加载已解压的扩展程序”，选择
     `C:\Users\admin\Desktop\videotogether\watchtogether\apps\extension`
   - 复制扩展卡片上的 **ID**（32 位字母）
   - 如果之前已经加载过旧版扩展，点“重新加载”。已打开的 x.com 标签页会在下一次搜索/相关视频请求时由扩展自动探测并补注入 content script，不需要手动刷新；确认卡片上的版本是 **0.4.2**。
4. 在电脑的 Chrome 里打开 <https://x.com/home> 并登录，保留这个标签页。相关视频流（`ImmersiveMedia`）由这个标签页用你自己的登录态请求；服务器和手机都不会直接访问 x.com。
5. 加入房间时先把设备角色选成**电脑端**。只有电脑端会显示“电脑端扩展”一栏；观看端不显示扩展控件，但仍保留“解析并载入”。把扩展 ID 填进这一栏，点“连接扩展”。页面会先向服务器要一个 agent token，再通过 `chrome.runtime.sendMessage` 把
   `{serverUrl, agentUrl, roomId, roomToken, roomKey}` 交给扩展。房间密钥只用于扩展本地加密，不进入 WebSocket 握手。角色只存在本地 `localStorage`，不会发给服务器。
6. 点扩展图标可以看到连接状态；正常情况下显示“已连接”。
7. 在“推文 ID 或链接”里填入推文 ID 或完整链接，例如
   `https://x.com/Tessatosx/status/2121133119130751111/video/1`，点“解析并载入”。
   带 `/video/1` 后缀、手机分享出来的 `?s=20` 参数都能识别；解析只取其中的 status ID。观看端也可以粘贴，请求由房间里的电脑端扩展处理。
8. 电脑端扩展先请求公开的 syndication 接口。若该推文对游客是 `TweetTombstone`（年龄限制、敏感内容等），扩展会自动改用已登录的 x.com 标签页走 `TweetResultByRestId` GraphQL（和 yt-dlp 用 cookies 解析的是同一层数据），再把 MP4 变体加密成 `item` 发回房间。视频出现在页面上。
9. 点“刷相关视频”，电脑端会通过 x.com 标签页请求相关视频，加密成 `feed:items` 追加到共享队列。若这个种子返回 0 条，网页会自动换队列里的另一条视频再试（最多 3 次）。之后可以：
   - 键盘 `↓` / `J` 下一条，`↑` / `K` 上一条；
   - 点“下一条/上一条”或队列里的胶囊跳转；手机上的纵向滑动不再切换视频，避免误触；
   - 视频播完后自动切到队列下一条；如果已经是最后一条，会自动再拉一批相关视频。
   - 在扩展弹窗里可以看“相关视频”最近一次请求的**原始/可用条数、种子、时间**，以及“最近错误”。
10. 用“发现”面板找视频：
    - 输入关键词点“搜索视频”，电脑端通过已登录的 x.com 调 `SearchTimeline`（带 `filter:videos`），结果加密回房间，插到**当前视频后面**，并直接播放第一条；
    - 点“随便看看”从内置话题里随机抽一个关键词搜索；
    - 播放时点队列上方的“更多这类”，用当前视频当种子请求相关推荐，同样插到当前视频后面，不打断正在播放的视频。
11. 也可以点击队列上方的“补充推荐”继续追加相关视频，或在“批量加入队列”里粘贴最多 12 条 `/status/<id>` 链接，逐条解析并追加。
12. 用另一个浏览器（或同一浏览器的无痕窗口）打开邀请链接，输入另一个昵称加入。播放/暂停/拖动进度、切条和队列变化都会加密广播，另一端跟随。

> **不要删掉 `no-referrer`。** `video.twimg.com` 会拒绝带 `Referer: http://localhost:5173/` 的请求（403）。`apps/web/index.html` 的 `<meta name="referrer" content="no-referrer">` 和 `<video referrerPolicy="no-referrer">` 是让直链播放成功的关键；这不是 CORS 问题，也不需要视频代理。curl 验证：带 localhost Referer → 403，去掉 Referer → 206 `video/mp4`。

> 同一普通浏览器窗口的两个标签页会共享 `sessionStorage` 的 `wt:clientId`，服务器会把它当成同一个座位。测试两个客户端请用两个浏览器或无痕窗口。

## 公开房间、搜索与队列

### 公开房间（主页可见，无密钥）

- 首页勾选“公开房间”，填名称（最多 40 字，服务端会去掉控制字符），创建后自动进入 `/r/<roomId>`，并出现在首页“公开房间”列表里；列表每 15 秒刷新，也可以点“刷新”。
- 公开房间的密钥由房间号通过 `publicRoomKey(roomId)` 在浏览器本地推导，邀请链接里**没有 `#k=`**。知道房间号的人都能解密房间内容，这是公开房间的定义，不是漏洞。
- 服务器只多存 `visibility` 和 `name` 两个元数据字段；房间内容仍然只以密文信封经过服务器。首页列表来自 `GET /api/rooms/public`，只返回房间号、名称、人数、容量和解析端是否在线。
- 私人房间不出现在列表里，行为与之前一致。想私密就不要勾选公开。
- 房间页顶栏会显示“公开房间”徽标和名称；邀请链接复制的是不带密钥的短链接。

### 关键词搜索与随机推荐

- 请求前会先向 x.com 标签页发一个轻量 `wt-ping`（2 秒超时），确认 content script 还活着并返回能力列表。没有响应、版本过旧或缺少 `searchVideos` 时，扩展用 `chrome.scripting.executeScript` 补注入 `content/xapi.js` / `content/feed.js`，然后重试一次；不刷新页面，也不丢当前滚动位置。多个 x.com 标签页会并行探测，优先用活跃标签页；一个失效标签页不会拖住整个请求。补注入仍失败时，错误信息会明确提示刷新该标签页。
- “发现”面板只在解析端（电脑扩展）在线时可用。关键词最多 120 字，去掉控制字符并 trim 后，以 `search:request` 密文信封发出。
- 扩展用已登录的 x.com 标签页调用动态 queryId 的 `SearchTimeline`，产品选 `Top`，固定加 `filter:videos`，把结果清洗成和推荐流相同的条目格式，再以 `search:items` 加密回房间。
- “随便看看”从内置话题列表里随机抽一个词，等同于搜索；它不需要额外接口。
- 搜索结果默认插到当前视频后面（`insertAfterId`），并自动跳到第一条播放；如果当前视频已经不在队列里，就追加到队尾。所有客户端用同一个 `insertQueue` 重放，顺序一致。
- “更多这类”用当前视频的 ID/handle 作为种子请求相关视频，插到当前视频后面，但**不**自动切走，正在看的视频不中断。“补充推荐”仍然追加到队尾。

### 有界同步

- 暂停时允许 0.8 秒以内的静态误差，超过才 seek；播放时 1.2 秒以内不干预。
- 偏差在 1.2–4 秒之间时，只用 ±6% 的播放速率轻推（`1 + clamp(delta * 0.08, -0.06, 0.06)`），不跳帧、不打断缓冲；超过 4 秒才硬 seek。
- 目标是“看起来是一起看”，不是每一帧都对齐。网络抖动、手机解码慢时，观看流畅优先。

### 房间管理

- 创建房间的浏览器会把 `ownerToken` 存进 `localStorage`（`wt:owner:<roomId>`），刷新或以后用同一浏览器打开邀请链接仍能管理。
- 只有持有 owner token 的浏览器会看到“房间管理”面板：公开房间可以改名；任何房间都可以销毁。
- `PATCH /api/rooms/:id` 用 `X-Owner-Token` 鉴权，只允许修改公开房间的名称；`DELETE /api/rooms/:id` 同样要求 owner token。
- 销毁后服务器立即删除房间记录，广播 `room:closed`，关闭解析端 WebSocket（4004），并从首页公开列表移除；所有客户端回到“房间已结束”页。密钥和 owner token 同时在本地清除。
- 没有 owner token 的参与者不能改名或销毁房间；当前没有“转让房主”功能。

### 全屏与手机误触

- 播放器右下角有全屏按钮：优先对 `.player` 调用原生 `requestFullscreen()`；iOS Safari 等不支持元素全屏的浏览器退化为固定定位的 `.theater` 覆盖层。
- 全屏时视频占满剩余高度，底部传输条仍留在播放器内部，所以上一条、播放/暂停、下一条、全屏和静音都能继续用；`Esc` 退出。
- 全屏的传输条里还会显示“更多这类”和“补充推荐”，不必退出全屏去队列上方找它们；手机普通播放时这两个按钮也常驻在播放器内，不需要滚到队列区域。
- 全屏时页面底部的状态栏在 fullscreen 元素之外，看不到。现在状态消息会同时以浮层显示在画面底部（例如“已把 3 条相似视频插到当前视频后面”），4 秒后自动消失；它不接收点击，不会挡住视频或控制条。
- 视频区域的单击只在 **mouse / pen** 指针下切换播放/暂停；触摸不响应单击，纵向滑动也不再切条，避免手机上误暂停或误跳视频。切条请用传输条按钮、方向键或队列胶囊。
- 视频用 `object-fit: contain` 保画面完整，全屏下按真实宽高比放大；手机上全屏传输条额外留出 26px + `safe-area-inset-bottom`，普通播放时传输条也带安全区留白；手机播放器高度会为顶栏和控制条预留空间，全屏按钮不会被挤到浏览器底栏以下。

## 手机加入（同一局域网）

1. 电脑上 `npm run dev`，Windows 防火墙允许 Node 的 5173/8080/8081。
2. 手机浏览器打开 `http://<电脑局域网 IP>:5173`，例如 `http://192.168.1.20:5173`。
3. 在手机或电脑创建房间，把**带 `#k=` 的邀请链接**发给另一台设备。
4. 手机上的 `SERVER_URL` 会自动推导成 `http://<当前 hostname>:8080`，因此不需要额外配置。
5. 视频由每台设备直接向 `video.twimg.com` 请求。M0 不代理视频，所以手机必须自己能访问 X CDN。

> **手机第一次播放需要一次触摸。** 手机浏览器通常禁止带声音的自动播放。共享状态为“播放”时，网页会**先静音自动播放**，画面立即出现，并在视频底部显示“🔇 点此开启声音”；点一次即可开启声音，播放进度不会跳。若连静音自动播放也被拒绝，则显示全屏“点击开始播放”。这是浏览器策略，不是房间同步失败。

> **看到“视频无法播放”时先查手机网络。** 如果视频区域显示带 `MediaError` 的错误层，说明这台手机自己拉不到 `video.twimg.com`（封面也可能一起是黑的）。电脑能播只代表**电脑的代理/VPN**能访问 X；手机需要有同样的网络能力。点错误层里的“直接在浏览器打开”，如果手机也打不开该 MP4，就与房间、密钥和同步无关。按当前设计，服务器和电脑都不代理视频；确实要让无代理手机观看时，需要另做电脑侧局域网转播（M3），而不是让盲中继服务器转发视频。

> **局域网 HTTP 的 Web Crypto 限制已处理。** `http://<内网IP>:5173` 不是安全上下文，Chrome/Safari 不会提供 `crypto.subtle`，旧版会在加入房间时报“房间密钥无效”。现在网页检测到没有 `crypto.subtle` 时，会自动改用 `@noble/ciphers` + `@noble/hashes` 的 AES-256-GCM / HKDF-SHA256 回退；信封格式与扩展、`localhost`、Node 完全一致，已经用 `10.21.135.103:5173` 实测加入成功。正式部署仍应使用 HTTPS。

如果电脑页面是用 `localhost` 打开的，扩展配对没问题；如果电脑页面用局域网 IP 打开，扩展的 `host_permissions` / `externally_connectable` 还没有覆盖那个 IP。M0 建议**在电脑上用 `http://localhost:5173` 完成配对**，手机用局域网 IP 观看。

## 角色、主题与播放器（M2 打磨）

### 电脑端 / 观看端

- 加入房间时选择设备角色：**电脑端**负责解析，**观看端**只管看。选择结果存在 `localStorage` 的 `wt:role`，只影响界面，不会发给服务器。
- 默认值按指针类型推断：触屏设备默认观看端，桌面默认电脑端。加入后也可以在房间顶栏切换。
- 观看端没有扩展 ID 和“连接扩展”，但保留“解析并载入”。它发出的解析请求同样是加密信封，由房间里的电脑端扩展解密处理，结果加密广播回所有人。电脑端不在线时，已入队的视频仍可播放。

### 日间 / 夜间主题

- 右上角切换主题，选择存进 `wt:theme`，下次打开沿用；首次访问跟随系统 `prefers-color-scheme`。
- 夜间是暖石墨，日间是暖纸色。主题在首屏渲染前由内联脚本应用，刷新不会闪白；移动端地址栏颜色也会跟着变。
- 播放器舞台在两套主题下都保持深色垫底，浅色页面里不会出现一大片空白框。

### 视频按分辨率适配

- 视频元数据加载后，容器用真实的 `videoWidth / videoHeight` 设置宽高比（限制 0.33–3），再用 `object-fit: contain` 播放。
- 竖屏视频不会被 16:9 容器裁掉，横屏视频也不会溢出；宽度和高度同时受视口上限约束。
- `--max-video-h` 控制舞台高度：桌面 `min(70vh, 760px)`，矮桌面 `min(62vh, 640px)`，手机 `min(calc(100dvh - 230px), 760px)`（横屏手机 `min(calc(100dvh - 220px), 520px)`）。手机上竖屏视频会占满可用宽度，同时给顶栏、推荐按钮和传输条留出空间，控制条和全屏按钮始终在可见视口内；极端竖长的视频才由高度上限兜底。

### 进度条与同步

- 拖动时只更新本地草稿，广播做节流；松手后读取滑杆的最终 DOM 值再写入媒体。部分手机浏览器只在释放时提交 `range` 值，这样不会退回拖动前的位置。
- 服务器会把发送者自己的信封也广播回来；客户端忽略自己的回声，并丢弃比本地最新 seek 更旧的远端锚点，所以拖完不会回弹。
- 暂停时对方拖动进度，滑杆由共享状态直接更新，不依赖后台标签页里被节流的 `timeupdate`，两端会立刻停在同一位置。
- 播放中的校正改为三级：1.2 秒内保持 1x；1.2–4 秒用最多 ±6% 的速率追赶；4 秒以上才 seek。暂停状态 0.8 秒内不 seek。这样弱网和手机解码慢时不会频繁跳帧。

### 声音与移动端

- 切换视频只替换 `<video>` 的 `src`，不重建元素；静音/有声的意图保存在 ref 里。开一次声音，整个队列都有效，不需要每换一个视频重开。
- 手机第一次仍可能需要一次触摸才能有声播放，这是浏览器自动播放策略；触摸后不再重复提示。
- 视频区域不把触摸当作切条或播放手势；切条只由按钮、键盘和队列胶囊触发，控制按钮触控目标不小于 44px；输入框 16px，iOS 聚焦不会放大页面。
- 加入页和房间页在 390×844 下无横向溢出，“加入房间”按钮完整可见。

## M0 验证脚本

### 1. syndication + CDN Range

不需要服务器：

```bash
npm run m0:syndication
# 或指定推文：
node scripts/check-syndication.js 2120867174654918703
```

期望看到：syndication HTTP 200、若干 MP4 变体、CDN 对 `Range: bytes=0-1` 返回 `206` 和 `video/mp4`。

### 2. 端到端加密中继 + 代理通道

先在一个终端启动服务器：

```bash
npm run dev:server
```

另一个终端：

```bash
npm run m0:check
```

脚本会：

- 创建房间；
- 两个 Socket.IO 客户端加入；
- 客户端 1 加密 `chat`，客户端 2 解密，并断言服务器的外层信封里没有明文；
- 向服务器申请 agent token；
- 用原生 `ws` 模拟扩展完成 `agent:hello`；
- 代理发送一条加密消息，Socket.IO 客户端解密。

### 3. 扩展 Agent 模块（Node mock 环境）

服务器运行时执行：

```bash
npm run m0:extension
```

它用 `chrome.storage.session` 和 Node `ws` 模拟 MV3 环境，但加载的是**真实的** `apps/extension/src/agent.js`。期望看到代理连接、真实 syndication 请求成功、返回 3 个变体。

### 4. 相关视频桥 + 队列控制消息

服务器运行时执行：

```bash
npm run m2:check
```

它 mock 了 `chrome.tabs.query/sendMessage` 返回一批类似 `ImmersiveMedia` 的原始条目，然后加载真实 Agent，断言：

- 公开房间接口：创建公开房间会清洗名称并出现在 `/api/rooms/public`，私人房间不会出现在列表里，`publicRoomKey` 长度正确且可创建密文；
- Agent 把网页实际发送的 `feed:request` 转成 `feed:items` 加密回房间；
- 种子推文自身、非法 ID、非 `video.twimg.com` 变体、非 `pbs.twimg.com` 封面被过滤；
- 变体按码率排序，X 的 `cursor` 原样带回，`rawCount` 保留原始条数；
- `feed:request` / `search:request` 的 `insertAfterId` 与 `autoPlay` 原样回显，供所有客户端确定性插队；
- 关键词搜索会 trim 查询、去重、把 `search:items` 和状态字段加密回房间；
- 空结果也会回 `feed:items`，并把原始/可用条数写进扩展状态，供弹窗诊断；
- `queue:next` / `queue:prev` / `queue:jump` 作为普通密文信封被服务器按序转发。

### 5. 队列插入规则

不需要服务器：

```bash
npm run queue:check
```

覆盖追加、按锚点插入、锚点已消失时回退队尾、批内去重、队列满、剩余一个空位和跨客户端确定性顺序。

### 6. 队列 UI 种子（手工）

服务器运行时：

```bash
node scripts/seed-queue.js
```

会创建一个临时房间、加密写入 3 条 `item`，输出房间号和密钥。用 `http://localhost:5173/r/<roomId>#k=<key>` 打开，加入后即可在没有扩展/没有 x.com 登录的情况下检查队列 UI、滑动/键盘切条和本地状态机。这个脚本只是开发辅助，不参与产品运行。

### 7. 局域网 HTTP 加密回退

不需要服务器：

```bash
npm run crypto:check
```

它把 `@noble` 回退信封与 Web Crypto 信封互解，并断言跨房间、篡改密文、31 字节短密钥都会被拒绝。

### 8. 真实扩展配对（手工）

已用 headless Edge + `--load-extension=apps/extension` 实测通过：网页 `chrome.runtime.sendMessage` → 扩展背景页 → `ws://localhost:8081/agent` → 房间；真实扩展解析 `2120867174654918703`，页面拿到 3 档变体并直接播放 CDN。扩展 ID 由当前加载路径决定，以 `chrome://extensions` 显示为准。

### 9. x.com 标签页桥（单元）

不需要服务器：

```bash
npm run bridge:check
```

用 mock 的 `chrome.tabs` / `chrome.scripting` 直接加载 `apps/extension/src/feed.js`，覆盖：活跃标签页优先、死标签页不阻塞后台健康标签页、旧版桥（能回 ping 但没有 `searchVideos`）自动补注入、完全无监听者的标签页自动补注入、补注入失败时的回退错误、以及 GraphQL 错误（429）不会触发无意义的重复注入。

### 10. x.com 操作 ID 查找（单元）

不需要服务器，也不需要打开 x.com：

```bash
npm run xapi:check
```

在 vm 里加载真实的 `apps/extension/content/xapi.js`，用假的 `fetch` / `chrome.storage.local` 覆盖：严格格式与字段乱序两种 bundle 写法、远距离 `queryId` 不误配、实时查找后写入 `wtOp:<name>`、拉取失败时使用存储的 id、超过 14 天的 id 被忽略、一次强制重试后停止、以及空结果不进入内存缓存。

## 实测结果（2026-11-13）

M0 基线：

- syndication：HTTP 200，3 个 MP4 变体（2176 / 950 / 632 kbps）。
- CDN：无 Cookie `Range` → HTTP 206 `video/mp4`；页面去掉 Referer 后 `<video>` 元数据正常（720x1280，14.44s）。
- 加密中继：`m0:check` 全部通过，服务端信封无明文。
- 真实 MV3 扩展：配对成功、代理上线、解析成功；当时没有打开 x.com 标签页。
- 双浏览器同机同步：播放/暂停偏差约 0.02s；暂停后 seek 到 60% / 25%，两端 `currentTime` 一致。

M2 新增：

- `m2:check`：真实 Agent + mock x.com 标签页；`feed:request` 加密回房间，种子/非法条目/非 twimg 变体/非 pbs 封面全部被过滤，`cursor` 和 `rawCount` 保留；空结果也会回包并写入诊断；syndication 失败时会回退到登录态 `wt-tweet` 并正确清洗变体。新增公开房间、搜索、插入锚点和自动播放字段的断言，7 组全部通过。
- `queue:check`：插入、锚点、去重、满队列和确定性顺序全部通过。
- 修复了“单条能解析、相关视频没反应”的协议错位：网页发的是 `feed:request`，Agent 之前只监听 `agent:feed`，所以消息被静默忽略。现在两种拼写都接受，测试改为走网页真实使用的 `feed:request`。
- 相关视频为空时，网页会自动用队列里的下一条视频作为新种子重试，最多换 3 次，避免一条没有推荐流的种子把连刷卡死。
- 扩展弹窗新增“相关视频”和“最近错误”：显示最近一次请求的原始/可用条数、种子、时间，以及 GraphQL 错误原文（便于区分“X 返回 0 条”和“请求失败/限流”）。
- 队列控制消息 `queue:next/prev/jump` 以密文信封经服务器按序转发。
- 局域网 HTTP：headless Chrome 打开 `http://10.21.135.103:5173/r/HY53SA#k=…`，确认 `isSecureContext=false`、`crypto.subtle` 为 `undefined`，仍能成功加入房间且不再报“房间密钥无效”；该房间快照里已包含一次成功追加 12 条相关视频的 `feed:items`。
- 手机自动播放：用 390×844、iPhone UA、`--autoplay-policy=user-gesture-required` 的 headless Chrome 加入一个正在播放的密文房间。加入后 `paused=false`、`muted=true`、`currentTime` 持续前进，底部出现“点此开启声音”；一次触摸后 `muted=false`，声音开启且继续播放。若静音兜底仍被拒绝，会显示全屏“点击开始播放”按钮。
- 媒体错误可见化：模拟屏蔽 `video.twimg.com` 时，视频区域显示“视频无法播放 · MediaError 4”，附带“重试”和“直接在浏览器打开”，方便区分房间问题与手机无法访问 CDN。
- 队列 UI 用 headless Chrome + CDP 实测通过：3 条密文 `item` 重放成 3 个队列胶囊；`↓`/`J`、`↑`/`K`、点击胶囊都能正确切条；播完自动 1→2→3，最后一条停在片尾不再前进；下一条的隐藏 `<video preload="metadata">` 预取存在；无控制台异常。手机纵滑切条已移除，避免误触。

前端打磨（同日，CDP 双客户端）：

- 竖屏种子视频 720×1280：容器宽高比与 `videoWidth / videoHeight` 一致，`object-fit: contain`，截图无裁切；横屏和竖屏切换不跳动。
- 两个隔离的浏览器上下文（桌面 1440×1000 + 手机 390×844 触屏）加入同一房间。桌面拖到 55%、手机拖到 72%、手机只发指针事件（模拟只在释放时提交 range 值的浏览器）拖到 24%，两端 `currentTime` 与滑杆都对齐。
- 复现并修复“暂停后手机拖动回弹”：手机暂停后拖到 5.5s，1.4s 后两端仍停在 5.5s，滑杆 5.5，没有回弹；再等 1.4s 仍是 5.5s。无控制台错误。
- 声音持久化：标记 `<video>` 后切到下一条，节点未重建（`sameElement: true`），`muted` 保持 `false`，新视频继续有声播放。
- 角色：观看端无扩展区块、保留解析表单；切到电脑端后扩展区块出现、观看端提示消失；`wt:role` 正确写入。移动端加入页 `horizontalOverflow: 0`，“加入房间”完整可见。
- 主题：夜间/日间切换后 `html[data-theme]` 与 `wt:theme` 一致，两种主题的房间截图均无布局错位；favicon 404 已修复。
- Web 生产构建通过（72 modules，CSS 29.85 kB / 6.28 kB gzip，JS 265.29 kB / 85.31 kB gzip）；`crypto:check`、`m0:check`、`m2:check`、`queue:check` 均通过。
- 尚未验证：跨网络同步、直链数小时/一天后的时效、MV3 长时间保活、手机实机与 HTTPS/WSS。

本轮新增功能（2026-11-13）：

- 同步：暂停容差 0.8s、播放容差 1.2s、速率微调 ±6%、4s 以上才硬跳，相关常量在 `apps/web/src/App.jsx` 顶部。
- 房间管理：`PATCH /api/rooms/:id`（公开房间改名）和 `DELETE /api/rooms/:id`（销毁）都要求 `X-Owner-Token`；`m2:check` 覆盖匿名/错误 token 被拒绝、房主改名、销毁后 404、公开列表移除，以及在线客户端收到 `room:closed`。
- 手机手势：纵滑切换视频已删除；触摸视频区域只抑制合成点击，不再暂停或切条。全屏传输条新增“更多这类”“补充推荐”，底部增加 26px + 安全区留白。
- 手机播放器高度：按可见视口给顶栏、推荐按钮和传输条留出空间（竖屏 `100dvh - 230px`，横屏 `100dvh - 220px`）；此前在带浏览器底栏的手机上，传输条和全屏按钮会落到可见视口以下，现在都在首屏内。普通播放时传输条也加 `safe-area-inset-bottom`，全屏和 iOS `.theater` 回退统一使用 26px + 安全区。
- 手机推荐入口：`更多这类` / `补充推荐` 在手机播放器内常驻显示（不再只出现在全屏或队列下方），队列头部的重复副本在窄屏隐藏；电脑端仍保留队列头部入口。
- 全屏提示：状态消息改为在播放器画面底部显示短浮层，解决全屏时页面底栏被 fullscreen 元素挡在外面、点按钮后看不到任何反馈的问题；长错误提示显示 7 秒，其余 4.2 秒，浮层不拦截点击。
- 公开房间：`POST /api/rooms` 接受 `{ visibility: 'public', name }`，`GET /api/rooms/public` 返回公开列表，`GET /api/rooms/:id` 返回可见性；`m2:check` 已验证名称清洗、列表命中、私人房间不出现、派生密钥可用。
- 搜索/随机/更多这类：`search:request` → `search:items` 全链路、查询 trim、去重、锚点与自动播放回显已由 `m2:check` 覆盖；网页端用 `insertQueue` 统一插队。真实 x.com `SearchTimeline` 仍需登录态手工验证（扩展已实现 `filter:videos`）。
- 全屏、手机单击误触、公开房间列表与“发现”面板：用 Chrome headless + CDP 在 390×844 触屏模拟和 1440×1000 桌面上回归。首页 `scrollWidth` 等于 `innerWidth`（390），公开房间列表正常显示；加入种子房间后，触摸单击播放中的视频前后 `paused=false`、`currentTime` 继续前进；原生全屏下传输条可见，点“下一条”从 2/3 走到 3/3。真实手机和 iOS `.theater` 回退仍建议再点一遍。
- 桌面端和房间页截图均无横向溢出；发现面板在解析端离线时按钮禁用并保留说明。
- 公开房间直达验证：新开浏览器打开 `/r/L2AZAC`（无 `#k=`、无本地密钥），页面从 `GET /api/rooms/L2AZAC` 读到公开可见性后本地派生密钥，直接显示“公开房间 · 周五 夜场 · 不需要密码”的加入页，没有出现房间密钥输入框。

本轮新增功能（2026-11-14）：

- x.com 桥自修复：搜索/相关视频/登录态解析前先发 `wt-ping`（2 秒超时）；多个 x.com 标签页并行探测，优先使用活跃标签页，死标签页不再占用完整的 20 秒请求超时。
- 旧标签页补注入：扩展更新后，已打开的 x.com 标签页不再需要手动刷新。没有响应、`bridgeVersion` 过旧或缺少所需能力时，service worker 用 `chrome.scripting.executeScript` 重新注入 `content/xapi.js` / `content/feed.js`，然后重试一次；失败才提示刷新。`manifest.json` 因此新增 `"scripting"` 权限，版本升到 **0.4.2**。
- 只在桥层失败时修复：429/401/GraphQL 报错不会触发重复注入，避免把一次限流变成两次请求。
- 新测试 `npm run bridge:check`：22 条断言覆盖活跃标签页优先、健康后台标签页兜底、旧版桥补注入、无监听者补注入、注入失败回退、限流不重注入，以及用 vm 加载真实 `content/feed.js` 验证重复注入、ping、搜索参数清洗和缺失能力的报错。
- `SearchTimeline` 的 queryId 查找更耐改版：先用原严格格式匹配，失败后按 `operationName` 定位、再在 ±400/600 字节窗口内取最近的 `queryId`，避免 X 调整字段顺序后直接搜不到。
- 最近一次成功解析到的 queryId 和 feature switches 写入 `chrome.storage.local`（键 `wtOp:<name>`，14 天过期）。X 改版或 bundle 拉取失败时先用它兜底；仍然没有才做一次强制重试。未解析出 id 的结果不再写入内存缓存，下次请求会重新查找。
- bundle 扫描加了 6 秒总预算（最多再看 12 个 chunk），搜索请求不会变成下载整个客户端。
- 搜索不再排在相关视频后面：`agent.js` 把 `searchChain` 和 `discoveryChain` 拆开，二者可并行；共享的去重历史在写入前重新读取并合并，后完成的一方能保留另一方刚学到的 id。
- 新测试 `npm run xapi:check`：18 条断言覆盖严格/乱序字段解析、远距离 queryId 不误配、存储兜底、过期清理、单次强制重试和不缓存空结果。

## 配置

Web 端可用（写到 `apps/web/.env.local`）：

```bash
VITE_SERVER_URL=http://192.168.1.20:8080
VITE_AGENT_URL=ws://192.168.1.20:8081/agent
```

服务器：

```bash
PORT=8080 AGENT_PORT=8081 npm run start
```

扩展的 `manifest.json` 当前允许：

- `https://cdn.syndication.twimg.com/*`（单条解析）
- `https://x.com/*`、`https://www.x.com/*`、`https://twitter.com/*`（相关视频 content script 与标签页查找）
- `https://abs.twimg.com/*`（X 的 JS bundle / 签名脚本）
- `https://pbs.twimg.com/*`（封面图）
- `http://localhost/*`、`http://127.0.0.1/*`（本地 WebSocket 和页面配对）

部署到公网时需要把 `host_permissions` 和 `externally_connectable.matches` 改成你的 HTTPS 域名；M2 还没有做这个配置。生产还需要 Caddy/Nginx 终止 TLS，把 `/socket.io` 指到 8080，并单独暴露 8081 的 `/agent`（或改成同域反代）。

## 协议要点

- 房间密钥：浏览器生成 32 字节随机数，base64url 后放在 `#k=`，不发送给服务器。公开房间不走随机密钥，而是 `publicRoomKey(roomId)`：把 `wt-public-room-v1:<ROOMID>` 补到 32 字节后 base64url，得到 43 字符密钥；因此公开房间的“密钥”可由房间号公开推导，只用于让中继看不到明文，不提供保密性。
- 派生：
  `HKDF-SHA256(roomKey, salt=roomId, info="wt-room-v1")` → AES-256-GCM。
- 信封（服务器可见）：
  ```json
  {
    "v": 1,
    "roomId": "ABC234",
    "senderId": "c-...",
    "clientSeq": 42,
    "nonce": "base64url(12B)",
    "ciphertext": "base64url(...)",
    "seq": 7,
    "serverTime": 1760000000000
  }
  ```
  `seq` / `serverTime` 由服务器添加；`nonce`、`ciphertext` 和 AAD 由客户端处理。
- AAD：`v1|roomId|senderId|clientSeq`。
- 服务器只保存每个房间最近 500 个密文信封；新加入者拿快照后按 `seq` 重放，按 `senderId + clientSeq` 去重。
- 队列是事件溯源状态：`item`（`mode: play|append`）、`queue:add`、`queue:next`、`queue:prev`、`queue:jump`、`feed:request`、`feed:items`、`search:request`、`search:items`。所有客户端按 `seq` 重放同一串事件，得到同一队列和当前条目。
- 插队是确定性的：`feed:items` / `search:items` 带 `insertAfterId` 和 `autoPlay`；客户端用同一个 `insertQueue(items, incoming, afterId)` 在锚点后插入，锚点已不存在时追加队尾。只有发起请求的那一端在 `autoPlay` 为真时跳到新结果的第一条。
- 切条事件带 `fromItemId`（发送者认为的当前条目）；只有它仍匹配本地当前条目时才生效，避免两端同时触发“下一条”时跳过两条。
- `feed:request` 由网页发出，包含 `seedId` / `seedHandle` / `cursor`；扩展通过 x.com content script 调用 `ImmersiveMedia`，把结果压成 `feed:items`（最多 12 条，带下一个 `cursor`）。
- `search:request` 包含 `requestId` / `query` / `insertAfterId` / `autoPlay`；扩展调用 `SearchTimeline`（`product: 'Top'`，附加 `filter:videos`），结果压成 `search:items`，最多 12 条。
- x.com 桥的存活检查：service worker 在搜索、相关视频和登录态解析前发送 `{type:'wt-ping'}`（2 秒超时，多个标签页并行），content script 回 `{pong, bridgeVersion, hasSearch, hasFeed, hasTweet}`。没有响应、版本过旧或缺少所需能力时，用 `chrome.scripting.executeScript` 把 `content/xapi.js` / `content/feed.js` 补注入该标签页后重试，不刷新页面。
- `agent:fetch`（单条解析）先走公开 syndication；失败后由同一 x.com content script 用登录态调用 `TweetResultByRestId`，服务端仍然只转发加密后的 `item`。
- 服务器端**没有** X 解析、没有 `/api/tweet/:id`、不访问 `x.com`。解析失败时客户端会提示重新点解析。

## M2 已知限制

- 相关视频依赖 X 的私有 GraphQL `ImmersiveMedia`、动态 queryId 和 `x-client-transaction-id` 签名；X 改动后可能暂时失效。失败时队列内已有条目仍可播放。若扩展弹窗显示原始 0 条，先检查 X 的“设置 → 隐私与安全 → 你看到的内容 → 显示可能包含敏感内容的媒体”是否开启，并刷新 x.com；若是 404/429/401，按弹窗错误稍后重试或重新登录。
- 关键词搜索依赖 X 的 `SearchTimeline` 动态 queryId 和登录态；X 改接口后同样可能暂时失效。搜索是按“视频”过滤的，不保证结果与关键词语义完全相关。
- 公开房间没有保密性：房间号就是密钥，任何人看到列表都能解密房间内容。列表只暴露房间号、名称、人数和解析端在线状态，不暴露视频内容；需要私密请用私人房间。服务器仍然看不到明文，但这不能阻止拿到房间号的人加入。
- 相关视频和搜索都必须有一台电脑运行扩展，并保持一个**已登录 x.com 的标签页**；扩展更新/重载后，下一次请求会自动探测并补注入 content script，补注入失败时仍需手动刷新该标签页。单条解析遇到 `TweetTombstone` 时也依赖同一个标签页；标签页不在线时，公开接口能解析的推文仍可播放。
- 自动连播时，两端可能同时请求下一批 feed；服务端与队列会按 ID 去重，但会增加一次 X 请求。X 限流时会提示，稍后再试。
- 队列上限 100 条；手机端和电脑端各自维护同一份重放状态，队列没有服务端持久化。
- 没有服务端成员鉴权、房间密码、限流和滥用防护；任何人都能创建房间。房间改名/销毁有 owner token 鉴权，agent token 在房间生命周期内可重复使用。
- 没有消息签名/成员身份证明：能拿到房间密钥的人就能发消息。
- 没有密钥轮换、成员移除、转发前向保密。
- 没有 TLS；只适合本机/局域网。公网必须先上 HTTPS/WSS。局域网 HTTP 会使用 `@noble` 的纯 JS AES-GCM 回退，密文格式与 Web Crypto 一致，但正式部署仍应使用 HTTPS + 浏览器原生 Web Crypto。
- `@noble` 回退只在**没有** `crypto.subtle` 时启用；`localhost`、HTTPS 和扩展仍走原生 Web Crypto。不要在其它地方再自创编码或密码算法。
- 视频直连 `video.twimg.com`：服务器看不到视频内容，但 ISP/网络审查者仍能看到域名、SNI/IP 和视频流量。应用层加密不改变这一点。
- MV3 service worker 可能被浏览器休眠；`chrome.alarms` 每分钟尝试恢复，WebSocket 活动也会尽量保活。扩展弹窗可以点“重新连接”。
- 新加入的设备可能被浏览器自动播放策略拦住：网页会先静音自动播放，出现画面后点一次“开启声音”；静音也被拒绝时显示“点击开始播放”。
- `m0-check` / `m2:check` 使用 Node 的 `ws` / `socket.io-client` 和 mock chrome API；真实扩展配对已在 Edge 手工验证，尚未覆盖所有 Chrome/Edge 版本。

## 下一步（M3）

- 用真实登录态验证 `ImmersiveMedia`（打开并刷新 x.com → 加载新版扩展 → 点“刷相关视频”）；
- 把队列、播放状态、`agent:fetch`/`item` 的完整状态机抽到 `packages/shared`，便于单测；
- 加入服务器侧限流、房间 TTL、agent token 过期、消息大小/频率统计；
- 加入密钥轮换、成员移除、可选 HMAC join proof；
- 生产 TLS 反向代理和 Docker Compose；
- 手机实机、跨网络、长时播放 / 直链过期 / MV3 保活验证。

设计细节见 `../DESIGN.md`。
