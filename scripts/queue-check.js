import assert from 'node:assert/strict';
import { MAX_QUEUE_ITEMS } from '@wt/shared';
import { autoFeedKey, editQueue, insertNext, insertQueue, moveToFront, selectQueueItem } from '../apps/web/src/queue.js';

const item = (id) => ({ id, handle: id });
const ids = (list) => list.map((entry) => entry.id);
const advanced = selectQueueItem(['old', 'next', 'later'].map(item), 1, 'old');
assert.deepEqual(ids(advanced.items), ['next', 'later']);
assert.equal(advanced.index, 0);
const jumped = selectQueueItem(['old', 'skipped', 'target'].map(item), 2, 'old');
assert.deepEqual(ids(jumped.items), ['skipped', 'target']);
assert.equal(jumped.index, 1);
assert.deepEqual(ids(selectQueueItem(['current', 'next'].map(item), 0, 'current').items), ['current', 'next']);
console.log('[ok] advancing removes the played item while preserving skipped, unplayed items');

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
const shortQueue = ['1', '2', '3', '4', '5'].map(item);
assert.equal(autoFeedKey(shortQueue, 1, participants, 'a'), '');
assert.equal(autoFeedKey(shortQueue, 2, participants, 'a'), '3:5:5');
assert.equal(autoFeedKey(shortQueue, 3, participants, 'a'), '4:5:5');
assert.equal(autoFeedKey(shortQueue, 4, participants, 'b'), '');
assert.equal(autoFeedKey(shortQueue, 2, [...participants].reverse(), 'a'), '3:5:5');
assert.equal(autoFeedKey([], -1, participants, 'a'), '');
assert.equal(autoFeedKey(shortQueue, 5, participants, 'a'), '');
assert.equal(autoFeedKey(shortQueue, 4, [], 'a'), '');
const fullQueue = Array.from({ length: MAX_QUEUE_ITEMS }, (_, i) => item(String(i)));
assert.equal(autoFeedKey(fullQueue, MAX_QUEUE_ITEMS - 2, participants, 'a'), '');
console.log('[ok] auto recommendations start at the last three items, elect one client, and stop at queue capacity');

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

// Same event, same order on every client.
const left = insertQueue([item('a'), item('b')], [item('c')], 'a').items;
const right = insertQueue([item('a'), item('b')], [item('c')], 'a').items;
assert.deepEqual(ids(left), ids(right));

console.log('[ok] insertQueue appends, inserts after an anchor, dedupes and caps');
