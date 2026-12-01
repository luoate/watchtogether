#!/usr/bin/env node
// wt-daemon command line.
//
//   init        write config.json, verify the computer account, optionally log
//               in to X and register the Windows autostart task
//   login-x     capture an X session from a temporary Edge/Chrome window
//   set-cookie  import cookies from a file, an argument or stdin
//   test-x      check the direct engine and the headless fallback separately
//   status      show local configuration, engine state and the live console
//   start       foreground room service plus the loopback control console
//   stop        ask the running instance to leave its rooms and exit
//   service     install / uninstall / status of the Windows logon task

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { CookieJar } from '../src/cookie-jar.js';
import { createTransport } from '../src/http-transport.js';
import { createProxiedFetch } from '../src/proxied-fetch.js';
import { createLogger } from '../src/logger.js';
import { createStorage } from '../src/storage.js';
import { createOpStore, XDirectProvider } from '../src/x-direct.js';
import { XBrowserProvider } from '../src/x-browser.js';
import { HybridXProvider } from '../src/x-hybrid.js';
import { runLoginHelper } from '../src/x-login.js';
import { findBrowserPath } from '../src/cdp-client.js';
import { createSiteSessions } from '../src/site-session.js';
import { createComputerController } from '../../../packages/agent-core/src/index.js';
import {
  DEFAULT_CONFIG,
  applyConfigPatch,
  loadConfig,
  redactConfigForAdmin,
  resetConfigToDefaults,
  resolveDataDir,
  restartRequiredFields,
  saveConfig,
} from '../src/config.js';
import { errorCode, errorMessage, XError } from '../src/x-errors.js';
import { startAdminServer } from '../src/admin-http.js';
import { createClockWatch } from '../src/clock-watch.js';
import { createMemoryProbe } from '../src/process-info.js';
import {
  installService,
  serviceStatus,
  uninstallService,
  TASK_NAME,
} from '../src/service.js';

const SCRIPT_PATH = fileURLToPath(import.meta.url);

const USAGE = `wt-daemon — WatchTogether 电脑端后台服务

用法:
  wt-daemon init [--server-url <地址>] [--username <账号>] [--password <密码>]
                 [--proxy <地址>] [--login-x] [--install-service]
                                              初始化配置、验证电脑账号（交互式补全缺失项）
  wt-daemon login-x [--timeout 300]           弹出 Chrome/Edge 登录 X，保存 Cookie 后关闭
  wt-daemon set-cookie [file] [--text <cookies>]  导入 X Cookie（键值对 / Header / JSON / cookies.txt）
  wt-daemon test-x [tweetId] [--query <词>] [--handle <名>]
                                              分别测试直连与浏览器兜底引擎
  wt-daemon status [--check]                  查看配置、Cookie、引擎与控制台状态
  wt-daemon start [--once] [--no-admin]       启动房间服务与本地控制台（127.0.0.1:4319）
  wt-daemon stop                              停止本机正在运行的服务（经由本地控制台，先离开房间再退出）
  wt-daemon service install|uninstall|status  注册/卸载 Windows 登录自启任务（${TASK_NAME}）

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
  --no-admin         本次启动不开启本地控制台（该实例无法用 stop 停止，请在窗口按 Ctrl+C）
  --no-login         初始化时不询问登录 X
  --no-service       初始化时不询问安装开机自启
`;

function parseArgs(argv) {
  const flags = { positional: [] };
  const withValue = new Set([
    '--data-dir', '--mode', '--query', '--handle', '--tweet', '--timeout', '--text',
    '--username', '--password', '--computer-token', '--server-url', '--proxy',
    '--proxy-scope', '--admin-port',
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') flags.json = true;
    else if (arg === '--verbose' || arg === '-v') flags.verbose = true;
    else if (arg === '--skip-direct') flags.skipDirect = true;
    else if (arg === '--skip-browser') flags.skipBrowser = true;
    else if (arg === '--check') flags.check = true;
    else if (arg === '--once') flags.once = true;
    else if (arg === '--no-admin') flags.noAdmin = true;
    else if (arg === '--no-login') flags.noLogin = true;
    else if (arg === '--no-service') flags.noService = true;
    else if (arg === '--login-x') flags.loginX = true;
    else if (arg === '--install-service') flags.installService = true;
    else if (arg === '--startup') flags.startup = true;
    else if (arg === '--task') flags.task = true;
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

function createPrompter() {
  const output = process.stdout;
  const rl = readline.createInterface({ input: process.stdin, output });
  let closed = false;
  const close = () => {
    if (!closed) {
      closed = true;
      rl.close();
    }
  };
  const ask = (text) => new Promise((resolve) => {
    rl.question(text, (answer) => resolve(String(answer || '').trim()));
  });
  const hidden = (text) => new Promise((resolve) => {
    // readline echoes every character; mute its writer while the password is
    // typed and restore it before printing the next line.
    const original = rl._writeToOutput;
    rl._writeToOutput = () => {};
    output.write(text);
    rl.question('', (answer) => {
      rl._writeToOutput = original;
      output.write('\n');
      resolve(String(answer || ''));
    });
  });
  const confirm = async (text, fallback = true) => {
    const answer = (await ask(text)).toLowerCase();
    if (!answer) return fallback;
    return ['y', 'yes', '是'].includes(answer);
  };
  return { ask, hidden, confirm, close };
}

async function pingServer(serverUrl, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(new URL('/api/health', serverUrl), {
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return { ok: false, reason: `HTTP ${response.status}` };
    const data = await response.json().catch(() => ({}));
    return { ok: data?.ok !== false, reason: data?.error || '', data };
  } catch (error) {
    return { ok: false, reason: String(error?.message || error) };
  }
}

async function fetchAdminState(config) {
  if (!config.adminHttp.enabled) return null;
  const host = config.adminHttp.host === 'localhost' ? '127.0.0.1' : config.adminHttp.host;
  try {
    const response = await fetch(`http://${host}:${config.adminHttp.port}/api/state`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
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

async function commandInit(flags, runtime) {
  const { config, dataDir, storage } = runtime;
  const interactive = Boolean(process.stdin.isTTY) && !flags.json;
  const prompter = interactive ? createPrompter() : null;
  const ask = async (label, current = '') => {
    const answer = await prompter.ask(`${label}${current ? ` [${current}]` : ''}：`);
    return answer || current;
  };

  const report = {
    serverUrl: '',
    account: '',
    tokenStored: false,
    health: null,
    xLogin: null,
    service: null,
    ok: false,
  };

  try {
    let serverUrl = flags.serverUrl !== undefined ? String(flags.serverUrl) : config.serverUrl;
    if (!serverUrl) {
      if (!interactive) throw new Error('缺少站点地址：请传 --server-url <https://…>');
      serverUrl = await ask('站点地址（例如 https://watchtogether.example.com）');
    }
    serverUrl = serverUrl.trim().replace(/\/+$/, '');
    let parsed = null;
    try {
      parsed = new URL(serverUrl);
    } catch {
      parsed = null;
    }
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error(`站点地址无效：${serverUrl || '(空)'}`);
    }

    let username = flags.username !== undefined ? String(flags.username).trim() : config.account.username;
    if (!username) {
      if (!interactive) throw new Error('缺少电脑账号用户名：请传 --username');
      username = await ask('电脑账号用户名');
    }
    let password = flags.password !== undefined ? String(flags.password) : config.account.password;
    if (!password) {
      if (!interactive) throw new Error('缺少电脑账号密码：请传 --password');
      password = process.stdin.isTTY ? await prompter.hidden('电脑账号密码：') : await prompter.ask('电脑账号密码：');
    }

    let proxyUrl = flags.proxy !== undefined ? String(flags.proxy).trim() : config.proxy.url;
    if (interactive && flags.proxy === undefined) {
      proxyUrl = await ask('本地代理地址（留空表示直连 X）', config.proxy.url);
    }
    if (proxyUrl) {
      try {
        new URL(proxyUrl);
      } catch {
        throw new Error(`代理地址无效：${proxyUrl}`);
      }
    }

    const saved = saveConfig(dataDir, {
      ...config,
      serverUrl,
      account: { username, password },
      proxy: { url: proxyUrl, scope: config.proxy.scope },
    });
    report.serverUrl = saved.serverUrl;
    report.account = saved.account.username;
    print(flags, `配置已写入 ${path.join(dataDir, 'config.json')}`);

    const daemonFetch = createProxiedFetch({ config: saved, logger: runtime.logger });
    const health = await pingServer(saved.serverUrl, daemonFetch);
    report.health = health;
    print(flags, health.ok
      ? `站点可访问：${saved.serverUrl}`
      : `站点暂时无法访问：${health.reason}（配置已保存，可稍后重试）`);

    let token = '';
    try {
      const { ensureComputerToken } = await import('../src/index.js');
      // Validate the credentials even if a token is already in config.json.
      token = await ensureComputerToken({
        config: { ...saved, computerToken: '' },
        storage,
        fetchImpl: daemonFetch,
        logger: runtime.logger,
      });
    } catch (error) {
      print(flags, `电脑账号验证失败：${errorMessage(error)}`);
    }
    if (token) {
      saveConfig(dataDir, { ...saved, computerToken: token });
      report.tokenStored = true;
      print(flags, `电脑账号验证成功（${saved.account.username}），token 已保存`);
    }

    const shouldLogin = flags.loginX
      || (interactive && !flags.noLogin && !runtime.cookies.hasLogin()
        && await prompter.confirm('现在弹出浏览器登录 X？（[y/N]）：', false));
    if (shouldLogin) {
      report.xLogin = { attempted: true };
      await commandLoginX(flags, runtime);
    } else if (runtime.cookies.hasLogin()) {
      print(flags, `X 登录态已存在（${runtime.cookies.count()} 个 Cookie）`);
    } else {
      print(flags, '尚未登录 X：稍后可运行 wt-daemon login-x，或在本地控制台点「登录 X」');
    }

    const shouldInstall = flags.installService
      || (interactive && !flags.noService
        && await prompter.confirm('安装开机自启（登录 Windows 后自动运行）？（[y/N]）：', false));
    if (shouldInstall) {
      const result = await installService({ dataDir, scriptPath: SCRIPT_PATH });
      report.service = { ok: true, task: result.task, mode: result.mode };
      print(flags, result.mode === 'task'
        ? `已安装自启任务 ${result.task}`
        : `已安装启动文件夹自启 ${result.vbsPath}（${result.fallbackReason || '无需管理员权限'}）`);
    }

    report.ok = Boolean(health.ok && token);
    const host = saved.adminHttp.host === 'localhost' ? '127.0.0.1' : saved.adminHttp.host;
    print(flags, '');
    print(flags, '初始化完成。下一步：');
    print(flags, `  wt-daemon start        启动服务；本地控制台 http://${host}:${saved.adminHttp.port}`);
    if (!report.tokenStored) print(flags, '  注意：电脑账号尚未验证成功，start 时可能无法上线');
  } finally {
    prompter?.close();
  }

  if (flags.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.ok ? 0 : 1;
}

async function commandService(flags, runtime) {
  const action = flags.positional[1] || 'status';
  if (!['install', 'uninstall', 'status'].includes(action)) {
    throw new Error(`未知 service 子命令：${action}（可用 install / uninstall / status）`);
  }
  if (action === 'install') {
    const mode = flags.startup ? 'startup' : flags.task ? 'task' : 'auto';
    print(flags, mode === 'startup' ? '正在安装启动文件夹自启…' : '正在注册 Windows 登录自启任务…');
    const result = await installService({
      dataDir: runtime.dataDir,
      scriptPath: SCRIPT_PATH,
      mode,
    });
    if (result.mode === 'task') {
      print(flags, `已安装自启任务 ${result.task}（登录后 20 秒启动，隐藏窗口，崩溃后 1 分钟重试）`);
    } else {
      print(flags, `已安装启动文件夹自启 ${result.vbsPath}`);
      print(flags, `  ${result.fallbackReason || '当前用户无计划任务权限，使用启动文件夹'}`);
      print(flags, '  注意：启动文件夹方式不具备崩溃自动拉起；需要该能力请用管理员身份运行 service install --task');
    }
    if (flags.json) process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
    return 0;
  }
  if (action === 'uninstall') {
    const result = await uninstallService({ dataDir: runtime.dataDir });
    print(flags, result.removed ? `已删除自启任务 ${result.task}` : `自启任务 ${result.task} 本来就不存在`);
    if (flags.json) process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
    return 0;
  }
  const status = await serviceStatus();
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return 0;
  }
  const label = status.mode === 'task'
    ? `计划任务${status.state ? `（${status.state}）` : ''}`
    : status.mode === 'startup' ? `启动文件夹 ${status.startupPath}` : '';
  print(flags, status.supported
    ? `自启 ${status.task}：${status.installed ? `已安装 · ${label}` : '未安装'}`
    : '当前平台不支持 service install（仅 Windows）');
  return 0;
}

async function commandStatus(flags, runtime) {
  const { config, cookies, direct, hybrid } = runtime;
  const live = await fetchAdminState(config);
  const service = process.platform === 'win32' ? await serviceStatus().catch(() => null) : null;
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
    service,
    live: live
      ? {
        online: Boolean(live.computer?.online),
        keyId: live.computer?.keyId || '',
        rooms: live.computer?.rooms?.length || 0,
        engine: live.engine?.engine || '',
        screenName: live.x?.screenName || '',
        uptimeMs: live.uptimeMs || 0,
      }
      : null,
  };

  if (flags.check) status.health = await hybrid.healthCheck();

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    return 0;
  }

  print(flags, `数据目录  ${status.dataDir}`);
  print(flags, `Node      ${status.node}`);
  print(flags, `站点      ${config.serverUrl || '未配置（请运行 wt-daemon init）'}`);
  print(flags, `代理      ${status.config.proxy}`);
  print(flags, `引擎模式  ${config.x.mode}（当前 ${hybrid.state().engine}）`);
  print(flags, `浏览器    ${status.config.browser}`);
  print(flags, `Cookie    ${cookies.count()} 个，登录态${cookies.hasLogin() ? '完整' : '不完整'}`);
  if (cookies.hasLogin()) print(flags, `  Cookie 名 ${cookies.names().join(', ')}`);
  if (status.service) {
    const label = status.service.mode === 'task'
      ? `计划任务（${status.service.state || '就绪'}）`
      : status.service.mode === 'startup' ? '启动文件夹' : '';
    print(flags, `开机自启  ${status.service.installed ? `已安装 · ${label}` : '未安装'}`
      + (status.service.installed ? '' : '（wt-daemon service install）'));
  }
  if (config.adminHttp.enabled) {
    print(flags, `控制台    http://${config.adminHttp.host === 'localhost' ? '127.0.0.1' : config.adminHttp.host}:${config.adminHttp.port}`
      + (live ? '（运行中）' : '（未运行）'));
  }
  if (live) {
    print(flags, `电脑端    ${live.computer?.online ? '在线' : '离线'}`
      + `${live.computer?.keyId ? `，keyId ${live.computer.keyId}` : ''}`
      + `，房间 ${live.computer?.rooms?.length || 0} 个`
      + `${live.x?.screenName ? `，X @${live.x.screenName}` : ''}`);
  }
  if (status.health) {
    print(flags, `健康检查  ${status.health.ok ? '通过' : '失败'}`
      + `（${status.health.engine || '?'}${status.health.code ? `, ${status.health.code}` : ''}`
      + `${status.health.screenName ? `, @${status.health.screenName}` : ''}）`);
  }
  return 0;
}

async function commandStart(flags, runtime) {
  const { config, cookies, hybrid, storage, direct, browser } = runtime;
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
  const setupOnly = !config.serverUrl && !flags.once && !flags.noAdmin && config.adminHttp.enabled;
  if (!config.serverUrl && !setupOnly) {
    throw new Error('未配置站点地址：请在 config.json 填写 serverUrl，或设置 WT_SERVER_URL');
  }

  const health = setupOnly ? { ok: false, reason: '本机设置模式' } : await hybrid.healthCheck();
  runtime.logger.info(health.ok ? 'X 引擎可用' : 'X 引擎当前不可用', {
    engine: health.engine,
    screenName: health.screenName || '',
    code: health.code || '',
    reason: health.reason || '',
  });

  // Loaded on demand: only `start` needs the room service, and keeping it out
  // of the top-level imports keeps the engine-only commands independent.
  const { startRoomService } = await import('../src/index.js');
  const daemonFetch = createProxiedFetch({ config, logger: runtime.logger });
  const localController = setupOnly ? createComputerController({ storage, fetch: daemonFetch }) : null;
  const startService = () => startRoomService({
    config,
    storage,
    xProvider: hybrid,
    accountHomes: siteSessions.accountHomes,
    logger: runtime.logger,
    fetchImpl: daemonFetch,
    // A token refreshed after a server-side revocation survives a restart.
    onTokenRefreshed: (token) => {
      saveConfig(runtime.dataDir, { ...config, computerToken: token });
    },
  });

  const session = {
    screenName: health.screenName || '',
    loginBusy: false,
    startedAt: Date.now(),
  };
  const memoryProbe = createMemoryProbe();
  const siteSessions = await createSiteSessions({
    dataDir: runtime.dataDir, storage: storage.local, browserPath: () => config.x.browserPath,
  });

  // `wt-daemon stop` reaches the process through the loopback console; this
  // promise lets that request take the same exit path as Ctrl+C.
  let requestStop = () => {};
  const stopRequested = new Promise((resolve) => { requestStop = resolve; });

  let service = null;
  let admin = null;
  let clock = null;
  const finish = async () => {
    clock?.stop();
    siteSessions.close();
    if (admin) await admin.close().catch(() => {});
    if (service) {
      runtime.logger.info('正在退出：先离开所有房间');
      await service.stop();
    }
    runtime.logger.info('wt-daemon 已退出');
  };
  const controller = () => {
    if (setupOnly) return localController;
    if (!service) throw new Error('电脑端服务尚未就绪');
    return service.controller;
  };

  // The console may edit config.json while the process runs. Values that only
  // take effect on restart are reported against the values the process was
  // actually started with, not against the previous save.
  const runningForRestart = { adminHttp: { ...config.adminHttp } };
  const pendingRestart = () => restartRequiredFields(config, runningForRestart);
  const applyRuntimeConfig = (next) => {
    const restartRequired = restartRequiredFields(next, runningForRestart);
    for (const key of Object.keys(runtime.config)) {
      if (!(key in next)) delete runtime.config[key];
    }
    Object.assign(runtime.config, next);
    direct.updateConfig(runtime.config.x);
    browser.updateConfig(runtime.config.x);
    hybrid.updateConfig(runtime.config.x);
    runtime.logger.setLevel(runtime.config.log.level);
    runtime.logger.setKeepDays(runtime.config.log.keepDays);
    if (service) {
      service.updateConfig({
        pollMs: runtime.config.computer.pollMs,
        retryMs: runtime.config.computer.retryMs,
        apiTimeoutMs: runtime.config.computer.apiTimeoutMs,
      });
    }
    return restartRequired;
  };

  if (flags.once) {
    service = await startService();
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

  const adminActions = {
    openSite(site, view, instance) {
      return siteSessions.open(site, view, instance);
    },
    async reconnect() {
      if (setupOnly) throw new Error('请先按照「本机服务」里的步骤配对电脑账号');
      direct.invalidateShell();
      await browser.reset();
      await controller().reconnect();
      return {};
    },
    async loginX() {
      if (session.loginBusy) throw new Error('登录窗口已经打开，请先完成上一次登录');
      session.loginBusy = true;
      try {
        const result = await runLoginHelper({
          config,
          cookies,
          dataDir: runtime.dataDir,
          logger: runtime.logger,
        });
        let account = null;
        if (cookies.hasLogin()) {
          try {
            account = await direct.accountCheck();
          } catch {
            account = null;
          }
        }
        if (account?.screenName) session.screenName = account.screenName;
        return {
          ok: true,
          verified: Boolean(result.verified && account),
          cookies: result.cookies,
          login: result.login,
          screenName: session.screenName,
        };
      } finally {
        session.loginBusy = false;
      }
    },
    importCookies(text) {
      const result = cookies.import(text);
      cookies.flushSync();
      return {
        format: result.format,
        accepted: result.accepted,
        total: result.total,
        login: result.login,
      };
    },
    async testX() {
      const result = await hybrid.healthCheck();
      if (!result.ok) {
        return { ok: false, engine: result.engine, reason: result.reason || result.code || '不可用' };
      }
      if (cookies.hasLogin()) {
        try {
          const account = await direct.accountCheck();
          if (account?.screenName) session.screenName = account.screenName;
        } catch {
          // The health check already proved X is reachable.
        }
      }
      return { ok: true, engine: result.engine, screenName: session.screenName };
    },
    async testYouTube(input = {}) {
      const [{ resolveYouTubeItem }, { parseMediaUrl }] = await Promise.all([
        import('../../../packages/agent-core/src/youtube.js'),
        import('../../../packages/shared/src/media.js'),
      ]);
      const raw = String(input?.url || input?.videoId || '').trim() || 'dQw4w9WgXcQ';
      const parsed = parseMediaUrl(raw);
      const rawId = parsed?.platform === 'youtube'
        ? parsed.rawId
        : (/^[A-Za-z0-9_-]{11}$/.test(raw) ? raw : '');
      if (!rawId) return { ok: false, reason: '无效的 YouTube 链接或视频 ID' };
      try {
        const item = await resolveYouTubeItem(rawId, { fetch: daemonFetch });
        return {
          ok: true,
          id: item.id,
          title: item.text,
          author: item.handle,
          durationMs: item.durationMs || 0,
        };
      } catch (error) {
        return {
          ok: false,
          code: error?.code || 'error',
          reason: String(error?.message || error),
        };
      }
    },
    async switchDirect() {
      const result = await hybrid.probe();
      return {
        ok: Boolean(result?.ok),
        engine: hybrid.state().engine,
        reason: result?.reason || result?.code || '',
      };
    },
    shutdown() {
      // Give the HTTP reply a moment to reach `wt-daemon stop` before finish()
      // closes the console.
      setTimeout(() => requestStop('admin'), 100);
      return { ok: true };
    },
    getSettings: () => ({
      settings: controller().computerSettings(),
      defaults: controller().computerDefaults(),
      writable: !setupOnly,
    }),
    getSiteAccess: site => controller().getSiteAccess(site),
    saveSiteAccess: (site, input) => controller().saveSiteAccess(site, input),
    saveSettings: input => controller().saveComputerSettings(input),
    resetSettings: input => controller().resetComputerSettings(input || {}),
    getConfig: () => ({
      config: redactConfigForAdmin(runtime.config),
      defaults: redactConfigForAdmin(DEFAULT_CONFIG),
      restartRequired: pendingRestart(),
    }),
    saveConfig(input) {
      const next = applyConfigPatch(runtime.config, input);
      const saved = saveConfig(runtime.dataDir, next);
      const restartRequired = applyRuntimeConfig(saved);
      runtime.logger.info('本机配置已更新', { restartRequired });
      return { config: redactConfigForAdmin(runtime.config), restartRequired };
    },
    resetConfig() {
      const next = resetConfigToDefaults(runtime.config);
      const saved = saveConfig(runtime.dataDir, next);
      const restartRequired = applyRuntimeConfig(saved);
      runtime.logger.info('本机配置已恢复默认', { restartRequired });
      return { config: redactConfigForAdmin(runtime.config), restartRequired };
    },
  };

  async function adminState() {
    const computer = service
      ? await service.controller.computerState()
      : { configured: false, running: false, online: false, keyId: '', rooms: [], error: setupOnly ? '尚未配对' : '服务启动中' };
    const engine = hybrid.state();
    const browserState = browser.engineState();
    const memoryMb = engine.engine === 'browser' && browserState.pid
      ? await memoryProbe(browserState.pid)
      : 0;
    return {
      now: Date.now(),
      node: process.version,
      dataDir: runtime.dataDir,
      uptimeMs: Date.now() - session.startedAt,
      serverUrl: config.serverUrl,
      proxy: proxyLabel(config),
      computer,
      engine: {
        mode: engine.mode,
        engine: engine.engine,
        degradeReason: engine.degradeReason,
        degradedAt: engine.degradedAt,
        direct: direct.engineState(),
        browser: { ...browserState, memoryMb },
      },
      x: {
        cookies: cookies.count(),
        login: cookies.hasLogin(),
        names: cookies.names(),
        screenName: session.screenName,
      },
      siteLogins: siteSessions.snapshot(),
      admin: {
        host: config.adminHttp.host,
        port: config.adminHttp.port,
        restartRequired: pendingRestart(),
      },
    };
  }

  if (!flags.noAdmin && config.adminHttp.enabled) {
    try {
      admin = await startAdminServer({
        config,
        logger: runtime.logger,
        dataDir: runtime.dataDir,
        state: adminState,
        actions: adminActions,
      });
    } catch (error) {
      // The console binds before the controller registers a key: a held port
      // means another instance is already running, and registering a second
      // key would knock the first one offline.
      const hint = /占用/.test(String(error?.message || ''))
        ? '；同一个电脑账号只能运行一个 wt-daemon，或用 --no-admin 关闭控制台'
        : '';
      throw new Error(`${error?.message || error}${hint}`);
    }
  }

  try {
    if (!setupOnly) service = await startService();
  } catch (error) {
    if (admin) await admin.close().catch(() => {});
    throw error;
  }

  // A laptop that slept or a wall-clock jump leaves every socket stale. Drop
  // the shell cache and the browser, then reconcile with the server at once.
  clock = createClockWatch({
    logger: runtime.logger,
    onJump: async () => {
      browser.reset();
      direct.invalidateShell();
      if (service) await service.controller.reconnect();
      runtime.logger.info('唤醒后已重连');
    },
  });
  clock.start();

  if (!flags.json) {
    print(flags, setupOnly ? '本机设置模式：完成电脑账号配对后即可连接房间' : `电脑端已登记（keyId ${service.keyId}），正在服务站点 ${config.serverUrl}`);
    if (admin) print(flags, `本地控制台 ${admin.url}`);
    print(flags, '按 Ctrl+C 退出');
  }

  // The controller unrefs its poll timer and a pending promise does not keep
  // Node alive, so hold the event loop open until a signal or a console stop
  // request arrives.
  const keepAlive = setInterval(() => {}, 60_000);
  let reason;
  try {
    reason = await new Promise((resolve) => {
      const stop = (trigger) => {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
        resolve(trigger);
      };
      process.on('SIGINT', () => stop('SIGINT'));
      process.on('SIGTERM', () => stop('SIGTERM'));
      stopRequested.then(stop);
    });
  } finally {
    clearInterval(keepAlive);
  }
  runtime.logger.info('收到退出请求', { trigger: reason });
  await finish();
  return 0;
}

async function commandStop(flags, runtime) {
  const { config } = runtime;
  if (!config.adminHttp.enabled) {
    throw new Error(
      '配置里已关闭本地控制台（adminHttp.enabled=false），无法通知进程退出；'
      + '请在前台窗口按 Ctrl+C，或在任务管理器结束命令行含 wt-daemon 的 node.exe',
    );
  }
  const host = config.adminHttp.host === 'localhost' ? '127.0.0.1' : config.adminHttp.host;
  const base = `http://${host}:${config.adminHttp.port}`;

  const live = await fetchAdminState(config);
  if (!live) {
    print(flags, `未发现运行中的服务（${base} 无响应）`);
    print(flags, '若它是以 --no-admin 启动的，请在那个窗口按 Ctrl+C');
    if (flags.json) process.stdout.write(`${JSON.stringify({ ok: true, running: false }, null, 2)}\n`);
    return 0;
  }
  if (!live.computer || !live.dataDir) {
    throw new Error(`${base} 上响应的不是 wt-daemon（/api/state 结构不符），未执行停止`);
  }
  const sameDir = (a, b) => (process.platform === 'win32'
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b));
  if (!sameDir(live.dataDir, runtime.dataDir)) {
    throw new Error(
      `正在运行的服务使用另一个数据目录（${live.dataDir}），`
      + '请加上 --data-dir 指定它后再停止',
    );
  }

  let response;
  try {
    response = await fetch(`${base}/api/shutdown`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(5000),
    });
  } catch (error) {
    throw new Error(`无法通知本地控制台：${error?.message || error}`);
  }
  if (response.status === 404) {
    throw new Error('正在运行的服务是旧版本（没有停止接口），请先手动结束它，再用新版本启动');
  }
  if (!response.ok) {
    throw new Error(`本地控制台拒绝了停止请求（HTTP ${response.status}）`);
  }

  // finish() says goodbye to every room before the process exits, so wait for
  // the console to disappear rather than reporting success immediately.
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (!(await fetchAdminState(config))) {
      print(flags, `已停止 ${base} 上的服务`);
      if (flags.json) process.stdout.write(`${JSON.stringify({ ok: true, running: false, stopped: true }, null, 2)}\n`);
      return 0;
    }
  }
  throw new Error('停止请求已发出，但 15 秒内控制台仍在响应；请查看日志或稍后重试');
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
  if (!['init', 'login-x', 'set-cookie', 'test-x', 'status', 'start', 'stop', 'service'].includes(command)) {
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
    if (command === 'init') code = await commandInit(flags, runtime);
    else if (command === 'login-x') code = await commandLoginX(flags, runtime);
    else if (command === 'set-cookie') code = await commandSetCookie(flags, runtime);
    else if (command === 'test-x') code = await commandTestX(flags, runtime);
    else if (command === 'status') code = await commandStatus(flags, runtime);
    else if (command === 'start') code = await commandStart(flags, runtime);
    else if (command === 'stop') code = await commandStop(flags, runtime);
    else if (command === 'service') code = await commandService(flags, runtime);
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
