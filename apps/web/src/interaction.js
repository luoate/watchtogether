// A local send result is not a server delivery acknowledgement.
export async function sendRoomEvent({ event, cipher, socket, isCurrent, seal, validate = () => true }) {
  if (!cipher) return { ok: false, message: '房间密钥尚未准备好' };
  if (!socket?.connected || !isCurrent()) return { ok: false, message: '尚未连接服务器，请恢复连接后重试' };
  try {
    const envelope = await seal(event);
    if (!socket.connected || !isCurrent()) return { ok: false, message: '连接已变化，请重试' };
    if (!validate()) return { ok: false, message: '队列已变化，请取消后重新检查' };
    await socket.emit('room:msg', envelope);
    if (!socket.connected || !isCurrent()) return { ok: false, message: '连接已中断，请确认队列后重试' };
    return { ok: true };
  } catch (error) {
    return { ok: false, message: `发送失败：${error.message || error}` };
  }
}

export function queueAdmission(items, id, limit) {
  if (items.some(item => item.id === id)) return 'duplicate';
  return items.length >= limit ? 'full' : 'ready';
}

export function confirmationStillValid(action, items, currentId) {
  return action.currentId === currentId
    && action.ids.join(',') === items.map(item => item.id).join(',');
}
