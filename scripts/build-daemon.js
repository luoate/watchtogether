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
const XAPI = path.join(ROOT, 'apps', 'extension', 'content', 'xapi.js');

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

这个文件夹里的文件可以整体复制到任意位置运行，不需要安装 Node.js
（已自带 node.exe），也不需要源码仓库。

常用命令（在本文件夹打开终端后执行，或把 wt-daemon.cmd 拖进终端）：

  wt-daemon.cmd init      首次配置：站点地址、电脑账号、代理，并保存登录凭据
  wt-daemon.cmd start     前台启动服务；本地控制台 http://127.0.0.1:4319
  wt-daemon.cmd status    查看配置、Cookie、引擎与控制台状态
  wt-daemon.cmd login-x   弹出浏览器登录 X，自动保存 Cookie
  wt-daemon.cmd set-cookie  手动导入 X Cookie
  wt-daemon.cmd test-x    测试 X 直连与浏览器兜底引擎
  wt-daemon.cmd service install    登录 Windows 后自动启动
  wt-daemon.cmd service status     查看自启方式
  wt-daemon.cmd service uninstall  取消自动启动

说明：
- 配置和数据保存在 %LOCALAPPDATA%\\WatchTogether\\daemon，与本文件夹无关；
  移动或删除本文件夹后，重新复制回来即可继续用原来的配置。
- 同一个电脑账号同时只能运行一个实例；重复启动会提示控制台端口被占用。
- 开机自启用的是本文件夹里的 node.exe 和 wt-daemon.mjs。移动文件夹后，
  请在新的位置重新执行一次 service install。
- 需要崩溃后自动拉起时，用管理员身份运行：
    wt-daemon.cmd service install --task
  普通权限下会自动改用「启动文件夹」方式（能开机上线，不自动重启）。
- xapi.js 是无头浏览器兜底引擎用到的页面脚本，必须和 wt-daemon.mjs 放在一起。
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
  fs.writeFileSync(path.join(OUT_DIR, 'wt-daemon.cmd'), LAUNCHER.replace(/\n/g, '\r\n'));
  fs.writeFileSync(path.join(OUT_DIR, 'README.txt'), README.replace(/\n/g, '\r\n'));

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
