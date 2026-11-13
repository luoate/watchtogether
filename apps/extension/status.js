function text(id, value) {
  const element = document.getElementById(id);
  if (element) element.textContent = value;
}

async function render() {
  const stored = await chrome.storage.session.get(['wtAgent', 'wtAgentStatus']);
  const cfg = stored.wtAgent || null;
  const status = stored.wtAgentStatus || null;

  text('room', cfg?.roomId || '未配对');
  text('server', cfg?.serverUrl || '—');
  text('agent', cfg?.agentUrl || '—');

  const feedElement = document.getElementById('feed');
  if (feedElement) {
    if (status?.lastFeedAt) {
      const raw = Number(status.lastFeedRawCount) || 0;
      const kept = Number(status.lastFeedCount) || 0;
      const seed = status.lastFeedSeedHandle
        ? `@${status.lastFeedSeedHandle}`
        : (status.lastFeedSeedId || '—');
      feedElement.textContent =
        `${raw} 条原始 / ${kept} 条可用 · ${seed} · ${new Date(status.lastFeedAt).toLocaleTimeString()}`;
    } else {
      feedElement.textContent = '尚未请求';
    }
  }

  const feedErrorElement = document.getElementById('feedError');
  if (feedErrorElement) {
    feedErrorElement.textContent = status?.lastFeedError || '—';
    feedErrorElement.className = status?.lastFeedError ? 'off' : '';
  }

  const statusElement = document.getElementById('status');
  if (statusElement) {
    if (status?.connected) {
      statusElement.textContent = '已连接';
      statusElement.className = 'ok';
    } else if (status?.code) {
      statusElement.textContent = `未连接（${status.code}${status.reason ? ` ${status.reason}` : ''}）`;
      statusElement.className = 'off';
    } else {
      statusElement.textContent = '未连接';
      statusElement.className = 'off';
    }
  }
  text('time', status?.at ? new Date(status.at).toLocaleTimeString() : '—');
}

document.getElementById('reconnect')?.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'wt-reconnect' });
  setTimeout(render, 250);
});

render();
setInterval(render, 1000);
