import {
  effectiveExploreTopics,
  parseTopics,
} from './src/settings.js';

import { SITE_NAMES, PEER_INSTANCES, siteAccountUrl } from './src/sites.js';
import { siteSettingsCss } from './src/site-settings-style.js';
import { bindSiteAccess, bindSiteSettings } from './src/site-settings-form.js';
async function siteAccess(site, input) {
  const result = await chrome.runtime.sendMessage({ type: 'wt-site-access', site, input });
  if (!result?.ok) throw new Error(result?.error || '扩展后台没有响应');
  return result;
}
const style = document.createElement('style');
style.textContent = siteSettingsCss;
document.head.append(style);
const siteEditor = bindSiteSettings(document.getElementById('site-settings'), SITE_NAMES, PEER_INSTANCES,
  root => bindSiteAccess(root, SITE_NAMES, PEER_INSTANCES, { status: siteAccess, save: siteAccess, siteAccountUrl }));
let loadedSettings = {};
function text(id, value) {
  const element = document.getElementById(id);
  if (element) element.textContent = value;
}

const MODE_LABEL = { solo: '单人', shared: '一起看', public: '公开' };

function roomLine(room) {
  const mode = MODE_LABEL[room.mode] || room.mode || '—';
  const state = room.connected
    ? '解析中'
    : (room.serverAgentConnected ? '连接中' : '等待连接');
  const parts = [`${room.roomId} · ${mode} · ${state}`];
  if (room.participants) parts.push(`${room.participants} 人`);
  const last = Math.max(room.lastItemAt || 0, room.lastFeedAt || 0, room.lastSearchAt || 0);
  if (last) parts.push(new Date(last).toLocaleTimeString());
  if (room.lastError) parts.push(room.lastError);
  return parts.join(' · ');
}

function renderComputer(computer) {
  const statusElement = document.getElementById('status');
  if (statusElement) {
    if (computer.online) {
      statusElement.textContent = '电脑端在线';
      statusElement.className = 'ok';
    } else if (computer.needsPairing) {
      statusElement.textContent = '需要重新配对';
      statusElement.className = 'off';
    } else if (computer.running) {
      statusElement.textContent = '连接中';
      statusElement.className = 'off';
    } else {
      statusElement.textContent = '未连接';
      statusElement.className = 'off';
    }
  }

  text('computer', computer.configured ? '常驻在线，自动服务所有房间' : '未配对');
  text('keyId', computer.keyId || '—');
  text('server', computer.serverUrl || '—');
  text('agent', computer.agentUrl || '—');

  const roomsElement = document.getElementById('rooms');
  if (roomsElement) {
    const rooms = Array.isArray(computer.rooms) ? computer.rooms : [];
    roomsElement.textContent = rooms.length ? '' : '暂无房间';
    for (const room of rooms) {
      const line = document.createElement('div');
      line.textContent = roomLine(room);
      roomsElement.appendChild(line);
    }
  }

  text('error', computer.error || '—');
  text('time', computer.updatedAt ? new Date(computer.updatedAt).toLocaleTimeString() : '—');
}

function renderLegacy(cfg, status) {
  text('computer', '未启用全局电脑端');
  text('keyId', '—');
  text('server', cfg?.serverUrl || '—');
  text('agent', cfg?.agentUrl || '—');

  const roomsElement = document.getElementById('rooms');
  if (roomsElement) {
    roomsElement.textContent = cfg?.roomId ? cfg.roomId : '未配对';
  }

  const statusElement = document.getElementById('status');
  if (statusElement) {
    if (status?.connected) {
      statusElement.textContent = '已连接（单房间）';
      statusElement.className = 'ok';
    } else if (status?.code) {
      statusElement.textContent = `未连接（${status.code}${status.reason ? ` ${status.reason}` : ''}）`;
      statusElement.className = 'off';
    } else {
      statusElement.textContent = '未连接';
      statusElement.className = 'off';
    }
  }

  text('error', status?.lastFeedError || '—');
  text('time', status?.at ? new Date(status.at).toLocaleTimeString() : '—');
}

async function render() {
  const stored = await chrome.storage.session.get(['wtAgent', 'wtAgentStatus', 'wtComputerStatus']);
  const computer = stored.wtComputerStatus || null;
  if (computer && computer.configured) {
    renderComputer(computer);
    return;
  }
  renderLegacy(stored.wtAgent || null, stored.wtAgentStatus || null);
}

document.getElementById('reconnect')?.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'wt-reconnect' });
  setTimeout(render, 250);
});

const settingsFields = {
  topics: document.getElementById('exploreTopics'),
  related: document.getElementById('relatedEnabled'),
  explore: document.getElementById('exploreEnabled'),
  autoOpen: document.getElementById('autoOpenXTab'),
  note: document.getElementById('settingsNote'),
};

function settingsNote(message, isError = false) {
  if (!settingsFields.note) return;
  settingsFields.note.textContent = message;
  settingsFields.note.style.color = isError ? '#fb7185' : '#8b95a5';
}

function fillSettings(settings) {
  loadedSettings = settings;
  siteEditor.fill(settings.sites);
  if (settingsFields.topics) {
    settingsFields.topics.value = effectiveExploreTopics(settings).join('\n');
  }
  if (settingsFields.related) settingsFields.related.checked = settings.relatedEnabled;
  if (settingsFields.explore) settingsFields.explore.checked = settings.exploreEnabled;
  if (settingsFields.autoOpen) settingsFields.autoOpen.checked = settings.autoOpenXTab;
}

function readSettingsForm() {
  const topics = parseTopics(settingsFields.topics?.value || '');
  const builtin = effectiveExploreTopics({ exploreTopics: [] });
  // Keeping the built-in list as "empty" lets a later extension version
  // refresh those defaults without overwriting the user's saved toggles.
  const isBuiltin = topics.length === builtin.length
    && topics.every((topic, index) => topic.toLowerCase() === builtin[index].toLowerCase());
  return {
    ...loadedSettings,
    sites: siteEditor.read(),
    exploreTopics: isBuiltin ? [] : topics,
    relatedEnabled: Boolean(settingsFields.related?.checked),
    exploreEnabled: Boolean(settingsFields.explore?.checked),
    autoOpenXTab: Boolean(settingsFields.autoOpen?.checked),
  };
}

async function requestSettings(type, settings) {
  const response = await chrome.runtime.sendMessage({ type, settings });
  if (!response?.ok) throw new Error(response?.error || '后台没有响应');
  return response.settings;
}

async function initSettings() {
  try {
    fillSettings(await requestSettings('wt-get-settings'));
    settingsNote('设置保存在服务器，所有配对到电脑账号的扩展共用。');
  } catch (error) {
    settingsNote(`读取设置失败：${error?.message || error}`, true);
  }
}

document.getElementById('saveSettings')?.addEventListener('click', async () => {
  try {
    const saved = await requestSettings('wt-save-settings', readSettingsForm());
    fillSettings(saved);
    settingsNote(saved.exploreTopics.length
      ? `已保存 ${saved.exploreTopics.length} 个探索话题，其他电脑端同步生效。`
      : '已保存，探索将使用内置话题；其他电脑端同步生效。');
  } catch (error) {
    settingsNote(`保存失败：${error?.message || error}`, true);
  }
});

document.getElementById('resetTopics')?.addEventListener('click', async () => {
  try {
    const form = readSettingsForm();
    form.exploreTopics = [];
    const saved = await requestSettings('wt-save-settings', form);
    fillSettings(saved);
    settingsNote(`已恢复 ${effectiveExploreTopics(saved).length} 个内置话题，其他电脑端同步生效。`);
  } catch (error) {
    settingsNote(`恢复失败：${error?.message || error}`, true);
  }
});

render();
void initSettings();
setInterval(render, 1000);
