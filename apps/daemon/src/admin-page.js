// The zero-build local console page.
//
// Everything is rendered client-side from /api/state so no daemon data is
// interpolated into HTML. It is deliberately plain: one file, no bundler, and
// it never leaves the loopback interface.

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
  @media (max-width: 720px) { main { grid-template-columns: 1fr; } }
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
<main>
  <section>
    <h2>运行总览</h2>
    <dl>
      <dt>站点</dt><dd id="serverUrl">—</dd>
      <dt>电脑端</dt><dd id="online">—</dd>
      <dt>keyId</dt><dd id="keyId">—</dd>
      <dt>进程</dt><dd id="uptime">—</dd>
      <dt>代理</dt><dd id="proxy">—</dd>
    </dl>
  </section>

  <section>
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

  <section class="wide">
    <h2>活跃房间</h2>
    <table>
      <thead><tr><th>房间</th><th>模式</th><th>人数</th><th>状态</th><th>最近错误</th></tr></thead>
      <tbody id="rooms"><tr><td colspan="5" class="empty">暂无房间</td></tr></tbody>
    </table>
  </section>

  <section>
    <h2>推荐设置</h2>
    <label>探索话题（逗号分隔）</label>
    <input id="topics" type="text" placeholder="Cats, space, music">
    <label><input id="relatedEnabled" type="checkbox"> 相似推荐</label>
    <label><input id="exploreEnabled" type="checkbox"> 探索推荐</label>
    <div class="row"><button id="btnSaveSettings" class="primary">保存设置</button></div>
    <div id="settingsMsg" class="msg"></div>
  </section>

  <section>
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
  function render(state) {
    var computer = state.computer || {};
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
    catch (error) { $('dot').className = 'dot off'; text('chip', '本页面已断开'); }
  }
  async function loadSettings() {
    try {
      var data = await api('/api/settings');
      var settings = data.settings || {};
      $('topics').value = (settings.exploreTopics || []).join(', ');
      $('relatedEnabled').checked = settings.relatedEnabled !== false;
      $('exploreEnabled').checked = settings.exploreEnabled !== false;
    } catch (error) { say('settingsMsg', '读取设置失败：' + error.message, 'err'); }
  }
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
  $('btnSaveSettings').onclick = function () {
    run(this, 'settingsMsg', async function () {
      var payload = {
        exploreTopics: $('topics').value.split(',').map(function (s) { return s.trim(); }).filter(Boolean),
        relatedEnabled: $('relatedEnabled').checked,
        exploreEnabled: $('exploreEnabled').checked
      };
      var data = await api('/api/settings', { method: 'PUT', body: JSON.stringify(payload) });
      say('settingsMsg', '已保存', 'ok');
    }).catch(function (error) { say('settingsMsg', '保存失败：' + error.message, 'err'); });
  };
  $('btnLogs').onclick = loadLogs;
  refresh();
  loadSettings();
  loadLogs();
  setInterval(refresh, 3000);
  setInterval(loadLogs, 10000);
})();
</script>
</body>
</html>`;
}
