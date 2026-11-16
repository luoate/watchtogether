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
assert.equal(localPlaybackState({ hasItem: true, clockFresh: true, paused: false, videoPaused: false, advancing: true, drift: 0.1 }), 'playing');
assert.equal(localPlaybackLabel('error'), '媒体错误');
assert.equal(syncStateInfo({ roomState: 'reconnecting', localState: 'playing' }).label, '重连中');
assert.equal(syncStateInfo({ roomState: 'connected', localState: 'playing', sharedPaused: false }).label, '本机已跟上');
assert.equal(syncStateInfo({ roomState: 'connected', localState: 'clock-stale' }).label, '等待时钟');
assert.equal(localPlaybackState({ hasItem: true, clockFresh: true, paused: false, videoPaused: false, advancing: false, drift: 0 }), 'uncertain');
assert.equal(localPlaybackState({ hasItem: true, clockFresh: true, paused: false, videoPaused: false, advancing: true, drift: 2 }), 'playing');
assert.equal(localPlaybackState({ hasItem: true, clockFresh: true, paused: false, videoPaused: false, advancing: true, drift: 3 }), 'catching');
assert.equal(localPlaybackState({ hasItem: true, clockFresh: true, paused: true, videoPaused: true, drift: 0.1 }), 'paused');
assert.equal(localPlaybackState({ hasItem: true, clockFresh: false, paused: true, videoPaused: true, drift: 0.1 }), 'clock-stale');
console.log('sync state checks passed');
