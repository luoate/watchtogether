import assert from 'node:assert/strict';
import { discover, mediaKey, shuffle } from '../packages/agent-core/src/discovery.js';

const item = (id, media = id, variant = '720') => ({ id, variants: [{ url: `https://video.twimg.com/ext_tw_video/${media}/pu/vid/${variant}/file.mp4?tag=1` }] });
const convert = value => value;
assert.equal(mediaKey(item('a', 'same', '360')), mediaKey(item('b', 'same', '720')));
const inputs = [1, 2, 3, 4];
assert.deepEqual(shuffle(inputs, () => 0), [2, 3, 4, 1]);
assert.deepEqual(inputs, [1, 2, 3, 4]);
const first = await discover({ fetchPage: async () => ({ items: [item('old'), item('new'), item('repost', 'new'), item('new')], cursor: 'next' }), convert, excludeIds: ['old'], random: () => 0 });
assert.deepEqual(first.items.map(x => x.id), ['new']);
assert.equal(first.cursor, 'next');
const calls = [];
const second = await discover({ fetchPage: async cursor => {
  calls.push(cursor);
  return cursor === 'next' ? { items: [item('new'), item('another-post', 'new')], cursor: 'page2' }
    : { items: [item('fresh')], cursor: 'page3' };
}, convert, history: first.history, cursor: 'next' });
assert.deepEqual(calls, ['next', 'page2']);
assert.deepEqual(second.items.map(x => x.id), ['fresh']);
let repeatedCalls = 0;
const exhausted = await discover({ fetchPage: async () => { repeatedCalls++; return { items: [item('new')], cursor: 'same' }; }, convert, history: first.history, cursor: 'same' });
assert.equal(exhausted.items.length, 0);
assert.equal(repeatedCalls, 1);
const many = await discover({ fetchPage: async () => ({ items: Array.from({ length: 30 }, (_, i) => item(String(i))), cursor: '' }), convert });
assert.equal(many.items.length, 12);
console.log('[ok] randomized batches, ID/media dedupe, shared history, cursor pagination, bounded retries and batch size');
