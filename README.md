# WatchTogether · Node Classic

**原始 Node / Socket.IO 版本：电脑端解析 X 视频，多端同步观看。**

本分支保存适配 Sites 之前的源码快照，应用代码保持原样；README 与忽略规则已整理。

## 两个版本

| 分支 | 版本 | 后端与通信 | 适合场景 |
| --- | --- | --- | --- |
| [`main`](https://github.com/luoate/watchtogether/tree/main) | Sites 适配版 | Cloudflare Worker + D1 + HTTPS 轮询 | Sites 部署、跨设备使用 |
| [`node-classic`](https://github.com/luoate/watchtogether/tree/node-classic) | 原始 Node 版 | Express + Socket.IO + WebSocket | 本地运行、常驻 Node 服务器 |

两个分支是独立的源码快照。切换版本后请重新安装依赖，并加载对应分支中的 Chrome 扩展。

## 快速开始

```bash
git clone --branch node-classic https://github.com/luoate/watchtogether.git
cd watchtogether
npm ci
npm run dev
```

| 服务 | 默认地址 |
| --- | --- |
| React / Vite 前端 | http://localhost:5173 |
| HTTP API / Socket.IO | http://localhost:8080 |
| 扩展 WebSocket | ws://localhost:8081/agent |

电脑端从 `http://localhost:5173` 打开页面并配对扩展。手机在同一局域网时可访问
`http://电脑局域网IP:5173`；请确保防火墙允许相应端口。

## 功能

- 公开 / 私人房间、邀请链接、加密聊天与播放同步。
- 共享队列、自动连播、上一条 / 下一条、跳转和预取。
- 扩展解析 X 视频、关键词搜索、相关视频与“更多这类”。
- 房主重命名公开房间、销毁房间。
- 全屏、日夜主题和手机播放交互。

> 此快照不包含 Sites 版后来加入的队列管理、倒数 3 条自动补充、本机播放开关等更新。

## 构建与运行

```bash
npm run build
npm start
```

Node 服务会提供 `apps/web/dist` 中的前端。API 默认监听 8080，扩展独立 WebSocket 默认监听 8081。
可通过 `PORT` 和 `AGENT_PORT` 调整后端端口。非默认地址的前端配置参见
[`apps/web/.env.example`](apps/web/.env.example)，修改后需重新构建。

公网部署需要支持常驻 Node 进程的服务器，并配置 HTTPS / WSS、反向代理和扩展的精确域名白名单。
本版本的房间和密文历史只存于内存，服务重启后丢失；不能直接作为 Sites Worker 发布。
`.openai/hosting.json` 是历史站点登记信息，不表示本分支已经完成 Worker 适配。

## 验证

```bash
npm run crypto:check
npm run queue:check
npm run build
```

启动 Node 后端后，可以运行 `npm run m0:check` 和 `npm run m2:check`。
其中部分测试使用模拟 X 返回数据，不能代替真实 Chrome 和视频 CDN 检查。

## 项目结构

```text
apps/server/     Express + Socket.IO + ws 中继
apps/web/        React + Vite 播放器
apps/extension/  Chrome MV3 解析扩展
packages/shared/ 加密与消息协议
scripts/         构建与验证脚本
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
