import assert from 'node:assert/strict';
import { MAX_QUEUE_ITEMS } from '@wt/shared';
import { autoFeedKey, insertQueue } from '../apps/web/src/queue.js';

const item = (id) => ({ id, handle: id });
const ids = (list) => list.map((entry) => entry.id);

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

// A queue with one free slot accepts only one of a larger batch.
const almostFull = full.slice(0, MAX_QUEUE_ITEMS - 1);
result = insertQueue(almostFull, [item('x'), item('y')], 'f0');
assert.equal(result.added, 1);
assert.deepEqual(ids(result.items).slice(0, 3), ['f0', 'x', 'f1']);
assert.equal(result.items.length, MAX_QUEUE_ITEMS);

// Same event, same order on every client.
const left = insertQueue([item('a'), item('b')], [item('c')], 'a').items;
const right = insertQueue([item('a'), item('b')], [item('c')], 'a').items;
assert.deepEqual(ids(left), ids(right));

console.log('[ok] insertQueue appends, inserts after an anchor, dedupes and caps');
