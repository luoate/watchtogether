import { MSG, randomToken } from '@wt/shared';
import { createCipher } from '../crypto.js';

export async function sealInviteQueue(invite, { items, itemId, positionMs, paused }) {
  if (!items.length) return [];
  const cipher = await createCipher(invite.key, invite.roomId);
  const sender = 'invite-' + randomToken(9);
  const events = [];
  const encoder = new TextEncoder();
  let batch = [], bytes = 0;
  for (const item of items) {
    const size = encoder.encode(JSON.stringify(item)).length + 1;
    if (size > 45000) throw new Error('当前视频资料过大，无法生成邀请。');
    if (batch.length === 12 || bytes + size > 45000) {
      events.push({ type: MSG.QUEUE_ADD, items: batch });
      batch = []; bytes = 0;
    }
    batch.push(item);
    bytes += size;
  }
  if (batch.length) events.push({ type: MSG.QUEUE_ADD, items: batch });
  events.push({ type: MSG.QUEUE_JUMP, toItemId: itemId, paused: true });
  events.push({ type: MSG.PLAYBACK, itemId, paused, positionMs, anchorServerMs: Date.now(), rate: 1 });
  if (events.length > 24) throw new Error('队列过大，请减少待播条目后重试。');
  const selectedGeneration = (events.length - 1) + ':' + sender;
  return Promise.all(events.map((event, index) => {
    const seq = index + 1;
    return cipher.seal(sender, seq, {
      ...event,
      version: { counter: seq, actor: sender },
      generation: index === 0 ? '1:' + sender : selectedGeneration,
    });
  }));
}
