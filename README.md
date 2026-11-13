# WatchTogether

**和朋友同步观看 X 视频：共享队列、加密聊天、电脑端扩展解析。**

当前分支是 **Sites 适配版**，采用 React + Vite、Cloudflare Worker 和 D1。

## 两个版本

| 分支 | 版本 | 后端与通信 | 适合场景 |
| --- | --- | --- | --- |
| [`main`](https://github.com/luoate/watchtogether/tree/main) | Sites 适配版 | Cloudflare Worker + D1 + HTTPS 轮询 | Sites 部署、跨设备使用 |
| [`node-classic`](https://github.com/luoate/watchtogether/tree/node-classic) | 原始 Node 版 | Express + Socket.IO + WebSocket | 本地运行、常驻 Node 服务器 |

两个分支是独立的源码快照。切换版本后请重新安装依赖，并加载对应分支中的 Chrome 扩展。

## 当前版本功能

- 公开 / 私人房间、邀请链接、房主改名和销毁房间。
- 视频同步、上一条 / 下一条、全屏与手机交互。
- 队列管理：移到下一条、上下移动、删除、清理已播、清空待播；操作同步到所有端。
- 搜索和“随便看看”结果优先排到下一条，不打断当前视频。
- 播放到最后 3 条时自动补充推荐；“更多这类”插在当前视频后面。
- 电脑端可关闭本机视频播放，继续解析和同步；其他设备不受影响。
- 左上角 Logo 返回主页；本机退出不会销毁房间。

## 快速开始

```bash
git clone https://github.com/luoate/watchtogether.git
cd watchtogether
npm ci
npm run build
npm run dev:sites
```

打开 **http://127.0.0.1:8787**。本地预览使用 SQLite，数据存放在已忽略的 `.sites-local/`。
浏览器先选择电脑端并连接扩展，再创建或加入房间。

### 保留的 Node 开发模式

```bash
npm run dev
```

前端为 `http://localhost:5173`，API / Socket.IO 为 `http://localhost:8080`，扩展 WebSocket 为 `ws://localhost:8081/agent`。
Node 服务的前端构建使用 `npm run build:web`；`npm run build` 专门生成 Sites Worker 产物。

## 部署到 Sites

当前站点：**https://watchtogether.flaredpond2.chatgpt.site**（公开访问，无需 ChatGPT 登录）。

- `.openai/hosting.json` 保留现有站点 ID，并声明 D1 绑定 `DB`。
- `npm run build` 生成 `dist/server/index.js`，其中包含前端静态资源。
- `drizzle/` 中保存数据库迁移，发布时由 Sites 应用。
- 源码需要先推送到 Sites 自身的源码仓库，再保存和部署对应版本。
- **推送到 GitHub 不会自动更新 Sites**；此仓库用于源码版本管理。
- 更换域名后运行 `node scripts/configure-extension-origin.js https://你的站点域名`，重新加载扩展。

详见 [Sites 部署说明](SITES-DEPLOYMENT.md)。

## 验证

```bash
npm run queue:check
npm run crypto:check
npm run sites:check
node scripts/playback-clock-check.js
npm run build
```

测试覆盖队列编辑与排序、自动补充边界、加密互通、D1 SQL、HTTP 消息通道和断线恢复。
真实 Chrome 中的扩展登录、X 接口及视频播放仍需要手动检查。

## 项目结构

```text
apps/web/        React 播放器、队列、发现与房间界面
apps/extension/ Chrome MV3 解析扩展
apps/server/    保留的 Node / Socket.IO 后端
packages/shared/ 加密、协议与 HTTPS 轮询通道
worker/         Sites API 与 D1 访问
drizzle/        数据库迁移
scripts/        构建、本地预览与验证脚本
```

## 工作方式

```text
电脑端 Chrome（已登录 X）
        │ 扩展解析视频、搜索和相关视频
        ▼
   加密的房间消息 ←→ 中继服务 ←→ 其他浏览器 / 手机
        │                         │
        └────── 直接访问 X 视频 CDN ─┘
```

- 电脑端扩展从已登录的 X 标签页获取视频、关键词搜索和相关视频列表。
- 浏览器之间同步播放状态、共享队列和聊天；房间最多 3 位参与者。
- 消息使用 AES-256-GCM 加密，服务端中继密文；视频由观看设备直接从 X CDN 加载。
- 私人房间使用邀请链接中的 `#k=` 密钥；公开房间的密钥由房间号推导，内容不保密。

## 环境要求

- Node.js 22.13+ 与 npm。
- 电脑端使用 Chrome / Edge，并加载项目中的 MV3 扩展。
- 电脑端打开并登录 `https://x.com`；每台观看设备都需要能访问 X 的视频 CDN。

> Windows PowerShell 如阻止 `npm.ps1`，请把命令中的 `npm` 换成 `npm.cmd`。

## Chrome 扩展

1. 打开 `chrome://extensions`，启用开发者模式。
2. 选择“加载已解压的扩展程序”，加载 `apps/extension`。
3. 打开并登录 X；安装或更新扩展后，刷新已有的 X 标签页。
4. 在 WatchTogether 中选择“电脑端”，填写扩展 ID 并配对。
5. 其他设备通过邀请链接进入同一个房间。

手机首次播放通常需要一次触摸，以满足浏览器的自动播放限制。

## 推荐列表的来源

“补充推荐”和“更多这类”使用 X 的 `ImmersiveMedia` 相关视频接口；搜索使用 `SearchTimeline`。
项目没有独立的内容推荐模型。结果会过滤无效视频、种子自身和重复项，每批最多 12 条。
X 接口、登录状态、媒体设置或限流可能影响返回结果。

## 隐私与使用边界

- 不要提交 `.env.local`、房间密钥、登录 cookies 或 API 凭据。
- 服务端不代理视频流，因此电脑能播放不代表手机网络也能访问视频 CDN。
- 扩展使用的是 X 页面接口，不是稳定的公开 API；接口变化可能需要维护。
- 本仓库没有声明开源许可证；发布为私有仓库不代表授予公开使用或再分发许可。
