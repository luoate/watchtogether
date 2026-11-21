#!/usr/bin/env node
// wt-daemon command line.
//
// Phase 1 commands exercise the X engines without the room service:
//   login-x     capture an X session from a temporary Edge/Chrome window
//   set-cookie  import cookies from a file, an argument or stdin
//   test-x      check the direct engine and the headless fallback separately
//   status      show local configuration and engine state
//   start       foreground process that keeps the engines warm

import fs from 'node:fs';
import path from 'node:path';

import { CookieJar } from '../src/cookie-jar.js';
import { createTransport } from '../src/http-transport.js';
import { createLogger } from '../src/logger.js';
import { createStorage } from '../src/storage.js';
import { createOpStore, XDirectProvider } from '../src/x-direct.js';
import { XBrowserProvider } from '../src/x-browser.js';
import { HybridXProvider } from '../src/x-hybrid.js';
import { runLoginHelper } from '../src/x-login.js';
import { findBrowserPath } from '../src/cdp-client.js';
import { loadConfig, resolveDataDir } from '../src/config.js';
import { errorCode, errorMessage, XError } from '../src/x-errors.js';

const USAGE = `wt-daemon — WatchTogether 电脑端后台服务

用法:
  wt-daemon login-x [--timeout 300]           弹出 Chrome/Edge 登录 X，保存 Cookie 后关闭
  wt-daemon set-cookie [file] [--text <cookies>]  导入 X Cookie（键值对 / Header / JSON / cookies.txt）
  wt-daemon test-x [tweetId] [--query <词>] [--handle <名>]
                                              分别测试直连与浏览器兜底引擎
  wt-daemon status [--check]                  查看配置、Cookie 与引擎状态
  wt-daemon start [--once]                    启动房间服务（电脑端上线并保持在线）

通用参数:
  --data-dir <dir>   数据目录（默认 %LOCALAPPDATA%\\WatchTogether\\daemon）
  --username <账号>  电脑账号用户名（也可写 config.json 的 account.username）
  --password <密码>  电脑账号密码（也可写 config.json 的 account.password）
  --computer-token <token>  直接使用已签发的电脑账号 token
  --mode <auto|direct|browser>  覆盖本次运行的引擎模式
  --json             以 JSON 输出（日志写入文件，不打印）
  --verbose          输出调试日志
  --skip-direct      跳过直连引擎测试
  --skip-browser     跳过浏览器兜底测试
`;

function parseArgs(argv) {
  const flags = { positional: [] };
  const withValue = new Set([
    '--data-dir', '--mode', '--query', '--handle', '--tweet', '--timeout', '--text',
    '--username', '--password', '--computer-token',
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') flags.json = true;
    else if (arg === '--verbose' || arg === '-v') flags.verbose = true;
    else if (arg === '--skip-direct') flags.skipDirect = true;
    else if (arg === '--skip-browser') flags.skipBrowser = true;
    else if (arg === '--check') flags.check = true;
    else if (arg === '--once') flags.once = true;
    else if (arg === '--help' || arg === '-h') flags.help = true;
    else if (withValue.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} 缺少参数`);
      i += 1;
      const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      flags[key] = value;
    } else if (arg.startsWith('--') && arg.includes('=')) {
      const index = arg.indexOf('=');
      const key = arg.slice(2, index).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      flags[key] = arg.slice(index + 1);
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数：${arg}`);
    } else {
      flags.positional.push(arg);
    }
  }
  return flags;
}

function createRuntime(flags) {
  const dataDir = flags.dataDir
    ? path.resolve(flags.dataDir)
    : resolveDataDir({ argv: process.argv.slice(2) });
  fs.mkdirSync(dataDir, { recursive: true });

  const config = loadConfig(dataDir);
  if (flags.mode) {
    if (!['auto', 'direct', 'browser'].includes(flags.mode)) {
      throw new Error(`--mode 只能是 auto、direct 或 browser，收到 ${flags.mode}`);
    }
    config.x.mode = flags.mode;
  }
  // Explicit CLI values win over both the file and the environment.
  if (flags.username !== undefined) config.account.username = String(flags.username).trim();
  if (flags.password !== undefined) config.account.password = String(flags.password);
  if (flags.computerToken !== undefined) config.computerToken = String(flags.computerToken).trim();

  const logger = createLogger({
    dataDir,
    level: flags.verbose ? 'debug' : config.log.level,
    keepDays: config.log.keepDays,
    stdout: !flags.json,
  });
  const storage = createStorage({ dataDir, logger });
  const cookies = new CookieJar({
    filePath: path.join(dataDir, 'x-cookies.json'),
    logger,
  }).load();
  const transport = createTransport({ logger });
  const direct = new XDirectProvider({
    config,
    logger,
    cookies,
    transport,
    opStore: createOpStore(storage.local),
  });
  const browser = new XBrowserProvider({ config, logger, cookies, dataDir });
  const hybrid = new HybridXProvider({ config, logger, direct, browser });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await hybrid.close().catch(() => {});
    try {
      cookies.flushSync();
    } catch (error) {
      logger.error('无法写入 Cookie 文件', { message: error?.message });
    }
    storage.flush();
    logger.close();
  };

  return { dataDir, config, logger, storage, cookies, transport, direct, browser, hybrid, close };
}

function proxyLabel(config) {
  if (!config.proxy.url) return '未启用';
  try {
    const url = new URL(config.proxy.url);
    return `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ''}（${config.proxy.scope}）`;
  } catch {
    return '配置无效';
  }
}

function print(flags, text) {
  if (!flags.json) process.stdout.write(`${text}\n`);
}

function summarizeValue(value) {
  if (!value) return '';
  if (Array.isArray(value.items)) {
    return `items=${value.items.length} cursor=${value.cursor ? '有' : '无'}`;
  }
  if (value.id) {
    return `id=${value.id} @${value.screenName || '?'} 视频=${value.video?.url ? '有' : '无'}`;
  }
  if (typeof value.ok === 'boolean') {
    const parts = [`engine=${value.engine || '?'}`, `登录=${value.loggedIn ? '是' : '否'}`];
    if (value.screenName) parts.push(`账号=${value.screenName}`);
    if (!value.ok && value.reason) parts.push(`原因=${value.reason}`);
    return parts.join(' ');
  }
  return '';
}

function stepLine(step) {
  const status = step.ok ? 'ok  ' : 'FAIL';
  const detail = step.ok ? step.summary : `${step.code}: ${step.error}`;
  return `  [${status}] ${step.name.padEnd(13)} ${String(step.ms).padStart(5)}ms  ${detail || ''}`.trimEnd();
}

async function runEngineTest(engine, provider, { tweetId, query, handle }) {
  const report = { engine, ok: false, steps: [] };
  const run = async (name, task) => {
    const started = Date.now();
    try {
      const value = await task();
      const step = { name, ok: true, ms: Date.now() - started, summary: summarizeValue(value) };
      report.steps.push(step);
      return value;
    } catch (error) {
      report.steps.push({
        name,
        ok: false,
        ms: Date.now() - started,
        code: errorCode(error),
        error: errorMessage(error),
      });
      return null;
    }
  };

  await run('health', async () => {
    const value = await provider.healthCheck({ freshShell: true });
    if (value && value.ok === false) {
      throw new XError(value.code || 'health_failed', value.reason || '健康检查失败');
    }
    return value;
  });
  let item = null;
  if (tweetId) item = await run('fetchTweet', () => provider.fetchTweet({ tweetId }));
  const seedId = item?.id || tweetId;
  if (seedId) {
    await run('fetchRelated', () => provider.fetchRelated({
      seedId,
      seedHandle: item?.screenName || '',
      cursor: '',
    }));
  }
  await run('searchVideos', () => provider.searchVideos({ query, cursor: '', product: 'Top' }));
  const screenName = handle || item?.screenName;
  if (screenName) await run('userMedia', () => provider.userMedia({ handle: screenName, cursor: '' }));

  report.ok = report.steps.length > 0 && report.steps.every((step) => step.ok);
  return report;
}

async function commandTestX(flags, runtime) {
  const { config, cookies, direct, browser } = runtime;
  const tweetId = flags.tweet || flags.positional[1] || '';
  if (tweetId && !/^\d{5,25}$/.test(tweetId)) {
    throw new Error(`推文 ID 无效：${tweetId}`);
  }
  const query = flags.query || 'video';
  const handle = flags.handle || '';

  print(flags, 'X 引擎自检');
  print(flags, `  数据目录  ${runtime.dataDir}`);
  print(flags, `  模式      ${config.x.mode}`);
  print(flags, `  代理      ${proxyLabel(config)}`);
  print(flags, `  Cookie    ${cookies.count()} 个（${cookies.hasLogin() ? '已登录' : '未登录'}）`);
  if (!cookies.hasLogin()) {
    print(flags, '  提示      尚未检测到 auth_token + ct0，请先运行 wt-daemon login-x 或 set-cookie');
  }

  const output = {
    dataDir: runtime.dataDir,
    mode: config.x.mode,
    cookies: cookies.snapshot(),
    direct: null,
    browser: null,
  };

  if (!flags.skipDirect) {
    output.direct = await runEngineTest('direct', direct, { tweetId, query, handle });
    print(flags, '\n[直连引擎 · 纯 Node]');
    for (const step of output.direct.steps) print(flags, stepLine(step));
    print(flags, `  直连结果：${output.direct.ok ? '通过' : '未通过'}`);
  }

  const browserPath = findBrowserPath(config.x.browserPath);
  if (!flags.skipBrowser && config.x.mode !== 'direct' && browserPath) {
    output.browser = await runEngineTest('browser', browser, { tweetId, query, handle });
    print(flags, `\n[兜底引擎 · 无头 ${path.basename(browserPath)}]`);
    for (const step of output.browser.steps) print(flags, stepLine(step));
    print(flags, `  兜底结果：${output.browser.ok ? '通过' : '未通过'}`);
    await browser.close();
  } else if (!flags.skipBrowser && config.x.mode !== 'direct') {
    print(flags, '\n[兜底引擎] 跳过：未找到系统 Edge/Chrome，可在配置中填写 x.browserPath');
    output.browser = { skipped: 'browser_missing' };
  }

  if (flags.json) process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);

  const directOk = flags.skipDirect || output.direct?.ok;
  const browserOk = flags.skipBrowser || config.x.mode === 'direct'
    || output.browser?.ok !== false
    || output.browser?.skipped === 'browser_missing';
  return directOk && browserOk ? 0 : 1;
}

async function commandLoginX(flags, runtime) {
  const { config, cookies, direct } = runtime;
  const timeoutMs = flags.timeout ? Math.max(30, Number(flags.timeout)) * 1000 : undefined;
  print(flags, '正在打开浏览器，请在弹出的窗口中登录 X…');

  const result = await runLoginHelper({
    config,
    cookies,
    dataDir: runtime.dataDir,
    logger: runtime.logger,
    timeoutMs,
    onStatus: (message) => print(flags, `  ${message}`),
  });

  print(flags, `\nCookie 已保存：${result.cookies} 个（${result.login ? 'auth_token + ct0 已就绪' : '登录态不完整'}）`);
  print(flags, `  登录窗口配置 ${result.profileDir}`);

  let account = null;
  if (result.login) {
    try {
      account = await direct.accountCheck();
    } catch (error) {
      print(flags, `  登录校验失败：${errorCode(error)} ${errorMessage(error)}`);
    }
  }
  if (account) {
    print(flags, account.screenName
      ? `  登录校验通过，账号 @${account.screenName}`
      : '  登录校验返回了结果，但未取到账号名');
  }
  if (flags.json) {
    process.stdout.write(`${JSON.stringify({
      ok: true,
      verified: Boolean(account && !account.inconclusive),
      cookies: result.cookies,
      login: result.login,
      screenName: account?.screenName || '',
    }, null, 2)}\n`);
  }
  return 0;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function commandSetCookie(flags, runtime) {
  const { cookies } = runtime;
  let input = flags.text;
  const file = flags.positional[1];
  if (!input && file) input = fs.readFileSync(file, 'utf8');
  if (!input && !process.stdin.isTTY) input = await readStdin();
  if (!input) {
    throw new Error('没有可导入的 Cookie：请传入文件路径、使用 --text，或从标准输入管道传入');
  }

  const result = cookies.import(input);
  cookies.flushSync();
  print(flags, `已导入 Cookie：接受 ${result.accepted}/${result.total}（格式 ${result.format}）`);
  print(flags, `  当前共 ${cookies.count()} 个，登录态${cookies.hasLogin() ? '完整' : '不完整（需要 auth_token 与 ct0）'}`);
  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ format: result.format, accepted: result.accepted, total: result.total, cookies: cookies.snapshot() }, null, 2)}\n`);
  }
  return result.accepted > 0 ? 0 : 1;
}

async function commandStatus(flags, runtime) {
  const { config, cookies, direct, hybrid } = runtime;
  const status = {
    dataDir: runtime.dataDir,
    node: process.version,
    config: {
      serverUrl: config.serverUrl,
      proxy: proxyLabel(config),
      xMode: config.x.mode,
      browser: findBrowserPath(config.x.browserPath) || '未找到',
      browserIdleMs: config.x.browserIdleMs,
      adminHttp: config.adminHttp.enabled ? `${config.adminHttp.host}:${config.adminHttp.port}` : '关闭',
    },
    cookies: cookies.snapshot(),
    direct: direct.engineState(),
    hybrid: hybrid.state(),
  };

  if (flags.check) status.health = await hybrid.healthCheck();

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return 0;
  }

  print(flags, `数据目录  ${status.dataDir}`);
  print(flags, `Node      ${status.node}`);
  print(flags, `站点      ${config.serverUrl || '未配置（阶段 2 需要）'}`);
  print(flags, `代理      ${status.config.proxy}`);
  print(flags, `引擎模式  ${config.x.mode}（当前 ${hybrid.state().engine}）`);
  print(flags, `浏览器    ${status.config.browser}`);
  print(flags, `Cookie    ${cookies.count()} 个，登录态${cookies.hasLogin() ? '完整' : '不完整'}`);
  if (cookies.hasLogin()) print(flags, `  Cookie 名 ${cookies.names().join(', ')}`);
  if (status.health) {
    print(flags, `健康检查  ${status.health.ok ? '通过' : '失败'}`
      + `（${status.health.engine || '?'}${status.health.code ? `, ${status.health.code}` : ''}`
      + `${status.health.screenName ? `, @${status.health.screenName}` : ''}）`);
  }
  return 0;
}

async function commandStart(flags, runtime) {
  const { config, cookies, hybrid, storage } = runtime;
  runtime.logger.info('wt-daemon 启动', {
    dataDir: runtime.dataDir,
    serverUrl: config.serverUrl,
    mode: config.x.mode,
    cookies: cookies.count(),
    login: cookies.hasLogin(),
  });
  if (!cookies.hasLogin()) {
    runtime.logger.warn('尚未登录 X：运行 wt-daemon login-x 或 set-cookie 后再开始服务');
  }
  if (!config.serverUrl) {
    throw new Error('未配置站点地址：请在 config.json 填写 serverUrl，或设置 WT_SERVER_URL');
  }

  const health = await hybrid.healthCheck();
  runtime.logger.info(health.ok ? 'X 引擎可用' : 'X 引擎当前不可用', {
    engine: health.engine,
    screenName: health.screenName || '',
    code: health.code || '',
    reason: health.reason || '',
  });

  // Loaded on demand: only `start` needs the room service, and keeping it out
  // of the top-level imports keeps the engine-only commands independent.
  const { startRoomService } = await import('../src/index.js');
  const service = await startRoomService({
    config,
    storage,
    xProvider: hybrid,
    logger: runtime.logger,
  });

  const finish = async () => {
    runtime.logger.info('正在退出：先离开所有房间');
    await service.stop();
    runtime.logger.info('wt-daemon 已退出');
  };

  if (flags.once) {
    const online = await service.controller.waitForOnline(12_000);
    const state = await service.controller.computerState();
    runtime.logger.info(online ? '电脑端在线' : '电脑端未上线', {
      keyId: state.keyId,
      rooms: state.rooms.length,
      error: state.error || '',
    });
    await finish();
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({
        online,
        keyId: state.keyId,
        rooms: state.rooms,
        health,
      }, null, 2)}\n`);
    }
    return online ? 0 : 1;
  }

  if (!flags.json) {
    print(flags, `电脑端已登记（keyId ${service.keyId}），正在服务站点 ${config.serverUrl}`);
    print(flags, '按 Ctrl+C 退出');
  }

  // The controller unrefs its poll timer and a pending promise does not keep
  // Node alive, so hold the event loop open until a signal arrives.
  const keepAlive = setInterval(() => {}, 60_000);
  let reason;
  try {
    reason = await new Promise((resolve) => {
      const stop = (signal) => {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        resolve(signal);
      };
      process.on('SIGINT', () => stop('SIGINT'));
      process.on('SIGTERM', () => stop('SIGTERM'));
    });
  } finally {
    clearInterval(keepAlive);
  }
  runtime.logger.info('收到退出信号', { signal: reason });
  await finish();
  return 0;
}

async function main() {
  let flags;
  try {
    flags = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${USAGE}`);
    return 2;
  }

  const command = flags.positional[0] || (flags.help ? 'help' : '');
  if (!command || command === 'help') {
    process.stdout.write(USAGE);
    return command === 'help' ? 0 : 2;
  }
  if (command === 'service') {
    process.stderr.write('service install/uninstall 将在阶段 3 提供\n');
    return 2;
  }
  if (command === 'init') {
    process.stderr.write('init 将在阶段 2（接入站点与电脑账号）后提供；当前请用 set-cookie 或 login-x\n');
    return 2;
  }
  if (!['login-x', 'set-cookie', 'test-x', 'status', 'start'].includes(command)) {
    process.stderr.write(`未知命令：${command}\n\n${USAGE}`);
    return 2;
  }

  let runtime;
  try {
    runtime = createRuntime(flags);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }

  let code = 1;
  try {
    if (command === 'login-x') code = await commandLoginX(flags, runtime);
    else if (command === 'set-cookie') code = await commandSetCookie(flags, runtime);
    else if (command === 'test-x') code = await commandTestX(flags, runtime);
    else if (command === 'status') code = await commandStatus(flags, runtime);
    else if (command === 'start') code = await commandStart(flags, runtime);
  } catch (error) {
    runtime.logger.error(`${command} 失败`, { code: errorCode(error), message: errorMessage(error) });
    if (!flags.json) process.stderr.write(`${errorCode(error)}: ${errorMessage(error)}\n`);
    code = 1;
  } finally {
    await runtime.close();
  }
  return code;
}

process.exitCode = await main();
