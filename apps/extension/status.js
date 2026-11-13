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

render();
setInterval(render, 1000);
