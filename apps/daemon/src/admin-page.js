// The zero-build local console page.
//
// Everything is rendered client-side from /api/state so no daemon data is
// interpolated into HTML. It is deliberately plain: one file, no bundler, and
// it never leaves the loopback interface.

import { siteSettingsCss } from '../../../packages/shared/src/site-settings-style.js';
import { bindSiteAccess, bindSiteSettings } from '../../../packages/shared/src/site-settings-form.js';
import {
  AGENT_SETTINGS_FIELDS,
  SITE_OVERRIDABLE_FIELDS,
  SITE_NAMES,
  PEER_INSTANCES,
} from '@wt/shared';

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
  header { display: flex; align-items: center; gap: 12px; padding: 16px 24px;
    border-bottom: 1px solid var(--line); background: var(--panel); }
  header h1 { font-size: 16px; margin: 0; font-weight: 650; letter-spacing: .01em; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--muted); flex: none; }
  .dot.on { background: var(--accent); } .dot.off { background: var(--bad); }
  .chip { font: 12px var(--mono); color: var(--muted); border: 1px solid var(--line);
    border-radius: 999px; padding: 1px 9px; }
  main { max-width: 1080px; margin: 0 auto; padding: 18px 24px 60px;
    display: grid; gap: 16px; grid-template-columns: 1fr 1fr; }
  section { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 16px 18px; }
  section.wide { grid-column: 1 / -1; }
  h2 { margin: 0 0 10px; font-size: 13px; text-transform: uppercase;
    letter-spacing: .06em; color: var(--muted); font-weight: 650; }
  dl { display: grid; grid-template-columns: 96px 1fr; gap: 6px 12px; margin: 0; }
  dt { color: var(--muted); } dd { margin: 0; font-family: var(--mono); font-size: 13px; overflow-wrap: anywhere; }
  .row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; align-items: center; }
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
  #hlsProfiles { display: grid; gap: 12px; margin-top: 12px; }
  .hls-profile { border: 1px solid var(--line); border-radius: 10px; margin: 0; padding: 12px; min-width: 0; }
  .hls-profile legend { color: var(--muted); padding: 0 6px; }
  details { margin-top: 10px; border-top: 1px dashed var(--line); padding-top: 10px; }
  details summary { cursor: pointer; font-size: 12px; font-weight: 600; letter-spacing: .03em;
    color: var(--muted); }
  details[open] summary { margin-bottom: 10px; }
  .site-extra { margin-top: 14px; padding: 14px 16px; border: 1px solid var(--line); border-radius: 10px; }
  .site-extra h3 { margin: 0 0 8px; font-size: 14px; font-weight: 650; }
  .site-extra ol { margin: 8px 0 0; padding-inline-start: 22px; }
  .site-extra li { padding: 4px 0; overflow-wrap: anywhere; }
  .site-extra li a { color: var(--accent); text-decoration: underline; }
  .site-extra li small { display: block; color: var(--muted); }
  #sitesView:not(:has(#site-settings[data-site="x"])) .x-only-tool { display: none; }
  #sitesView:not(:has(#site-settings[data-site="youtube"])) .yt-only-tool { display: none; }
  .console-nav { display: flex; gap: .3rem; flex-wrap: wrap; max-width: 1080px; margin: 14px auto 0; padding: 0 24px; }
  .console-nav a { color: var(--muted); font-weight: 600; padding: .5rem .95rem; text-decoration: none; border-radius: 8px; }
  .console-nav a[aria-current="page"] { background: var(--accent); color: var(--bg); }
  main > section[hidden] { display: none; }
  @media (max-width: 720px) { main { grid-template-columns: 1fr; } }
  @media (max-width: 520px) { .console-nav { padding: 0 12px; gap: 2px; } .console-nav a { padding: .5rem .6rem; } }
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
  <a href="#sites">站点管理</a>
  <a href="#hls">HLS 站点</a>
  <a href="#policy">全局默认策略</a>
  <a href="#service">本机服务与诊断</a>
</nav>
<main>
  <section id="restartBanner" class="banner" hidden>
    <strong>以下修改需重启后台服务后生效：</strong><span id="restartFields"></span>
  </section>

  <section class="wide" id="hlsView" data-view="hls" hidden>
    <h2>HLS 站点</h2>
    <label class="field check"><input type="checkbox" id="hlsEnabled">启用 HLS 直连</label>
    <p class="hint">保存到本机 streaming.json。填写列表地址及视频链接选择器后，手机可以按页浏览。</p>
    <div id="hlsProfiles"></div>
    <div class="row">
      <button id="hlsAdd" type="button" disabled>添加站点</button>
      <button id="hlsSave" type="button" class="primary" disabled>保存 HLS 配置</button>
      <button id="hlsReload" type="button">重新读取</button>
    </div>
    <div id="hlsMessage" class="msg" role="status"></div>
  </section>

  <template id="hlsProfileTemplate">
    <fieldset class="hls-profile">
      <legend>站点配置</legend>
      <div class="grid">
        <label class="field"><span>站点名称</span><input type="text" data-hls="name"></label>
        <label class="field"><span>播放页域名</span><input type="text" data-hls="pageHosts" placeholder="多个域名用逗号分隔"></label>
        <label class="field"><span>媒体 CDN 域名</span><input type="text" data-hls="mediaHosts" placeholder="多个域名用逗号分隔"></label>
        <label class="field"><span>Referer</span><input type="text" data-hls="referer" placeholder="page 或固定 HTTPS 地址"></label>
        <label class="field"><span>网页请求网络</span><select data-hls="network"><option value="inherit">跟随全局代理范围</option><option value="proxy">强制走代理</option><option value="direct">强制直连</option></select></label>
      </div>
      <details open>
        <summary>视频列表</summary>
        <div class="grid">
          <label class="field full"><span>HTTPS 列表地址</span><input type="text" data-hls="catalogUrl"></label>
          <label class="field"><span>列表读取方式</span><select data-hls="catalogMode"><option value="direct">读取网页 HTML</option><option value="browser">Chrome／Edge</option></select></label>
          <label class="field"><span>视频链接 CSS 选择器</span><input type="text" data-hls="linkSelector" placeholder=".video-card a[href]"></label>
          <label class="field"><span>下一页 CSS 选择器</span><input type="text" data-hls="nextSelector" placeholder="默认使用 rel=next"></label>
        </div>
        <div class="row"><button type="button" data-hls="preview">预览列表</button></div>
        <div data-hls="previewStatus" role="status"></div>
        <ol data-hls="previewResults"></ol>
      </details>
      <details>
        <summary>补充请求头和手动映射</summary>
        <div class="grid">
          <label class="field"><span>Origin</span><input type="text" data-hls="origin"></label>
          <label class="field"><span>User-Agent</span><input type="text" data-hls="userAgent"></label>
          <label class="field full"><span>手动映射 JSON</span><textarea data-hls="entries"></textarea></label>
        </div>
      </details>
      <div class="row"><button type="button" data-hls="remove">移除此站点</button></div>
    </fieldset>
  </template>

  <!-- 1. 站点管理 -->
  <section class="wide" id="sitesView" data-view="sites" aria-labelledby="siteSettingsTitle">
    <h2 id="siteSettingsTitle">站点管理</h2>
    <p class="hint">左侧总览全部视频站点的登录态与配置状态；右侧可为当前站点管理登录态、本机代理策略，以及选择「跟随全局默认」或独立覆写推荐策略。</p>
    <p class="hint" id="pairingHint" hidden>可以先在本机登录站点并调整代理。要保存推荐配置与片单到房间，请先<a href="#service">配对这台电脑</a>。</p>
    <div class="site-disclosure"><div id="site-settings"></div></div>

    <div class="site-extra x-only-tool">
      <h3>X 引擎与 Cookie 工具</h3>
      <dl>
        <dt>引擎</dt><dd id="engine">—</dd>
        <dt>X 账号</dt><dd id="xAccount">—</dd>
        <dt>Cookie</dt><dd id="xCookies">—</dd>
        <dt>无头进程</dt><dd id="browser">—</dd>
        <dt>最近错误</dt><dd id="engineError">—</dd>
      </dl>
      <div class="row">
        <button id="btnTest">测试 X 连通性</button>
        <button id="btnDirect">切回直连引擎</button>
      </div>
      <div id="xMsg" class="msg" role="status"></div>
      <details>
        <summary>粘贴导入 X Cookie</summary>
        <textarea id="cookieText" placeholder="粘贴 Cookie：键值对、Header 字符串、JSON 或 cookies.txt 内容"></textarea>
        <div class="row"><button id="btnCookie">导入 Cookie</button></div>
      </details>
    </div>

    <div class="site-extra starter-queue x-only-tool" aria-labelledby="starterQueueTitle">
      <h3 id="starterQueueTitle">X 首播预备队列</h3>
      <p id="starterQueueStatus" class="hint" role="status">正在读取队列…</p>
      <p id="starterQueueUpdated" class="hint" hidden></p>
      <ol id="starterQueueItems" hidden></ol>
    </div>

    <div class="site-extra yt-only-tool">
      <h3>YouTube 解析测试</h3>
      <p class="hint">匿名 InnerTube / oEmbed / RSS 可直接使用；输入链接或 11 位视频 ID 验证本机代理与解析是否畅通。</p>
      <div class="row">
        <input id="ytTestUrl" type="text" placeholder="输入 YouTube 链接或 11 位 ID（默认测试示例）" style="flex:1;min-width:180px;">
        <button id="btnTestYt">试解析 YouTube</button>
      </div>
      <div id="ytMsg" class="msg" role="status"></div>
    </div>

    <div class="row">
      <button id="btnSaveSettings" class="primary" disabled>保存站点配置</button>
    </div>
    <div id="settingsMsg" class="msg" role="status"></div>
  </section>

  <!-- 2. 全局默认策略 -->
  <section id="policy" data-view="policy" class="wide" hidden>
    <h2>全局默认策略</h2>
    <p class="hint">所有设为「跟随全局默认」的站点都会继承这里的配置；在「站点管理」里单独自定义某项后，以站点自定义值为准。</p>
    <div class="grid">
${SETTINGS_COMMON_HTML}
    </div>
    <details>
      <summary>高级参数</summary>
      <div class="grid">
${SETTINGS_ADVANCED_HTML}
      </div>
    </details>
    <div class="row">
      <button id="btnSavePolicy" class="primary" disabled>保存全局默认策略</button>
      <button id="btnResetSettings" disabled>恢复全局默认值</button>
    </div>
    <div id="policyMsg" class="msg" role="status"></div>
  </section>

  <!-- 3. 本机服务与诊断 -->
  <section id="service" data-view="service" hidden>
    <h2>运行总览</h2>
    <dl>
      <dt>站点</dt><dd id="serverUrl">—</dd>
      <dt>电脑端</dt><dd id="online">—</dd>
      <dt>keyId</dt><dd id="keyId">—</dd>
      <dt>进程</dt><dd id="uptime">—</dd>
      <dt>默认代理</dt><dd id="proxy">—</dd>
    </dl>
    <div class="row">
      <button id="btnReconnect">手动重连</button>
      <button id="btnLogs">刷新日志</button>
    </div>
    <div id="ctrlMsg" class="msg" role="status"></div>
  </section>

  <section data-view="service" hidden>
    <h2>活跃房间</h2>
    <table>
      <thead><tr><th>房间</th><th>模式</th><th>人数</th><th>状态</th><th>最近错误</th></tr></thead>
      <tbody id="rooms"><tr><td colspan="5" class="empty">暂无房间</td></tr></tbody>
    </table>
  </section>

  <section class="wide" data-view="service" hidden>
    <h2>本机配置（config.json）</h2>
    <div id="setupHelp" hidden>
      <p class="hint">首次配对时，在 daemon 目录依次运行以下命令。初始化时填写 WatchTogether 站点地址和电脑账号。命令会沿用这次登录视频站点时使用的资料目录。</p>
      <pre id="setupCommands"></pre>
    </div>
    <p class="hint">保存后写入本机 config.json。标「实时生效」的立即应用；标「需重启」的要重启 wt-daemon。各站点单独的代理覆写在「站点管理」中设置。</p>
    <details open>
      <summary>默认代理与电脑端轮询</summary>
      <div class="grid">
        <label class="field full"><span>代理地址 <span class="tag hot">实时生效</span></span>
          <input type="text" data-path="proxy.url" placeholder="http://127.0.0.1:7890（留空表示默认直连）">
        </label>
        <label class="field"><span>默认代理范围（站点设为跟随时生效）</span>
          <select data-path="proxy.scope">
            <option value="x-only">仅 X / YouTube 走代理</option>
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
    <div id="configMsg" class="msg" role="status"></div>
  </section>

  <section class="wide" data-view="service" hidden>
    <h2>最近日志</h2>
    <pre id="logs">（暂无日志）</pre>
  </section>
</main>
<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var HASH_ALIAS = { '#settingsSection': '#sites', '#diagnostics': '#service' };
  function selectView() {
    var hash = HASH_ALIAS[location.hash] || location.hash;
    var links = Array.from(document.querySelectorAll('.console-nav a'));
    var current = links.find(function (link) { return link.hash === hash; }) || links[0];
    links.forEach(function (link) {
      if (link === current) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    document.querySelectorAll('[data-view]').forEach(function (section) {
      section.hidden = '#' + section.dataset.view !== current.hash;
    });
    window.scrollTo(0, 0);
    if (current.hash === '#service') loadLogs();
    if (current.hash === '#hls' && streamingRevision === null) loadStreaming();
  }
  window.addEventListener('hashchange', selectView);

  function text(id, value) {
    var el = $(id);
    if (el) el.textContent = value === undefined || value === null || value === '' ? '—' : String(value);
  }
  function say(id, message, kind) {
    var el = $(id);
    if (!el) return;
    el.textContent = message || '';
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

  var siteAuthMap = null;
  var displayAuth = null;
  var localConfig = { proxy: { sites: {} } };
  var starterQueueView = '';
  var streamingRevision = null;
  var streamingConfig = {};
  var profileRecords = new WeakMap();

  function streamingField(card, name) {
    return card.querySelector('[data-hls="' + name + '"]');
  }
  function addStreamingProfile(value) {
    var card = $('hlsProfileTemplate').content.firstElementChild.cloneNode(true);
    profileRecords.set(card, value);
    var input = {
      name: value.name,
      pageHosts: (value.pageHosts || []).join(', '),
      mediaHosts: (value.mediaHosts || []).join(', '),
      referer: (value.headers || {}).referer,
      origin: (value.headers || {}).origin,
      userAgent: (value.headers || {}).userAgent,
      network: value.network || 'inherit',
      catalogUrl: (value.catalog || {}).url,
      catalogMode: (value.catalog || {}).mode || 'direct',
      linkSelector: (value.catalog || {}).linkSelector,
      nextSelector: (value.catalog || {}).nextSelector,
      entries: JSON.stringify(value.entries || [], null, 2)
    };
    Object.keys(input).forEach(function (key) { streamingField(card, key).value = input[key] || ''; });
    streamingField(card, 'remove').onclick = function () { card.remove(); };
    streamingField(card, 'preview').onclick = function () { previewStreamingProfile(card); };
    $('hlsProfiles').appendChild(card);
  }
  function streamingCards() { return Array.from($('hlsProfiles').children); }
  function collectStreaming() {
    var hosts = function (value) { return value.split(/[,，\\s]+/).filter(Boolean); };
    var profiles = streamingCards().map(function (card, index) {
      var original = profileRecords.get(card);
      var value = function (name) { return streamingField(card, name).value.trim(); };
      var entries;
      try { entries = JSON.parse(value('entries') || '[]'); }
      catch { throw new Error('第 ' + (index + 1) + ' 个站点的手动映射不是合法 JSON。'); }
      var catalogUrl = value('catalogUrl');
      return Object.assign({}, original, {
        name: value('name'),
        network: value('network'),
        pageHosts: hosts(value('pageHosts')),
        mediaHosts: hosts(value('mediaHosts')),
        headers: Object.assign({}, original.headers, {
          referer: value('referer'), origin: value('origin'), userAgent: value('userAgent')
        }),
        entries: entries,
        catalog: catalogUrl ? Object.assign({}, original.catalog, {
          url: catalogUrl, mode: value('catalogMode'), linkSelector: value('linkSelector'), nextSelector: value('nextSelector')
        }) : undefined
      });
    });
    return Object.assign({}, streamingConfig, { enabled: $('hlsEnabled').checked, profiles: profiles });
  }
  async function loadStreaming() {
    $('hlsReload').disabled = true;
    $('hlsSave').disabled = true;
    $('hlsAdd').disabled = true;
    say('hlsMessage', '正在读取…');
    try {
      var data = await api('/api/streaming');
      streamingRevision = data.revision;
      streamingConfig = data.config;
      $('hlsProfiles').replaceChildren();
      $('hlsEnabled').checked = data.config.enabled === true;
      (data.config.profiles || []).forEach(addStreamingProfile);
      $('hlsSave').disabled = false;
      $('hlsAdd').disabled = false;
      say('hlsMessage', '');
    } catch (error) { say('hlsMessage', error.message, 'err'); }
    finally { $('hlsReload').disabled = false; }
  }
  async function previewStreamingProfile(card) {
    var button = streamingField(card, 'preview');
    var status = streamingField(card, 'previewStatus');
    var results = streamingField(card, 'previewResults');
    button.disabled = true;
    status.textContent = streamingField(card, 'catalogMode').value === 'browser'
      ? '正在通过 daemon 电脑上的浏览器读取列表…'
      : '正在读取网页列表…';
    results.replaceChildren();
    try {
      var data = await api('/api/streaming/preview', {
        method: 'POST',
        body: JSON.stringify({ config: collectStreaming(), index: streamingCards().indexOf(card) })
      });
      status.textContent = data.count
        ? '本页读取 ' + data.count + ' 条' + (data.hasNext ? '，找到下一页。' : '。')
        : '没有匹配的播放页，请检查列表地址和视频链接选择器。';
      data.items.forEach(function (item) {
        var row = document.createElement('li');
        row.textContent = item.text + ' · ' + item.pageUrl;
        results.appendChild(row);
      });
    } catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  }
  $('hlsReload').onclick = loadStreaming;
  $('hlsAdd').onclick = function () {
    if (streamingCards().length >= 12) return say('hlsMessage', '最多添加 12 个站点。', 'err');
    addStreamingProfile({});
  };
  $('hlsSave').onclick = async function () {
    var button = this;
    button.disabled = true;
    say('hlsMessage', '正在保存…');
    try {
      var data = await api('/api/streaming', {
        method: 'PUT',
        body: JSON.stringify({ config: collectStreaming(), revision: streamingRevision })
      });
      streamingRevision = data.revision;
      streamingConfig = data.config;
      say('hlsMessage', '已保存，下一次请求生效。', 'ok');
    } catch (error) { say('hlsMessage', error.message, 'err'); }
    finally { button.disabled = false; }
  };

  function renderStarterQueue(queue, computer) {
    var items = (queue && queue.items) || [];
    var status = '等待电脑端配对后开始准备视频';
    if (queue) {
      var detail = !queue.enabled ? 'X 已在站点设置中关闭'
        : queue.refilling ? '正在补片'
        : !computer.online ? '等待电脑端连接'
        : queue.lastResult === 'error' ? '补片失败，稍后自动重试'
        : queue.lastResult === 'empty' ? '暂时没有新视频，稍后自动重试'
        : items.length >= queue.target ? '已备好' : '等待后台补片';
      status = '剩余 ' + items.length + ' / ' + queue.target + ' 条 · ' + detail;
    }
    var rendered = JSON.stringify([status, queue && queue.lastRefillAt, items]);
    if (starterQueueView === rendered) return;
    starterQueueView = rendered;
    text('starterQueueStatus', status);
    var updated = $('starterQueueUpdated');
    updated.hidden = !(queue && queue.lastRefillAt);
    if (!updated.hidden) updated.textContent = '上次补片 ' + new Date(queue.lastRefillAt).toLocaleString();
    var list = $('starterQueueItems');
    list.hidden = !items.length;
    list.replaceChildren.apply(list, items.map(function (item) {
      var row = document.createElement('li');
      var link = document.createElement('a');
      link.href = 'https://x.com/i/web/status/' + encodeURIComponent(item.id);
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = item.text || (item.author ? '查看 @' + item.author + ' 的视频' : '查看视频 ' + item.id);
      var meta = document.createElement('small');
      meta.textContent = (item.author ? '@' + item.author + ' · ' : '') + new Date(item.addedAt).toLocaleTimeString() + ' 加入';
      row.append(link, meta);
      return row;
    }));
  }

  function render(state) {
    siteAuthMap = state.siteAuth || {};
    siteEditor.updateAuth(siteAuthMap);
    if (displayAuth) displayAuth(siteAuthMap);
    var computer = state.computer || {};
    renderStarterQueue(state.starterQueue, computer);
    $('setupHelp').hidden = Boolean(state.serverUrl);
    if (!state.serverUrl && state.dataDir) {
      var launcher = /^[A-Za-z]:/.test(state.dataDir) ? '.\\\\wt-daemon.cmd' : 'wt-daemon';
      $('setupCommands').textContent = ['stop', 'init', 'start'].map(function (command) {
        return launcher + ' ' + command + ' --data-dir "' + state.dataDir + '"';
      }).join('\\n');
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
    text('engine', engineLabel(engine));
    text('xAccount', x.screenName ? '@' + x.screenName : (x.login ? '已登录' : '未登录'));
    text('xCookies', x.cookies ? (x.cookies + ' 个' + (x.login ? ' · 登录态完整' : ' · 缺 auth_token/ct0')) : '—');
    text('browser', browser.running ? ('运行中' + (browser.pid ? ' · PID ' + browser.pid : '') + (browser.memoryMb ? ' · ' + browser.memoryMb + ' MB' : '')) : '未启动');
    text('engineError', engine.degradeReason || (engine.direct && engine.direct.lastError) || computer.error || '');

    var tbody = $('rooms');
    tbody.textContent = '';
    var rooms = computer.rooms || [];
    if (!rooms.length) {
      var row = document.createElement('tr');
      var cell = document.createElement('td');
      cell.colSpan = 5;
      cell.className = 'empty';
      cell.textContent = '暂无房间';
      row.appendChild(cell);
      tbody.appendChild(row);
    } else {
      rooms.forEach(function (room) {
        var tr = document.createElement('tr');
        [room.roomId || room.id, room.mode || '', room.participants === undefined ? '' : room.participants,
          room.connected === false ? '未连接' : '已连接', room.error || ''].forEach(function (value) {
          var td = document.createElement('td');
          td.textContent = value;
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
    }
  }

  async function refresh() {
    try { render(await api('/api/state')); }
    catch (error) {
      $('dot').className = 'dot off';
      text('chip', '本页面已断开');
      text('starterQueueStatus', '控制台已断开，等待重新连接');
      starterQueueView = '';
      siteAuthMap = null;
      if (displayAuth) displayAuth(null);
    }
  }

  function mountAccess(root) {
    return (${bindSiteAccess.toString()})(root, ${JSON.stringify(SITE_NAMES)}, ${JSON.stringify(PEER_INSTANCES)}, {
      status: function (site) { return api('/api/site-access/' + site); },
      save: function (site, input) { return api('/api/site-access/' + site, { method: 'PUT', body: JSON.stringify(input) }); },
      watchAuth: function (key, display) {
        displayAuth = function (values) { display(values === null ? { state: 'offline' } : values && values[key]); };
        displayAuth(siteAuthMap);
        return function () { displayAuth = null; };
      },
      siteLogin: async function (site, instance) {
        var res = await api('/api/sites/' + site + '/login', { method: 'POST', body: JSON.stringify({ instance: instance }) });
        refresh();
        return res;
      },
      siteVerify: async function (site, instance, headless) {
        var res = await api('/api/sites/' + site + '/verify', { method: 'POST', body: JSON.stringify({ instance: instance, headless: headless !== false }) });
        refresh();
        return res;
      },
      siteLogout: async function (site, instance) {
        var res = await api('/api/sites/' + site + '/logout', { method: 'POST', body: JSON.stringify({ instance: instance }) });
        refresh();
        return res;
      },
    });
  }

  var siteEditor = (${bindSiteSettings.toString()})(
    document.getElementById('site-settings'),
    ${JSON.stringify(SITE_NAMES)},
    ${JSON.stringify(PEER_INSTANCES)},
    mountAccess,
    {
      overridableFields: ${JSON.stringify(SITE_OVERRIDABLE_FIELDS)},
      enumLabels: ${JSON.stringify(ENUM_LABELS)},
      proxyControl: {
        get: function (site) { return (localConfig.proxy && localConfig.proxy.sites && localConfig.proxy.sites[site]) || 'inherit'; },
        set: async function (site, mode) {
          var patch = { proxy: { sites: {} } };
          patch.proxy.sites[site] = mode;
          try {
            var res = await api('/api/config', { method: 'PUT', body: JSON.stringify(patch) });
            if (res && res.config) localConfig = res.config;
            say('settingsMsg', '已更新 ' + (${JSON.stringify(SITE_NAMES)}[site] || site) + ' 的本机代理策略并实时生效', 'ok');
          } catch (error) {
            say('settingsMsg', '更新代理策略失败：' + error.message, 'err');
          }
        },
      },
      onVerifyAll: async function () {
        say('settingsMsg', '正在后台串行核验已登录站点…');
        try {
          var res = await api('/api/sites/verify-all', { method: 'POST', body: '{}' });
          var results = res && res.results;
          var count = Array.isArray(results) ? results.length : (results ? Object.keys(results).length : 0);
          say('settingsMsg', count ? ('已完成 ' + count + ' 个站点的登录态核验') : '本机暂无需要核验的站点会话', 'ok');
          refresh();
        } catch (error) {
          say('settingsMsg', '批量核验失败：' + error.message, 'err');
        }
      },
    }
  );

  function settingsInputs() { return document.querySelectorAll('[data-setting]'); }
  function fillSettings(settings, scope) {
    var values = settings || {};
    if (scope !== 'policy') siteEditor.fill(values.sites, values);
    else siteEditor.fill(siteEditor.read(), values);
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
      siteEditor.setWritable(data.writable !== false);
      Array.prototype.forEach.call(settingsInputs(), function (input) {
        input.disabled = data.writable === false;
      });
      ['btnSaveSettings', 'btnSavePolicy', 'btnResetSettings'].forEach(function (id) {
        $(id).disabled = data.writable === false;
      });
      if (data.writable === false) {
        ['settingsMsg', 'policyMsg'].forEach(function (id) {
          say(id, '可在本机登录站点与调整代理。同步推荐配置需先配对电脑账号，步骤见「本机服务与诊断」。');
        });
      }
    } catch (error) {
      ['settingsMsg', 'policyMsg'].forEach(function (id) {
        say(id, '正在重新读取设置：' + error.message, 'err');
      });
      setTimeout(loadSettings, 3000);
    }
  }

  var CONFIG_LABELS = {
    'adminHttp.enabled': '控制台开关',
    'adminHttp.host': '控制台监听地址',
    'adminHttp.port': '控制台端口',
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
      localConfig = data.config || { proxy: { sites: {} } };
      Array.prototype.forEach.call(configInputs(), function (el) {
        var path = el.getAttribute('data-path');
        var scale = Number(el.getAttribute('data-scale') || 0);
        var value = pathGet(localConfig, path);
        if (el.tagName === 'SELECT') el.value = value === undefined || value === null ? '' : String(value);
        else if (scale) el.value = value === undefined || value === null ? '' : String(Math.round((Number(value) / scale) * 1000) / 1000);
        else el.value = value === undefined || value === null ? '' : String(value);
      });
      showRestart(data.restartRequired || []);
      siteEditor.updateProxy();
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
      say('ctrlMsg', '已重连', 'ok');
      refresh();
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
    var buttons = ['btnSaveSettings', 'btnSavePolicy', 'btnResetSettings'];
    buttons.forEach(function (id) { $(id).disabled = true; });
    try {
      say(msg, '正在保存…');
      var current = await api('/api/settings');
      var draft = collectSettings();
      var next = scope === 'sites' ? Object.assign({}, current.settings, { sites: draft.sites })
        : Object.assign({}, reset ? current.defaults : draft, { sites: current.settings.sites });
      if (reset) next.exploreTopics = current.settings.exploreTopics;
      var data = await api('/api/settings', { method: 'PUT', body: JSON.stringify(next) });
      fillSettings(data.settings, scope);
      say(msg, '已保存，在线房间已同步', 'ok');
    } catch (error) { say(msg, '保存失败：' + error.message, 'err'); }
    finally { buttons.forEach(function (id) { $(id).disabled = false; }); }
  }
  $('btnSaveSettings').onclick = function () { saveScope('sites'); };
  $('btnSavePolicy').onclick = function () { saveScope('policy'); };
  $('btnResetSettings').onclick = function () {
    if (window.confirm('恢复全局默认策略？已保存的探索话题和各站点配置会保留。')) saveScope('policy', true);
  };
  $('btnLogs').onclick = loadLogs;

  refresh();
  loadSettings();
  loadConfig();
  selectView();
  setInterval(refresh, 3000);
  setInterval(function () { if ((HASH_ALIAS[location.hash] || location.hash) === '#service' && !document.hidden) loadLogs(); }, 10000);
})();
</script>
</body>
</html>`;
}
