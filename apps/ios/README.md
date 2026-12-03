# WatchTogether 全原生 iOS 原型

SwiftUI 界面和 AVPlayer，最低部署版本为 iOS 16.3。

## 启动

```zsh
zsh apps/ios/run-on-simulator.zsh
```

可传入模拟器 UDID，省略时使用已启动的设备。首页的「打开离线剧场」使用随 App 打包的两条 H.264/AAC 样片。

## 单人观看与多人房间

App 默认连接 [WatchTogether](https://watchtogether.flaredpond2.chatgpt.site/)，可直接输入已有普通账号登录。用模拟器联调本地后端时，再从项目根目录另开终端启动本地站点。

```zsh
npm run build
npm run dev:sites
```

先在本地 Web 管理入口创建普通账号，再从 App 将地址改为 `http://127.0.0.1:8787` 并登录。登录后点「单人观看 · 推荐」进入推荐剧场，队列和进度保存在当前 App 会话。单人剧场会自动播放有原生地址的视频。多人一起看可以创建房间，也可以浏览房间、粘贴或接受邀请、分享房间。

在房间内可聊天、添加受支持的视频链接以及切换队列。队列已有且可访问的 X 直链用 AVPlayer 播放。仅提供嵌入的来源在剧场中可选片，点击「打开原站」播放。剧场里的「视频源」默认是 X，切换后会记住选择。搜索使用当前视频源，粘贴的完整链接按所属站点解析。电脑端需连接到同一站点。单人通过独立的加密请求找片，多人由房主为当前房间连接电脑端。

进入单人剧场时，X 或混合来源优先从 daemon 的预存队列取最多 4 条 X 视频。预存不足时请求推荐，其他视频源直接按所选来源请求推荐。「自动补片」默认开启，待播不足 4 条时会尝试补齐，可以在「队列」关闭。队列为空时也可以手动获取推荐，或在「队列」粘贴链接交给电脑端解析。

## 播放控件

- 心形按钮收藏或取消收藏当前视频。登录后收藏和关注按账号与 Web 同步，离线剧场的样片收藏留在本机。
- 清屏保留点赞／收藏、关注、退出清屏和靠近底部、避开系统小横条的可拖动细进度条。轻点画面切换播放或暂停，上滑和下滑仍可换片。进度条下方不响应剧场触控。
- 全屏打开原生 AVKit 播放画面，进入和退出复用同一个 AVPlayer。
- 上滑下一条、下滑上一条，也可用底部按钮。聊天和队列从底部打开。

### 预加载

当前视频就绪后，优先让一个静音 AVPlayer 预加载下一条原生视频的开头。下一条无法原生播放时，可准备上一条。切到预加载条目时接管已准备的播放器。切到其他条目、退到后台或收到内存警告时释放预加载资源。相邻卡提前加载封面，画面准备好后切换到视频。

## 资料库

首页和剧场都有「关注列表」和「收藏列表」。在「搜索与关键词」里添加常用关键词，点关键词即可搜索，向左滑可删除。关键词、收藏和关注通过账号加密同步。搜索结果、收藏和观看历史都显示视频封面。点击收藏或观看历史中的视频，直接在单人剧场播放。上下滑按进入时的列表顺序切换，返回时回到原列表。列表播放使用独立队列，自动补片只在首页的推荐剧场运行。没有可用封面的条目显示占位图。观看历史详情保存在本机，已看条目标识同步给账号供推荐过滤。同步失败会保留本机改动，可下拉或点同步按钮重试。

[设计与分阶段验收](../../docs/ios-port-design.md)

## HLS 直连验证

首页底部打开「HLS 直连验证」。在首轮关闭自定义头，在第二轮打开并填入测试源要求的值。每次点「开始新一轮」都会创建新的播放条目。观察播放秒数，拖动进度条，并在「播放诊断」查看错误。该入口直接连媒体服务器，表单值留在本次页面会话。

测试服务器可以直接使用 `scripts/hls-header-fixture.mjs`。以下命令在临时目录生成测试样片，需要本机有 ffmpeg。

```zsh
WT_HLS_DIR=$(mktemp -d)
ffmpeg -stream_loop 2 -i apps/ios/DemoMedia/ocean.mp4 -t 36 \
  -vf fps=24 -c:v libx264 -g 48 -sc_threshold 0 -c:a aac -f hls -hls_time 2 \
  -hls_playlist_type vod -hls_segment_filename "$WT_HLS_DIR/segment%02d.ts" "$WT_HLS_DIR/video.m3u8"
printf '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nvideo.m3u8\n' > "$WT_HLS_DIR/master.m3u8"
node scripts/hls-header-fixture.mjs "$WT_HLS_DIR"
```

模拟器先播放 `http://127.0.0.1:18791/off/master.m3u8`，关闭自定义头，应返回 403。然后播放 `http://127.0.0.1:18791/on/master.m3u8`，开启自定义头，填写 Referer 为 `https://player.example.test/` 和 Origin 为 `https://player.example.test`。服务端应记录主列表、子列表、媒体分片通过校验。拖到尚未加载的位置，再检查后续分片。

真机使用具有受信 TLS 证书的 HTTPS 地址。测试服务器接受可选的证书和私钥路径 `node scripts/hls-header-fixture.mjs "$WT_HLS_DIR" certificate.pem key.pem`。需要从其他设备访问时，可以显式设置 `WT_HLS_TEST_BIND` 为测试服务器的可访问地址。真机播放页只接受 HTTPS。

Referer 和 Origin 的实验路径使用 Apple 未支持的 AVURLAsset 选项。服务器的日志可以确认头是否送达。真实 CDN 的兼容性需要用 iOS 16.3.1 和获授权的流单独测试。

### 在单人剧场播放 daemon 配置的 HLS

将新版 daemon 放到电脑端，参考[配置和部署步骤](../../docs/ios-stream-relay-design.md#仅启用-a-方案)。在 App 的「搜索与关键词」粘贴一个已配置的 HTTPS 播放页链接，点「搜索或解析链接」。等待电脑端解析后，App 会在单人剧场播放。收藏和历史保留播放页地址，下次选中时重新解析。
