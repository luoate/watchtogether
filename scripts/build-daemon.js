// Builds a self-contained copy of the computer service in dist/daemon.
//
// The bundle inlines @wt/shared and @wt/agent-core, so the output folder needs
// no node_modules and no repository checkout. node.exe (or --system-node) plus
// the bundled xapi.js are the only things it needs at runtime.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'dist', 'daemon');
const ENTRY = path.join(ROOT, 'apps', 'daemon', 'bin', 'wt-daemon.js');
const XAPI = path.join(ROOT, 'apps', 'daemon', 'content', 'xapi.js');

const LAUNCHER = `@echo off
setlocal
chcp 65001 >nul
set "DIR=%~dp0"
if exist "%DIR%node.exe" (
  "%DIR%node.exe" "%DIR%wt-daemon.mjs" %*
) else (
  node "%DIR%wt-daemon.mjs" %*
)
exit /b %ERRORLEVEL%
`;

const README = `WatchTogether 电脑端后台服务（绿色版）
=====================================

这个文件夹可以整体复制到任意位置运行，不需要安装 Node.js（已自带
node.exe），也不需要源码仓库。

文件夹内容：
  wt-daemon.cmd   启动入口，下面所有命令都通过它执行
  wt-daemon.mjs   服务本体
  node.exe        Node.js 运行时
  xapi.js         无头浏览器兜底用的页面脚本，必须和 wt-daemon.mjs 放一起


一、第一次使用（只做一次）
--------------------------
1. 打开本文件夹，在地址栏输入 cmd 回车，打开命令行。
2. 执行：

     .\\wt-daemon.cmd init

   按提示填写：
     - 站点地址：浏览器里访问 WatchTogether 的地址，例如
       https://watchtogether.example.com
     - 电脑账号用户名 / 密码：在网页上创建的「电脑端」账号，不是你的 X 账号。
       密码输入时不显示，正常现象。
     - 本地代理地址：能直接访问 X 就留空；需要代理时填例如
       http://127.0.0.1:7890
   然后会问：
     - 「现在弹出浏览器登录 X？」——选 y 会打开一个独立浏览器窗口，
       登录完自动抓取 Cookie 并关闭窗口；选 n 则稍后再用 login-x 登录。
     - 「安装开机自启？」——详见下面第二节。第一次建议先选 n，
       确认前台能正常工作后再装。
3. 看到「初始化完成」即可。配置保存在
     %LOCALAPPDATA%\\WatchTogether\\daemon\\config.json

注意：init 只写配置和验证账号，不会把服务跑起来。


二、启动 / 停止
---------------

方式 A：前台运行（调试用，能看到全部输出）

     .\\wt-daemon.cmd start

  - 看到「本地控制台 http://127.0.0.1:4319」即启动成功。
  - 浏览器打开 http://127.0.0.1:4319 可查看在线状态、房间列表、
    X 登录态，并管理推荐设置。在「各网站配置」选择其他站点后，
    点「登录」在专用窗口完成登录，回到控制台查看结果。下次可点
    「打开并检查登录状态」复用会话。即使尚未配对也可先 start 登录站点。
    配对后到「推荐与房间」修改通用规则，「运行诊断」查看房间和日志。
    在「找片」选择哔哩哔哩或抖音，点「账号首页推荐」即可读取已登录账号推荐页展示的作品。
  - 停止：在这个窗口按 Ctrl+C，等待出现「wt-daemon 已退出」。
  - 关闭这个窗口 = 服务停止。

方式 B：后台运行（长期挂机用）

  先安装登录自启（只需一次）：

     .\\wt-daemon.cmd service install

  它会注册登录自启：有权限时是计划任务 WatchTogetherDaemon（隐藏窗口、
  崩溃后 1 分钟重试）；没有计划任务权限时自动改用「启动文件夹」方式。
  「安装」只登记自启，不会立刻启动服务。用下面这条确认装的是哪种：

     .\\wt-daemon.cmd service status

  安装计划任务时，立即启动一次：

     schtasks /Run /TN WatchTogetherDaemon

  停止正在运行的服务（推荐）：

     .\\wt-daemon.cmd stop

  它会通过本地控制台通知进程先离开所有房间，再正常退出；计划任务
  方式下任务也会随之结束。等待期间 4319 暂时无响应是正常的。

  不要用 schtasks /End /TN WatchTogetherDaemon：它只结束计划任务的
  wscript.exe，node.exe 会变成孤儿继续运行，4319 仍然能打开。启动
  文件夹方式也一样，用上面的 stop 即可。

  如果 stop 提示「未发现运行中的服务」但 4319 仍能打开，说明还有一份
  用 --no-admin 启动的实例（或别的程序占用了该端口）。请在任务管理器
  的「详细信息」里找到命令行含 wt-daemon.mjs 的 node.exe 结束任务。
  不要用 taskkill /IM node.exe，那会把这台机器上所有 Node 程序一起结束。

  取消自启（以后登录不再自动启动）：

     .\\wt-daemon.cmd service uninstall

  查看当前自启方式：

     .\\wt-daemon.cmd service status

方式 B 的注意事项：
  - 任务在登录后延迟 20 秒启动，所以开机后要等一会儿 4319 才有响应。
  - 自启任务用的是本文件夹里 node.exe 和 wt-daemon.mjs 的绝对路径。
    把文件夹移动或改名后，必须在新位置重新执行一次 service install，
    否则登录后会启动失败。
  - 普通权限下安装的是「启动文件夹」方式：会开机自动上线，但进程崩溃后
    不会自动重启。需要崩溃后自动拉起，用管理员身份运行：

        .\\wt-daemon.cmd service install --task

  - 默认没有控制台窗口。要看运行日志，执行第三节的命令。


三、查看状态与日志
------------------

     .\\wt-daemon.cmd status

  会显示站点地址、代理、当前引擎（direct / browser）、浏览器路径、
  Cookie 数量、自启方式、控制台是否在运行、电脑端是否在线与房间数。

日志文件（按天滚动，保留 7 天）：

     %LOCALAPPDATA%\\WatchTogether\\daemon\\logs\\daemon-YYYY-MM-DD.log

  用记事本打开即可，Cookie 与 token 已打码。也可以直接看
  http://127.0.0.1:4319 页面里的「最近 100 行日志」。


四、其余命令
------------

     .\\wt-daemon.cmd login-x        弹出浏览器登录 X，自动保存 Cookie
     .\\wt-daemon.cmd set-cookie     手动导入 X Cookie
     .\\wt-daemon.cmd test-x         测试 X 直连与浏览器兜底引擎
     .\\wt-daemon.cmd stop           停止正在运行的服务（先离开房间再退出）
     .\\wt-daemon.cmd help           查看全部参数

  更新 X 登录态最方便的方式：打开 http://127.0.0.1:4319 ，
  在「X 登录态管理」里点「弹出浏览器登录 X」。


五、常见问题
------------

问：装完 service install，4319 打不开？
答：service install 只登记自启，不启动服务。安装的是计划任务时用
    schtasks /Run /TN WatchTogetherDaemon 立即启动一次，或等下次
    登录后 20 秒自动启动；安装的是启动文件夹方式时，运行一次
    .\\wt-daemon.cmd start（放后台可最小化窗口）。

问：自启装了但一直没跑起来？
答：多半是还没有 init（没有 config.json，start 会立刻退出）。
    先执行 .\\wt-daemon.cmd init，再 schtasks /Run。用
    schtasks /Query /TN WatchTogetherDaemon /V /FO LIST
    看 Last Result，0 表示正常，1 表示进程启动后自行退出。

问：提示「端口 127.0.0.1:4319 已被占用」？
答：同一个电脑账号只能跑一个实例。先确认没有第二个窗口在跑
    .\\wt-daemon.cmd start，或在任务管理器里结束旧的 node.exe。

问：执行了 schtasks /End，为什么 4319 还开着？
答：/End 只结束了计划任务里的 wscript.exe，node.exe 会变成孤儿进程
    继续运行。正确做法是 .\\wt-daemon.cmd stop。如果现在已经成了孤儿
    （stop 提示未发现运行中的服务），在任务管理器里结束命令行含
    wt-daemon.mjs 的 node.exe。

问：日志里出现「检测到休眠或时钟跳跃」？
答：电脑睡眠过。唤醒后会自动重连并重新加入当前房间，无需操作。
    长期挂机请在「电源和电池」里把接通电源时的睡眠设为「从不」。

问：把文件夹挪到别处后就不自动启动了？
答：重新执行一次 .\\wt-daemon.cmd service install。

问：能在别的电脑上用吗？
答：能。复制整个文件夹过去，执行 init 填写那台机器对应的配置即可。
    配置和数据在 %LOCALAPPDATA%\\WatchTogether\\daemon，不随文件夹走。
`;

function copyNode(exePath) {
  fs.copyFileSync(exePath, path.join(OUT_DIR, 'node.exe'));
  return 'node.exe';
}

async function main() {
  const args = new Set(process.argv.slice(2));
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const result = await esbuild.build({
    entryPoints: [ENTRY],
    outfile: path.join(OUT_DIR, 'wt-daemon.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    splitting: false,
    sourcemap: false,
    legalComments: 'none',
    logLevel: 'warning',
  });
  if (result.warnings.length) {
    for (const warning of result.warnings) process.stderr.write(`${warning.text}\n`);
  }

  fs.copyFileSync(XAPI, path.join(OUT_DIR, 'xapi.js'));
  fs.copyFileSync(path.join(ROOT, 'apps', 'daemon', 'THIRD_PARTY_NOTICES.md'), path.join(OUT_DIR, 'THIRD_PARTY_NOTICES.md'));
  fs.writeFileSync(path.join(OUT_DIR, 'wt-daemon.cmd'), LAUNCHER.replace(/\n/g, '\r\n'));
  // A BOM keeps Notepad and PowerShell 5.1 from reading the Chinese text as
  // the OEM code page.
  fs.writeFileSync(path.join(OUT_DIR, 'README.txt'), `﻿${README.replace(/\n/g, '\r\n')}`);

  const vendorNode = !args.has('--system-node');
  if (vendorNode) copyNode(process.execPath);

  const size = fs.statSync(path.join(OUT_DIR, 'wt-daemon.mjs')).size;
  process.stdout.write(`输出目录 ${path.relative(ROOT, OUT_DIR)}\n`);
  process.stdout.write(`  wt-daemon.mjs  ${(size / 1024).toFixed(1)} KB\n`);
  process.stdout.write(`  xapi.js        ${(fs.statSync(XAPI).size / 1024).toFixed(1)} KB\n`);
  if (vendorNode) process.stdout.write('  node.exe       已内置\n');
  else process.stdout.write('  node.exe       未内置（使用系统 Node）\n');
  process.stdout.write('  用法  wt-daemon.cmd init\n');
}

main().catch((error) => {
  process.stderr.write(`daemon 打包失败：${error?.stack || error}\n`);
  process.exit(1);
});
