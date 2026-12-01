export function bindSiteSettings(root, names, instances, mountAccess) {
  const field = (caption, tag, type) => {
    const label = document.createElement('label');
    label.className = 'field';
    label.textContent = caption;
    const input = document.createElement(tag);
    if (type) input.type = type;
    label.append(input);
    root.append(label);
    return input;
  };
  const select = field('站点', 'select');
  for (const [value, label] of Object.entries(names)) select.add(new Option(label, value));
  const access = document.createElement('section');
  access.className = 'site-access';
  root.append(access);
  const showAccess = mountAccess?.(access);
  const enabled = field('启用此站点', 'input', 'checkbox');
  const manual = field('手动推荐条数（留空继承通用值）', 'input', 'number');
  const auto = field('自动补片条数（留空继承通用值）', 'input', 'number');
  for (const el of [manual, auto]) { el.min = 1; el.max = 20; }
  const topics = field('探索关键词（留空继承）', 'textarea');
  const instance = field('PeerTube 搜索站点', 'select');
  for (const host of instances) instance.add(new Option(host, host));
  const catalog = field('本站片单，每行填写完整视频链接，可在空格后添加标题或关键词', 'textarea');
  catalog.rows = 5;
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
  const urls = {
    x: 'https://x.com/i/flow/login',
    youtube: 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F',
    bilibili: 'https://passport.bilibili.com/login',
    douyin: 'https://www.douyin.com/',
    tiktok: 'https://www.tiktok.com/login',
    twitch: 'https://www.twitch.tv/login',
    vimeo: 'https://vimeo.com/log_in',
  };
  let active = '';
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
  function input(label, secret) {
    const wrap = element('label', label);
    const control = document.createElement('input');
    control.type = secret ? 'password' : 'text';
    control.autocomplete = 'off';
    control.spellcheck = false;
    wrap.append(control);
    root.append(wrap);
    return control;
  }
  return function show(site, instance) {
    const host = instances.includes(instance) ? instance : instances[0];
    const key = site === 'peertube' ? host : site;
    if (active === key) return;
    active = key;
    root.replaceChildren();
    const label = names[site];
    const note = element('p', '');
    note.setAttribute('role', 'status');
    if (site === 'x' && api.loginX) {
      const login = button('登录 X 解析账号');
      login.onclick = async () => {
        login.disabled = true;
        note.textContent = '请在弹出的浏览器中完成登录';
        try { note.textContent = await api.loginX(); }
        catch (error) { note.textContent = error.message; }
        finally { login.disabled = false; }
      };
      root.append(login, note);
      return;
    }
    const href = site === 'peertube' ? 'https://' + host + '/login' : urls[site];
    const caption = site === 'douyin' ? '打开抖音并点「登录」' : '登录 ' + label + (site === 'peertube' ? ' · ' + host : '');
    root.append(link(caption, href));
    if (site === 'x') {
      root.append(element('p', '请使用安装此扩展的浏览器登录。扩展会复用 X 会话进行找片。'));
      return;
    }
    root.append(element('p', '登录后可在当前浏览器前往原站观看。房间成员各自登录。'));
    if (!['twitch', 'vimeo'].includes(site)) return;
    root.append(element('strong', '本机在线搜索授权'), link('获取搜索凭据', site === 'twitch'
      ? 'https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/#client-credentials-grant-flow'
      : 'https://developer.vimeo.com/apps'));
    const client = site === 'twitch' ? input('Client ID', false) : null;
    const token = input(site === 'twitch' ? 'App Access Token' : 'Access Token', true);
    const save = button('验证并保存凭据');
    const clear = button('移除本机凭据');
    clear.hidden = true;
    root.append(save, clear, note);
    let revision = 0;
    function status(value) {
      clear.hidden = value.source !== 'local';
      note.textContent = { local: '已保存本机搜索凭据', environment: '正在使用服务环境变量', none: '尚未配置在线搜索凭据' }[value.source];
    }
    api.status(site).then(value => { if (!revision) status(value); }).catch(error => { if (!revision) note.textContent = error.message; });
    async function update(remove) {
      revision++;
      save.disabled = clear.disabled = true;
      note.textContent = remove ? '正在移除…' : '正在验证搜索权限…';
      try {
        const value = await api.save(site, remove ? { clear: true } : { clientId: client?.value, token: token.value });
        token.value = '';
        if (client) client.value = '';
        status(value);
      } catch (error) { note.textContent = error.message; }
      finally { save.disabled = clear.disabled = false; }
    }
    save.onclick = () => update(false);
    clear.onclick = () => update(true);
  };
}
