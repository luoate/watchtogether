export function bindSiteSettings(root, names, instances, mountAccess, options) {
  const opts = options || {};
  const overridableFields = Array.isArray(opts.overridableFields) && opts.overridableFields.length
    ? opts.overridableFields
    : [
      { path: 'manualLimit', type: 'number', min: 1, max: 20, step: 1, label: '手动推荐条数' },
      { path: 'autoLimit', type: 'number', min: 1, max: 20, step: 1, label: '自动补片条数' },
      { path: 'exploreTopics', type: 'topics', label: '探索关键词' },
    ];
  const enumLabels = opts.enumLabels || {
    defaultRecommendMode: { mixed: '混合', similar: '相似为主', explore: '探索为主' },
  };
  const proxyControl = opts.proxyControl || null;
  const onVerifyAll = opts.onVerifyAll || null;
  const onSiteChange = opts.onSiteChange || null;
  const siteKeys = Object.keys(names);

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  // Master-detail shell: left site list + right active-site workspace.
  const shell = el('div', 'site-shell');
  const sidebar = el('aside', 'site-sidebar');
  const sideHead = el('div', 'site-sidebar-head');
  sideHead.append(el('span', 'site-sidebar-title', '视频站点'));
  let verifyAllBtn = null;
  if (onVerifyAll) {
    verifyAllBtn = el('button', 'site-verify-all', '核验全部');
    verifyAllBtn.type = 'button';
    verifyAllBtn.title = '后台逐个核验本机已登录站点的会话状态';
    sideHead.append(verifyAllBtn);
  }
  const navList = el('div', 'site-nav-list');
  navList.setAttribute('role', 'tablist');
  navList.setAttribute('aria-label', '视频站点列表');
  sidebar.append(sideHead, navList);

  const detail = el('div', 'site-detail');
  shell.append(sidebar, detail);
  root.replaceChildren(shell);

  // Header bar: site title + proxy policy (daemon) + enable toggle.
  const bar = el('div', 'site-bar');
  const identity = el('div', 'site-identity');
  const mark = el('div', 'site-mark');
  mark.setAttribute('aria-hidden', 'true');
  const titleWrap = el('div', 'site-title-wrap');
  const titleHeading = el('div', 'site-title-name', names[siteKeys[0]] || '');
  const titleSub = el('div', 'site-title-sub', '');
  titleWrap.append(titleHeading, titleSub);
  identity.append(mark, titleWrap);

  const barControls = el('div', 'site-bar-controls');
  let proxySelect = null;
  if (proxyControl) {
    const proxyLabel = el('label', 'site-inline-field');
    proxyLabel.append(el('span', '', '代理策略'));
    proxySelect = document.createElement('select');
    proxySelect.setAttribute('aria-label', '本站代理策略');
    proxySelect.add(new Option('跟随默认', 'inherit'));
    proxySelect.add(new Option('强制走代理', 'proxy'));
    proxySelect.add(new Option('强制直连', 'direct'));
    proxyLabel.append(proxySelect);
    barControls.append(proxyLabel);
  }
  const enabledLabel = el('label', 'site-field site-toggle');
  enabledLabel.append(el('span', '', '启用此站点'));
  const enabled = document.createElement('input');
  enabled.type = 'checkbox';
  enabledLabel.append(enabled);
  barControls.append(enabledLabel);
  bar.append(identity, barControls);

  // Account & Auth block.
  const access = el('div', 'site-access');
  const showAccess = mountAccess?.(access);

  // Per-site recommendation & catalog block.
  const prefs = el('div', 'site-prefs');
  const prefsHead = el('div', 'site-prefs-head');
  const heading = el('h3', '', '推荐与发现设置');
  const modeWrap = el('div', 'site-mode-wrap');
  const modeSwitch = el('div', 'site-mode-switch');
  modeSwitch.setAttribute('role', 'group');
  modeSwitch.setAttribute('aria-label', '配置来源');
  const btnInherit = el('button', 'site-mode-btn', '跟随全局默认');
  btnInherit.type = 'button';
  const btnCustom = el('button', 'site-mode-btn', '站点自定义');
  btnCustom.type = 'button';
  modeSwitch.append(btnInherit, btnCustom);
  const btnResetSite = el('button', 'site-reset-btn', '恢复跟随默认');
  btnResetSite.type = 'button';
  modeWrap.append(modeSwitch, btnResetSite);
  prefsHead.append(heading, modeWrap);
  prefs.append(prefsHead);

  // PeerTube instance picker (shown only for peertube).
  const instanceWrap = el('label', 'site-field site-instance-field');
  instanceWrap.append(el('span', '', 'PeerTube 搜索站点'));
  const instance = document.createElement('select');
  for (const host of instances) instance.add(new Option(host, host));
  instanceWrap.append(instance);
  prefs.append(instanceWrap);

  // Inherit summary box (shown when site follows global default).
  const inheritBox = el('div', 'site-inherit-box');
  const inheritHint = el('p', 'site-inherit-hint', '当前站点完全跟随「全局默认策略」。修改全局默认后将自动生效，也可以切到「站点自定义」单独覆写。');
  const inheritGrid = el('dl', 'site-inherit-grid');
  inheritBox.append(inheritHint, inheritGrid);
  prefs.append(inheritBox);

  // Custom override fields grid.
  const customWrap = el('div', 'site-custom-wrap');
  const customGrid = el('div', 'site-tuning');
  const fieldControls = new Map();
  for (const field of overridableFields) {
    const label = el('label', 'site-field');
    const cap = el('span', 'site-field-cap', field.label);
    let input;
    if (field.type === 'topics') {
      input = document.createElement('textarea');
      input.rows = 2;
      label.classList.add('site-span');
    } else if (field.type === 'boolean') {
      input = document.createElement('select');
      input.add(new Option('跟随默认', ''));
      input.add(new Option('开启', 'true'));
      input.add(new Option('关闭', 'false'));
    } else if (field.type === 'enum') {
      input = document.createElement('select');
      input.add(new Option('跟随默认', ''));
      const labels = enumLabels[field.path] || {};
      for (const opt of field.options || []) input.add(new Option(labels[opt] || opt, opt));
    } else {
      input = document.createElement('input');
      input.type = 'number';
      if (field.min !== undefined) input.min = String(field.min);
      if (field.max !== undefined) input.max = String(field.max);
      if (field.step !== undefined) input.step = String(field.step);
    }
    label.append(cap, input);
    customGrid.append(label);
    fieldControls.set(field.path, { field, label, input });
  }
  customWrap.append(customGrid);
  prefs.append(customWrap);

  // Catalog block (for non-X/YouTube sites).
  const catalogWrap = el('label', 'site-field site-catalog-field');
  catalogWrap.append(el('span', '', '本站片单'));
  const catalog = document.createElement('textarea');
  catalog.rows = 4;
  catalog.placeholder = '每行一个完整视频链接，可在空格后填写标题或关键词';
  catalogWrap.append(catalog);
  prefs.append(catalogWrap);

  detail.append(bar, access, prefs);

  let profiles = {};
  let globalDefaults = {};
  let authMap = {};
  let current = siteKeys[0];
  let customModeBySite = {};
  let isDisabled = false;

  const usesCatalog = (site) => !['x', 'youtube'].includes(site);

  function countOverrides(site) {
    const p = profiles[site] || {};
    let n = 0;
    for (const field of overridableFields) {
      const v = p[field.path];
      if (Array.isArray(v) ? v.length > 0 : v !== undefined) n += 1;
    }
    return n;
  }

  function formatDefaultValue(field, val) {
    if (field.type === 'boolean') return val ? '开启' : '关闭';
    if (field.type === 'enum') return (enumLabels[field.path] && enumLabels[field.path][val]) || String(val || '—');
    if (field.type === 'topics') return Array.isArray(val) && val.length ? val.join(', ') : '内置通用话题';
    return val === undefined || val === null ? '—' : String(val);
  }

  function authBadgeInfo(site) {
    const key = site === 'peertube' ? ((profiles.peertube && profiles.peertube.instance) || instances[0]) : site;
    const info = authMap && (authMap[key] || authMap[site]);
    if (!info) return { text: ['youtube', 'peertube', 'twitch', 'vimeo'].includes(site) ? '匿名可用' : '未核验', tone: 'muted' };
    if (info.state === 'signedIn') return { text: info.account ? '已登录 ' + info.account : '已登录', tone: 'ready' };
    if (info.state === 'expired') return { text: '登录已过期', tone: 'bad' };
    if (info.state === 'checking' || info.state === 'waiting') return { text: '核验中…', tone: 'warn' };
    if (info.loginOptional) return { text: '匿名可用', tone: 'muted' };
    if (info.state === 'signedOut') return { text: '未登录', tone: 'warn' };
    return { text: '未登录', tone: 'muted' };
  }

  // Build sidebar buttons.
  const navButtons = new Map();
  for (const site of siteKeys) {
    const btn = el('button', 'site-nav-item');
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.dataset.site = site;
    const top = el('div', 'site-nav-top');
    const dot = el('span', 'site-dot');
    const name = el('span', 'site-nav-name', names[site]);
    top.append(dot, name);
    const meta = el('div', 'site-nav-meta');
    const authBadge = el('span', 'site-badge');
    const cfgBadge = el('span', 'site-badge');
    meta.append(authBadge, cfgBadge);
    btn.append(top, meta);
    btn.onclick = () => {
      if (current === site) return;
      save();
      current = site;
      show();
    };
    navList.append(btn);
    navButtons.set(site, { btn, dot, authBadge, cfgBadge });
  }

  function renderSidebar() {
    for (const site of siteKeys) {
      const item = navButtons.get(site);
      if (!item) continue;
      const p = profiles[site] || {};
      const isEnabled = p.enabled !== false;
      item.btn.classList.toggle('active', site === current);
      item.btn.setAttribute('aria-selected', String(site === current));
      item.dot.className = 'site-dot ' + (isEnabled ? 'on' : 'off');
      const auth = authBadgeInfo(site);
      item.authBadge.textContent = auth.text;
      item.authBadge.dataset.tone = auth.tone;
      const overrides = countOverrides(site);
      const proxyMode = proxyControl ? proxyControl.get(site) : 'inherit';
      const totalCustom = overrides + (proxyMode && proxyMode !== 'inherit' ? 1 : 0);
      if (!isEnabled) {
        item.cfgBadge.textContent = '已停用';
        item.cfgBadge.dataset.tone = 'muted';
      } else if (totalCustom > 0) {
        item.cfgBadge.textContent = '自定义 ' + totalCustom + ' 项';
        item.cfgBadge.dataset.tone = 'accent';
      } else {
        item.cfgBadge.textContent = '跟随默认';
        item.cfgBadge.dataset.tone = 'muted';
      }
    }
  }

  function renderInheritSummary() {
    inheritGrid.replaceChildren();
    const previewKeys = ['defaultRecommendMode', 'manualLimit', 'autoLimit', 'relatedEnabled', 'exploreEnabled', 'exploreTopics'];
    for (const key of previewKeys) {
      const entry = fieldControls.get(key);
      if (!entry) continue;
      const dt = el('dt', '', entry.field.label);
      const dd = el('dd', '', formatDefaultValue(entry.field, globalDefaults[key]));
      inheritGrid.append(dt, dd);
    }
  }

  function updateFieldMarks() {
    for (const { field, label, input } of fieldControls.values()) {
      const hasVal = field.type === 'topics'
        ? Boolean(input.value.trim())
        : input.value !== '';
      label.classList.toggle('is-overridden', hasVal);
    }
  }

  function save() {
    const profile = {};
    if (!enabled.checked) profile.enabled = false;
    const isCustom = Boolean(customModeBySite[current]);
    if (isCustom) {
      for (const { field, input } of fieldControls.values()) {
        if (field.type === 'topics') {
          const list = input.value.split(/[,，;；\n]+/).map(s => s.trim()).filter(Boolean);
          if (list.length) profile[field.path] = list;
        } else if (field.type === 'boolean') {
          if (input.value === 'true') profile[field.path] = true;
          else if (input.value === 'false') profile[field.path] = false;
        } else if (field.type === 'enum') {
          if (input.value) profile[field.path] = input.value;
        } else if (input.value !== '') {
          const n = Number(input.value);
          if (Number.isFinite(n)) profile[field.path] = n;
        }
      }
    }
    if (current === 'peertube') profile.instance = instance.value;
    if (usesCatalog(current) && catalog.value.trim()) {
      profile.catalog = catalog.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    }
    profiles[current] = profile;
  }

  function show() {
    const p = profiles[current] || {};
    const overrides = countOverrides(current);
    if (customModeBySite[current] === undefined) {
      customModeBySite[current] = overrides > 0;
    }
    const isCustom = Boolean(customModeBySite[current]);

    root.dataset.site = current;
    titleHeading.textContent = names[current] || current;
    const proxyMode = proxyControl ? proxyControl.get(current) : 'inherit';
    titleSub.textContent = (p.enabled === false ? '已停用' : '已启用')
      + ' · ' + (overrides > 0 ? '已自定义 ' + overrides + ' 项策略' : '跟随全局默认策略')
      + (proxyControl ? ' · 代理：' + ({ inherit: '跟随默认', proxy: '强制走代理', direct: '强制直连' }[proxyMode] || '跟随默认') : '');

    enabled.checked = p.enabled !== false;
    if (proxySelect) proxySelect.value = proxyMode || 'inherit';

    heading.textContent = usesCatalog(current) ? '推荐策略与片单' : '推荐与发现策略';
    btnInherit.classList.toggle('active', !isCustom);
    btnCustom.classList.toggle('active', isCustom);
    btnResetSite.hidden = !isCustom;
    inheritBox.hidden = isCustom;
    customWrap.hidden = !isCustom;

    for (const { field, input } of fieldControls.values()) {
      const defText = formatDefaultValue(field, globalDefaults[field.path]);
      const val = p[field.path];
      if (field.type === 'topics') {
        input.value = Array.isArray(val) ? val.join(', ') : '';
        input.placeholder = '留空跟随默认（' + defText + '）';
      } else if (field.type === 'boolean') {
        input.options[0].textContent = '跟随默认（' + defText + '）';
        input.value = typeof val === 'boolean' ? String(val) : '';
      } else if (field.type === 'enum') {
        input.options[0].textContent = '跟随默认（' + defText + '）';
        input.value = val ? String(val) : '';
      } else {
        input.value = val === undefined || val === null ? '' : String(val);
        input.placeholder = '跟随默认（' + defText + '）';
      }
      input.disabled = isDisabled;
    }
    updateFieldMarks();
    renderInheritSummary();

    catalog.value = (p.catalog || []).join('\n');
    catalog.disabled = isDisabled;
    catalogWrap.hidden = !usesCatalog(current);
    instance.value = p.instance || instances[0];
    instanceWrap.hidden = current !== 'peertube';
    enabled.disabled = isDisabled;
    btnResetSite.disabled = isDisabled;

    showAccess?.(current, instance.value);
    renderSidebar();
    onSiteChange?.(current);
  }

  btnInherit.onclick = () => {
    if (!customModeBySite[current]) return;
    customModeBySite[current] = false;
    save();
    show();
  };
  btnCustom.onclick = () => {
    if (customModeBySite[current]) return;
    customModeBySite[current] = true;
    show();
  };
  btnResetSite.onclick = () => {
    for (const { input } of fieldControls.values()) input.value = '';
    customModeBySite[current] = false;
    save();
    show();
  };
  enabled.onchange = () => { save(); show(); };
  for (const { input } of fieldControls.values()) {
    input.addEventListener('input', () => { save(); updateFieldMarks(); renderSidebar(); });
    input.addEventListener('change', () => { save(); updateFieldMarks(); renderSidebar(); });
  }
  if (proxySelect) {
    proxySelect.onchange = async () => {
      const mode = proxySelect.value;
      proxySelect.disabled = true;
      try {
        await proxyControl.set(current, mode);
      } finally {
        proxySelect.disabled = false;
        show();
      }
    };
  }
  instance.onchange = () => { save(); showAccess?.(current, instance.value); renderSidebar(); };
  if (verifyAllBtn) {
    verifyAllBtn.onclick = async () => {
      verifyAllBtn.disabled = true;
      const old = verifyAllBtn.textContent;
      verifyAllBtn.textContent = '核验中…';
      try { await onVerifyAll(); }
      finally { verifyAllBtn.disabled = false; verifyAllBtn.textContent = old; }
    };
  }

  show();
  return {
    fill(values, defaults) {
      profiles = structuredClone(values || {});
      if (defaults && typeof defaults === 'object') globalDefaults = defaults;
      customModeBySite = {};
      for (const site of siteKeys) customModeBySite[site] = countOverrides(site) > 0;
      show();
    },
    read() { save(); return profiles; },
    setWritable(writable) {
      isDisabled = writable === false;
      show();
    },
    updateAuth(nextAuth) {
      authMap = nextAuth || {};
      renderSidebar();
    },
    updateProxy() {
      show();
    },
    selectSite(site) {
      if (!names[site]) return;
      save();
      current = site;
      show();
    },
    currentSite() { return current; },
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
    const headRow = element('div', '');
    headRow.className = 'site-auth-head';
    headRow.append(element('h3', '站点账号与登录态'));
    const status = element('span', '');
    status.className = 'site-auth-status';
    status.setAttribute('role', 'status');
    headRow.append(status);
    account.append(headRow);
    root.append(account);

    if (api.siteLogin && api.siteVerify && api.siteLogout && api.watchAuth) {
      const desc = element('p', '');
      const feedback = element('p', '');
      feedback.setAttribute('role', 'status');
      const actions = element('div', '');
      actions.className = 'site-actions';

      const btnLogin = button(site === 'douyin' ? '打开抖音并登录' : '登录 ' + label + (site === 'peertube' ? ' · ' + host : ''));
      btnLogin.className = 'site-login';
      const btnVerify = button('核验状态');
      const btnOpen = site !== 'x' ? button('打开窗口') : null;
      const btnLogout = button('清除登录态');
      btnLogout.className = 'site-danger';
      actions.append(btnLogin, btnVerify);
      if (btnOpen) actions.append(btnOpen);
      actions.append(btnLogout);

      desc.textContent = site === 'x'
        ? 'X 使用独立 Cookie 会话供直连和无头引擎取片；也可在下方折叠区直接粘贴导入 Cookie。'
        : ['bilibili', 'douyin'].includes(site)
          ? '本机独立浏览器会话持久保存登录态，支持后台自动核验与账号首页推荐。'
          : ['youtube', 'peertube', 'twitch', 'vimeo'].includes(site)
            ? '未登录也可匿名或凭 API 搜索播放；登录后可访问个人/受限内容，支持后台核验。'
            : '在专用窗口完成登录后本机持久保存会话，支持后台定时核验。';

      account.append(desc, actions, feedback);

      stopWatching = api.watchAuth(key, (value) => {
        if (!value) {
          status.textContent = '读取中…';
          status.dataset.state = '';
          return;
        }
        if (value.state === 'offline') {
          status.textContent = '电脑端连接中断';
          status.dataset.state = 'error';
          return;
        }
        const last = value.lastCheck;
        const when = last?.at ? ' · ' + new Date(last.at).toLocaleString() : '';
        const acct = value.account ? '（' + value.account + '）' : '';
        const labels = {
          signedIn: '已登录' + acct + when,
          expired: '登录已过期，请重新登录' + when,
          checking: '正在核验登录状态…',
          waiting: '等待在专用窗口完成登录…',
          signedOut: (value.loginOptional ? '未登录（匿名可用）' : '未登录') + when,
          unavailable: '暂未识别登录态，可点「打开窗口」确认' + when,
          idle: value.loginOptional ? '未登录（匿名可用）' : '尚未登录',
        };
        status.textContent = labels[value.state] || '未知状态';
        status.dataset.state = value.state === 'signedIn' ? 'ready'
          : (value.state === 'expired' ? 'error' : '');
        btnLogout.hidden = !value.hasSessionData && value.state !== 'signedIn' && value.state !== 'expired';
      });

      const busy = (flag) => {
        btnLogin.disabled = btnVerify.disabled = btnLogout.disabled = flag;
        if (btnOpen) btnOpen.disabled = flag;
      };
      btnLogin.onclick = async () => {
        busy(true);
        feedback.textContent = site === 'x' ? '已弹出浏览器，请在窗口中完成 X 登录…' : '正在打开专用登录窗口…';
        try {
          const res = await api.siteLogin(site, site === 'peertube' ? host : undefined);
          feedback.textContent = site === 'x'
            ? (res?.verified ? 'X 登录成功' : '已保存 Cookie，可点击「核验状态」确认')
            : '专用窗口已打开，完成登录后状态会自动更新';
        } catch (error) { feedback.textContent = error.message; }
        finally { busy(false); }
      };
      btnVerify.onclick = async () => {
        busy(true);
        feedback.textContent = '正在核验登录状态…';
        try {
          const res = await api.siteVerify(site, site === 'peertube' ? host : undefined, true);
          const st = res?.auth?.state || res?.state;
          feedback.textContent = st === 'signedIn'
            ? '核验通过：当前已登录'
            : (st === 'expired' ? '登录已过期，请重新登录' : (res?.checked === false ? '本机尚未保存登录会话，请先登录' : '当前未登录'));
        } catch (error) { feedback.textContent = error.message; }
        finally { busy(false); }
      };
      if (btnOpen) {
        btnOpen.onclick = async () => {
          busy(true);
          feedback.textContent = '正在打开站点窗口…';
          try {
            await api.siteVerify(site, site === 'peertube' ? host : undefined, false);
            feedback.textContent = '';
          } catch (error) { feedback.textContent = error.message; }
          finally { busy(false); }
        };
      }
      btnLogout.onclick = async () => {
        if (!window.confirm('确认清除本机保存的 ' + label + ' 登录状态？')) return;
        busy(true);
        feedback.textContent = '正在清除登录态…';
        try {
          await api.siteLogout(site, site === 'peertube' ? host : undefined);
          feedback.textContent = '已清除本机登录态';
        } catch (error) { feedback.textContent = error.message; }
        finally { busy(false); }
      };
    } else if (api.openSite) {
      const caption = site === 'douyin' ? '打开抖音并点「登录」' : '登录 ' + label + (site === 'peertube' ? ' · ' + host : '');
      const login = button(caption);
      login.className = 'site-login';
      const home = button('打开并检查登录状态');
      const actions = element('div', '');
      actions.className = 'site-actions';
      actions.append(login, home);
      const feedback = element('p', '');
      feedback.setAttribute('role', 'status');
      account.append(element('p', '在专用窗口完成登录，看到上方显示「已登录」后即可关闭。'), actions, feedback);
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
      const caption = site === 'douyin' ? '打开抖音并点「登录」' : '登录 ' + label + (site === 'peertube' ? ' · ' + host : '');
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
    function renderStatus(value) {
      note.dataset.state = value.source === 'none' ? 'empty' : 'ready';
      clear.hidden = value.source !== 'local';
      note.textContent = { local: '已保存本机搜索凭据', environment: '正在使用服务环境变量', none: '尚未配置在线搜索凭据' }[value.source];
    }
    api.status(site).then(value => { if (!revision) renderStatus(value); }).catch(error => { if (!revision) { note.dataset.state = 'error'; note.textContent = error.message; } });
    async function update(remove) {
      revision++;
      save.disabled = clear.disabled = true;
      note.dataset.state = 'busy';
      note.textContent = remove ? '正在移除…' : '正在验证搜索权限…';
      try {
        const value = await api.save(site, remove ? { clear: true } : { clientId: client?.value, token: token.value });
        token.value = '';
        if (client) client.value = '';
        renderStatus(value);
      } catch (error) { note.dataset.state = 'error'; note.textContent = error.message; }
      finally { save.disabled = clear.disabled = false; }
    }
    save.onclick = () => update(false);
    clear.onclick = () => update(true);
  };
}
