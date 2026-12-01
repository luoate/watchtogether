import { MSG } from '@wt/shared';
// Client-only protocol. Durable intents and ephemeral signals deliberately have
// independent ingress/egress queues; a recovery response must never wait on replay.
export const SYNC_PROTOCOL = 2;
export const RECOVERY_MS = 2000;
export const READY_MS = 2500;
export function version(value) {
  return value && Number.isSafeInteger(value.counter) && value.counter > 0
    && typeof value.actor === 'string' && value.actor.length <= 160 ? value : null;
}
export function compareVersion(a, b) {
  a = version(a); b = version(b);
  if (!a || !b) return a ? 1 : b ? -1 : 0;
  return a.counter - b.counter || (a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : 0);
}
export function createIntentClock(actor) {
  let counter = 0;
  return { observe(v) { if (version(v)) counter = Math.max(counter, v.counter); },
    next() { return { counter: ++counter, actor }; } };
}
export function eventFields(event, currentItemId = '') {
  if (event.type === MSG.PLAYBACK) return ['playback'];
  const selection = ['queue', 'selection', 'playback'];
  if ([MSG.QUEUE_NEXT, MSG.QUEUE_PREV, MSG.QUEUE_JUMP, MSG.QUEUE_SET].includes(event.type)) return selection;
  if (event.type === MSG.QUEUE_ADD) return !currentItemId || (event.selectItemId && event.selectItemId !== currentItemId) ? selection : ['queue'];
  if (event.type === MSG.ITEM) return !currentItemId || event.mode !== 'append' ? selection : ['queue'];
  if (event.type === MSG.QUEUE_EDIT) return event.action === 'remove' && event.itemId === currentItemId ? selection : ['queue'];
  if (event.type === MSG.SEARCH_ITEMS && String(event.requestId || '').startsWith('browse-')) return [];
  if ([MSG.FEED_ITEMS, MSG.SEARCH_ITEMS].includes(event.type)) return !currentItemId || event.autoPlay ? selection : ['queue'];
  // Accepting a candidate both removes it from the shared batch and inserts it
  // into the queue. "Next" also changes the selected item and playback anchor,
  // so it carries the same three fields as a queue jump; a tail insert only
  // changes the queue. Requests, results and settings deliberately stay
  // outside the queue/selection/playback clocks.
  if (event.type === MSG.RECOMMEND_ACTION && event.action === 'accept') {
    return event.placement === 'next' || !currentItemId
      ? ['queue', 'selection', 'playback']
      : ['queue'];
  }
  // Accepting the whole batch appends to the tail: only the queue changes while
  // something is playing, and the first accepted item is selected when empty.
  if (event.type === MSG.RECOMMEND_ACTION && event.action === 'accept-all') {
    return currentItemId ? ['queue'] : ['queue', 'selection', 'playback'];
  }
  return [];
}
export function generationOf(v) { return v ? `${v.counter}:${v.actor}` : ''; }
export function acceptIntent(state, event, { local = false, currentItemId = '' } = {}) {
  const fields = eventFields(event, currentItemId);
  if (!fields.length) return true;
  if (event.type === MSG.PLAYBACK && event.generation && event.generation !== state.generation) return false;
  // Legacy traffic remains usable. It invalidates outstanding recovery rather
  // than inventing a globally comparable Lamport timestamp for an old client.
  if (!version(event.version)) { state.revision++; return true; }
  if (fields.some(field => compareVersion(event.version, state.versions[field]) < (local ? 0 : 1))) return false;
  for (const field of fields) state.versions[field] = event.version;
  if (fields.includes('selection') && event.generation) state.generation = event.generation;
  state.revision++;
  return true;
}
export function createRoomState() {
  return { versions: { queue: null, selection: null, playback: null }, generation: '', revision: 0 };
}
export function validRecovery(candidate, maxItems) {
  if (!candidate || !Array.isArray(candidate.items) || candidate.items.length > maxItems) return false;
  if (!['queue', 'selection', 'playback'].every(key => version(candidate.versions?.[key]))) return false;
  if (new Set(candidate.items.map(item => item?.id)).size !== candidate.items.length) return false;
  if (!candidate.items.length) return candidate.index === -1 && !candidate.playback;
  const item = candidate.items[candidate.index];
  return Boolean(item?.id && candidate.generation && candidate.playback?.itemId === item.id
    && candidate.playback.generation === candidate.generation
    && typeof candidate.playback.paused === 'boolean'
    && Number.isFinite(candidate.playback.rate) && candidate.playback.rate >= 0.5 && candidate.playback.rate <= 2
    && Number.isFinite(candidate.playback.positionMs) && candidate.playback.positionMs >= 0
    && Number.isFinite(candidate.playback.anchorServerMs));
}
export function recoveryWins(current, candidate, baselineRevision, maxItems) {
  // Merge only consistent bundles, never a playback anchor from another selection.
  return current.revision === baselineRevision && validRecovery(candidate, maxItems)
    && ['queue', 'selection', 'playback'].every(key => compareVersion(candidate.versions[key], current.versions[key]) >= 0)
    && ['queue', 'selection', 'playback'].some(key => compareVersion(candidate.versions[key], current.versions[key]) > 0);
}
export function freshStatus(record, now, participant) {
  return Boolean(record && record.expiresAt > now && record.expiresAt <= record.serverTime + 10000
    && record.serverTime <= now + 2000 && (!participant?.sessionId || participant.sessionId === record.sessionId)
    && record.status?.protocol === SYNC_PROTOCOL);
}
export function eligiblePeers(participants, statuses, now) {
  const peers = [];
  for (const member of participants.filter(p => !p.isComputer)) {
    const record = statuses.get(member.clientId);
    if (!freshStatus(record, now, member)) return null; // unknown/legacy => immediate legacy behavior
    const s = record.status;
    if (s.enabled && s.visible && s.restored) peers.push(`${member.clientId}/${record.sessionId}`);
  }
  return peers.sort();
}
export function readinessDecision(wait, records, participants, now, self) {
  if (!wait || !Array.isArray(wait.eligible) || wait.eligible.length > 20 || !Number.isFinite(wait.deadline)) return false;
  const live = wait.eligible.filter(key => participants.some(p => {
    const record = records.get(p.clientId);
    return `${p.clientId}/${p.sessionId || record?.sessionId}` === key && freshStatus(record, now, p)
      && record.status.visible && record.status.enabled && record.status.restored;
  }));
  const leader = now >= wait.deadline ? live.sort()[0] : wait.coordinator;
  if (self !== leader) return false;
  if (now >= wait.deadline) return true;
  return live.length > 0 && live.every(key => {
    const id = key.slice(0, key.indexOf('/')); const r = records.get(id);
    return freshStatus(r, now) && `${id}/${r.sessionId}` === key && r.status.generation === wait.generation && r.status.ready;
  });
}
export function bufferedAhead(video, position = video?.currentTime) {
  try {
    const ranges = video?.buffered;
    for (let i = 0; i < (ranges?.length || 0); i++) {
      if (ranges.start(i) <= position && position < ranges.end(i)) return ranges.end(i) - position;
    }
  } catch { /* Source replacement invalidates TimeRanges. */ }
  return 0;
}
export function mediaReady(video, expectedSource, blocked, targetSeconds = 0) {
  if (!video || !expectedSource || blocked) return false;
  // The YouTube shim has no real src/readyState/buffered semantics; treat a
  // mounted iframe as ready once it is advancing near the room position.
  if (video.isYouTubeShim || video.isEmbeddedShim) {
    if (video.currentSrc !== expectedSource || video.error || video.readyState < 3) return false;
    return Math.abs(video.currentTime - targetSeconds) <= 1.5;
  }
  if (video.currentSrc !== expectedSource || video.seeking || video.error || video.readyState < 3) return false;
  return Math.abs(video.currentTime - targetSeconds) <= 0.9 && bufferedAhead(video) >= 0.25;
}
export function serialIngress() {
  let chain = Promise.resolve();
  return task => { const result = chain.then(task); chain = result.catch(() => {}); return result; };
}
