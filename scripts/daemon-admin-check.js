// Offline checks for apps/daemon phase 3.
//
// Covers the loopback console, its request guards, log tailing and redaction,
// sleep/wake detection, the Windows autostart task files and the non-
// interactive `wt-daemon init`. Nothing here talks to X or starts a browser;
// the real `start` wiring is exercised by the live smoke test.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  hostAllowed,
  originAllowed,
  startAdminServer,
} from '../apps/daemon/src/admin-http.js';
import { createClockWatch } from '../apps/daemon/src/clock-watch.js';
import { readRecentLogs } from '../apps/daemon/src/logs.js';
import { createLogger } from '../apps/daemon/src/logger.js';
import { createMemoryProbe } from '../apps/daemon/src/process-info.js';
import {
  buildLaunchScript,
  buildTaskXml,
  installService,
  serviceStatus,
  uninstallService,
  TASK_NAME,
} from '../apps/daemon/src/service.js';

let passed = 0;
function assert(condition, message) {
  if (!condition) throw new Error(message);
  passed += 1;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-admin-check-'));
const scriptPath = path.join(root, 'apps', 'daemon', 'bin', 'wt-daemon.js');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rawRequest({ port, method = 'GET', path: requestPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: requestPath,
      headers,
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.on('error', reject);
    request.end(body === null ? undefined : body);
  });
}

async function jsonRequest(options) {
  const body = options.body === undefined
    ? null
    : (typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
  const response = await rawRequest({
    ...options,
    headers: {
      ...(body === null ? {} : { 'Content-Type': 'application/json' }),
      ...(options.headers || {}),
    },
    body,
  });
  let json = null;
  try {
    json = JSON.parse(response.body);
  } catch {
    json = null;
  }
  return { ...response, json };
}

// ---------------------------------------------------------------------------
// 1. Loopback guards
// ---------------------------------------------------------------------------

{
  assert(hostAllowed('127.0.0.1:4319', 4319), 'loopback host with port is allowed');
  assert(hostAllowed('localhost:4319', 4319), 'localhost host is allowed');
  assert(hostAllowed('[::1]:4319', 4319), 'IPv6 loopback host is allowed');
  assert(hostAllowed('127.0.0.1', 4319), 'host without a port is allowed');
  assert(!hostAllowed('evil.example:4319', 4319), 'a remote Host name is rejected');
  assert(!hostAllowed('127.0.0.1:9999', 4319), 'a Host with the wrong port is rejected');
  assert(!hostAllowed('', 4319), 'an empty Host is rejected');
  assert(!hostAllowed('127.0.0.1.evil.com:4319', 4319), 'a lookalike host is rejected');

  assert(originAllowed('', 4319), 'a missing Origin is allowed for non-browser clients');
  assert(originAllowed('http://127.0.0.1:4319', 4319), 'the console origin is allowed');
  assert(originAllowed('http://localhost:4319', 4319), 'localhost origin is allowed');
  assert(!originAllowed('https://evil.example', 4319), 'a remote Origin is rejected');
  assert(!originAllowed('http://127.0.0.1:9999', 4319), 'an Origin with the wrong port is rejected');
  assert(!originAllowed('null', 4319), 'an opaque Origin is rejected');
}

// ---------------------------------------------------------------------------
// 2. Local console endpoints
// ---------------------------------------------------------------------------

const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
const today = new Date();
const pad = n => String(n).padStart(2, '0');
const logName = `daemon-${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}.log`;
fs.writeFileSync(
  path.join(dataDir, 'logs', logName),
  Array.from({ length: 150 }, (_, i) => `line ${i + 1}`).join('\n'),
);

const calls = [];
const settings = { exploreTopics: ['Cats'], relatedEnabled: true, exploreEnabled: true, autoOpenXTab: true };
const stateValue = {
  now: 1,
  serverUrl: 'https://example.test',
  computer: { online: true, keyId: 'key-1', rooms: [] },
  engine: { engine: 'direct', direct: {}, browser: {} },
  x: { cookies: 3, login: true, names: ['auth_token'], screenName: 'tester' },
  admin: { host: '127.0.0.1', port: 0 },
};

const admin = await startAdminServer({
  config: { adminHttp: { enabled: true, host: '127.0.0.1', port: 0 } },
  dataDir,
  port: 0,
  state: () => stateValue,
  actions: {
    async reconnect() {
      calls.push(['reconnect']);
      return {};
    },
    async loginX() {
      calls.push(['login']);
      return { ok: true, verified: true, cookies: 5, screenName: 'tester' };
    },
    importCookies(text) {
      calls.push(['cookie', text]);
      return { format: 'pair', accepted: 2, total: 2, login: true };
    },
    async testX() {
      calls.push(['test']);
      return { ok: true, engine: 'direct', screenName: 'tester' };
    },
    async switchDirect() {
      calls.push(['direct']);
      return { ok: true, engine: 'direct' };
    },
    getSettings() {
      calls.push(['get-settings']);
      return settings;
    },
    async saveSettings(input) {
      calls.push(['save-settings', input]);
      return { ...settings, ...input };
    },
  },
});
const port = admin.port;

{
  const page = await rawRequest({ port, path: '/' });
  assert(page.status === 200, 'the console page loads');
  assert(/text\/html/.test(page.headers['content-type'] || ''), 'the page is HTML');
  assert(/default-src 'none'/.test(page.headers['content-security-policy'] || ''), 'the page sets a restrictive CSP');
  assert(page.body.includes('活跃房间'), 'the page shows the room section');
  assert(page.body.includes('btnReconnect') && page.body.includes('btnLogin'), 'the page has the control buttons');
  assert(!page.body.includes('auth_token='), 'the page embeds no cookie data');

  const state = await jsonRequest({ port, path: '/api/state' });
  assert(state.status === 200 && state.json.computer.keyId === 'key-1', 'state comes from the injected provider');

  const logs = await jsonRequest({ port, path: '/api/logs?lines=100' });
  assert(logs.json.lines.length === 100, 'the log endpoint returns the requested tail');
  assert(logs.json.lines[99] === 'line 150', 'the log tail ends with the newest line');

  const getSettings = await jsonRequest({ port, path: '/api/settings' });
  assert(getSettings.json.settings.exploreTopics[0] === 'Cats', 'settings are readable');

  const put = await jsonRequest({ port, path: '/api/settings', method: 'PUT', body: { exploreTopics: ['space'] } });
  assert(put.status === 200 && put.json.settings.exploreTopics[0] === 'space', 'settings are writable');
  assert(calls.some(([name]) => name === 'save-settings'), 'the save action is called');

  const post = async (requestPath, body = {}) => jsonRequest({ port, path: requestPath, method: 'POST', body });
  assert((await post('/api/reconnect')).json.ok, 'reconnect succeeds');
  assert((await post('/api/x/login')).json.verified, 'login returns the verification result');
  const cookie = await post('/api/x/cookie', { text: 'auth_token=aaa; ct0=bbb' });
  assert(cookie.status === 200 && cookie.json.accepted === 2, 'cookie import returns the count');
  assert(calls.some(([name, text]) => name === 'cookie' && text.includes('auth_token=aaa')), 'cookie text reaches the action');
  assert((await post('/api/x/test')).json.ok, 'connectivity test succeeds');
  assert((await post('/api/x/direct')).json.engine === 'direct', 'switching engines returns the state');
  assert((await post('/api/x/cookie', { text: '   ' })).status === 400, 'an empty cookie text is rejected');
  assert((await jsonRequest({ port, path: '/api/nope' })).status === 404, 'unknown routes are 404');
}

// ---------------------------------------------------------------------------
// 3. Console request guards
// ---------------------------------------------------------------------------

{
  const badHost = await rawRequest({ port, path: '/api/state', headers: { Host: 'evil.example' } });
  assert(badHost.status === 403, 'a non-loopback Host is refused');

  const badOrigin = await rawRequest({
    port,
    path: '/api/reconnect',
    method: 'POST',
    headers: { Host: `127.0.0.1:${port}`, Origin: 'https://evil.example', 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert(badOrigin.status === 403, 'a cross-site Origin is refused for writes');

  const noType = await rawRequest({
    port,
    path: '/api/reconnect',
    method: 'POST',
    headers: { Host: `127.0.0.1:${port}` },
    body: '{}',
  });
  assert(noType.status === 415, 'writes require a JSON content type');

  const badJson = await rawRequest({
    port,
    path: '/api/reconnect',
    method: 'POST',
    headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
    body: '{',
  });
  assert(badJson.status === 400, 'malformed JSON is rejected');

  const huge = await rawRequest({
    port,
    path: '/api/x/cookie',
    method: 'POST',
    headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'x'.repeat(70 * 1024) }),
  });
  assert(huge.status === 413, 'oversized bodies are refused');
}

{
  // A non-loopback bind is refused outright.
  let rejected = false;
  try {
    await startAdminServer({
      config: { adminHttp: { host: '0.0.0.0', port: 0 } },
      port: 0,
      host: '0.0.0.0',
      dataDir,
    });
  } catch {
    rejected = true;
  }
  assert(rejected, 'the console refuses to bind a public interface');
}

await admin.close();

// ---------------------------------------------------------------------------
// 4. Log writing, redaction and tailing
// ---------------------------------------------------------------------------

{
  const logDir = path.join(tmpRoot, 'logtest');
  fs.mkdirSync(logDir, { recursive: true });
  const logger = createLogger({ dataDir: logDir, level: 'debug', stdout: false });
  logger.info('登录信息', {
    auth_token: 'SECRET-AUTH-VALUE',
    note: 'ct0=SECRET-CT0-VALUE',
  });
  logger.close();
  await delay(80);

  const tail = readRecentLogs(logDir, { lines: 10 });
  assert(tail.lines.length === 1, 'the logger wrote one line');
  const text = tail.lines.join('\n');
  assert(!text.includes('SECRET-AUTH-VALUE'), 'the cookie value is redacted by key');
  assert(!text.includes('SECRET-CT0-VALUE'), 'the cookie value is redacted inside text');
  assert(text.includes('***'), 'redaction leaves a visible marker');

  const missing = readRecentLogs(path.join(tmpRoot, 'no-logs'), { lines: 10 });
  assert(missing.lines.length === 0 && missing.file === '', 'a missing log directory returns nothing');
}

// ---------------------------------------------------------------------------
// 5. Sleep / wake detection
// ---------------------------------------------------------------------------

{
  let intervalFn = null;
  const timers = {
    setInterval: (fn) => {
      intervalFn = fn;
      return { unref() {} };
    },
    clearInterval: () => {
      intervalFn = null;
    },
  };
  let clock = 1_000_000;
  const jumps = [];
  const watch = createClockWatch({
    now: () => clock,
    timers,
    intervalMs: 30_000,
    thresholdMs: 90_000,
    onJump: async (info) => jumps.push(info),
  });
  watch.start();
  assert(watch.running() && typeof intervalFn === 'function', 'the watch schedules its timer');

  clock += 30_000;
  assert((await watch.check()) === false, 'an ordinary tick is not a jump');
  clock += 31_000;
  assert((await watch.check()) === false, 'a slightly late tick is not a jump');

  clock += 10 * 60_000;
  assert((await watch.check()) === true, 'a long gap is detected as a jump');
  assert(jumps.length === 1 && jumps[0].driftMs === 600_000, 'the jump reports its drift');
  assert((await watch.check()) === false, 'the jump is handled once');

  clock -= 15 * 60_000;
  assert((await watch.check()) === true, 'a backward wall-clock jump is detected');
  assert(jumps.length === 2, 'both directions invoke the handler');

  watch.stop();
  assert(!watch.running(), 'stopping clears the timer');
}

// ---------------------------------------------------------------------------
// 6. Browser memory probe
// ---------------------------------------------------------------------------

{
  let spawns = 0;
  const probe = createMemoryProbe({
    platform: 'win32',
    execFileImpl: (command, args, options, callback) => {
      spawns += 1;
      assert(command === 'tasklist', 'the probe uses tasklist on Windows');
      assert(args.includes('/FO') && args.includes('CSV'), 'the probe asks for CSV output');
      callback(null, '"chrome.exe","4321","Console","1","123,456 K"\r\n');
    },
  });
  assert((await probe(4321)) === 121, 'the working set is converted to MB');
  assert((await probe(4321)) === 121 && spawns === 1, 'repeated probes reuse the cache');
  assert((await probe(0)) === 0, 'a missing pid costs nothing');

  const posix = createMemoryProbe({ platform: 'linux', execFileImpl: () => { throw new Error('must not spawn'); } });
  assert((await posix(4321)) === 0, 'non-Windows platforms report no memory');
}

// ---------------------------------------------------------------------------
// 7. Windows autostart task
// ---------------------------------------------------------------------------

{
  const vbs = buildLaunchScript({
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    scriptPath: 'C:\\wt\\apps\\daemon\\bin\\wt-daemon.js',
    dataDir: 'C:\\Users\\me\\AppData\\Local\\WatchTogether\\daemon',
  });
  assert(vbs.includes('WScript.Quit code'), 'the launcher propagates the exit code for RestartOnFailure');
  assert(/shell\.Run\(command, 0, True\)/.test(vbs), 'the launcher hides the window and waits for node');
  assert(vbs.includes('start --data-dir'), 'the launcher starts the service command');

  const xml = buildTaskXml({ userId: 'DESKTOP\\me', vbsPath: 'C:\\wt\\launch.vbs' });
  assert(xml.includes('<LogonTrigger>'), 'the task triggers at logon');
  assert(xml.includes('<RestartOnFailure>') && xml.includes('<Count>3</Count>'), 'crashes restart the task');
  assert(xml.includes('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>'), 'the task is not time-limited');
  assert(xml.includes('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>'), 'battery power does not block the start');
  assert(xml.includes('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>'), 'unplugging does not stop the task');
  assert(xml.includes('<LogonType>InteractiveToken</LogonType>'), 'the task runs in the user session');
  assert(xml.includes('<RunLevel>LeastPrivilege</RunLevel>'), 'the task needs no elevation');
  assert(xml.includes('wscript.exe'), 'the task uses the silent script host');
  assert(buildTaskXml({ userId: 'A&B', vbsPath: 'C:\\x.vbs' }).includes('A&amp;B'), 'task fields are XML-escaped');
}

{
  const serviceDir = path.join(tmpRoot, 'service');
  const commands = [];
  const exec = async (command, args) => {
    commands.push([command, ...args]);
    if (command === 'whoami') return { stdout: 'DESKTOP\\tester\r\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const fakeEnv = { APPDATA: path.join(tmpRoot, 'appdata') };
  const result = await installService({
    dataDir: serviceDir,
    nodePath: 'C:\\node.exe',
    scriptPath: 'C:\\wt-daemon.js',
    exec,
    platform: 'win32',
    env: fakeEnv,
    home: tmpRoot,
  });
  assert(result.task === TASK_NAME && result.mode === 'task', 'install reports the task name and mode');
  assert(fs.existsSync(result.vbsPath) && fs.existsSync(result.xmlPath), 'install writes the launcher and task file');
  assert(commands[0][0] === 'whoami', 'install resolves the current user first');
  const created = commands.find(([command, action]) => command === 'schtasks' && action === '/Create');
  assert(created && created.includes('/XML') && created.includes('/F'), 'install registers the task with schtasks');
  assert(created.includes(TASK_NAME), 'install registers under the fixed task name');

  const xmlBytes = fs.readFileSync(result.xmlPath);
  assert(xmlBytes[0] === 0xff && xmlBytes[1] === 0xfe, 'the task file is UTF-16LE with a BOM');
  assert(xmlBytes.toString('utf16le').includes('DESKTOP\\tester'), 'the task file names the current user');

  const removed = await uninstallService({ dataDir: serviceDir, exec, platform: 'win32', env: fakeEnv, home: tmpRoot });
  assert(removed.removed === true, 'uninstall deletes an installed task');
  assert(!fs.existsSync(result.vbsPath) && !fs.existsSync(result.xmlPath), 'uninstall removes the generated files');

  const missingExec = async () => {
    const error = new Error('schtasks failed');
    error.stderr = 'ERROR: The system cannot find the file specified.';
    throw error;
  };
  const missing = await uninstallService({ dataDir: serviceDir, exec: missingExec, platform: 'win32', env: fakeEnv, home: tmpRoot });
  assert(missing.removed === false, 'uninstalling a missing task is not an error');

  // A standard Windows account cannot create tasks; install falls back to the
  // Startup folder instead of failing.
  const deniedExec = async () => {
    const error = new Error('Command failed: schtasks /Create');
    error.stderr = '错误: 拒绝访问。';
    throw error;
  };
  const fallback = await installService({
    dataDir: serviceDir,
    nodePath: 'C:\\node.exe',
    scriptPath: 'C:\\wt-daemon.js',
    exec: deniedExec,
    platform: 'win32',
    env: fakeEnv,
    home: tmpRoot,
  });
  assert(fallback.mode === 'startup', 'access denied falls back to the Startup folder');
  assert(/管理员权限/.test(fallback.fallbackReason || ''), 'the fallback explains why');
  assert(fs.existsSync(fallback.vbsPath), 'the Startup folder launcher exists');
  assert(fallback.vbsPath.includes('Startup'), 'the launcher lives in the user Startup folder');

  const startupStatus = await serviceStatus({ platform: 'win32', exec: missingExec, env: fakeEnv, home: tmpRoot });
  assert(startupStatus.installed && startupStatus.mode === 'startup', 'status detects the Startup folder install');

  const startupRemoved = await uninstallService({ dataDir: serviceDir, exec: missingExec, platform: 'win32', env: fakeEnv, home: tmpRoot });
  assert(startupRemoved.removed === true, 'uninstall removes the Startup folder launcher');
  assert(!fs.existsSync(fallback.vbsPath), 'the Startup folder launcher is gone');

  // A real failure that is not an access denial must surface.
  let surfaced = false;
  try {
    await installService({
      dataDir: serviceDir,
      nodePath: 'C:\\node.exe',
      scriptPath: 'C:\\wt-daemon.js',
      exec: async () => { throw new Error('schtasks: invalid XML'); },
      platform: 'win32',
      env: fakeEnv,
      home: tmpRoot,
    });
  } catch (error) {
    surfaced = /invalid XML/.test(error.message);
  }
  assert(surfaced, 'other task errors are not hidden by the fallback');

  let unsupported = false;
  try {
    await installService({ dataDir: serviceDir, scriptPath: 'x', platform: 'linux' });
  } catch (error) {
    unsupported = /只支持 Windows/.test(error.message);
  }
  assert(unsupported, 'install refuses non-Windows platforms');

  const status = await serviceStatus({
    platform: 'win32',
    env: fakeEnv,
    home: tmpRoot,
    exec: async () => ({ stdout: 'TaskName: WatchTogetherDaemon\r\nStatus: Ready\r\n', stderr: '' }),
  });
  assert(status.installed && status.state === 'Ready', 'status reports the installed task state');

  const missingStatus = await serviceStatus({
    platform: 'win32',
    env: fakeEnv,
    home: tmpRoot,
    exec: async () => { throw new Error('not found'); },
  });
  assert(missingStatus.installed === false, 'status reports a missing task');
}

// ---------------------------------------------------------------------------
// 8. Non-interactive `wt-daemon init`
// ---------------------------------------------------------------------------

{
  const initDir = path.join(tmpRoot, 'init');
  const server = http.createServer((req, res) => {
    const send = (status, data) => {
      const body = JSON.stringify(data);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    };
    if (req.url === '/api/health') return send(200, { ok: true, transport: 'https-polling' });
    if (req.url === '/api/auth/admin-login' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        if (parsed.username !== 'admin' || parsed.password !== 'secret') {
          send(401, { error: 'bad credentials' });
          return;
        }
        send(200, { token: 't'.repeat(40), user: { username: 'admin', isComputer: true } });
      });
      return;
    }
    send(404, { error: 'not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const run = args => new Promise((resolve) => {
    execFile(process.execPath, [scriptPath, ...args], {
      cwd: root,
      timeout: 60_000,
      windowsHide: true,
    }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout: String(stdout), stderr: String(stderr) }));
  });

  const result = await run([
    'init', '--json', '--server-url', base, '--username', 'admin', '--password', 'secret',
    '--no-login', '--no-service', '--data-dir', initDir,
  ]);
  await new Promise((resolve) => server.close(resolve));

  assert(result.code === 0, `init exits 0 (stderr: ${result.stderr.trim()})`);
  let report = null;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    report = null;
  }
  assert(report && report.ok === true, 'init reports success as JSON only');
  assert(report.tokenStored === true, 'init validates and stores the computer token');
  assert(report.health?.ok === true, 'init pings the server');

  const saved = JSON.parse(fs.readFileSync(path.join(initDir, 'config.json'), 'utf8'));
  assert(saved.serverUrl === base, 'init writes the server URL');
  assert(saved.account.username === 'admin', 'init writes the account name');
  assert(saved.computerToken === 't'.repeat(40), 'init stores the issued token');

  const missing = await run(['init', '--json', '--data-dir', path.join(tmpRoot, 'init-missing')]);
  assert(missing.code !== 0, 'init fails without a server URL in non-interactive mode');
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(`daemon-admin-check: ${passed} assertions passed`);
