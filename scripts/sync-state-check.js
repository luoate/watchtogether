import assert from 'node:assert/strict';
import {
  localPlaybackLabel,
  localPlaybackState,
  roomStateInfo,
  syncStateInfo,
} from '../apps/web/src/sync-state.js';

assert.equal(roomStateInfo('reconnecting').label, '重连中');
assert.equal(roomStateInfo('unknown').label, '未连接');
assert.equal(localPlaybackState({ hasItem: false }), 'empty');
assert.equal(localPlaybackState({ hasItem: true, autoplayBlocked: true }), 'gesture');
assert.equal(localPlaybackState({ hasItem: true, loading: true }), 'loading');
assert.equal(localPlaybackState({ hasItem: true, buffering: true }), 'buffering');
assert.equal(localPlaybackState({ hasItem: true, clockFresh: false, paused: false, videoPaused: false }), 'clock-stale');
assert.equal(localPlaybackState({ hasItem: true, clockFresh: true, paused: false, videoPaused: false }), 'playing');
assert.equal(localPlaybackLabel('error'), '媒体错误');
assert.equal(syncStateInfo({ roomState: 'reconnecting', localState: 'playing' }).label, '重连中');
assert.equal(syncStateInfo({ roomState: 'connected', localState: 'playing', sharedPaused: false }).label, '同步');
assert.equal(syncStateInfo({ roomState: 'connected', localState: 'clock-stale' }).label, '等待时钟');
console.log('sync state checks passed');
