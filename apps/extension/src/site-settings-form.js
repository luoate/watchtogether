export function bindSiteSettings(root, names, instances, mountAccess) {
  const group = (parent, className) => {
    const el = document.createElement('div');
    el.className = className;
    parent.append(el);
    return el;
  };
  const field = (parent, caption, tag, type) => {
    const label = document.createElement('label');
    label.className = 'site-field';
    const name = document.createElement('span');
    name.textContent = caption;
    const input = document.createElement(tag);
    if (type) input.type = type;
    label.append(name, input);
    parent.append(label);
    return input;
  };
  const bar = group(root, 'site-bar');
  const identity = group(bar, 'site-identity');
  const mark = group(identity, 'site-mark');
  mark.setAttribute('aria-hidden', 'true');
  const select = field(identity, '当前站点', 'select');
  for (const [value, label] of Object.entries(names)) select.add(new Option(label, value));
  const enabled = field(bar, '启用此站点', 'input', 'checkbox');
  enabled.parentElement.classList.add('site-toggle');

  const access = group(root, 'site-access');
  const showAccess = mountAccess?.(access);
  const prefs = group(root, 'site-prefs');
  const heading = document.createElement('h3');
  heading.textContent = '推荐与片单';
  prefs.append(heading);
  const fields = group(prefs, 'site-pref-fields');
  const tuning = group(fields, 'site-tuning');
  const manual = field(tuning, '手动推荐条数', 'input', 'number');
  const auto = field(tuning, '自动补片条数', 'input', 'number');
  for (const el of [manual, auto]) { el.min = 1; el.max = 20; el.placeholder = '继承通用值'; }
  const topics = field(tuning, '探索关键词', 'textarea');
  topics.rows = 2;
  topics.placeholder = '用逗号或换行分隔，留空继承';
  topics.parentElement.classList.add('site-span');
  const instance = field(tuning, 'PeerTube 搜索站点', 'select');
  instance.parentElement.classList.add('site-span');
  for (const host of instances) instance.add(new Option(host, host));
  const catalog = field(fields, '本站片单', 'textarea');
  catalog.rows = 5;
  catalog.placeholder = '每行一个完整视频链接，可在空格后填写标题或关键词';
  let profiles = {}, current = select.value;
  const usesCatalog = () => !['x', 'youtube'].includes(current);
  function save() {
    const profile = {};
    if (!enabled.checked) profile.enabled = false;
    if (manual.value) profile.manualLimit = Number(manual.value);
    if (auto.value) profile.autoLimit = Number(auto.value);
    if (topics.value.trim()) profile.exploreTopics = topics.value.split(/[,，;；\n]+/).map(s => s.trim()).filter(Boolean);
    if (current === 'peertube') profile.instance = instance.value;
    if (usesCatalog() && catalog.value.trim()) profile.catalog = catalog.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    profiles[current] = profile;
  }
  function show() {
    const p = profiles[current] || {};
    root.dataset.site = current;
    heading.textContent = usesCatalog() ? '推荐与片单' : '推荐设置';
    fields.classList.toggle('no-catalog', !usesCatalog());
    enabled.checked = p.enabled !== false;
    manual.value = p.manualLimit ?? '';
    auto.value = p.autoLimit ?? '';
    topics.value = (p.exploreTopics || []).join(', ');
    catalog.value = (p.catalog || []).join('\n');
    catalog.parentElement.hidden = !usesCatalog();
    instance.value = p.instance || instances[0];
    instance.parentElement.hidden = current !== 'peertube';
    showAccess?.(current, instance.value);
  }
  instance.onchange = () => showAccess?.(current, instance.value);
  select.onchange = () => { save(); current = select.value; show(); };
  show();
  return {
    fill(values) { profiles = structuredClone(values || {}); show(); },
    read() { save(); return profiles; },
  };
}

// Also embedded as a standalone function in the daemon's loopback console.
export function bindSiteAccess(root, names, instances, api) {
  let active = '';
  let stopWatching;
  function element(tag, label) {
    const el = document.createElement(tag);
    el.textContent = label;
    return el;
  }
  function link(label, href) {
    const anchor = element('a', label);
    anchor.href = href;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    return anchor;
  }
  function button(label) {
    const el = element('button', label);
    el.type = 'button';
    return el;
  }
  function input(parent, label, secret) {
    const wrap = element('label', label);
    wrap.className = 'site-field';
    const control = document.createElement('input');
    control.type = secret ? 'password' : 'text';
    control.autocomplete = 'off';
    control.spellcheck = false;
    wrap.append(control);
    parent.append(wrap);
    return control;
  }
  return function show(site, instance) {
    const host = instances.includes(instance) ? instance : instances[0];
    const key = site === 'peertube' ? host : site;
    if (active === key) return;
    active = key;
    stopWatching?.();
    stopWatching = null;
    root.replaceChildren();
    const label = names[site];
    const note = element('p', '');
    note.setAttribute('role', 'status');
    const account = element('div', '');
    account.className = 'site-account';
    account.append(element('h3', '站点账号'));
    root.append(account);
    if (site === 'x' && api.loginX) {
      const login = button('登录 X 解析账号');
      login.className = 'site-login';
      login.onclick = async () => {
        login.disabled = true;
        note.textContent = '请在弹出的浏览器中完成登录';
        try { note.textContent = await api.loginX(); }
        catch (error) { note.textContent = error.message; }
        finally { login.disabled = false; }
      };
      account.append(element('p', '使用 X 账号为电脑端找片。'), login, note);
      return;
    }
    const caption = site === 'douyin' ? '打开抖音并点「登录」' : '登录 ' + label + (site === 'peertube' ? ' · ' + host : '');
    if (api.openSite) {
      const login = button(caption);
      login.className = 'site-login';
      const home = button('打开并检查登录状态');
      const actions = element('div', '');
      actions.className = 'site-actions';
      actions.append(login, home);
      const feedback = element('p', '');
      feedback.setAttribute('role', 'status');
      const status = element('p', '');
      status.setAttribute('role', 'status');
      account.append(status);
      stopWatching = api.watchLogin(key, value => {
        const last = value?.lastCheck;
        const history = last ? '上次核验' + (last.signedIn ? '已登录' : '未登录') + '（' + new Date(last.at).toLocaleString() + '）' : '';
        const labels = {
          checking: '正在核验登录状态…',
          waiting: '等待返回本站 · 请在专用窗口完成登录',
          signedIn: site === 'bilibili' ? '已登录 · 哔哩哔哩已确认' : '已登录 · 本站页面已显示账号',
          signedOut: '未登录 · 完成登录后会自动更新',
          unavailable: site === 'bilibili' ? '暂时无法核验，请保持本站页面打开，稍后将自动重试。'
            : '暂未识别账号状态。请打开原站的账号菜单，控制台会重新检查。',
          closed: history || '窗口已关闭，本次登录尚未确认。',
          idle: history || '尚未核验登录状态',
          offline: '电脑端连接中断，当前状态未知',
        };
        let label = labels[value?.state] || '正在读取账号状态…';
        if (history && (value.state === 'unavailable' || value.state === 'waiting')) label += ' ' + history;
        if (status.textContent !== label) status.textContent = label;
        status.dataset.state = value?.state === 'signedIn' ? 'ready' : '';
      });
      account.append(element('p', ['bilibili', 'douyin'].includes(site)
        ? '登录后，在「找片 → ' + label + ' → 账号首页推荐」可读取这个账号推荐页展示的视频。关键词搜索使用本站片单。'
        : '在专用窗口完成登录，看到上方显示「已登录」后即可关闭。以前登录过可直接检查。'), actions, feedback);
      async function open(view) {
        login.disabled = home.disabled = true;
        feedback.textContent = '正在打开浏览器…';
        try {
          await api.openSite(site, view, site === 'peertube' ? host : undefined);
          feedback.textContent = '';
        } catch (error) { feedback.textContent = error.message; }
        finally { login.disabled = home.disabled = false; }
      }
      login.onclick = () => open('login');
      home.onclick = () => open('home');
    } else {
      const login = link(caption, api.siteAccountUrl(site, 'login', host));
      login.className = 'site-login';
      account.append(element('p', site === 'x'
        ? '扩展会使用当前浏览器的 X 会话找片。'
        : '在当前浏览器登录原站观看。房间成员各自登录。'), login);
    }
    if (!['twitch', 'vimeo'].includes(site)) return;

    const auth = element('div', '');
    auth.className = 'site-auth';
    const head = element('div', '');
    head.className = 'site-auth-head';
    head.append(element('h3', '本机在线搜索授权'), note);
    const inputs = element('div', '');
    inputs.className = 'site-credentials';
    auth.append(head, inputs);
    root.append(auth);
    const client = site === 'twitch' ? input(inputs, 'Client ID', false) : null;
    const token = input(inputs, site === 'twitch' ? 'App Access Token' : 'Access Token', true);
    const save = button('验证并保存凭据');
    save.className = 'site-primary';
    const clear = button('移除本机凭据');
    clear.hidden = true;
    const help = link('获取搜索凭据', site === 'twitch'
      ? 'https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/#client-credentials-grant-flow'
      : 'https://developer.vimeo.com/apps');
    const actions = element('div', '');
    actions.className = 'site-actions';
    actions.append(save, clear, help);
    auth.append(actions);
    let revision = 0;
    function status(value) {
      note.dataset.state = value.source === 'none' ? 'empty' : 'ready';
      clear.hidden = value.source !== 'local';
      note.textContent = { local: '已保存本机搜索凭据', environment: '正在使用服务环境变量', none: '尚未配置在线搜索凭据' }[value.source];
    }
    api.status(site).then(value => { if (!revision) status(value); }).catch(error => { if (!revision) { note.dataset.state = 'error'; note.textContent = error.message; } });
    async function update(remove) {
      revision++;
      save.disabled = clear.disabled = true;
      note.dataset.state = 'busy';
      note.textContent = remove ? '正在移除…' : '正在验证搜索权限…';
      try {
        const value = await api.save(site, remove ? { clear: true } : { clientId: client?.value, token: token.value });
        token.value = '';
        if (client) client.value = '';
        status(value);
      } catch (error) { note.dataset.state = 'error'; note.textContent = error.message; }
      finally { save.disabled = clear.disabled = false; }
    }
    save.onclick = () => update(false);
    clear.onclick = () => update(true);
  };
}
