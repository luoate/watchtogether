# WatchTogether M2

一个可运行的 M2 骨架：**一台电脑的 Chrome 扩展解析 X 视频和相关视频流，服务器只做加密消息和房间的盲中继，浏览器/手机直接从 X CDN 播放，并在共享队列里连续观看**。

这是 `../DESIGN.md` 里 M2 的可运行实现。当前已验证：

1. 电脑端扩展能在 background 里取到 `cdn.syndication.twimg.com` 的 MP4 变体；
2. 电脑端扩展能通过已登录的 x.com 标签页请求 `ImmersiveMedia` 相关视频流、`SearchTimeline` 关键词搜索；
3. 房间消息用 AES-256-GCM 加密：`localhost`/HTTPS 走浏览器 Web Crypto，局域网 HTTP 自动走 `@noble` 纯 JS 回退，服务器只转发密文；
4. 手机/另一个浏览器能用 URL fragment 里的房间密钥解密，同步播放状态和共享队列；公开房间没有 `#k=`，密钥由房间号本地推导；
5. 队列支持上一条/下一条/跳转/自动连播/预取，方向键和按钮都能操作；搜索会把结果插到当前视频后面；新建房间会从账号保存的关键词里挑 3 个，各取几条视频打乱后自动建队；队列可以管理（清理已播、清空待播、上移/下移/删除）；收藏可以一键换成播放队列，发现面板可以预设关键词按钮，点一下自动搜索并加进队列；手机端不把纵向滑动当作切条，避免误触。
6. 播放同步允许有界漂移：小偏差靠调速追上，只有超过 4 秒才硬跳，不为了“严格一致”牺牲播放流畅度；
7. 手机端单击视频不再暂停（只认鼠标/触控笔），播放器可全屏，全屏内保留上一条/播放/下一条；底部为手机手势条留出安全距离；
8. 房主可以在房间内重命名公开房间或销毁房间；销毁会通知所有客户端、关闭解析端连接并删除房间记录；
9. 扩展在本地开发时用原生 WebSocket 连接代理通道，在托管 Site 上改用 HTTPS 轮询（`VITE_TRANSPORT=polling`，扩展按 `agentUrl` 的协议自动选择）；两种情况都不依赖 x.com 标签页保活；
10. 账号只用用户名登录，没有密码；预设账号 **电脑**（`computer`）负责解析和视频队列，且是唯一能配对扩展的账号。电脑端在主页配对**一次**后常驻在线，自动接管之后创建的所有房间，不需要再打开房间页。
11. 房间分三种：**单人**（只有房主一个人，不同步，电脑端提供队列）、**一起看**（邀请链接，多人同步）、**公开**（列出，密钥由房间号推导）。创建房间时网页会把房间密钥包装给电脑端公钥，服务器只保存包装后的密文。
12. 收藏、关键词按钮和“看过”记录属于**账号**：浏览器用内置固定密钥加密后存进账号库，登录同一账号的任何设备、任何房间读到的是同一份；固定密钥只做混淆，不是机密性（见下文）。
13. 打开带密钥的房间链接会自动连接；刷新、切回标签页或网络恢复后自动重连；播放时申请屏幕常亮，暂停即释放。
14. 同一套前端也能部署成 Sites + D1 的托管版本：`npm run build` 打包 Worker，`npm run dev:sites` 本地预览，细节见 `SITES-DEPLOYMENT.md`。

## 目录

```
watchtogether/
├── apps/
│   ├── server/       Express 5 + Socket.IO 4 + ws 代理通道；accounts.js 管理用户名账号，library.js 存账号资料
│   ├── web/          React 18 + Vite：登录/房间模式 + 播放器 + 共享队列 + 发现面板 + 账号资料
│   │                 favorites.js / topics.js / seen.js 是纯数据模块，library-sync.js 负责加密与账号库
│   └── extension/    Chrome MV3
│       ├── content/  x.com 内容脚本（ImmersiveMedia / SearchTimeline / xapi.js）
│       └── src/      Agent、computer 全局控制器、syndication、feed/discovery 桥、seen、polling、sites-origins
├── worker/           Cloudflare Sites Worker + D1 盲中继（账号、房间模式、资料库、管理员接口）
├── drizzle/          D1 迁移：0001 账号、0002 房间模式、0003 电脑端、0004 管理员、0005 个人资料库
├── packages/
│   └── shared/       信封协议、Web Crypto、账号资料信封校验、看过记录的 Bloom 过滤器、轮询传输
├── scripts/
│   ├── m0-check.js / m0-extension-check.js / m2-check.js   端到端与扩展测试
│   ├── sites-check.js / dev-sites.js / local-d1.js / build-sites.js   托管版本
│   ├── queue-check.js / crypto-check.js / bridge-check.js / xapi-check.js   单元测试
│   ├── library-check.js / discovery-check.js / playback-clock-check.js
│   ├── check-syndication.js / seed-queue.js / sync-shared.js / configure-extension-origin.js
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

托管版本走 Worker + D1，不使用上面三个端口：

```bash
npm run sites:check   # 在本地 D1 上跑完整检查
npm run build         # 生成 dist/server/index.js（前端已内嵌）
npm run dev:sites     # 本地预览 http://127.0.0.1:8787
```

托管版本的账号、房间、资料库和轮询传输细节见 `SITES-DEPLOYMENT.md`。

## 第一次跑通（单机 / 两台浏览器）

1. 打开 `http://localhost:5173`，输入一个用户名登录（没有密码）。电脑端输入 `电脑`，这个预设账号负责解析 X 视频。登录后选择房间类型：**单人**（只有你），**一起看**（邀请链接，多人同步），或 **公开**（填名称后出现在主页列表里，凭 6 位房间号加入，不需要密钥）。
2. 单人房间和一起看房间的地址会变成 `/r/ABC234#k=...`。页面立即把 `#k=` 从地址栏移除，密钥存进 `sessionStorage`；单人房间另外在 `localStorage` 保存一份（`wt:solo-key:<roomId>`），刷新或以后同一浏览器打开都能恢复。点顶栏的“邀请”可以得到带密钥的完整链接。公开房间的地址只有 `/r/ABC234`，密钥由房间号在本地推导。只要密钥可用（邀请链接、本地保存的密钥或公开房间），打开房间页就会**自动连接**，不再需要点“加入房间”。
3. **加载扩展**：
   - Chrome 打开 `chrome://extensions`
   - 打开右上角“开发者模式”
   - “加载已解压的扩展程序”，选择
     `C:\Users\admin\Desktop\videotogether\watchtogether\apps\extension`
   - 复制扩展卡片上的 **ID**（32 位字母）
   - 如果之前已经加载过旧版扩展，点“重新加载”。已打开的 x.com 标签页会在下一次搜索/相关视频请求时由扩展自动探测并补注入 content script，不需要手动刷新；确认卡片上的版本是 **0.6.6**。
4. 在电脑的 Chrome 里登录 <https://x.com/home>，登录一次即可。**不需要提前打开或一直保留 x.com 页面**：第一次需要登录态（相关视频、搜索、受限推文解析）时，扩展会自动在后台打开一个 x.com 标签页，不抢占当前标签页，并复用它服务所有房间。若这个后台标签页显示未登录，在里面登录一次即可；之后关掉它也没关系，下次用到时扩展会再自动打开并沿用登录状态。相关视频流（`ImmersiveMedia`）由这个标签页用你自己的登录态请求；服务器和手机都不会直接访问 x.com。
5. 在电脑上用 **电脑** 账号登录主页，把扩展 ID 填进“电脑端”卡片，点“连接电脑端扩展”。这是一次性配对：扩展把 `{serverUrl, agentUrl, computerToken}` 存进 `chrome.storage.local`，生成一对 P-256 密钥并登记公钥，之后保持在线。卡片会显示在线状态和正在服务的房间。
6. 用任意其他账号创建房间（单人、一起看或公开都可以）。网页把房间密钥包装给电脑端公钥后交给服务器；扩展在几秒内取回、本地解包、加入房间，房间的“解析端”变为在线。整个过程不需要在电脑上打开房间页。
7. 在“推文 ID 或链接”里填入推文 ID 或完整链接，例如
   `https://x.com/xxx/status/1111111111111111111/video/1`，点“解析并载入”。
   带 `/video/1` 后缀、手机分享出来的 `?s=20` 参数都能识别；解析只取其中的 status ID。观看端也可以粘贴，请求由房间里的电脑端扩展处理。
8. 电脑端扩展先请求公开的 syndication 接口。若该推文对游客是 `TweetTombstone`（年龄限制、敏感内容等），扩展会自动改用已登录的 x.com 后台标签页（没有就自动打开一个）走 `TweetResultByRestId` GraphQL（和 yt-dlp 用 cookies 解析的是同一层数据），再把 MP4 变体加密成 `item` 发回房间。视频出现在页面上。
9. 新建房间时，如果房主账号保存过关键词，网页会随机挑 3 个关键词，让电脑端为每个关键词找几条视频，合并打乱后一次性加入共享队列，并选中第一条暂停等待播放；没有关键词时不预填。之后可以：
   - 键盘 `↓` / `J` 下一条，`↑` / `K` 上一条；
   - 点“下一条/上一条”或队列里的胶囊跳转；点队列里的某条会把它移到队列第一位再播放，其余条目保持原顺序；手机上的纵向滑动不再切换视频，避免误触；
   - 视频播完后自动切到队列下一条；队列播完就停在片尾。剩余未播不超过 2 条、且“快播完时自动补充”开启时，解析端会用混合模式再找 6 条随机推荐追加到队尾。
   - 在扩展弹窗里可以看到电脑端是否在线、公钥指纹、服务器和代理地址，以及每个房间一行状态：房间号、模式、解析中/等待连接、人数、最近一次解析/推荐/搜索的时间和**最近错误**；“推荐设置”里可以修改探索话题、关闭相似/探索来源、关闭自动后台打开 x.com。
10. 用“发现”面板找视频：
    - 输入关键词点“搜索视频”，电脑端通过已登录的 x.com 调 `SearchTimeline`（带 `filter:videos`），结果加密回房间，插到**当前视频后面**；有当前视频时不打断播放，没有时从第一条开始；
    - 点“随便看看”从内置话题里随机抽一个关键词搜索；
    - “随机推荐”区可以换一批候选，点卡片上的“加入队列”或“排到下一条”才改动队列；“全部入列”一次把本批尚未入列的候选加到队尾。
    - 播放控制栏的 ✨ 按钮会让电脑端一次找 6 条探索内容，直接插到当前视频后面（不切换、不打断播放）；没有当前视频或队列已满时不可用。
11. 也可以点队列上方的“批量加入”，粘贴最多 12 条 `/status/<id>` 链接，逐条解析并追加。
12. 用另一个浏览器（或同一浏览器的无痕窗口）打开邀请链接，用另一个用户名登录加入。播放/暂停/拖动进度、切条和队列变化都会加密广播，另一端跟随。单人房间不接受其他观看账号，只有房主和电脑端能进入。

> **不要删掉 `no-referrer`。** `video.twimg.com` 会拒绝带 `Referer: http://localhost:5173/` 的请求（403）。`apps/web/index.html` 的 `<meta name="referrer" content="no-referrer">` 和 `<video referrerPolicy="no-referrer">` 是让直链播放成功的关键；这不是 CORS 问题，也不需要视频代理。curl 验证：带 localhost Referer → 403，去掉 Referer → 206 `video/mp4`。

> 同一普通浏览器窗口的两个标签页会共享 `sessionStorage` 的 `wt:clientId`，服务器会把它当成同一个座位。测试两个客户端请用两个浏览器或无痕窗口。

## 账号与房间模式

### 用户名登录（没有密码）

- `POST /api/auth/login` 只接受 `{ username }`。用户名 1–20 个字符，字母、数字、`_`、`-` 和中文都允许；大小写不同视为同一个账号。返回 `{ user, token }`。
- 网页把 token 和用户资料存进 `localStorage`（`wt:accountToken` / `wt:accountUser`），之后用 `Authorization: Bearer <token>` 调 `GET /api/auth/me` 验证登录是否还有效。
- **同名即同账号**：任何人输入同一个用户名都会进入同一个账号，没有密码可以拦截。用户名只用来标记房间和成员，不要当作身份凭证；房间内容的机密性仍然只来自邀请链接里的 `#k=`。
- 预设账号 **电脑**（`computer`，显示名“电脑”，`isComputer: true`）在第一次登录时自动创建。它也是唯一允许配对扩展的账号。
- 创建房间、加入房间都要求账号 token；匿名请求返回 `auth_required`。
- 电脑账号加入房间时不计入观看人数、不占观看座位，也不显示在人数里；它只作为解析端存在。
- 退出登录只清本机 token，服务器上的账号和房间不受影响。

### 电脑端常驻在线（一次配对，服务所有房间）

- `电脑` 账号在主页只显示“电脑端”卡片：填扩展 ID 配对一次，之后扩展在后台保持在线，并每 4 秒向服务器取一次房间列表。主页同时轮询同一接口，所以能实时显示在线状态和正在服务的房间（房间号、模式、人数、解析中/等待连接）。
- 扩展生成一对 ECDH P-256 密钥，私钥只存在 `chrome.storage.local`；公钥用 `POST /api/computer/key` 登记。公钥指纹 `keyId = base64url(SHA-256("P-256|x|y")).slice(0,22)`，Node、Worker 和网页 noble 回退实现的结果一致。
- 创建房间时，网页用电脑端公钥做临时 ECDH → HKDF-SHA256（`salt=roomId`，`info=wt-computer-key-v1`）→ AES-256-GCM，把 32 字节房间密钥包装成 `{v,keyId,epk,nonce,ciphertext}`，再 `PUT /api/rooms/:id/computer-key` 存到房间上（AAD 为 `wt-computer-key-v1|roomId|keyId`）。服务器只保存/转发这个包装体，明文房间密钥不经过服务器。
- 扩展从 `GET /api/computer/rooms` 取回包装体，本地解包得到房间密钥，再 `POST /api/rooms/:id/computer-join` 换一个普通 agent token，复用原来的 per-room WebSocket / 轮询连接。房间页顶栏的“解析端在线”仍由这个 agent 会话决定。
- 房主再次打开房间时，如果房间记录的 `computerKeyId` 与 `GET /api/computer/key` 当前公钥不一致（扩展重装、换机器、离线创建），网页会自动重新包装并交付。房间页会提示“电脑端尚未取得本房间密钥”。
- 扩展换新公钥后，旧房间要等房主再次打开房间页才会重新交付；这是当前设计的已知限制。
- 电脑端在线时能解密它服务的每个房间的解析请求和结果，这是“所有房间自动接管”的必然结果；服务器仍然看不到明文。
- 扩展弹窗的“推荐设置”属于**电脑账号**，保存在服务器而不是某台浏览器：Sites 版本写进 D1 的 `users.computer_settings`，Node 开发服务器在进程内存里镜像同一份设置（和账号、房间一样，重启会清空）。扩展通过 `GET/PUT /api/computer/settings` 读写，`GET /api/computer/rooms` 也会带回当前设置；扩展只在 `chrome.storage.local` 的 `wtAgentSettings` 留一份缓存，供各房间 Agent 下一次推荐/解析时读取。因此任何一台配对到同一电脑账号的电脑端看到的设置都相同。可配置项：探索话题（每行一个，最多 30 个，清空或“恢复默认话题”会回到内置列表）、启用/关闭相似推荐、启用/关闭探索推荐、没有 x.com 标签页时是否自动在后台打开。自定义话题只替换探索来源；“随便看看”和网页端仍使用共享的内置话题列表。
- `电脑` 账号没有密码，任何人都能登录并登记新公钥，从而阻断/替换自动解析（但拿不到已包装的旧密钥）。和个人部署的账号模型一致。

### 三种房间

| 模式 | 谁能进 | 是否同步 | 首页列表 | 密钥来源 |
| --- | --- | --- | --- | --- |
| `solo` 单人 | 房主账号 + 电脑账号 | 否，房间里只有一个观看者 | 不列出 | 随机，链接 `#k=`，本机另存 |
| `shared` 一起看 | 持有邀请链接的人，最多 3 个观看者 | 是 | 不列出 | 随机，链接 `#k=` |
| `public` 公开 | 知道房间号的任何人 | 是 | 列出 | 由房间号本地推导 |

- 单人房间的意思是“一个人看，但视频列表和搜索仍由电脑端负责”。创建时网页把密钥写进 `localStorage` 的 `wt:solo-key:<roomId>`，刷新后即使地址栏里没有 `#k=` 也能恢复；电脑端从主页常驻服务里自动接管这个房间，不需要另外打开。
- 单人房间的服务端约束按账号 id：只有 `ownerUserId` 对应的账号和电脑账号能加入。其他账号即使知道房间号和密钥也会被拒绝（`room_private`）。
- 房间页顶栏会显示“单人”徽标，人数按 1 计；电脑端只显示解析端在线状态。

### 我的房间与房间生命周期

- 普通账号主页的“我的房间”列出自己创建或加入过、仍然有效的房间：房间号、模式（单人/一起看/公开）、“我创建的/我加入的”、人数和最近活动时间，点“进入”直接打开房间页。列表每 15 秒刷新，也可以手动刷新。
- 数据来自 `GET /api/me/rooms`（Bearer token），只返回 `ownerUserId` 是本人或在 `memberUserIds` 里的房间，按最近活动排序。
- 房间连续 30 分钟没有活动会被自动销毁：Node 服务器广播 `room:closed`，reason 为 `idle_timeout`；Worker 在下一次请求时清理，轮询端收到 `expired_or_deleted`。播放中的时间同步心跳同时上报 `activity`，所以正在播放的房间不会被清掉。
- 电脑账号的主页不显示“我的房间”，而是显示它当前在服务的所有房间。

### 管理员入口（托管版本）

- 登录页有“管理员入口”，输入管理员账号和密码后拿到带 `is_admin` 标记的令牌；入口写入 `account_tokens.is_admin`。
- 托管 Worker 目前使用固定的 `admin` / `admin` 账号密码（`POST /api/auth/admin-login`），登录后以电脑账号身份进入，额外显示“用户管理”和“房间管理”：可以新建/删除普通账号、查看所有有效房间并销毁房间。电脑账号本身不能删除。
- **Node 开发服务器没有管理员接口**，所以这个入口只在托管 Site 上可用；本地登录会失败。默认口令只是占位，公开部署前必须改掉。


## 公开房间、搜索与队列

### 公开房间（主页可见，无密钥）

- 首页选“公开房间”，填名称（最多 40 字，服务端会去掉控制字符），创建后自动进入 `/r/<roomId>`，并出现在首页“公开房间”列表里；列表每 15 秒刷新，也可以点“刷新”。公开房间的观看人数不含电脑账号。
- 公开房间的密钥由房间号通过 `publicRoomKey(roomId)` 在浏览器本地推导，邀请链接里**没有 `#k=`**。知道房间号的人都能解密房间内容，这是公开房间的定义，不是漏洞。
- 服务器只多存 `visibility` 和 `name` 两个元数据字段；房间内容仍然只以密文信封经过服务器。首页列表来自 `GET /api/rooms/public`，只返回房间号、名称、人数、容量和解析端是否在线。
- 单人房间和一起看房间不出现在列表里。想私密就不要选公开。
- 房间页顶栏会显示“公开房间”徽标和名称；邀请链接复制的是不带密钥的短链接。

### 关键词搜索与随机推荐

- 请求前会先向可用的 x.com 标签页发一个轻量 `wt-ping`（2 秒超时），确认 content script 还活着并返回能力列表。没有响应、版本过旧或缺少 `searchVideos` 时，扩展用 `chrome.scripting.executeScript` 补注入 `content/xapi.js` / `content/feed.js`，然后重试一次；不刷新页面，也不丢当前滚动位置。多个 x.com 标签页会并行探测，优先用活跃标签页；一个失效标签页不会拖住整个请求。补注入仍失败时，错误信息会明确提示刷新该标签页。
- 如果浏览器里一个 x.com 标签页都没有，扩展会用 `chrome.tabs.create({ active: false })` 在后台打开 `https://x.com/home`，等页面加载完再发请求，并设置 `autoDiscardable: false` 防止被内存节省功能回收。这个后台标签页由所有房间共用，不会抢占当前页面；用户不需要手动保持任何 x.com 页面打开。
- “发现”面板只在解析端（电脑扩展）在线时可用。关键词最多 120 字，去掉控制字符并 trim 后，以 `search:request` 密文信封发出。
- 扩展用已登录的 x.com 标签页调用动态 queryId 的 `SearchTimeline`，产品选 `Top`，固定加 `filter:videos`，把结果清洗成和推荐流相同的条目格式，再以 `search:items` 加密回房间。
- “随便看看”从内置话题列表里随机抽一个词，等同于搜索；它不需要额外接口。
- 搜索结果通过 `insertNext` 优先排到当前视频后面，已在队列中的结果会挪到下一条位置，不重复添加。有当前视频时不切走；没有当前视频时从第一条开始播放，所有设备按同一规则重放。
- 搜索/推荐等待状态保留在侧栏；失败、超时或无新结果时可以手动重试，不无限重试。发送失败不再提示操作完成；本地发送成功不等于服务器已确认，队列以实际回包为准。
- “更多这类”和“补充推荐”已移除（播放器、队列菜单、全屏和手机传输条都不再有入口）；队列尾部由“随机推荐”的自动补充或手动“加入队列”负责。新建房间的初始队列由 3 个已保存关键词组成，每个关键词约 3 条视频，合并打乱后入队；没有关键词时不预填。

#### 随机推荐（0.6.3）

- “发现”面板新增“随机推荐”区。点“换一批”会让解析端从**兴趣话题**（用户保存的关键词，最多 2 个）、**相似视频**（当前视频）和**探索话题**（电脑端可修改，默认是内置通用话题）里挑选来源；默认权重约为 40/30/30，“更多相似”偏向当前视频，“换口味”偏向探索。没有当前视频时自动跳过相似来源，空房间也能冷启动。
- 新建房间且房主保存过关键词时，会自动挑 3 个关键词、每个关键词取约 3 条视频，合并打乱后加入队列并选中第一条暂停；没有关键词的房间保持空队列。初始批次用 `origin: 'initial'` 的推荐请求，不进入“随机推荐”的共享候选区，也不会覆盖手动那一批。
- 一批结果会在房间内共享同一份候选和顺序，所有端看到的候选相同；不会自动播放，也不会自动改动队列。点“加入队列”追加到队尾，点“排到下一条”插到当前视频后面并保持暂停；点“不感兴趣”只把该条从本批隐藏，并写入本机 2 小时的推荐冷却。
- 一次只允许一个推荐请求在途；双方同时点“换一批”时用独立的推荐版本号选出唯一赢家，结果只接受与当前请求 ID、批次 ID 都匹配的回包。过期的请求和批次不会因为历史回放而复活。
- 推荐去重使用账号的已看集合、当前队列、房间其他成员的已看 Bloom，以及本机推荐暴露/拒绝冷却（暴露 15 分钟、拒绝 2 小时，仅 sessionStorage）。推荐本身从不写入已看记录；只有视频实际播放满 1 秒才会照旧记为已看。
- 自动补充是房间共享开关，默认开启。剩余未播 ≤2 条时，只由在线观看端里 clientId 最小的一台发起 `mode: 'mixed'` 请求，最多追加 6 条到队尾；手动搜索和其他手动操作优先。若解析端仍是 0.6.2 或更旧的版本，请求超时后只会关闭本次连接的自动补充，“换一批”也会提示更新扩展，手动搜索保持可用。

### 队列管理

- 队列头部的“管理队列”进入管理模式：“清理前面的条目”清空游标之前已经播过的条目（会先确认）；“清空待播”清理当前之后的条目。单条可“设为下一条”（只调整顺序，不立即切条）、上移/下移和删除。
- 替换已有队列、清空待播、删除当前视频会先确认，并说明共享影响；取消不发送事件。确认前队列或当前视频发生变化时取消本次操作，需重新检查。普通排序和删除非当前条目保持一步操作。
- 这些操作都是加密的 `queue:edit` 事件（`action` 为 `remove` / `up` / `down` / `next` / `clear-played` / `clear-pending`），所有客户端用同一个 `editQueue` 重放，顺序一致；当前条被移走时按同一规则重新定位。
- 播放到队列最后一条时暂停在片尾，队列保留；已经播过的条目仍在列表里，可以把游标移回去重看。等待手动补条或随机推荐。

### 看过记录与去重

- 每个账号维护一份“实际播放累计满 1 秒”的集合（本机键 `wt:seen:v1:<userId>`，最近 1000 条，同时记录推文 ID 和媒体 ID）。它和收藏、关键词按钮一样加密同步到账号库（kind 为 `seen`），换设备后不会把同一批视频再推一遍。只入队、没播放过的条目不会记入；它们移出队列后仍可能再次被推荐。
- 房间里的其他观看者会收到 `seen:state` 密文事件，内容是一个 2 KB（16384 位）的 Bloom 过滤器。网页把各自的过滤器连同自己的 ID 列表放进 `search:request` / `recommend:request` 的 `excludeIds` / `excludeFilters`；推荐请求另外带本机冷却 Bloom。扩展只保留每个关键词的分页游标，不再保存“已经返回过”的条目。过滤完全依赖已看记录和当前队列，所以没播放过的条目移出队列后可以再次出现。
- 每次请求还带随机 `shuffleSeed`，让不同批次的推荐顺序不同，避免两端拿到完全一样的顺序。

### 账号资料：收藏、关键词与看过

- 播放器传输条里的“收藏”把当前视频存进**当前账号**（本机缓存 `localStorage` 键 `wt:favorites:v1:<userId>`，最多 300 条）。收藏连同视频变体直链一起保存，之后不经过 x.com 也能重新入队；按账号保存，所有房间共用同一份。
- “收藏”面板里，单条收藏可以“入队”或点标题直接载入（暂停等待播放）；已在队列的收藏显示“已在队列”。点“用收藏当队列”会用收藏列表**替换**房间队列，已有队列时先确认（`queue:set` 密文事件），选中最新一条并暂停等待播放，其他设备同步得到同样的队列。一条消息最多放得下约 40 KB 的条目，超出的收藏不会放进这一次队列。
- 批量加入识别失败时不关闭弹窗；发送中断时保留未发送的 ID。弹窗支持键盘焦点约束、Esc 取消和关闭后恢复焦点，不触发播放器切条快捷键。
- `node scripts/interaction-check.js` 覆盖重复/满队列判定、过时确认、断线/加密/发送错误及恢复后的发送。
- “发现”面板可以维护最多 16 个关键词按钮（本机缓存 `localStorage` 键 `wt:topics:v1:<userId>`）。点一下按钮会填入关键词并立即发起搜索，结果按现有规则插到当前视频后面，不打断正在播放的视频。
- “看过”记录保存在 `wt:seen:v1:<userId>`，默认保留最近 1000 条，用于推荐去重（见上一节）。
- 三者都属于**账号而不是房间**。浏览器自动用内置固定密钥做 AES-256-GCM 加密，必要时先 gzip，再 `PUT /api/me/library { kind, payload }`；`kind` 是 `favorites`、`topics` 或 `seen`，数据库只保存 `{v, iv, ct, zip?}` 密文。`GET /api/me/library` 一次返回全部 kind。同一账号在任何房间、任何设备看到的是同一份资料。
- 固定密钥由口令 `123` 派生（`SHA-256("wt-library-fixed-v1|123")`），写在 `apps/web/src/library-sync.js` 里，所以换设备、清浏览器后登录同一账号即可直接读取，不需要抄密钥或手动解锁。
- 这**不是真正的机密性**：拿到前端代码的人可以推出同一把密钥并解密数据库里的资料。它只让 D1 行在直接翻看、导出或看面板时不可读，属于混淆级保护；真正的隐私仍应依赖房间密钥和站点访问控制。
- 打开房间时先拉取云端再与本机合并：本机有尚未同步的新条目时本地优先，否则以云端为准；本地改动约 0.9 秒防抖后上传。单条记录的密文上限为 700,000 字符、请求体上限 1 MiB，浏览器会先 gzip 再加密，正常资料量远低于上限。
- 旧版本用随机密钥写入、现在无法解密的记录会被忽略，并由本机资料覆盖；本机收藏、关键词和看过记录仍保留在 `localStorage`，不会因为密钥方案变化而丢失。
- 账号资料相关的只有搜索请求/结果、“用收藏当队列”和 `seen:state` 会以密文信封进入房间；资料同步走独立的账号接口，与房间密钥和房间成员无关。
- 房间页底部的“资料同步”面板显示状态、上次同步时间和“立即同步 / 重试”，不再要求开启同步或粘贴密钥；面板里同时说明固定密钥只提供防直接阅读的混淆。

### 有界同步

- 同步刻意放宽：偏差在 ±1.2 秒内完全不修正，看起来是一起看即可。
- 持续偏差在 1.2 秒以上时，只用 ±6% 的播放速率轻推（`1 + clamp(delta * 0.06, -0.06, 0.06)`），不跳帧、不打断缓冲。
- 前进超过 6 秒、后退超过 12 秒才会硬 seek；后退方向必须连续 2 个采样确认，方向变化时重新计数，避免陈旧锚点把画面往回拉。超过 30 秒的严重偏差立即 seek，同一端两次自动 seek 至少间隔 10 秒。
- 暂停状态偏差超过 2 秒才 seek，且不做片尾 seek。视频最后 1 秒不再自动校正；已经 `ended` 的元素只有用户主动“跟上”或远端显式拖动才移动，后台同步不会调用 `play()` 让它从 0 重播。
- 新条目起播有约 4 秒宽限期（`onPlaying` 后再保证 2.5 秒），期间自动校正只做速率微调；用户点“跟上”或远端拖动进度条会立即校正。
- 目标是“看起来是一起看”，不是每一帧都对齐。网络抖动、手机解码慢时，观看流畅优先。

### 房间管理

- 创建房间的账号就是房主。网页同时把 `ownerToken` 存进 `localStorage`（`wt:owner:<roomId>`）作为兼容凭证。
- 只有房主账号（或持有 owner token 的浏览器）会看到“房间管理”面板：公开房间可以改名；任何房间都可以销毁。
- `PATCH /api/rooms/:id` 和 `DELETE /api/rooms/:id` 先检查 `X-Owner-Token`，失败后再看 `Authorization: Bearer <账号 token>` 的用户 id 是否等于房间的 `ownerUserId`。改名只对公开房间有效。
- 销毁后服务器立即删除房间记录，广播 `room:closed`，关闭解析端 WebSocket（4004），并从首页公开列表移除；所有客户端回到“房间已结束”页。密钥和 owner token 同时在本地清除。
- 非房主账号不能改名或销毁房间，即使它能进入房间；当前没有“转让房主”功能。

### 全屏与手机误触

- 播放器右下角有全屏按钮：优先对 `.player` 调用原生 `requestFullscreen()`；iOS Safari 等不支持元素全屏的浏览器退化为固定定位的 `.theater` 覆盖层。
- 全屏时视频占满剩余高度，底部传输条仍留在播放器内部，所以上一条、播放/暂停、下一条、全屏和静音都能继续用；`Esc` 退出。
- 全屏时页面底部的状态栏在 fullscreen 元素之外，看不到。现在状态消息会同时以浮层显示在画面底部（例如“已把 3 条推荐加入队列”），4 秒后自动消失；它不接收点击，不会挡住视频或控制条。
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

## 账号界面、主题与播放器（M2 打磨）

### 电脑端账号 / 观看账号

- 角色不再由设备选择，而由登录的账号决定：**电脑**账号负责解析和扩展配对，其他账号只管看。服务器按账号 id 判定，不看显示名。
- 电脑账号主页是只读控制台：配对扩展、看在线状态和正在服务的房间，不提供创建/加入房间的入口，避免占用观看席位。
- 观看账号没有扩展控件，但保留“解析并载入”。它发出的解析请求同样是加密信封，由房间里的电脑端解密处理，结果加密广播回所有人。电脑端不在线时，已入队的视频仍可播放。
- 单人房间只有房主账号和电脑账号能进入；电脑端不占观看座位，也不参与人数显示。
- 电脑账号在房间里显示“解析台”，并且可以取消勾选“本机播放视频”（存进 `wt:hostPlayback`）：关掉后这台机器只解析和同步，不在本机解码播放，适合把电脑单纯当解析端。其他账号没有这个开关。
- 共享状态为播放时，网页会申请屏幕常亮（Screen Wake Lock）；暂停、切到后台或房间结束就释放，回到前台再申请。浏览器不支持或拒绝时只是不会常亮，不影响播放。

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
- 服务器会把发送者自己的信封也广播回来；客户端忽略自己的回声，并在本地操作（切条、暂停、拖动、播完）后 3 秒内丢弃明显更旧的远端锚点，所以拖完不会回弹。延迟超过 2 秒的“播完暂停”广播只保留暂停语义，位置仍用本机当前帧。
- 暂停时对方拖动进度，滑杆由共享状态直接更新，不依赖后台标签页里被节流的 `timeupdate`，两端会立刻停在同一位置。
- 播放中的校正：1.2 秒内保持 1x；持续偏差用最多 ±6% 的速率追赶；前进 6 秒/后退 12 秒以上（后退需连续 2 个采样）才 seek，冷却 10 秒。暂停状态 2 秒内不 seek。这样弱网和手机解码慢时不会频繁跳帧，片头片尾也不会回拽。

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

- 用 `computer` 账号登录，确认预设电脑账号带 `isComputer` 标记；
- 断言匿名创建房间返回 401、匿名加入返回 `auth_required`；
- 以账号创建房间；
- 两个观看账号的 Socket.IO 客户端和电脑账号加入；
- 断言观看账号申请 agent token 被拒（`computer_only`），电脑账号可以申请；
- 断言电脑账号不增加观看人数；
- 客户端 1 加密 `chat`，客户端 2 解密，并断言服务器的外层信封里没有明文；
- 向服务器申请 agent token；
- 用原生 `ws` 模拟扩展完成 `agent:hello`；
- 代理发送一条加密消息，Socket.IO 客户端解密；
- 电脑账号登记 P-256 公钥，非电脑账号登记被拒（`computer_only`）；
- `GET/PUT /api/computer/settings` 只对电脑账号开放，写入会规范化并做大小限制；重新登录同一电脑账号再读，设置保持一致；`GET /api/computer/rooms` 同时返回这份设置；
- 房主把包装后的房间密钥交给电脑端，过期/换钥匙的包装返回 409；
- `GET /api/computer/rooms` 只对电脑账号开放，列表里的包装体能在本地解包回原房间密钥；
- 两个房间各自交付密钥后同时出现在电脑端列表里；
- `POST /api/rooms/:id/computer-join` 换到普通 agent token 并完成 `agent:hello`。

### 3. 扩展 Agent 模块（Node mock 环境）

服务器运行时执行：

```bash
npm run m0:extension
```

它 mock 了 `chrome.storage.local/session` 和 Node `ws`，加载**真实的** `apps/extension/src/computer.js` 全局控制器：用电脑账号配对一次 → 扩展登记公钥 → 房主交付包装密钥 → 控制器自动解包并加入房间 → 解析真实推文。期望看到控制器加入、真实 syndication 请求成功、返回 3 个变体。

### 4. 相关视频桥 + 队列控制消息

服务器运行时执行：

```bash
npm run m2:check
```

它 mock 了 `chrome.tabs.query/sendMessage` 返回一批类似 `ImmersiveMedia` 的原始条目，然后加载真实 Agent，断言：

- 公开房间接口：创建公开房间会清洗名称并出现在 `/api/rooms/public`，一起看房间不会出现在列表里，`publicRoomKey` 长度正确且可创建密文；
- 账号：匿名创建返回 401，非电脑账号申请 agent token 被拒，电脑账号加入不计入人数；
- 单人房间：房主和电脑账号能进，其他观看账号返回 `room_private`，房间不出现在公开列表；交付包装密钥后电脑端列表包含该房间并能在本地解包，`computer-join` 正常签发；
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

### 11. 账号资料（单元）

不需要服务器：

```bash
npm run library:check
```

覆盖收藏/关键词的去重、上限和按账号隔离，固定密钥跨调用解密、AAD 绑定账号和 kind、gzip 标记、篡改拒绝，以及共享信封校验器。

### 12. 推荐去重（单元）

```bash
node scripts/discovery-check.js
```

用假的取页函数覆盖按推文 ID / 媒体 ID 去重、重复条目合并、Bloom 过滤器和乱序洗牌。

### 13. 播放时钟（单元）

```bash
node scripts/playback-clock-check.js
```

覆盖播放/暂停锚点换算、倍速，以及解析端不播放时暂停位置仍能正确写入。

### 14. 托管版本（本地 D1）

```bash
npm run sites:check
```

用 `node:sqlite` 在本地模拟 D1，覆盖账号、房间模式、电脑端配对、资料库接口和真实 HTTP 轮询流程；`npm run dev:sites` 启动同一个 Worker 的本地预览。

## 本轮改动（2026-11-20）

- 队列从“播过即删的待播列表”改成“只追加 + 游标”：`showItem` 只移动 `queueCursor`，已播条目留在数组里，`trimPlayed` 保留最近 20 条（`MAX_QUEUE_ITEMS = 100` 仍是总数上限）。`selectQueueItem` 删除。
- 舞台上下滑改成沿队列游标走：上滑 = 上一条（已播或待播），下滑 = 下一条；预览卡按 `stagePrevItem` / `stageNextItem` 修正为同方向。原先的会话轨迹与观看记录浏览（`stageTrailRef` / `browseHistory`）删除，观看记录只用于去重和“看过”列表。
- `queue:jump` 不再带 `moveToFront`，点队列任意一条只移动游标；旧端的 `moveToFront` 分支保留兼容。
- `queue:next` / `queue:prev` 改为按 `fromItemId` / `toItemId` 定位并支持追平，漏收一条事件不再永久错位。
- 单人房间播完最后一条不再自动删除当前条（此前会清空队列并把时间码重置成 `0:00 / 0:00`）。
- 恢复包只带最近 10 条已播前缀；“清理前面的条目”现在会真的删掉已播记录，因此加确认框。
- 回归：`queue:check`、`room-sync:check`、`recommendation:check`、`sync-state:check`、`build:web` 通过。

## 本轮改动（2026-11-16）

- 播放控制栏新增 ✨“探索入列”：一次请求 6 条纯探索内容，以 `queue:add` 的 `afterItemId` 插到当前视频后面，不切条、不打断播放；请求使用独立的 `origin: 'quick'` 关联，不进入共享候选区。
- 随机推荐新增“全部入列”：一次 `recommend:action`（`accept-all`）把本批尚未入列的候选追加到队尾，所有端按同一事件从候选区移除并入列。
- 快播完自动补充改为 `mode: 'mixed'` 的 6 条（`RECOMMEND_AUTO_LIMIT = 6`），扩展端 `origin: 'auto'` 同步使用该上限。
- 点队列中的条目会稳定地移到第一位再播放（`moveToFront`），`queue:jump` 携带 `moveToFront: true`，旧端仍按数字索引兼容；点当前正在播放的条目不重置进度。
- 修复片头/片尾回拽：已 `ended` 的元素不再被后台 `play()` 从 0 重启，最后 1 秒不自动 seek；新条目有起播宽限期；媒体事件用 `data-item-id` 校验归属，旧元素的迟到事件不会套用新条目的时间线。同步同步放宽为 1.2 秒死区、±6% 速率微调、前进 6 秒/后退 12 秒（2 次采样）才硬 seek，暂停 2 秒阈值，显式拖动立即跟随。
- 回归：`playback-sync:check`（新增 ended/片尾/宽限/方向/冷却断言）、`sync-state:check`、`queue:check`、`recommendation:check`、`room-sync:check`、`build:web`、`build` 通过。片头片尾效果和双端放宽后的观感尚未在真实 Chrome 双端回归。
- 新房间初始队列：房主账号保存过关键词时，自动随机挑 3 个关键词，让电脑端为每个关键词找约 3 条视频（`recommend:request` 的 `origin: 'initial'`，上限 9 条），合并打乱后一次性加入队列并选中第一条暂停；没有关键词时不预填。初始批次不进入“随机推荐”的共享候选区，也不会覆盖手动那一批。
- 播放器“跟上进度”文字按钮改为图标按钮（校准中显示旋转），收藏列表改成和随机推荐相同的卡片（封面、作者、文案、播放/入队/移除）。
- 移除“更多这类”和“补充推荐”：播放器更多菜单、队列菜单、全屏和手机传输条里的入口，以及网页端的 `feed:request` 请求逻辑全部删除；队列播完停在片尾，队尾补充交给“随机推荐”的自动补充。扩展仍保留 `feed:request` / `feed:items` 处理以兼容旧版网页。
- 电脑端扩展弹窗新增“推荐设置”：可以编辑探索话题、关闭相似/探索来源、关闭自动后台打开 x.com。设置属于电脑账号并保存在服务器（Sites 写 D1 `users.computer_settings`，Node 开发服务器为进程内存镜像），通过 `GET/PUT /api/computer/settings` 读写，`GET /api/computer/rooms` 每 4 秒带回最新值；扩展本地只保留缓存，因此任意一台配对到同一电脑账号的电脑端设置一致。网页“随便看看”和推荐计划共用的内置话题改为直接从 `@wt/shared` 的 `EXPLORE_TOPICS` 读取，删除了 `App.jsx` 里的重复副本。扩展版本升到 **0.6.6**。
- 回归：`settings:check`、`computer-settings:check`、`recommendation:check`、`bridge:check`、`xapi:check`、`sites:check`、`m0:check`、`build:web`、`build` 全部通过。扩展弹窗设置尚未在真实 Chrome 中做点击回归，也尚未在两台真实电脑端之间做同步回归。
- 队列头部的“推荐”下拉改成直接的“批量加入”按钮。
- 回归：`recommendation:check`（新增 `planInitialSources` 断言）、`queue:check`、`room-sync:check`、`playback-sync:check`、`sync-state:check`、`polling:check`、`crypto:check`、`library:check`、`bridge:check`、`xapi:check`、`sites:check`、`build:web`、`build` 全部通过。新房间初始队列和收藏卡片尚未在真实浏览器/两台客户端上回归。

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
- 角色：观看端无扩展区块、保留解析表单；切到电脑端后扩展区块出现、观看端提示消失；角色现在由登录账号的 `isComputer` 决定（早期的 `wt:role` 本机开关已移除）。移动端加入页 `horizontalOverflow: 0`，“加入房间”完整可见。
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
- 公开房间：`POST /api/rooms` 接受 `{ visibility: 'public', name }`，`GET /api/rooms/public` 返回公开列表，`GET /api/rooms/:id` 返回可见性；`m2:check` 已验证名称清洗、列表命中、一起看房间不出现、派生密钥可用。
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
- 搜索不再排在相关视频后面：`agent.js` 把 `searchChain` 和 `discoveryChain` 拆开，二者可并行；共享的分页游标在写入前重新读取并合并，后完成的一方能保留另一方刚推进的游标。
- 新测试 `npm run xapi:check`：18 条断言覆盖严格/乱序字段解析、远距离 queryId 不误配、存储兜底、过期清理、单次强制重试和不缓存空结果。

本轮新增功能（2026-11-14，加密资料同步）：

- 收藏和关键词按钮改为账号级资料：新增 `drizzle/0005_library.sql` 的 `user_library` 表（`user_id` + `kind` 主键，级联删除），Worker 与 Node 开发服务器都提供 `GET /api/me/library` 和 `PUT /api/me/library`。
- 浏览器端新增 `apps/web/src/library-sync.js`：用口令 `123` 派生的固定密钥做 AES-256-GCM 混淆加密（AAD 绑定账号与 `favorites` / `topics`），必要时先 gzip；所有设备共用同一把内置密钥，不需要手动导入，服务器只收到密文信封。
- 房间页的“资料同步”面板显示同步状态、上次同步时间和“立即同步 / 重试”，不再要求开启同步或粘贴密钥；面板同时说明固定密钥只提供防直接阅读的混淆，不是机密性保护。
- 打开房间自动拉取并合并云端资料，本地改动约 0.9 秒防抖上传；云端记录在账号下跨房间共用，和房间密钥、房间成员无关。
- 上限：单条密文 700,000 字符，请求体 1 MiB；Worker 的 `body()` 支持按路由设置上限，Node 开发服务器只对 `/api/me/library` 放宽 JSON 体积。
- 测试：`library:check` 覆盖合并、固定密钥跨调用解密、AAD 绑定、gzip、篡改拒绝和共享校验器；`sites:check` 新增账号库鉴权、类型/信封校验、账号隔离、超大记录拒绝。
- 播放衔接：离屏 `prefetch` 元素从 `preload="metadata"` 改为 `preload="auto"`，并在后台静音播放约 6 秒后暂停，让下一条视频的开头真正进入缓冲区；本机关闭播放时自动停止预加载。
- “下一条”（自动结束和手动按钮）改为本地先切换、再发送加密 `queue:next`，不再等待房间往返；本机生成的回显因 `fromItemId` 已变化而被忽略，其他设备仍按原逻辑前进。
- 回归：`library:check`、`queue:check`、`crypto:check`、`sites:check`、`build:web` 全部通过。

本轮新增功能（2026-11-14，账号与单人房间）：

- 用户名登录：`POST /api/auth/login`、`GET /api/auth/me`；无密码，同名即同账号。网页端新增登录页、账号徽标和退出；登录失效（401）时回到登录页，服务器暂时不可达时保留已存登录。
- 预设电脑账号 `computer` / 显示名“电脑”在首次登录时自动创建；`agent:token:request` 只接受这个账号，其他账号收到 `computer_only`。它加入房间时不占观看座位，也不计入公开列表人数。
- 房间模式 `solo` / `shared` / `public` 在 Node 服务器和 Worker/D1 上实现一致：创建时校验模式，服务端存 `mode`；单人房间按 `ownerUserId` 只放行房主和电脑账号，不列出，容量按 1 个观看者计算。
- 前端：创建房间改为“单人 / 一起看 / 公开”三选一；房间页显示“单人”徽标，单人房间的邀请按钮改为“电脑端链接”，密钥另存 `wt:solo-key:<roomId>`。
- 数据库：`drizzle/0001_accounts.sql`（`users`、`account_tokens`、房间 `owner_user_id`、会话账号字段）和 `drizzle/0002_room_mode.sql`（`rooms.mode`）；Worker 启动后会为首次登录创建账号并写 token 哈希。
- 房主操作双鉴权：`X-Owner-Token` 或房主账号的 Bearer token 任一通过即可 `PATCH`/`DELETE`；观看账号即使能进房间也会被拒绝。
- 回归：`m0:check`、`m2:check`、`sites:check`、`m0:extension`（真实 syndication，3 档变体、2176 kbps）、`bridge:check`、`xapi:check`、`queue:check`、`crypto:check`、`npm run build` 全部通过。`sites:check` 覆盖 D1 账号、座位上限、接管、agent 租约、房主操作级联删除，以及真实 HTTP 轮询下的单人房间和解析端配对。

本轮新增功能（2026-11-14，静默 x.com 桥）：

- 不再要求用户手动打开或保留 x.com 标签页。需要登录态时，扩展先查找现成的 x.com 标签页；一个都没有时用 `chrome.tabs.create({ active: false })` 在后台打开 `https://x.com/home`，等页面加载完成后复用其 content script。背景标签页不抢占当前页面，由所有房间和请求共用。
- 新建的后台标签页会设置 `autoDiscardable: false`，避免 Chrome 内存节省把它回收后每次请求都重新冷启动；如果用户手动关掉，下次请求会自动再开一个。已有 x.com 标签页被内存节省回收时，扩展会自动 reload 恢复，而不是提示用户手动刷新。
- 并发请求共用同一个打开 Promise，不会同时创建多个 x.com 标签页；后台标签页打开失败或浏览器不允许创建标签页时，错误信息会明确提示手动打开并登录 x.com。
- 扩展版本升到 **0.6.0**；`bridge:check` 新增 11 条断言，覆盖“没有标签页时自动后台打开”“不抢焦点”“防止回收”“创建失败报错”“已有标签页时不再新开”“被回收标签页自动恢复”。

本轮新增功能（2026-11-14，收藏与关键词按钮）：

- 播放器和发现面板之间的收藏闭环：传输条新增“收藏/已收藏”按钮；“收藏”面板列出当前账号收藏的视频，可以单条“入队”、点标题载入，或“用收藏当队列”整体替换房间队列。
- 收藏按账号保存在 `localStorage`（`wt:favorites:v1:<userId>`，最多 300 条），带视频变体直链，不依赖 x.com 重新解析；保存失败（存储已满）会提示并保持原列表。
- 新增加密事件 `queue:set`：收藏列表作为一个密文信封发给房间，所有客户端确定性替换队列并选中同一条；发送前按 UTF-8 字节数打包，避免超过 64 KiB 信封上限。
- “发现”面板新增用户自己的关键词按钮：最多 16 个，保存在 `wt:topics:v1:<userId>`；点一下即填入关键词并搜索，结果插到当前视频后面，不打断播放。编辑模式可以增删按钮。
- 新增 `apps/web/src/favorites.js` 与 `apps/web/src/topics.js` 两个无 UI 依赖的模块，以及 `npm run library:check`（28 条断言），覆盖去重、上限、按账号隔离、不安全 URL 过滤和消息打包大小。

本轮新增功能（2026-11-14，我的房间、看过记录与连接体验）：

- “我的房间”：普通账号主页列出自己创建或加入的有效房间（房间号、模式、人数、最近活动），每 15 秒刷新；接口是 `GET /api/me/rooms`，Node 和 Worker 都实现。
- 房间生命周期统一为**30 分钟无活动自动销毁**（原来 Worker 是 10 分钟）。Node 广播 `room:closed`（`idle_timeout`），轮询端收到 `expired_or_deleted`；播放中的时间同步会同时上报 `activity`，正在播放的房间不会过期。
- 进入房间页时如果密钥已就绪（邀请链接、本地保存的密钥或公开房间推导），会自动连接；刷新、切回标签页、网络恢复时会主动检查并续连，按钮文案变为“正在自动连接…”。
- 播放时申请 Screen Wake Lock，只在实际播放中持有；暂停、切后台或离开房间即释放，失败时静默降级。
- 扩展在房间令牌失效（401）时自动重新 `computer-join` 换取新令牌，不再需要重新配对；扩展版本随这轮改动升到 **0.6.1**。
- “看过”记录升级为账号资料的一部分：新增 `seen` kind（同步到 `/api/me/library`），本机 `wt:seen:v1:<userId>`，实际播放累计满 1 秒时记录推文 ID 与媒体 ID（只入队不算）；房间内用 `seen:state` 广播 2 KB Bloom 过滤器，`feed:request` / `search:request` 带上 `excludeIds` / `excludeFilters` 和 `shuffleSeed`，扩展按“账号 + 房间”过滤，避免重复推荐。
- 扩展版本升到 **0.6.2**：发现请求只在扩展端保留每个种子/关键词的分页游标，不再保存“已经返回过”的条目；只入队、没播放过且已移出队列的视频可以再次被推荐，已看和当前队列仍由网页传来的 `excludeIds` 与 Bloom 过滤器拦截。
- 队列管理：`queue:edit` 支持 `remove` / `up` / `down` / `next` / `clear-played` / `clear-pending`，队列头部提供“管理队列”“清理已播”“清空待播”，单条可上移/下移/删除/挪到当前之后。
- 电脑账号的“解析台”新增“本机播放视频”开关（`wt:hostPlayback`）：关闭后只解析和同步，不在本机播放。
- 托管 Site 的管理员入口已可用：`admin` / `admin` 登录后能新建/删除普通账号、查看并销毁所有房间；Node 开发服务器没有这些接口。默认口令是占位，公开部署前必须修改。

## 配置

Web 端可用（写到 `apps/web/.env.local`）：

```bash
VITE_SERVER_URL=http://192.168.1.20:8080
VITE_AGENT_URL=ws://192.168.1.20:8081/agent
```

还可以设置 `VITE_TRANSPORT=polling` 改用 HTTPS 轮询而不是 Socket.IO；`npm run build` 会自动带上这个值，托管版本不需要额外配置。

服务器：

```bash
PORT=8080 AGENT_PORT=8081 npm run start
```

扩展的 `manifest.json` 当前允许：

- `https://cdn.syndication.twimg.com/*`（单条解析）
- `https://x.com/*`、`https://www.x.com/*`、`https://twitter.com/*`（相关视频 content script、标签页查找和后台标签页）
- `https://abs.twimg.com/*`（X 的 JS bundle / 签名脚本）
- `https://pbs.twimg.com/*`（封面图）
- `http://localhost/*`、`http://127.0.0.1/*`（本地 WebSocket、代理和页面配对）
- `https://watchtogether.flaredpond2.chatgpt.site/*`（当前托管 Site；`externally_connectable` 同样包含）

权限只有 `storage`、`alarms`、`scripting`（`scripting` 用于给已打开的 x.com 标签页补注入 content script）。

换域名时运行 `node scripts/configure-extension-origin.js https://你的域名`，它会同时更新 `host_permissions`、`externally_connectable.matches` 和扩展使用的 `src/sites-origins.js`；不要手改成通配符。托管版本用 `npm run build` 打包 Worker 和前端；自建生产环境还需要 Caddy/Nginx 终止 TLS，把 `/socket.io` 指到 8080，并单独暴露 8081 的 `/agent`（或改成同域反代）。

## 协议要点

- 账号：`POST /api/auth/login { username }` → `{ user, token }`，`GET /api/auth/me` 用 `Authorization: Bearer <token>` 读取当前用户。token 是随机 bearer；Worker 只存它的 SHA-256 哈希，Node 存在内存里。创建房间和 HTTP 加入用 `Authorization` 头；Socket.IO 加入用 `sessionToken` 字段。
- 账号资料：`GET /api/me/library` → `{ items: { [kind]: { payload, updatedAt } } }`，`PUT /api/me/library { kind, payload }`，`kind` 为 `favorites` / `topics` / `seen`，payload 是 `{ v, iv, ct, zip? }`（密文上限 700,000 字符、请求体 1 MiB）。`GET /api/me/rooms` 返回当前账号仍有效的房间。
- 管理员（仅 Worker）：`POST /api/auth/admin-login { username, password }` 换取带 `is_admin` 的令牌；`GET/POST /api/admin/users`、`DELETE /api/admin/users/:id`、`GET /api/admin/rooms`、`DELETE /api/admin/rooms/:id` 需要管理员令牌。
- 房间模式：`POST /api/rooms { mode: 'solo' | 'shared' | 'public', name? }`，缺省为 `shared`；`GET /api/rooms/:id` 和 `room:snapshot` 返回 `mode`、`ownerUserId`。`solo` 房间只允许房主账号和电脑账号加入。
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
- 服务器只保存每个房间最近 500 个密文信封；新加入者拿快照后按 `seq` 重放，按 `senderId + clientSeq` 去重。房间连续 30 分钟没有活动（加入、离开、消息、心跳）会被服务器销毁，并向在线成员广播 `room:closed`，`reason` 为 `idle_timeout`；房主主动关闭是 `owner_closed`，房间到期或被删除是 `expired_or_deleted`。
- 队列是事件溯源状态：`item`（`mode: play|append`）、`queue:add`、`queue:set`、`queue:next`、`queue:prev`、`queue:jump`、`queue:edit`、`feed:request`、`feed:items`、`search:request`、`search:items`、`seen:state`。所有客户端按 `seq` 重放同一串事件，得到同一队列和当前条目。`queue:set` 用收藏列表整体替换队列（最多 100 条，受 64 KiB 信封限制），并带上要选中的条目；`queue:edit` 的 `action` 是 `remove` / `up` / `down` / `next` / `clear-played` / `clear-pending`，所有端用同一个 `editQueue` 重放。
- 插队是确定性的：`feed:items` / `search:items` 带 `insertAfterId` 和 `autoPlay`；客户端用同一个 `insertQueue(items, incoming, afterId)` 在锚点后插入，锚点已不存在时追加队尾。只有发起请求的那一端在 `autoPlay` 为真时跳到新结果的第一条。
- 切条事件带 `fromItemId`（发送者认为的当前条目）；只有它仍匹配本地当前条目时才生效，避免两端同时触发“下一条”时跳过两条。
- `feed:request` 是旧版网页“更多这类/补充推荐”使用的协议：包含 `seedId` / `seedHandle` / `cursor`，以及 `userId`、`excludeIds`、`excludeFilters`、`shuffleSeed`；扩展仍保留处理逻辑（`ImmersiveMedia`，压成最多 12 条 `feed:items`），但当前网页不再发送。推荐和新房间初始队列都走 `recommend:request`。
- `search:request` 包含 `requestId` / `query` / `insertAfterId` / `autoPlay` 和同样的去重字段；扩展调用 `SearchTimeline`（`product: 'Top'`，附加 `filter:videos`），结果压成 `search:items`，最多 12 条。
- `seen:state` 是每个观看者广播的去重状态：`{ userId, bloom, count }`，`bloom` 为 16384 位 Bloom 过滤器的 base64url。网页把自己的和收到的过滤器一起放进后续请求；它只影响推荐结果，不改变队列。`SYNC_REQUEST` / `SYNC_STATE` 常量已保留给后续的状态补齐，目前没有发送方。
- x.com 桥的存活检查：service worker 在搜索、相关视频和登录态解析前发送 `{type:'wt-ping'}`（2 秒超时，多个标签页并行），content script 回 `{pong, bridgeVersion, hasSearch, hasFeed, hasTweet}`。没有响应、版本过旧或缺少所需能力时，用 `chrome.scripting.executeScript` 把 `content/xapi.js` / `content/feed.js` 补注入该标签页后重试，不刷新页面。
- `agent:fetch`（单条解析）先走公开 syndication；失败后由同一 x.com content script 用登录态调用 `TweetResultByRestId`，服务端仍然只转发加密后的 `item`。
- 服务器端**没有** X 解析、没有 `/api/tweet/:id`、不访问 `x.com`。解析失败时客户端会提示重新点解析。

## M2 已知限制

- 相关视频依赖 X 的私有 GraphQL `ImmersiveMedia`、动态 queryId 和 `x-client-transaction-id` 签名；X 改动后可能暂时失效。失败时队列内已有条目仍可播放。若扩展弹窗显示原始 0 条，先检查 X 的“设置 → 隐私与安全 → 你看到的内容 → 显示可能包含敏感内容的媒体”是否开启，并刷新 x.com；若是 404/429/401，按弹窗错误稍后重试或重新登录。
- 关键词搜索依赖 X 的 `SearchTimeline` 动态 queryId 和登录态；X 改接口后同样可能暂时失效。搜索是按“视频”过滤的，不保证结果与关键词语义完全相关。
- 公开房间没有保密性：房间号就是密钥，任何人看到列表都能解密房间内容。列表只暴露房间号、名称、人数和解析端在线状态，不暴露视频内容；需要私密请用单人房间或一起看房间。服务器仍然看不到明文，但这不能阻止拿到房间号的人加入。
- 相关视频和搜索都必须有一台电脑运行扩展，并且浏览器里要有已登录的 x.com 会话。扩展会复用已有的 x.com 标签页；没有时自动在后台打开一个不激活的 `x.com` 标签页并在后续请求中复用（不会因为内存节省被丢弃）。扩展更新/重载后，下一次请求会自动探测并补注入 content script，补注入失败时仍需手动刷新该标签页。单条解析遇到 `TweetTombstone` 时也依赖该标签页；标签页不在线时，公开接口能解析的推文仍可播放。
- 新房间的初始队列依赖账号里已保存的关键词；没有关键词时不预填，需要手动搜索或随机推荐。初始批次仍受 X 限流影响，失败时房间保持空队列，可以稍后重试或手动搜索。
- 队列上限 100 条；手机端和电脑端各自维护同一份重放状态，队列没有服务端持久化。
- **账号没有密码**：任何人输入同一个用户名都会登录同一个账号，包括 `computer`。用户名只用于标记房间和成员，不是身份凭证；房间内容的保密性只来自邀请链接里的 `#k=`。要真正的账号体系需要另加口令或邮箱验证。
- 账号和房间都只存在内存里（Node）或 D1（Worker）；Node 服务重启后账号和房间会清空，需要重新登录和创建房间。
- 没有限流和滥用防护；任何登录用户都能创建房间。房间改名/销毁由房主账号或 owner token 鉴权，agent token 在房间生命周期内可重复使用。
- 没有消息签名/成员身份证明：能拿到房间密钥的人就能发消息。
- 没有密钥轮换、成员移除、转发前向保密。
- 没有 TLS；只适合本机/局域网。公网必须先上 HTTPS/WSS。局域网 HTTP 会使用 `@noble` 的纯 JS AES-GCM 回退，密文格式与 Web Crypto 一致，但正式部署仍应使用 HTTPS + 浏览器原生 Web Crypto。
- `@noble` 回退只在**没有** `crypto.subtle` 时启用；`localhost`、HTTPS 和扩展仍走原生 Web Crypto。不要在其它地方再自创编码或密码算法。
- 视频直连 `video.twimg.com`：服务器看不到视频内容，但 ISP/网络审查者仍能看到域名、SNI/IP 和视频流量。应用层加密不改变这一点。
- MV3 service worker 可能被浏览器休眠；`chrome.alarms` 每分钟尝试恢复，WebSocket 活动也会尽量保活。扩展弹窗可以点“重新连接”。
- 新加入的设备可能被浏览器自动播放策略拦住：网页会先静音自动播放，出现画面后点一次“开启声音”；静音也被拒绝时显示“点击开始播放”。
- `m0:check` / `m2:check` 使用 Node 的 `ws` / `socket.io-client` 和 mock chrome API；真实扩展配对已在 Edge 手工验证，尚未覆盖所有 Chrome/Edge 版本。

## 下一步（M3）

- 用真实登录态验证 `ImmersiveMedia` 兼容路径（打开并刷新 x.com → 加载新版扩展 → 旧版客户端或 `m2:check` 发 `feed:request`）；
- 把队列、播放状态、`agent:fetch`/`item` 的完整状态机抽到 `packages/shared`，便于单测；
- 加入服务器侧限流、消息大小/频率统计（房间 30 分钟空闲 TTL 和 agent token 过期已实现）；
- 加入密钥轮换、成员移除、可选 HMAC join proof；
- 生产 TLS 反向代理和 Docker Compose；
- 手机实机、跨网络、长时播放 / 直链过期 / MV3 保活验证。

设计细节见 `../DESIGN.md`。
