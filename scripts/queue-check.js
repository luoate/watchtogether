import assert from 'node:assert/strict';
import { MAX_QUEUE_ITEMS } from '@wt/shared';
import { MAX_PLAYED_ITEMS, autoFeedKey, editQueue, insertNext, insertQueue, moveToFront, trimPlayed } from '../apps/web/src/queue.js';

const item = (id) => ({ id, handle: id });
const ids = (list) => list.map((entry) => entry.id);

// Advancing only moves the cursor: the played entry stays in the list so the
// stage can walk back to it.
const kept = trimPlayed(['old', 'next', 'later'].map(item), 1);
assert.deepEqual(ids(kept.items), ['old', 'next', 'later']);
assert.equal(kept.index, 1);
assert.equal(trimPlayed([], -1).index, -1);
// The played prefix is capped; pending entries are never trimmed.
const longList = Array.from({ length: 30 }, (_, i) => item(`p${i}`));
assert.equal(trimPlayed(longList, MAX_PLAYED_ITEMS).items, longList);
const trimmed = trimPlayed(longList, MAX_PLAYED_ITEMS + 1);
assert.equal(trimmed.items.length, 30 - 1);
assert.deepEqual(ids(trimmed.items).slice(0, 2), ['p1', 'p2']);
assert.equal(trimmed.index, MAX_PLAYED_ITEMS);
console.log('[ok] advancing keeps played items and trims only the oldest prefix');

const source = ['a', 'b', 'c', 'd'].map(item);
assert.deepEqual(ids(moveToFront(source, 'd')), ['d', 'a', 'b', 'c']);
assert.deepEqual(ids(moveToFront(source, 'b')), ['b', 'a', 'c', 'd']);
assert.equal(moveToFront(source, 'a'), source);
assert.equal(moveToFront(source, 'gone'), source);
assert.deepEqual(ids(moveToFront([], 'a')), []);
console.log('[ok] picked queue items move to the front with a stable remainder');

const original = ['played', 'current', 'old-next', 'existing', 'tail'].map(item);
const priority = insertNext(original, ['existing', 'new', 'current', 'new'].map(item), 'current');
assert.deepEqual(ids(priority.items), ['played', 'current', 'existing', 'new', 'old-next', 'tail']);
assert.equal(priority.added, 1);
assert.equal(priority.placed, 2);
assert.deepEqual(ids(insertNext([], ['first', 'second'].map(item), '').items), ['first', 'second']);
// Results from earlier in the queue move next without changing the active ID.
assert.deepEqual(ids(insertNext(original, [item('played')], 'current').items), ['current', 'played', 'old-next', 'existing', 'tail']);
// With a cursor, an entry before it is played history and must not be pulled
// forward; an entry after it is still pending and keeps the move-next rule.
assert.deepEqual(ids(insertNext(original, [item('played')], 'current', 2).items), ['played', 'current', 'old-next', 'existing', 'tail']);
assert.deepEqual(ids(insertNext(original, [item('tail')], 'current', 2).items), ['played', 'current', 'tail', 'old-next', 'existing']);
let edit = editQueue(original, 'current', { action: 'next', itemId: 'tail' });
assert.deepEqual(ids(edit.items), ['played', 'current', 'tail', 'old-next', 'existing']);
assert.equal(edit.items[edit.index].id, 'current');
edit = editQueue(original, 'current', { action: 'up', itemId: 'current' });
assert.equal(edit.index, 0);
assert.equal(edit.items[edit.index].id, 'current');
assert.deepEqual(ids(editQueue(original, 'current', { action: 'clear-played' }).items), ['current', 'old-next', 'existing', 'tail']);
assert.deepEqual(ids(editQueue(original, 'current', { action: 'clear-pending' }).items), ['played', 'current']);
edit = editQueue(original, 'current', { action: 'remove', itemId: 'current' });
assert.equal(edit.items[edit.index].id, 'old-next');
assert.equal(editQueue([item('only')], 'only', { action: 'remove', itemId: 'only' }).index, -1);
// Missing IDs and concurrent, replayed operations remain deterministic.
const operations = [{ action: 'remove', itemId: 'old-next' }, { action: 'next', itemId: 'tail' }, { action: 'down', itemId: 'existing' }];
const replay = () => operations.reduce((items, event) => editQueue(items, 'current', event).items, original);
assert.deepEqual(replay(), replay());
assert.deepEqual(editQueue(original, 'current', { action: 'remove', itemId: 'missing' }).items, original);
const capacityQueue = Array.from({ length: MAX_QUEUE_ITEMS }, (_, i) => item(String(i)));
const atCapacity = insertNext(capacityQueue, [item('new'), item('99')], '0');
assert.equal(atCapacity.items.length, MAX_QUEUE_ITEMS);
assert.equal(atCapacity.items[1].id, '99');
assert.equal(atCapacity.added, 0);
console.log('[ok] shared queue edits preserve active playback; search results move next, dedupe and respect capacity');

const participants = [{ clientId: 'b' }, { clientId: 'a' }];
const shortQueue = ['1', '2', '3', '4', '5', '6', '7'].map(item);
assert.equal(autoFeedKey(shortQueue, 2, [{ clientId: '0', isComputer: true }, ...participants], 'a'), '3:7:7');
assert.equal(autoFeedKey(shortQueue, 1, participants, 'a'), '');
assert.equal(autoFeedKey(shortQueue, 2, participants, 'a'), '3:7:7');
assert.equal(autoFeedKey(shortQueue, 3, participants, 'a'), '4:7:7');
assert.equal(autoFeedKey(shortQueue, 4, participants, 'b'), '');
assert.equal(autoFeedKey(shortQueue, 2, [...participants].reverse(), 'a'), '3:7:7');
assert.equal(autoFeedKey([], -1, participants, 'a'), '');
assert.equal(autoFeedKey(shortQueue, 7, participants, 'a'), '');
assert.equal(autoFeedKey(shortQueue, 4, [], 'a'), '');
const fullQueue = Array.from({ length: MAX_QUEUE_ITEMS }, (_, i) => item(String(i)));
assert.equal(autoFeedKey(fullQueue, MAX_QUEUE_ITEMS - 2, participants, 'a'), '');
// The account's saved threshold widens when a refill is due, and its queue cap
// decides when a queue that is nearly full stops refilling.
assert.equal(autoFeedKey(shortQueue, 1, participants, 'a', { threshold: 5 }), '2:7:7');
assert.equal(autoFeedKey(shortQueue, 2, participants, 'a', { threshold: 5, maxItems: 7 }), '');
const cappedQueue = Array.from({ length: 20 }, (_, i) => item(String(i)));
assert.equal(autoFeedKey(cappedQueue, 18, participants, 'a', { maxItems: 20 }), '');
assert.equal(autoFeedKey(cappedQueue, 17, participants, 'a', { maxItems: 21 }), '17:19:20');
console.log('[ok] auto recommendations start at the last four items, elect one client, and stop at queue capacity');

// Append when no anchor is given.
let result = insertQueue([item('a'), item('b')], [item('c')], '');
assert.deepEqual(ids(result.items), ['a', 'b', 'c']);
assert.equal(result.added, 1);
assert.equal(result.firstIndex, 2);

// Insert directly after a known item.
result = insertQueue([item('a'), item('b')], [item('c'), item('d')], 'a');
assert.deepEqual(ids(result.items), ['a', 'c', 'd', 'b']);
assert.equal(result.added, 2);
assert.equal(result.firstIndex, 1);
assert.deepEqual(ids(result.accepted), ['c', 'd']);

// A missing anchor falls back to the end instead of dropping the items.
result = insertQueue([item('a')], [item('b')], 'gone');
assert.deepEqual(ids(result.items), ['a', 'b']);

// Existing ids are never duplicated, even inside one incoming batch.
result = insertQueue([item('a'), item('b')], [item('b'), item('c'), item('c')], 'a');
assert.deepEqual(ids(result.items), ['a', 'c', 'b']);
assert.equal(result.added, 1);

// A full queue keeps what it has and reports that nothing was accepted.
const full = Array.from({ length: MAX_QUEUE_ITEMS }, (_, index) => item(`f${index}`));
result = insertQueue(full, [item('x')], 'f0');
assert.equal(result.items, full);
assert.equal(result.added, 0);
assert.equal(result.firstIndex, -1);
assert.deepEqual(result.accepted, []);

// A queue with one free slot accepts only one of a larger batch.
const almostFull = full.slice(0, MAX_QUEUE_ITEMS - 1);
result = insertQueue(almostFull, [item('x'), item('y')], 'f0');
assert.equal(result.added, 1);
assert.deepEqual(ids(result.accepted), ['x']);
assert.deepEqual(ids(result.items).slice(0, 3), ['f0', 'x', 'f1']);
assert.equal(result.items.length, MAX_QUEUE_ITEMS);

// An account cap smaller than the default bounds the room the same way, and
// values outside 20–200 are clamped.
const smallCap = Array.from({ length: 25 }, (_, index) => item(`s${index}`));
assert.equal(insertQueue(smallCap, [item('x')], '', 20).added, 0);
assert.equal(insertQueue(smallCap, [item('x')], '', 30).added, 1);
assert.equal(insertQueue(smallCap, [item('x')], '', 999).items.length, 26);
assert.equal(insertNext(smallCap, [item('x')], '', -1, 25).items.length, 25);
assert.equal(insertNext(smallCap, [item('x'), item('y')], '', -1, 26).items.length, 26);

// Same event, same order on every client.
const left = insertQueue([item('a'), item('b')], [item('c')], 'a').items;
const right = insertQueue([item('a'), item('b')], [item('c')], 'a').items;
assert.deepEqual(ids(left), ids(right));

console.log('[ok] insertQueue appends, inserts after an anchor, dedupes and caps');
