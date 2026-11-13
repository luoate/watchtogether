// Deterministic queue insertion. Every client replays the same event through
// this function, so the resulting order matches on every screen. New items go
// right after a known item, or at the end when that item is already gone.
// Existing items are never dropped; when the queue is full, the new tail is
// simply not accepted.
import { MAX_QUEUE_ITEMS } from '@wt/shared';

export function insertQueue(current, incoming, afterId) {
  const seen = new Set(current.map((item) => item.id));
  const fresh = [];
  for (const item of incoming) {
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    fresh.push(item);
  }
  if (!fresh.length) return { items: current, added: 0, firstIndex: -1 };
  const room = Math.max(0, MAX_QUEUE_ITEMS - current.length);
  const accepted = fresh.slice(0, room);
  if (!accepted.length) return { items: current, added: 0, firstIndex: -1 };
  const found = afterId ? current.findIndex((item) => item.id === afterId) : -1;
  const at = found >= 0 ? found + 1 : current.length;
  const items = [...current.slice(0, at), ...accepted, ...current.slice(at)];
  return { items, added: accepted.length, firstIndex: at };
}
