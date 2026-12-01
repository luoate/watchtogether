export function bindSiteSettings(root, names, instances) {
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
  }
  select.onchange = () => { save(); current = select.value; show(); };
  show();
  return {
    fill(values) { profiles = structuredClone(values || {}); show(); },
    read() { save(); return profiles; },
  };
}
