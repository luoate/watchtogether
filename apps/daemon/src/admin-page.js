// The zero-build local console page.
//
// Everything is rendered client-side from /api/state so no daemon data is
// interpolated into HTML. It is deliberately plain: one file, no bundler, and
// it never leaves the loopback interface.

import { siteSettingsCss } from '../../../packages/shared/src/site-settings-style.js';
import { bindSiteAccess, bindSiteSettings } from '../../../packages/shared/src/site-settings-form.js';
import { AGENT_SETTINGS_FIELDS, SITE_NAMES, PEER_INSTANCES } from '@wt/shared';

const ENUM_LABELS = {
  defaultRecommendMode: {
    mixed: '混合（兴趣 + 相似 + 探索）',
    similar: '相似为主',
    explore: '探索为主',
  },
  searchProduct: { Top: '热门（Top）', Latest: '最新（Latest）' },
};

// The account's tunables are rendered from the shared schema, so the console
// and the normalizer cannot drift apart. Labels live on the field definitions.
function settingsFieldHtml(field) {
  const path = field.path;
  if (field.type === 'topics') {
    return `<label class="field full"><span>${field.label}</span>
      <textarea data-setting="${path}" data-type="topics" placeholder="Cats, space, music"></textarea>
    </label>`;
  }
  if (field.type === 'boolean') {
    return `<label class="field check"><input type="checkbox" data-setting="${path}" data-type="boolean"> <span>${field.label}</span></label>`;
  }
  if (field.type === 'enum') {
    const labels = ENUM_LABELS[path] || {};
    const options = field.options
      .map((value) => `<option value="${value}">${labels[value] || value}</option>`)
      .join('');
    return `<label class="field"><span>${field.label}</span>
      <select data-setting="${path}" data-type="enum">${options}</select>
    </label>`;
  }
  return `<label class="field"><span>${field.label} <small>${field.min}–${field.max}</small></span>
    <input type="number" min="${field.min}" max="${field.max}" step="${field.step || 1}"
      data-setting="${path}" data-type="number">
  </label>`;
}

function settingsGroupHtml(fields) {
  return fields.map(settingsFieldHtml).join('\n');
}

const SETTINGS_COMMON_HTML = settingsGroupHtml(AGENT_SETTINGS_FIELDS.filter((field) => !field.advanced));
const SETTINGS_ADVANCED_HTML = settingsGroupHtml(AGENT_SETTINGS_FIELDS.filter((field) => field.advanced));

export function adminPage({ title = 'WatchTogether 电脑端' } = {}) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<style>
  :root {
    --bg: #f6f5f2; --panel: #fff; --ink: #1c1b19; --muted: #6b6862;
    --line: #dedbd4; --accent: #2f6f5e; --warn: #a8560c; --bad: #a33a2c;
    --mono: ui-monospace, "Cascadia Mono", Consolas, monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #171614; --panel: #201f1c; --ink: #eceae4; --muted: #a29d93;
      --line: #35322d; --accent: #6fb69f; --warn: #d9944a; --bad: #e07562; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink);
    font: 14px/1.55 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; }
  header { display: flex; align-items: center; gap: 12px; padding: 18px 24px;
    border-bottom: 1px solid var(--line); background: var(--panel); }
  .header-settings { color: var(--accent); font-size: 13px; font-weight: 650; white-space: nowrap; }
  #settingsSection details > .grid { margin-top: 12px; }
  header h1 { font-size: 16px; margin: 0; font-weight: 650; letter-spacing: .01em; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--muted); flex: none; }
  .dot.on { background: var(--accent); } .dot.off { background: var(--bad); }
  .chip { font: 12px var(--mono); color: var(--muted); border: 1px solid var(--line);
    border-radius: 999px; padding: 1px 9px; }
  main { max-width: 980px; margin: 0 auto; padding: 20px 24px 60px;
    display: grid; gap: 16px; grid-template-columns: 1fr 1fr; }
  section { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 16px 18px; }
  section.wide { grid-column: 1 / -1; }
  h2 { margin: 0 0 12px; font-size: 13px; text-transform: uppercase;
    letter-spacing: .06em; color: var(--muted); font-weight: 650; }
  dl { display: grid; grid-template-columns: 96px 1fr; gap: 6px 12px; margin: 0; }
  dt { color: var(--muted); } dd { margin: 0; font-family: var(--mono); font-size: 13px; overflow-wrap: anywhere; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
  button { font: inherit; border: 1px solid var(--line); background: var(--bg); color: var(--ink);
    border-radius: 7px; padding: 6px 13px; cursor: pointer; }
  button:hover { border-color: var(--accent); color: var(--accent); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.primary:hover { filter: brightness(1.08); color: #fff; }
  button:disabled { opacity: .5; cursor: default; }
  textarea { width: 100%; min-height: 76px; margin-top: 10px; font: 12px/1.5 var(--mono);
    background: var(--bg); color: var(--ink); border: 1px solid var(--line); border-radius: 7px; padding: 8px; resize: vertical; }
  pre { margin: 0; font: 12px/1.55 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere;
    max-height: 320px; overflow: auto; color: var(--muted); }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--line); }
  th { color: var(--muted); font-weight: 600; font-size: 12px; }
  label { display: flex; gap: 8px; align-items: center; margin: 6px 0; }
  input[type=text] { width: 100%; background: var(--bg); color: var(--ink);
    border: 1px solid var(--line); border-radius: 7px; padding: 6px 9px; font: inherit; }
  .msg { min-height: 20px; margin-top: 10px; font-size: 13px; color: var(--muted); }
  .msg.ok { color: var(--accent); } .msg.err { color: var(--bad); }
  .empty { color: var(--muted); font-size: 13px; }
  .banner { grid-column: 1 / -1; border-left: 3px solid var(--warn); font-size: 13px; }
  .banner strong { font-weight: 650; }
  .hint { margin: 0 0 10px; font-size: 12px; color: var(--muted); }
  .tag { font-size: 11px; padding: 0 6px; border-radius: 999px; border: 1px solid var(--line);
    color: var(--muted); font-weight: 500; white-space: nowrap; }
  .tag.hot { color: var(--accent); border-color: var(--accent); }
  .tag.restart { color: var(--warn); border-color: var(--warn); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px 14px; }
  .field { display: flex; flex-direction: column; align-items: stretch; gap: 4px; margin: 0;
    font-size: 12px; color: var(--muted); }
  .field > span { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .field.full { grid-column: 1 / -1; }
  .field input, .field select { width: 100%; background: var(--bg); color: var(--ink);
    border: 1px solid var(--line); border-radius: 7px; padding: 6px 9px; font: inherit; }
  .field textarea { margin-top: 0; min-height: 56px; }
  .field small { font-weight: 400; opacity: .75; }
  .field.check { flex-direction: row; align-items: center; gap: 8px;
    font-size: 13px; color: var(--ink); }
  .field.check input { width: auto; }
  details { margin-top: 10px; border-top: 1px dashed var(--line); padding-top: 10px; }
  details summary { cursor: pointer; font-size: 12px; font-weight: 600; letter-spacing: .03em;
    color: var(--muted); }
  details[open] summary { margin-bottom: 10px; }
  @media (max-width: 720px) { main { grid-template-columns: 1fr; } }
  .console-nav { display: flex; gap: .3rem; flex-wrap: wrap; max-width: 980px; margin: 16px auto 0; padding: 0 24px; }
  .console-nav a { color: var(--muted); font-weight: 600; padding: .55rem .9rem; text-decoration: none; border-radius: 7px; }
  .console-nav a[aria-current="page"] { background: var(--accent); color: var(--bg); }
  main > section[hidden] { display: none; }
  @media (max-width: 520px) { .console-nav { padding: 0 12px; gap: 2px; } .console-nav a { padding: .55rem .5rem; } }
${siteSettingsCss}
</style>
</head>
<body>
<header>
  <span id="dot" class="dot"></span>
  <h1>WatchTogether 电脑端</h1>
  <span id="chip" class="chip">连接中…</span>
  <span style="flex:1"></span>
  <span id="clock" class="chip"></span>
</header>
<nav class="console-nav" aria-label="电脑端控制台">
  <a href="#settingsSection">各网站配置</a>
  <a href="#policy">推荐与房间</a>
  <a href="#service">本机服务</a>
  <a href="#diagnostics">运行诊断</a>
</nav>
<main>
  <section id="restartBanner" class="banner" hidden>
    <strong>以下修改需重启后台服务后生效：</strong><span id="restartFields"></span>
  </section>

  <section class="wide" id="settingsSection" data-view="settingsSection" aria-labelledby="siteSettingsTitle">
    <h2 id="siteSettingsTitle">各网站配置</h2>
    <p class="hint">选择视频来源，登录账号或编辑本站片单。登录在本机生效；片单和推荐条数保存后同步到房间。</p>
    <p class="hint" id="pairingHint" hidden>可以先登录视频站点。要保存片单并在房间使用，请先<a href="#service">配对这台电脑</a>。</p>
    <div class="site-disclosure"><div id="site-settings"></div></div>
    <div class="row">
      <button id="btnSaveSettings" class="primary" disabled>保存站点设置</button>
    </div>
    <div id="settingsMsg" class="msg" role="status"></div>
  </section>
  <section id="policy" data-view="policy" class="wide" hidden>
      <h2>推荐与房间策略设置</h2>
      <p class="hint">这些是所有站点共用的默认值。单个站点填写的值优先生效。</p>
      <div class="grid">
${SETTINGS_COMMON_HTML}
      </div>
      <details>
        <summary>高级参数</summary>
        <div class="grid">
${SETTINGS_ADVANCED_HTML}
        </div>
      </details>
      <div class="row"><button id="btnSavePolicy" class="primary" disabled>保存通用设置</button>
        <button id="btnResetSettings" disabled>恢复通用默认值</button></div>
      <div id="policyMsg" class="msg" role="status"></div>
  </section>

  <section id="diagnostics" data-view="diagnostics" hidden>
    <h2>运行总览</h2>
    <dl>
      <dt>站点</dt><dd id="serverUrl">—</dd>
      <dt>电脑端</dt><dd id="online">—</dd>
      <dt>keyId</dt><dd id="keyId">—</dd>
      <dt>进程</dt><dd id="uptime">—</dd>
      <dt>代理</dt><dd id="proxy">—</dd>
    </dl>
  </section>

  <section data-view="diagnostics" hidden>
    <h2>X 引擎</h2>
    <dl>
      <dt>引擎</dt><dd id="engine">—</dd>
      <dt>X 账号</dt><dd id="xAccount">—</dd>
      <dt>Cookie</dt><dd id="xCookies">—</dd>
      <dt>无头进程</dt><dd id="browser">—</dd>
      <dt>最近错误</dt><dd id="engineError">—</dd>
    </dl>
    <div class="row">
      <button id="btnLogin">弹出浏览器登录 X</button>
      <button id="btnTest">测试 X 连通性</button>
      <button id="btnDirect">切回直连引擎</button>
    </div>
    <div id="xMsg" class="msg"></div>
    <textarea id="cookieText" placeholder="粘贴 Cookie：键值对、Header 字符串、JSON 或 cookies.txt 内容"></textarea>
    <div class="row"><button id="btnCookie">导入 Cookie</button></div>
  </section>

  <section data-view="diagnostics" hidden>
    <h2>YouTube 解析</h2>
    <dl>
      <dt>状态</dt><dd id="ytStatus">可用（匿名 InnerTube / oEmbed / RSS）</dd>
      <dt>代理范围</dt><dd id="ytProxy">—</dd>
    </dl>
    <div class="row">
      <input id="ytTestUrl" type="text" placeholder="输入 YouTube 链接或 11 位 ID（默认测试示例）" style="flex:1;min-width:180px;background:var(--bg);color:var(--ink);border:1px solid var(--line);border-radius:7px;padding:6px 9px;font:inherit;">
      <button id="btnTestYt">试解析 YouTube</button>
    </div>
    <div id="ytMsg" class="msg"></div>
  </section>

  <section class="wide" data-view="diagnostics" hidden>
    <h2>活跃房间</h2>
    <table>
      <thead><tr><th>房间</th><th>模式</th><th>人数</th><th>状态</th><th>最近错误</th></tr></thead>
      <tbody id="rooms"><tr><td colspan="5" class="empty">暂无房间</td></tr></tbody>
    </table>
  </section>

  <section class="wide" id="service" data-view="service" hidden>
    <h2>本机服务与 X 引擎配置</h2>
    <div id="setupHelp" hidden>
      <p class="hint">首次配对时，在 daemon 目录依次运行以下命令。初始化时填写 WatchTogether 站点地址和电脑账号。命令会沿用这次登录视频站点时使用的资料目录。</p>
      <pre id="setupCommands"></pre>
    </div>
    <p class="hint">保存后写入本机 config.json。标「实时生效」的立即应用；标「需重启」的要重启 wt-daemon。</p>
    <details open>
      <summary>代理与电脑端轮询</summary>
      <div class="grid">
        <label class="field full"><span>代理地址 <span class="tag hot">实时生效</span></span>
          <input type="text" data-path="proxy.url" placeholder="http://127.0.0.1:7890（留空表示直连 X）">
        </label>
        <label class="field"><span>代理范围</span>
          <select data-path="proxy.scope">
            <option value="x-only">仅 X 走代理</option>
            <option value="all">全部请求走代理</option>
          </select>
        </label>
        <label class="field"><span>在线轮询间隔（毫秒，2000–15000）</span>
          <input type="number" min="2000" max="15000" step="500" data-path="computer.pollMs">
        </label>
        <label class="field"><span>离线重试间隔（毫秒，5000–60000）</span>
          <input type="number" min="5000" max="60000" step="1000" data-path="computer.retryMs">
        </label>
        <label class="field"><span>请求站点超时（毫秒，5000–30000）</span>
          <input type="number" min="5000" max="30000" step="1000" data-path="computer.apiTimeoutMs">
        </label>
      </div>
    </details>
    <details>
      <summary>X 引擎与限流</summary>
      <div class="grid">
        <label class="field"><span>引擎模式</span>
          <select data-path="x.mode">
            <option value="auto">自动（直连为主，被拦截时用无头浏览器）</option>
            <option value="direct">强制直连</option>
            <option value="browser">强制无头浏览器</option>
          </select>
        </label>
        <label class="field"><span>最大并发（1–4）</span>
          <input type="number" min="1" max="4" step="1" data-path="x.maxConcurrent">
        </label>
        <label class="field"><span>请求最小间隔（毫秒，0–5000）</span>
          <input type="number" min="0" max="5000" step="50" data-path="x.minIntervalMs">
        </label>
        <label class="field"><span>单次请求超时（毫秒，5000–60000）</span>
          <input type="number" min="5000" max="60000" step="1000" data-path="x.requestTimeoutMs">
        </label>
        <label class="field"><span>429 冷却时长（秒，30–1800）</span>
          <input type="number" min="30" max="1800" step="10" data-path="x.rateLimitCooldownMs" data-scale="1000">
        </label>
        <label class="field"><span>页面签名缓存（小时，0.5–24）</span>
          <input type="number" min="0.5" max="24" step="0.5" data-path="x.shellTtlMs" data-scale="3600000">
        </label>
        <label class="field"><span>无头浏览器空闲回收（分钟，1–360）</span>
          <input type="number" min="1" max="360" step="1" data-path="x.browserIdleMs" data-scale="60000">
        </label>
        <label class="field"><span>回切直连探测间隔（分钟，5–1440）</span>
          <input type="number" min="5" max="1440" step="5" data-path="x.probeIntervalMs" data-scale="60000">
        </label>
        <label class="field full"><span>浏览器路径 <span class="tag hot">下次拉起浏览器生效</span></span>
          <input type="text" data-path="x.browserPath" placeholder="留空自动查找 Chrome → Edge → Brave">
        </label>
      </div>
    </details>
    <details>
      <summary>日志与控制台</summary>
      <div class="grid">
        <label class="field"><span>日志级别</span>
          <select data-path="log.level">
            <option value="debug">debug（最详细）</option>
            <option value="info">info</option>
            <option value="warn">warn</option>
            <option value="error">error</option>
          </select>
        </label>
        <label class="field"><span>日志保留（天，1–90）</span>
          <input type="number" min="1" max="90" step="1" data-path="log.keepDays">
        </label>
        <label class="field"><span>控制台端口（1024–65535）<span class="tag restart">需重启</span></span>
          <input type="number" min="1024" max="65535" step="1" data-path="adminHttp.port">
        </label>
      </div>
    </details>
    <div class="row">
      <button id="btnSaveConfig" class="primary">保存本机配置</button>
      <button id="btnResetConfig">恢复默认本机参数</button>
    </div>
    <div id="configMsg" class="msg"></div>
  </section>

  <section class="wide" data-view="diagnostics" hidden>
    <h2>日志与控制</h2>
    <div class="row" style="margin-top:0">
      <button id="btnReconnect">手动重连</button>
      <button id="btnLogs">刷新日志</button>
    </div>
    <div id="ctrlMsg" class="msg"></div>
    <pre id="logs" style="margin-top:12px">（暂无日志）</pre>
  </section>
</main>
<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  function selectView() {
    var links = Array.from(document.querySelectorAll('.console-nav a'));
    var current = links.find(link => link.hash === location.hash) || links[0];
    links.forEach(link => {
      if (link === current) link.setAttribute('aria-current','page');
      else link.removeAttribute('aria-current');
    });
    document.querySelectorAll('[data-view]').forEach(section => { section.hidden = '#' + section.dataset.view !== current.hash; });
      window.scrollTo(0, 0);
    if (current.hash === '#diagnostics') loadLogs();
  }
  window.addEventListener('hashchange', selectView);
  function text(id, value) { $(id).textContent = value === undefined || value === null || value === '' ? '—' : String(value); }
  function say(id, message, kind) {
    var el = $(id); el.textContent = message || '';
    el.className = 'msg' + (kind ? ' ' + kind : '');
  }
  function fmtDuration(ms) {
    if (!ms || ms < 0) return '—';
    var s = Math.floor(ms / 1000), m = Math.floor(s / 60), h = Math.floor(m / 60), d = Math.floor(h / 24);
    if (d) return d + ' 天 ' + (h % 24) + ' 小时';
    if (h) return h + ' 小时 ' + (m % 60) + ' 分';
    if (m) return m + ' 分';
    return s + ' 秒';
  }
  async function api(path, options) {
    var response = await fetch(path, Object.assign({ headers: { 'Content-Type': 'application/json' } }, options || {}));
    var data = null;
    try { data = await response.json(); } catch (e) { data = null; }
    if (!response.ok) throw new Error((data && data.error) || ('HTTP ' + response.status));
    return data;
  }
  function engineLabel(state) {
    if (!state) return '—';
    if (state.engine === 'browser') return '无头浏览器兜底' + (state.degradeReason ? '（' + state.degradeReason + '）' : '');
    return '纯 Node 直连';
  }
  var siteLogins, displayLogin;
  function render(state) {
    siteLogins = state.siteLogins;
    if (displayLogin) displayLogin(siteLogins);
    var computer = state.computer || {};
    $('setupHelp').hidden = Boolean(state.serverUrl);
    if (!state.serverUrl && state.dataDir) {
      var launcher = /^[A-Za-z]:/.test(state.dataDir) ? '.\\\\wt-daemon.cmd' : 'wt-daemon';
      $('setupCommands').textContent = ['stop','init','start'].map(command =>
        launcher + ' ' + command + ' --data-dir "' + state.dataDir + '"').join('\\n');
    }
    $('pairingHint').hidden = Boolean(state.serverUrl);
    $('btnReconnect').hidden = !state.serverUrl;
    var x = state.x || {};
    var engine = state.engine || {};
    var browser = engine.browser || {};
    $('dot').className = 'dot ' + (computer.online ? 'on' : 'off');
    text('chip', computer.online ? '电脑端在线' : (computer.configured ? '电脑端离线' : '未配对'));
    text('clock', new Date(state.now || Date.now()).toLocaleTimeString());
    text('serverUrl', state.serverUrl);
    text('online', computer.online ? '在线' : (computer.error || '离线'));
    text('keyId', computer.keyId);
    text('uptime', fmtDuration(state.uptimeMs));
    text('proxy', state.proxy);
    text('ytProxy', state.proxy || '直连');
    text('engine', engineLabel(engine));
    text('xAccount', x.screenName ? '@' + x.screenName : (x.login ? '已登录' : '未登录'));
    text('xCookies', x.cookies ? (x.cookies + ' 个' + (x.login ? ' · 登录态完整' : ' · 缺 auth_token/ct0')) : '—');
    text('browser', browser.running ? ('运行中' + (browser.pid ? ' · PID ' + browser.pid : '') + (browser.memoryMb ? ' · ' + browser.memoryMb + ' MB' : '')) : '未启动');
    text('engineError', engine.degradeReason || engine.direct && engine.direct.lastError || computer.error || '');
    var tbody = $('rooms'); tbody.textContent = '';
    var rooms = computer.rooms || [];
    if (!rooms.length) {
      var row = document.createElement('tr');
      var cell = document.createElement('td');
      cell.colSpan = 5; cell.className = 'empty'; cell.textContent = '暂无房间';
      row.appendChild(cell); tbody.appendChild(row);
    } else {
      rooms.forEach(function (room) {
        var tr = document.createElement('tr');
        [room.roomId || room.id, room.mode || '', room.participants === undefined ? '' : room.participants,
         room.connected === false ? '未连接' : '已连接', room.error || ''].forEach(function (value) {
          var td = document.createElement('td'); td.textContent = value; tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
    }
  }
  async function refresh() {
    try { render(await api('/api/state')); }
    catch (error) {
      $('dot').className = 'dot off'; text('chip', '本页面已断开');
      siteLogins = null;
      if (displayLogin) displayLogin(siteLogins);
    }
  }
  function mountAccess(root) {
    return (${bindSiteAccess.toString()})(root, ${JSON.stringify(SITE_NAMES)}, ${JSON.stringify(PEER_INSTANCES)}, {
      status: site => api('/api/site-access/' + site),
      openSite: (site, view, instance) => api('/api/site-window/' + site, { method: 'POST', body: JSON.stringify({ view, instance }) }),
      watchLogin: (key, display) => {
        displayLogin = values => display(values === null ? { state: 'offline' } : values && values[key]);
        displayLogin(siteLogins);
        return () => { displayLogin = null; };
      },
      save: (site, input) => api('/api/site-access/' + site, { method: 'PUT', body: JSON.stringify(input) }),
      loginX: async () => {
        const result = await api('/api/x/login', { method: 'POST', body: '{}' });
        refresh();
        return result.verified ? 'X 登录成功' : '已保存 Cookie，账号待确认';
      }
    });
  }
  var siteEditor = (${bindSiteSettings.toString()})(document.getElementById('site-settings'), ${JSON.stringify(SITE_NAMES)}, ${JSON.stringify(PEER_INSTANCES)}, mountAccess);
  function settingsInputs() { return document.querySelectorAll('[data-setting]'); }
  function fillSettings(settings, scope) {
    var values = settings || {};
    if (scope !== 'policy') siteEditor.fill(values.sites);
    if (scope === 'sites') return;
    Array.prototype.forEach.call(settingsInputs(), function (el) {
      var path = el.getAttribute('data-setting');
      var type = el.getAttribute('data-type');
      var value = values[path];
      if (type === 'boolean') el.checked = value === true;
      else if (type === 'topics') el.value = (Array.isArray(value) ? value : []).join(', ');
      else el.value = value === undefined || value === null ? '' : String(value);
    });
  }
  function collectSettings() {
    var payload = { sites: siteEditor.read() };
    Array.prototype.forEach.call(settingsInputs(), function (el) {
      var path = el.getAttribute('data-setting');
      var type = el.getAttribute('data-type');
      if (type === 'boolean') payload[path] = el.checked;
      else if (type === 'topics') {
        payload[path] = el.value.split(/[,，;；\\n]+/).map(function (s) { return s.trim(); }).filter(Boolean);
      } else if (type === 'number') {
        var number = Number(el.value);
        if (el.value !== '' && isFinite(number)) payload[path] = number;
      } else {
        payload[path] = el.value;
      }
    });
    return payload;
  }
  async function loadSettings() {
    try {
      var data = await api('/api/settings');
      fillSettings(data.settings || {});
      document.querySelectorAll('#site-settings .site-toggle input, #site-settings .site-prefs input, #site-settings .site-prefs textarea, [data-setting]').forEach(input => {
        input.disabled = data.writable === false;
      });
      ['btnSaveSettings','btnSavePolicy','btnResetSettings'].forEach(id => { $(id).disabled = data.writable === false; });
      if (data.writable === false) {
        ['settingsMsg','policyMsg'].forEach(id => say(id, '可在本机登录站点。同步设置需要先配对电脑账号，步骤见「本机服务」。'));
      }
    } catch (error) {
      ['settingsMsg','policyMsg'].forEach(id => say(id, '正在重新读取设置。' + error.message, 'err'));
      setTimeout(loadSettings, 3000);
    }
  }
  var CONFIG_LABELS = {
    'adminHttp.enabled': '控制台开关',
    'adminHttp.host': '控制台监听地址',
    'adminHttp.port': '控制台端口'
  };
  function pathGet(object, dotted) {
    var value = object;
    var parts = dotted.split('.');
    for (var i = 0; i < parts.length; i += 1) {
      if (value === null || value === undefined) return undefined;
      value = value[parts[i]];
    }
    return value;
  }
  function pathSet(target, dotted, value) {
    var parts = dotted.split('.');
    var node = target;
    for (var i = 0; i < parts.length - 1; i += 1) {
      if (!node[parts[i]] || typeof node[parts[i]] !== 'object') node[parts[i]] = {};
      node = node[parts[i]];
    }
    node[parts[parts.length - 1]] = value;
  }
  function configInputs() { return document.querySelectorAll('[data-path]'); }
  function showRestart(fields) {
    var banner = $('restartBanner');
    if (!fields || !fields.length) {
      banner.hidden = true;
      $('restartFields').textContent = '';
      return;
    }
    banner.hidden = false;
    $('restartFields').textContent = fields.map(function (path) {
      return CONFIG_LABELS[path] || path;
    }).join('、');
  }
  async function loadConfig() {
    try {
      var data = await api('/api/config');
      Array.prototype.forEach.call(configInputs(), function (el) {
        var path = el.getAttribute('data-path');
        var scale = Number(el.getAttribute('data-scale') || 0);
        var value = pathGet(data.config || {}, path);
        if (el.tagName === 'SELECT') el.value = value === undefined || value === null ? '' : String(value);
        else if (scale) el.value = value === undefined || value === null ? '' : String(Math.round((Number(value) / scale) * 1000) / 1000);
        else el.value = value === undefined || value === null ? '' : String(value);
      });
      showRestart(data.restartRequired || []);
    } catch (error) { say('configMsg', '读取本机配置失败：' + error.message, 'err'); }
  }
  function collectConfig() {
    var payload = {};
    Array.prototype.forEach.call(configInputs(), function (el) {
      var dotted = el.getAttribute('data-path');
      var scale = Number(el.getAttribute('data-scale') || 0);
      var value;
      if (el.tagName === 'SELECT') value = el.value;
      else if (scale) {
        value = Number(el.value);
        if (!isFinite(value)) return;
        value = value * scale;
      } else value = el.value.trim();
      pathSet(payload, dotted, value);
    });
    return payload;
  }
  $('btnSaveConfig').onclick = function () {
    run(this, 'configMsg', async function () {
      say('configMsg', '正在保存…');
      var data = await api('/api/config', { method: 'PUT', body: JSON.stringify(collectConfig()) });
      var restart = data.restartRequired || [];
      showRestart(restart);
      say('configMsg', restart.length ? '已保存；部分修改需重启后台服务后生效' : '已保存，全部立即生效',
        restart.length ? 'err' : 'ok');
      await loadConfig();
      refresh();
    }).catch(function (error) { say('configMsg', '保存失败：' + error.message, 'err'); });
  };
  $('btnResetConfig').onclick = function () {
    if (!window.confirm('将本机服务与 X 引擎参数恢复默认（保留站点、电脑账号、token 与代理地址），继续？')) return;
    run(this, 'configMsg', async function () {
      say('configMsg', '正在恢复…');
      var data = await api('/api/config/reset', { method: 'POST', body: '{}' });
      showRestart(data.restartRequired || []);
      say('configMsg', '已恢复默认参数', 'ok');
      await loadConfig();
      refresh();
    }).catch(function (error) { say('configMsg', '恢复失败：' + error.message, 'err'); });
  };
  async function loadLogs() {
    try {
      var data = await api('/api/logs?lines=100');
      $('logs').textContent = (data.lines && data.lines.length) ? data.lines.join('\\n') : '（暂无日志）';
    } catch (error) { $('logs').textContent = '读取日志失败：' + error.message; }
  }
  async function run(button, target, task) {
    button.disabled = true;
    try { await task(); }
    finally { button.disabled = false; }
  }
  $('btnReconnect').onclick = function () {
    run(this, 'ctrlMsg', async function () {
      say('ctrlMsg', '正在重连…');
      await api('/api/reconnect', { method: 'POST', body: '{}' });
      say('ctrlMsg', '已重连', 'ok'); refresh();
    }).catch(function (error) { say('ctrlMsg', error.message, 'err'); });
  };
  $('btnTest').onclick = function () {
    run(this, 'xMsg', async function () {
      say('xMsg', '正在测试…');
      var result = await api('/api/x/test', { method: 'POST', body: '{}' });
      say('xMsg', result.ok ? ('通过（' + engineLabel(result) + (result.screenName ? ' · @' + result.screenName : '') + '）') : ('失败：' + (result.reason || '未知错误')), result.ok ? 'ok' : 'err');
    }).catch(function (error) { say('xMsg', error.message, 'err'); });
  };
  $('btnTestYt').onclick = function () {
    run(this, 'ytMsg', async function () {
      say('ytMsg', '正在解析…');
      var url = ($('ytTestUrl').value || '').trim();
      var result = await api('/api/youtube/test', { method: 'POST', body: JSON.stringify({ url: url }) });
      if (result.ok) {
        var secs = result.durationMs ? (' · ' + Math.round(result.durationMs / 1000) + 's') : '';
        say('ytMsg', '通过：' + (result.title || result.id) + (result.author ? ' — ' + result.author : '') + secs, 'ok');
      } else {
        say('ytMsg', '失败：' + (result.reason || '未知错误'), 'err');
      }
    }).catch(function (error) { say('ytMsg', error.message, 'err'); });
  };
  $('btnDirect').onclick = function () {
    run(this, 'xMsg', async function () {
      say('xMsg', '正在尝试直连…');
      var result = await api('/api/x/direct', { method: 'POST', body: '{}' });
      say('xMsg', result.ok ? '直连可用，已切换' : ('直连仍不可用：' + (result.reason || '')), result.ok ? 'ok' : 'err');
      refresh();
    }).catch(function (error) { say('xMsg', error.message, 'err'); });
  };
  $('btnLogin').onclick = function () {
    run(this, 'xMsg', async function () {
      say('xMsg', '已弹出浏览器，请在窗口中完成登录…');
      var result = await api('/api/x/login', { method: 'POST', body: '{}' });
      say('xMsg', result.verified ? ('登录成功' + (result.screenName ? '：@' + result.screenName : '')) : 'Cookie 已保存，但未能确认账号', result.verified ? 'ok' : 'err');
      refresh();
    }).catch(function (error) { say('xMsg', error.message, 'err'); });
  };
  $('btnCookie').onclick = function () {
    run(this, 'xMsg', async function () {
      var content = $('cookieText').value;
      if (!content.trim()) { say('xMsg', '请先粘贴 Cookie', 'err'); return; }
      var data = await api('/api/x/cookie', { method: 'POST', body: JSON.stringify({ text: content }) });
      say('xMsg', '已导入 ' + data.accepted + '/' + data.total + ' 个 Cookie', 'ok');
      $('cookieText').value = '';
      refresh();
    }).catch(function (error) { say('xMsg', error.message, 'err'); });
  };
  async function saveScope(scope, reset) {
    var msg = scope === 'sites' ? 'settingsMsg' : 'policyMsg';
    var buttons = ['btnSaveSettings','btnSavePolicy','btnResetSettings'];
    buttons.forEach(id => { $(id).disabled = true; });
    try {
      say(msg, '正在保存…');
      var current = await api('/api/settings');
      var draft = collectSettings();
      var next = scope === 'sites' ? Object.assign({}, current.settings, {sites: draft.sites})
        : Object.assign({}, reset ? current.defaults : draft, {sites: current.settings.sites});
      if (reset) next.exploreTopics = current.settings.exploreTopics;
      var data = await api('/api/settings', { method: 'PUT', body: JSON.stringify(next) });
      fillSettings(data.settings, scope);
      say(msg, '已保存，在线房间已同步', 'ok');
    } catch (error) { say(msg, '保存失败：' + error.message, 'err'); }
    finally { buttons.forEach(id => { $(id).disabled = false; }); }
  }
  $('btnSaveSettings').onclick = () => saveScope('sites');
  $('btnSavePolicy').onclick = () => saveScope('policy');
  $('btnResetSettings').onclick = function () {
    if (window.confirm('恢复通用策略默认值？已保存的探索话题和各站点配置会保留。')) saveScope('policy', true);
  };
  $('btnLogs').onclick = loadLogs;
  refresh();
  loadSettings();
  loadConfig();
  selectView();
  setInterval(refresh, 3000);
  setInterval(() => { if (location.hash === '#diagnostics' && !document.hidden) loadLogs(); }, 10000);
})();
</script>
</body>
</html>`;
}
