# 参考 `yt-dlp` 改进 WatchTogether 调研与方案设计

本文档对照本地参考仓库 `yt-dlp`（核心基础架构与 8 个视频站点 Extractor）以及 WatchTogether 当前实现（`apps/daemon`、`packages/agent-core`、`packages/shared`），系统梳理可直接借鉴并落地到 WatchTogether 的技术方案。

> **定位差异说明**：`yt-dlp` 的目标是离线下载全站音视频流（依赖 Python + `curl_cffi` 等原生组件），而 WatchTogether 坚持「**纯 Node 零外部二进制 + 房间盲中继 + 观看端直连 CDN / iframe 播放**」。因此本文区分「**可直接纯 JS 移植的高性价比算法**」与「**适合作为可选 Sidecar 兜底的能力**」。

---

## 一、核心结论一览（按投入产出比排序）

| 优先级 | 改进方向 | 解决当前痛点 | 改动量 |
| --- | --- | --- | --- |
| **P0** | **YouTube InnerTube 加固**：动态/更新 `clientVersion` + `visitorData` (`X-Goog-Visitor-Id`) + 多客户端回退 + 无头 `SAPISID` 核验 | 当前硬编码 2024 年 1 月旧版 `WEB` 客户端且无 `visitorData`，易 400/空结果；无头核验受限于 `visibilityState === 'visible'` | 小 |
| **P0** | **X 429 自动回退 Syndication + 错误细分 + HLS 兼容** | 当前 429 直接进入冷却未自动走 `syndication.js`；NSFW/受保护推文一律报「无视频」；仅含 `.m3u8` 变体的推文被丢弃 | 小 |
| **P0** | **Twitch / Vimeo 匿名发现（去掉必须手动填 API 凭据的门槛）** | 当前必须手动配置 `WT_TWITCH_*` / `WT_VIMEO_ACCESS_TOKEN` 才能在线搜索，否则只能靠手动贴片单 | 中 |
| **P1** | **抖音 / TikTok 短链展开 + 匿名元信息 API + 水合 JSON 解析** | 当前不支持 `v.douyin.com` / `vm.tiktok.com` 短链；DOM 选择器随站点改版频繁失效 | 中 |
| **P1** | **B 站 WBI 签名 + `buvid3` 初始化 + `b23.tv` 短链** | 当前 B 站仅靠无头浏览器刮首页 DOM 或手动片单，缺少稳定的直连搜索与 UP 主空间接口 | 中 |
| **P1** | **Daemon 缓存版本门控 + `RetryManager` 重试模式 + 惰性翻页** | 当前 GraphQL op-id 缓存仅按时间过期、发现翻页一次性拉满 `discoveryMaxPages` | 小 |
| **P2** | **PeerTube 放开任意实例探测（`og:platform`）与 `shortUUID`** | 当前硬编码仅支持 3 个实例，粘贴其他 PeerTube 实例链接直接被拒绝 | 小 |
| **P2** | **可选「用户自备 `yt-dlp` 路径」Sidecar 兜底** | 纯 Node 无法模拟 Chrome TLS/JA4 指纹（`curl_cffi`），遇到强风控或新站点时可平滑降级 | 中 |
| **P2** | **本地浏览器 Cookie 副本读取（按需）** | 降低首次使用门槛（免弹出专用窗口重新登录）；需注意 Chrome 127+ App-Bound Encryption 限制 | 中 |

---

## 二、8 大视频站点逐一对照与改进方案

### 1. YouTube

- **WatchTogether 现状**（`packages/agent-core/src/youtube.js`、`apps/daemon/src/site-session.js`）：
  - `postJson`（L65）与各处 InnerTube 请求仅硬编码单一客户端 `WEB` + 两年前的旧版本号 `2.20240101.00.00`（L97–106、L344–350、L517–527），未携带 `visitorData`、`X-Goog-Visitor-Id`、`X-YouTube-Client-Name/Version`；失败后直接退回 oEmbed，无多客户端回退。
  - `youtubeLoginFlag`（`site-session.js:22`）依赖 `document.visibilityState === 'visible'` 读取 `window.ytcfg.get('LOGGED_IN')`，在后台无头核验场景下不稳定。
  - 未处理欧盟地区 `CONSENT`/`SOCS` Cookie。
- **`yt-dlp` 可参考实现**（`yt_dlp/extractor/youtube/_base.py`、`_video.py`）：
  - `INNERTUBE_CLIENTS`（`_base.py:97–422`）与 `build_innertube_clients()`（`_base.py:444`）：维护多套客户端参数，按 `tv → web → mweb → android → ios` 链式回退；其中 `ANDROID_VR` / `TVHTML5_SIMPLY` 标注 `REQUIRE_JS_PLAYER: False`，无需执行 JS 挑战即可拿元信息。
  - `_extract_visitor_data()`（`_base.py:958`）与 `generate_api_headers()`（`_base.py:997`）：从首页/响应中提取 `visitorData` 并在后续 InnerTube 请求统一附带 `X-Goog-Visitor-Id`、`X-YouTube-Client-Name`、`X-YouTube-Client-Version`。
  - `_get_sid_cookies()`（`_base.py:798–841`）：通过 `SAPISID` / `__Secure-3PAPISID` Cookie 判断登录态，完全不依赖可见标签页 DOM。
  - `_initialize_consent()`（`_base.py:692`）：注入基础 `SOCS` Cookie 绕过欧盟同意页拦截。
- **落地建议**：
  1. 首次请求或定时从 YouTube 页面抓取最新 `INNERTUBE_CLIENT_VERSION` 与 `visitorData`（内存缓存 6 小时），统一注入 `X-Goog-Visitor-Id` / `X-YouTube-Client-Name` / `X-YouTube-Client-Version`。
  2. 当 `WEB` 搜索或相关推荐返回 400/空结果时，自动回退 `ANDROID_VR` 或 `TVHTML5_SIMPLY` 客户端。
  3. 在 `site-session.js` 为 YouTube 增加类似抖音的 CDP Cookie 核验兜底（检查 `.youtube.com` 下未过期的 `SAPISID` / `__Secure-3PAPISID`），让后台无头核验不再受 `visibilityState` 限制。

---

### 2. X / Twitter

- **WatchTogether 现状**（`apps/daemon/src/x-direct.js`、`packages/agent-core/src/syndication.js`、`packages/shared/src/media.js`）：
  - WatchTogether 的动态 GraphQL op-id 发现（`resolveOp`）与 `x-client-transaction-id` 签名（`x-sign.js`）已经强于 `yt-dlp` 的静态配置。
  - **缺口 1**：`syndication.js` 已实现与 `yt-dlp` 一致的 token 算法，但未接入 `x-direct.js` 的 429 自动降级链路，也未使用 `Googlebot` UA。
  - **缺口 2**：`media.js` 的 `cleanFeedItem`（L191–238）仅保留 `video.twimg.com` 的 `.mp4` 变体，遇到仅返回 HLS `.m3u8` 的推文会直接丢弃。
  - **缺口 3**：`x-direct.js:618` 将所有取不到视频的推文统一标为 `no_video`，未区分 `TweetUnavailable` 中的 `NsfwLoggedOut`、`NsfwViewerHasNoStatedAge`、`Protected`。
  - **缺口 4**：完全未登录时缺少 `guest/activate.json` 匿名 Guest Token 路径。
- **`yt-dlp` 可参考实现**（`yt_dlp/extractor/twitter.py`）：
  - `_call_syndication_api()`（L1150–1174）与 429 透明回退（L1191–1195）：GraphQL 遇 429 时直接用 `Googlebot` UA 请求 `cdn.syndication.twimg.com/tweet-result`。
  - `_fetch_guest_token()`（L108）：`POST /1.1/guest/activate.json` 获取访客令牌，支撑未登录态单条推文解析。
  - `_extract_variant_formats()`（L46）：同时识别 `.mp4` 渐进式与 `.m3u8` HLS 变体。
  - `TweetUnavailable` 墓碑解析（L1083、L1229）：明确区分「需登录查看敏感内容」与「推文不含视频」。
- **落地建议**：
  1. 在 `x-direct.js` 的 `fetchTweet()` 遇到 `rate_limited` 时，自动调用 `syndication.js`（加 `Googlebot` UA）兜底，显著降低单条点播撞限流失败率。
  2. 解析 `TweetUnavailable.reason`，对 `NsfwLoggedOut` / `Protected` 返回语义化错误码（提示用户登录或检查权限），不再误报「无视频」。
  3. 补充 `guest/activate.json` 匿名令牌支持，便于未登录 X 时仍可解析普通公开推文；后续结合前端 `hls.js` 放开 `.m3u8` 变体保留。

---

### 3. 哔哩哔哩（Bilibili）

- **WatchTogether 现状**（`apps/daemon/src/site-session.js`、`apps/daemon/src/account-home.js`、`packages/agent-core/src/site-discovery.js`、`packages/shared/src/sites.js`）：
  - 登录核验已调用 `api.bilibili.com/x/web-interface/nav`，与 `yt-dlp` 一致。
  - 但内容发现仅依赖「无头浏览器刮首页 DOM」（`readBilibiliCards`）或用户手贴片单，无法按关键词搜索、无法拉取 UP 主空间投稿；也不支持 `b23.tv` 短链。
- **`yt-dlp` 可参考实现**（`yt_dlp/extractor/bilibili.py`）：
  - **WBI 签名**（`_get_wbi_key` L134、`_sign_wbi` L159）：从 `nav` 返回的 `wbi_img.img_url/sub_url` 按 `mixin_key_enc_tab` 重排生成签名键（缓存 30s），再计算 `wts` + `w_rid`（标准 MD5，Node 原生 `node:crypto` 20 行即可实现）。
  - **`buvid3` 匿名引导**（L1920–1921）：请求 `x/web-interface/search/type` 前若无 `buvid3` Cookie，直接生成随机 `buvid3={uuid}infoc` 即可避免 -412 拦截。
  - **`_dm_params` 防指纹参数**（L183–211）：为空间与搜索接口合成 `dm_img_list` / `dm_img_str` / `dm_cover_img_str` / `dm_img_inter`。
  - **标准 JSON 接口**：视频搜索 `x/web-interface/search/type?search_type=video`（L1919）、UP 主投稿 `x/space/wbi/arc/search`（L1397，明确处理 412/-401/-352 风控码）。
- **落地建议**：
  1. 在 `packages/agent-core` 新增纯 JS `bilibili-wbi.js`（移植 `_sign_wbi` + 随机 `buvid3` + `_dm_params`），直接打通 B 站**关键词搜索**与**UP 主空间/关注更新**，摆脱对 DOM 结构变动的强依赖。
  2. 在 `packages/shared/src/sites.js` 与 daemon 解析链路中支持 `b23.tv/xxx` 短链 302 展开为标准 `BV...` ID。

---

### 4. 抖音（Douyin）与 TikTok

- **WatchTogether 现状**（`apps/daemon/src/site-session.js`、`apps/daemon/src/account-home.js`、`packages/shared/src/sites.js`）：
  - 抖音登录核验已补充 CDP Cookie 检测（`sessionid` / `sessionid_ss` / `sid_guard` / `uid_tt`），但首页推荐仍依赖 CDP 刮 DOM（`readDouyinCards`）。
  - 不支持移动端最常见的分享短链 `v.douyin.com/xxx`、`vm.tiktok.com/xxx`、`vt.tiktok.com/xxx`、`tiktok.com/t/xxx`。
  - 片单中的抖音/TikTok 条目缺少自动补全标题、作者、时长与封面能力。
- **`yt-dlp` 可参考实现**（`yt_dlp/extractor/tiktok.py`）：
  - **短链展开技巧**（`TikTokVMIE` L1511、L1567）：对短链发送 HEAD/GET 请求时携带 `User-Agent: facebookexternalhit/1.1`——该 UA 会直接触发 301/302 跳转到真实视频 URL，绕过普通浏览器 UA 遇到的 JS 验证中间页。
  - **抖音匿名详情接口**（`DouyinIE` L1371、L1498–1506）：`GET https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=<id>` 只需基础浏览器 Cookie（`ttwid` + `s_v_web_id`），**无需登录、也无需生成 `X-Bogus`/`msToken`**，即可拿到完整元信息。
  - **水合 JSON 解析**（`_get_universal_data` L115、`_get_sigi_state` L110）：优先解析页面内置 `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">` / `RENDER_DATA` JSON，稳定性远高于 CSS 选择器。
  - **TikTok 匿名 WAF 挑战纯 JS 求解**（`_solve_challenge_and_set_cookies` L223）：针对 `_wafchallengeid` 的轻量 SHA-256 PoW，用 Node `node:crypto` 可直接无浏览器求解。
- **落地建议**：
  1. 在 daemon 链接解析前增加短链展开器，支持 `v.douyin.com`、`vm/vt.tiktok.com`、`b23.tv`（短链请求使用 `facebookexternalhit/1.1` UA 处理 TikTok/抖音重定向）。
  2. 为抖音片单与点播接入 `aweme/v1/web/aweme/detail/`（复用专用 Profile 的 `ttwid`/`s_v_web_id` Cookie），无需每次拉起可见窗口即可补全标题、作者与时长。
  3. 在 `account-home.js` 的隔离世界脚本中优先读取 `RENDER_DATA` / `__UNIVERSAL_DATA_FOR_REHYDRATION__`，DOM 选择器退居二级兜底。

---

### 5. Twitch

- **WatchTogether 现状**（`packages/agent-core/src/site-discovery.js:40–51`）：
  - 在线搜索强制要求用户先去 Twitch Developer 申请并配置 `WT_TWITCH_CLIENT_ID` + `WT_TWITCH_APP_TOKEN`（Helix API），且 Token 过期后需人工更新；未配置时完全无法搜索。
- **`yt-dlp` 可参考实现**（`yt_dlp/extractor/twitch.py`）：
  - `_CLIENT_ID`（L58）使用 Twitch Web 前端公开 `Client-Id: ue6666qo983tsx6so1t0vnawi233wa`，配合 `gql.twitch.tv/gql` 持久化查询（`_OPERATION_HASHES` L43、`_download_gql` L151），**完全无需开发者应用与 OAuth Token** 即可查询频道 VOD、Clips 与直播元数据；仅受限内容可选附带用户 `auth-token` Cookie。
- **落地建议**：
  - 将 Twitch 的默认在线发现与单条元信息查询切换为匿名 GQL（公开 `Client-Id` + 持久化查询），把原 Helix 凭据降级为可选增强项，彻底消除普通用户的「申请 Twitch API 凭据」配置负担。

---

### 6. Vimeo

- **WatchTogether 现状**（`packages/agent-core/src/site-discovery.js:34–39`、`packages/shared/src/sites.js:71–72`）：
  - 在线搜索同样强制要求手动配置 `WT_VIMEO_ACCESS_TOKEN`。
  - `parseSiteLink` 已解析私密哈希链接 `vimeo:{id}~{hash}`，但没有对应的元信息拉取接口。
- **`yt-dlp` 可参考实现**（`yt_dlp/extractor/vimeo.py`）：
  - `_fetch_viewer_info()`（L102）+ `_jwt_is_expired()`（L99）：直接请求 `https://vimeo.com/_next/viewer` 换取匿名 JWT（过期自动刷新），即可匿名调用 `api.vimeo.com`。
  - `_call_videos_api()`（L387–397）：通过 `api.vimeo.com/videos/{id}:{unlisted_hash}` 直接拉取未公开哈希视频的标题、封面与时长。
- **落地建议**：
  - 在 daemon/agent-core 实现 30 行的匿名 Viewer JWT 获取与自动续期，让 Vimeo 零配置即可搜索与解析；并补齐 `vimeo:{id}~{hash}` 的元信息解析。

---

### 7. PeerTube

- **WatchTogether 现状**（`packages/shared/src/sites.js:7, 28, 41`、`packages/agent-core/src/site-discovery.js:23–33`）：
  - `PEER_INSTANCES` 硬编码仅允许 `framatube.org`、`tilvids.com`、`peertube.tv` 三个实例，其他实例链接直接被 `parseSiteId` 拒绝；搜索写死 `isLocal=true`，看不到联邦内容。
- **`yt-dlp` 可参考实现**（`yt_dlp/extractor/peertube.py`）：
  - `_extract_peertube_url()`（L1516）：对未知域名抓取页面 `<meta property="og:platform" content="PeerTube">` 确认是否为 PeerTube 实例，然后统一调用标准 `/api/v1/videos/{uuid}`。
  - 支持任意长度 `shortUUID`（L1747）及跨实例联邦检索。
- **落地建议**：
  - 保留 3 个默认推荐实例用于下拉快捷选择，同时允许用户在点播与片单中输入任意合法 HTTPS PeerTube 实例链接（daemon 侧校验 `og:platform=PeerTube` 或 `/api/v1/config` 白名单防 SSRF），并开放「包含联邦结果」选项。

---

## 三、核心基础设施可借鉴模式

### 1. Cookie 管理与跨浏览器静默读取

- **`yt-dlp` 机制**（`yt_dlp/cookies.py`）：
  - **规避浏览器文件锁**（`_open_database_copy` L1112–1117、`_newest` L1125）：先 `copy` 正在运行的 Chrome/Edge 的 `Cookies` SQLite 到临时目录再读取，并按修改时间自动挑最新 Profile。
  - **Windows 解密链**（`WindowsChromeCookieDecryptor` L528–565、`_get_windows_v10_key` L1013–1037）：读取 `Local State` 中的 `os_crypt.encrypted_key` → 去掉 `DPAPI` 前缀调 `CryptUnprotectData` 拿到主密钥 → 用 AES-256-GCM 解密 `v10` 值；当 SQLite `meta.version >= 24` 时剔除解密结果前 32 字节域名 SHA-256 哈希前缀（L477、L1066）。
  - **诊断细化**（L352–359）：统计并汇报各版本 Cookie 的解密失败计数。
  - **关键边界**：当前 `yt-dlp` 检出版本**尚未解决 Chrome 127+ 的 App-Bound Encryption（v20 / ABE）**（需要系统级 COM Elevation 服务），因此不能完全取代 WatchTogether 现有的「专用 Chrome Profile + CDP」机制。
- **对 WatchTogether 的启示**：
  1. **坚持「专用 Chrome Profile + CDP」作为主路径**（天然免疫 v20/ABE，且与用户日常浏览器隔离）。
  2. **把「CDP Cookie 核验」推广到所有站点**（不仅限于 X 和刚补齐的抖音）：如 YouTube 用 `SAPISID`、B 站用 `SESSDATA`、Twitch 用 `auth-token`、TikTok 用 `sessionid`，统一替代容易因改版失效的 DOM 选择器。
  3. **多站点复用 `CookieJar` 格式**：`apps/daemon/src/cookie-jar.js` 已经兼容 Netscape `#HttpOnly_` 与 `expires=0` 会话语义，与 `yt-dlp` 的 `YoutubeDLCookieJar` 完全互通；如果后续引入可选 `yt-dlp` Sidecar，直接把当前站点 Cookie 导出为临时 Netscape 文件传给 `--cookies` 即可无缝联动。
  4. 为 `CookieJar.snapshot()` 增加导入/解析失败分类计数，便于在控制台诊断。

### 2. 网络层、代理与重试机制

- **`yt-dlp` 机制**（`yt_dlp/networking/common.py`、`impersonate.py`、`exceptions.py`、`utils/_utils.py`）：
  - **Handler 优先级链**（`RequestDirector` L51–130）：按请求特征（如需要 TLS 伪装、SOCKS5h、HTTP/1.1 ALPN）给候选传输器打分并自动回退，无法处理时抛 `UnsupportedRequest` 由下一顺位接管。
  - **请求扩展袋**（`request.extensions` L205–210）：把 `timeout`、`cookiejar`、`impersonate`、`legacy_ssl` 收拢到一个扩展对象中，避免函数签名膨胀。
  - **`RetryManager` 迭代器**（`_utils.py:5216–5246`、`common.py:4077`）：统一封装按错误类别退避重试（`extractor_retries` + `retry_sleep_functions`），比在每个业务函数里手写 `try/catch` 重试清晰得多。
  - **`expected_status` 声明**（`common.py:838–846`）：允许单次请求声明可接受的非 2xx 状态码（例如 401/412/429 需要读响应体 JSON 判断具体风控码）。
- **WatchTogether 已有优势与补强点**：
  - WatchTogether 的并发速率闸门 `Gate`（`x-direct.js:59–107`）与按站代理策略 `proxy.sites.<site>` 已经比 `yt-dlp` 更适合常驻多房间守护进程。
  - 建议抽取一个约 50 行的通用 `retryWithBackoff` / `RetryManager` 工具（供 `x-direct.js`、`youtube.js`、未来 B 站/抖音 API 共用），并在 `http-transport.js` 支持 `expectedStatus` 与按站独立 `extensions` 选项袋。

### 3. 缓存版本门控、按站扩展参数与惰性翻页

- **版本门控持久化缓存**（`yt_dlp/cache.py:48–54`）：
  - `yt-dlp` 写入磁盘缓存时自带版本号并在读取时校验 `min_ver`；算法/解析结构升级时自动淘汰旧缓存。
  - WatchTogether 的 `createOpStore`（`x-direct.js:33–54`，缓存 GraphQL op-id 14 天）目前仅按时间失效，建议加 `CACHE_VERSION` 字段，改动提取规则后自动失效旧记录。
- **惰性翻页生成器**（`SearchInfoExtractor` `common.py:4144–4186`）：
  - `yt-dlp` 用生成器按需翻页（`islice(_search_results(q), n)`），凑够所需条数立即停止后续 HTTP 请求。
  - WatchTogether 目前在发现阶段往往按 `discoveryMaxPages` 预拉全页再裁剪，改为 `async function*` 惰性拉页可在满足 `manualLimit`/`autoLimit` 时提前终止，直接减少风控与响应延迟。
- **短 TTL 解析内存缓存**（与 `docs/roadmap-and-optimizations.md` 呼应）：
  - 针对单视频元信息（YouTube `videoId`、X `tweetId`、抖音 `awemeId`、B 站 `bvid`）在 `agent-core` 增加 10–15 分钟 LRU 缓存，避免多观众或切歌重试重复请求源站。

---

## 四、架构抉择：纯 JS 移植 vs 可选 `yt-dlp` Sidecar 兜底

仓库中其实已经同时存在两种路线的参考：`docs/youtube-platform-design.md` 明确提出默认不强依赖外部二进制，而 `hls-extractor/src/extractor.js:218–259` 已有 `buildYtDlpArgs()` 调用 `yt-dlp --impersonate chrome` 的先例。

### 为什么不能「全部纯 JS」，也不能「全部换 `yt-dlp`」

| 维度 | 纯 JS 直连（主路径） | 可选 `yt-dlp` Sidecar（兜底路径） |
| --- | --- | --- |
| 分发体积与部署 | `dist/daemon` 单文件 ~500 KB，开箱即用 | 独立可执行文件约 30–40 MB，需随站点变更定期升级 |
| 延迟与常驻性能 | 毫秒级响应，共享并发 `Gate` 与长连接 | 每次调用需拉起子进程（~0.5–2s） |
| 抗风控上限（TLS 指纹） | Node `tls` 无法伪造 Chrome JA3/JA4 与 H2 SETTINGS | 内置 `curl_cffi` (`--impersonate chrome`)，社区日更对抗 PoToken / n-sig / WAF |
| 站点覆盖面 | 重点维护当前 8 站的核心搜索/元信息 | 覆盖 1000+ 站点，适合长尾任意视频链接点播 |

### 推荐的混合架构

1. **主路径保持纯 JS**：继续把上述 YouTube、X、B 站、抖音、Twitch、Vimeo、PeerTube 的轻量协议改进直接写进 `packages/agent-core` 与 `apps/daemon`，保证零外部依赖即可获得 95% 以上的体验。
2. **新增可选 `ytDlp.binaryPath` 配置项**（完全复用现有 `x.browserPath` 的配置方式，写入 `apps/daemon/src/config.js`，在控制台「本机服务与诊断」填写或自动从 `PATH` 检测）：
   - **默认关闭/未安装不影响任何核心功能**；
   - 当用户本机装有 `yt-dlp` 时：
     - **长尾站点任意链接点播**：粘贴非 8 站的视频链接（如小红书、A 站、Instagram、通用网页视频等）时，通过 `yt-dlp -J --no-playlist --impersonate chrome` 提取元信息与直链（或 HLS）供房间播放；
     - **强风控兜底引擎**：在 `apps/daemon/src/x-errors.js` 的 `DEGRADABLE` 体系思路上扩展 `yt_dlp_fallback`，当某站点纯 JS 路径遇强反爬/签算变更时，导出该站 Netscape Cookie 自动交由 `yt-dlp -J --cookies <tmp>` 完成本次解析。

---

## 五、分阶段落地建议

1. **第一阶段（高收益、低风险，约 1–2 天）**
   - YouTube：动态获取/更新 `clientVersion` + `visitorData`（`X-Goog-Visitor-Id`）+ `ANDROID_VR`/`TVHTML5_SIMPLY` 回退 + `SAPISID` 无头 Cookie 核验。
   - X：429 自动回退 `syndication.js`（Googlebot UA）+ `TweetUnavailable` 墓碑错误码区分。
   - Daemon：`createOpStore` 增加 `CACHE_VERSION`；短链展开支持 `v.douyin.com` / `vm.tiktok.com` / `b23.tv`。
2. **第二阶段（大幅降低多站配置门槛，约 2–3 天）**
   - Twitch 匿名 GQL 与 Vimeo 匿名 `_next/viewer` JWT，移除必须手配 API Token 的前置步骤。
   - B 站纯 JS WBI 签名 + 随机 `buvid3`，提供直连关键词搜索与 UP 主空间接口。
   - 抖音 `aweme/v1/web/aweme/detail/` 匿名元信息补全 + `RENDER_DATA` / `__UNIVERSAL_DATA_FOR_REHYDRATION__` 优先解析。
3. **第三阶段（扩展性与生态，按需推进）**
   - PeerTube 任意实例 `og:platform` 探测与 `shortUUID` 放开。
   - 发现模块改造为 `async function*` 惰性翻页 + 通用 `retryWithBackoff`。
   - 可选 `ytDlp.binaryPath` Sidecar 适配层（支持长尾站点点播与强风控降级）。
