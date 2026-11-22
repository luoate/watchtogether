// Deterministic queue insertion. Every client replays the same event through
// this function, so the resulting order matches on every screen. New items go
// right after a known item, or at the end when that item is already gone.
// Existing items are never dropped; when the queue is full, the new tail is
// simply not accepted.
import { MAX_QUEUE_ITEMS } from '@wt/shared';

// The queue keeps the videos that already played so the cursor can walk back
// through them. Only the oldest played entries are dropped, and only once the
// played prefix is full; pending items are never touched.
export const MAX_PLAYED_ITEMS = 20;

export function trimPlayed(items, index) {
  if (index <= MAX_PLAYED_ITEMS) return { items, index };
  const drop = index - MAX_PLAYED_ITEMS;
  return { items: items.slice(drop), index: MAX_PLAYED_ITEMS };
}

// A picked item becomes the first entry; everything else keeps its relative
// order. Already-first and unknown IDs leave the list untouched.
export function moveToFront(items, itemId) {
  const index = items.findIndex(item => item.id === itemId);
  if (index <= 0) return items;
  return [items[index], ...items.slice(0, index), ...items.slice(index + 1)];
}

// Only one participant refills the shared queue. Include the current item and
// tail in the key so a failed/empty batch can be tried again on the next video,
// while renders and playback position updates cannot repeat the same request.
// `threshold` is the remaining-item count that still triggers a refill; it is
// the account's saved autoQueueThreshold (default 2, matching the old `> 3`
// length check).
export function autoFeedKey(items, index, participants, clientId, { threshold = 2, maxItems = MAX_QUEUE_ITEMS } = {}) {
  const remainingAfter = items.length - index - 1;
  if (!items[index] || index < 0 || remainingAfter > threshold || items.length >= maxItems) return '';
  const leader = participants.map(person => person.clientId).filter(Boolean).sort()[0];
  if (!leader || leader !== clientId) return '';
  return `${items[index].id}:${items.at(-1).id}:${items.length}`;
}

export function insertQueue(current, incoming, afterId, maxItems = MAX_QUEUE_ITEMS) {
  const cap = Math.min(200, Math.max(20, Math.floor(Number(maxItems) || MAX_QUEUE_ITEMS)));
  const seen = new Set(current.map((item) => item.id));
  const fresh = [];
  for (const item of incoming) {
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    fresh.push(item);
  }
  if (!fresh.length) return { items: current, added: 0, firstIndex: -1, accepted: [] };
  const room = Math.max(0, cap - current.length);
  const accepted = fresh.slice(0, room);
  if (!accepted.length) return { items: current, added: 0, firstIndex: -1, accepted: [] };
  const found = afterId ? current.findIndex((item) => item.id === afterId) : -1;
  const at = found >= 0 ? found + 1 : current.length;
  const items = [...current.slice(0, at), ...accepted, ...current.slice(at)];
  return { items, added: accepted.length, firstIndex: at, accepted };
}

// Search results take priority, including results already elsewhere in the
// queue. Keep the current item in place and never exceed the queue limit.
// Played entries (before the cursor) are left where they are: pulling one back
// would reorder history and move the current item under the cursor.
export function insertNext(current, incoming, currentId, cursor = -1, maxItems = MAX_QUEUE_ITEMS) {
  const cap = Math.min(200, Math.max(20, Math.floor(Number(maxItems) || MAX_QUEUE_ITEMS)));
  const existing = new Map(current.map(item => [item.id, item]));
  const seen = new Set([currentId]);
  const selected = [];
  let added = 0;
  for (const item of incoming) {
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    const at = current.findIndex(entry => entry.id === item.id);
    if (at >= 0 && cursor >= 0 && at < cursor) continue;
    if (!existing.has(item.id)) {
      if (current.length + added >= cap) continue;
      added++;
    }
    selected.push(existing.get(item.id) || item);
  }
  const moved = new Set(selected.map(item => item.id));
  const remaining = current.filter(item => !moved.has(item.id));
  const index = remaining.findIndex(item => item.id === currentId);
  const at = index >= 0 ? index + 1 : 0;
  return { items: [...remaining.slice(0, at), ...selected, ...remaining.slice(at)], added, placed: selected.length, firstIndex: selected.length ? at : -1 };
}

// Apply edits by item ID, in relay order, so concurrent clients converge.
export function editQueue(current, currentId, edit) {
  const oldIndex = current.findIndex(item => item.id === currentId);
  let items = [...current];
  const index = items.findIndex(item => item.id === edit.itemId);
  switch (edit.action) {
    case 'remove': if (index >= 0) items.splice(index, 1); break;
    case 'up':
      if (index > 0) [items[index - 1], items[index]] = [items[index], items[index - 1]];
      break;
    case 'down':
      if (index >= 0 && index < items.length - 1) [items[index], items[index + 1]] = [items[index + 1], items[index]];
      break;
    case 'next': {
      if (index < 0 || edit.itemId === currentId || oldIndex < 0) break;
      const [item] = items.splice(index, 1);
      items.splice(items.findIndex(item => item.id === currentId) + 1, 0, item);
      break;
    }
    case 'tail': {
      if (index < 0 || index === items.length - 1 || edit.itemId === currentId) break;
      const [item] = items.splice(index, 1);
      items.push(item);
      break;
    }
    case 'clear-played': if (oldIndex > 0) items = items.slice(oldIndex); break;
    case 'clear-pending': if (oldIndex >= 0) items = items.slice(0, oldIndex + 1); break;
    default: return { items: current, index: oldIndex };
  }
  let nextIndex = items.findIndex(item => item.id === currentId);
  if (nextIndex < 0 && items.length) nextIndex = Math.min(Math.max(0, oldIndex), items.length - 1);
  return { items, index: nextIndex };
}
