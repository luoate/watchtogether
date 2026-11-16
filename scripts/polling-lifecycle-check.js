import assert from 'node:assert/strict';
import { PollSession, pollingRoom } from '../packages/shared/src/polling.js';

const originalFetch = globalThis.fetch;
const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  async json() { return body; },
});

async function waitFor(predicate, timeout = 1500) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error('polling lifecycle timeout');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

try {
  let polls = 0;
  let joins = 0;
  const events = [];
  globalThis.fetch = async (url) => {
    if (url.endsWith('/join')) {
      joins += 1;
      return response({ token: `token-${joins}`, participants: [], agentConnected: false, envelopes: [] });
    }
    if (url.includes('/poll?')) {
      polls += 1;
      if (polls === 1) throw new Error('temporary network failure');
      return response({ envelopes: [] });
    }
    if (url.endsWith('/leave')) return response({ ok: true });
    throw new Error(`unexpected request: ${url}`);
  };

  const session = new PollSession('http://test', { roomId: 'ABC123' }, {
    join: () => events.push('join'),
    update: () => events.push('update'),
    reconnecting: () => {
      events.push('reconnecting');
      queueMicrotask(() => session.wake());
    },
    reconnect: () => {
      events.push('reconnect');
      session.close();
    },
    error: error => events.push(`error:${error.message}`),
  });

  await waitFor(() => events.includes('reconnect'));
  assert.equal(joins, 1, 'recovery should reuse the existing session token');
  assert.equal(polls, 2, 'recovery should run one poll after the failed poll');
  assert.deepEqual(events.slice(0, 4), [
    'join',
    'reconnecting',
    'error:temporary network failure',
    'update',
  ]);
  assert.equal(events.at(-1), 'reconnect', 'reconnect fires after recovered data is applied');
  assert.equal(session.timer ?? null, null, 'close in reconnect must not install a wait timer');
  assert.equal(session.wakeResolver ?? null, null, 'close in reconnect must not install a waiter');

  let waitingPolls = 0;
  globalThis.fetch = async (url) => {
    if (url.endsWith('/join')) return response({ token: 'waiting-token', envelopes: [] });
    if (url.includes('/poll?')) { waitingPolls += 1; return response({ envelopes: [] }); }
    if (url.endsWith('/leave')) return response({ ok: true });
    throw new Error(`unexpected request: ${url}`);
  };
  const waiting = new PollSession('http://test', { roomId: 'ABC123' });
  await waitFor(() => waiting.wakeResolver);
  const timer = waiting.timer;
  let released = false;
  const resolveWait = waiting.wakeResolver;
  waiting.wakeResolver = () => { released = true; resolveWait(); };
  waiting.close();
  waiting.close();
  assert.equal(released, true, 'close must release the pending loop wait');
  assert.equal(waiting.timer, null, 'close must clear the pending timer');
  assert.equal(waiting.wakeResolver, null, 'close must clear the pending waiter');
  assert.equal(timer._destroyed, true, 'close must cancel the Node timer');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(waitingPolls, 1, 'closed waiting sessions must not poll again');

  const closing = new PollSession('http://test', { roomId: 'ABC123' }, {
    join: () => closing.close(),
  });
  await waitFor(() => !closing.active);
  assert.equal(waitingPolls, 1, 'close in join must not start a poll');
  assert.equal(closing.timer ?? null, null);
  assert.equal(closing.wakeResolver ?? null, null);

  let adapterPolls = 0;
  let adapterJoins = 0;
  const adapterEvents = [];
  globalThis.fetch = async (url) => {
    if (url.endsWith('/join')) {
      adapterJoins += 1;
      return response({ token: 'adapter-token', participants: [], agentConnected: false, envelopes: [] });
    }
    if (url.includes('/poll?')) {
      adapterPolls += 1;
      if (adapterPolls === 1) throw new Error('adapter network failure');
      return response({ envelopes: [] });
    }
    if (url.endsWith('/leave')) return response({ ok: true });
    throw new Error(`unexpected request: ${url}`);
  };
  const adapter = pollingRoom('http://test');
  adapter.on('connect', () => {
    adapterEvents.push('connect');
    adapter.emit('room:join', { roomId: 'ABC123', clientId: 'client', sessionId: 'session' }, () => {});
  });
  adapter.on('room:snapshot', () => {
    assert.equal(adapter.signalSupported, false, 'old servers must default to no signal support');
    adapterEvents.push('snapshot');
  });
  adapter.on('room:reconnecting', () => {
    adapterEvents.push('reconnecting');
    queueMicrotask(() => adapter.connect());
  });
  adapter.on('room:recovered', () => {
    adapterEvents.push('recovered');
    adapter.disconnect();
  });
  await waitFor(() => adapterEvents.includes('recovered'));
  assert.deepEqual(adapterEvents.slice(0, 4), ['connect', 'snapshot', 'reconnecting', 'recovered']);
  assert.equal(adapterEvents.filter(event => event === 'connect').length, 1, 'recovery must not duplicate connect');
  assert.equal(adapterJoins, 1, 'recovery must not duplicate join');
  assert.equal(adapterPolls, 2);

  const sessionless = pollingRoom('http://test');
  const sendErrors = [];
  sessionless.on('connect_error', error => sendErrors.push(error));
  await assert.rejects(sessionless.emit('room:msg', {}), /disconnected/);
  sessionless.disconnect();
  await assert.rejects(sessionless.emit('room:msg', {}), /disconnected/);
  assert.equal(sendErrors.length, 2, 'sessionless and stopped sends must notify connect_error');

  const sendFailure = new Error('message denied');
  let messageRequests = 0;
  globalThis.fetch = async (url) => {
    if (url.endsWith('/join')) return response({ token: 'send-token', participants: [], agentConnected: false, envelopes: [] });
    if (url.includes('/poll?')) return response({ envelopes: [] });
    if (url.endsWith('/messages')) { messageRequests += 1; throw Object.assign(sendFailure, { status: 400 }); }
    if (url.endsWith('/leave')) return response({ ok: true });
    throw new Error(`unexpected request: ${url}`);
  };
  const sender = pollingRoom('http://test');
  let senderJoined = false;
  sender.on('connect', () => sender.emit('room:join', { roomId: 'ABC123' }, () => { senderJoined = true; }));
  sender.on('connect_error', async error => {
    sendErrors.push(error);
    throw new Error('notification failed');
  });
  await waitFor(() => senderJoined);
  try {
    await assert.rejects(sender.emit('room:msg', {}), error => error === sendFailure);
    assert.equal(sendErrors.at(-1), sendFailure, 'failed sends must notify with the original failure');
    assert.equal(messageRequests, 1, 'client errors must not be retried');
  } finally {
    sender.disconnect();
  }

  let closed = 0;
  globalThis.fetch = async (url) => {
    if (url.endsWith('/join')) return response({ token: 'token-terminal', participants: [], agentConnected: false, envelopes: [] });
    if (url.includes('/poll?')) return response({ error: 'room gone' }, 404);
    if (url.endsWith('/leave')) return response({ ok: true });
    throw new Error(`unexpected request: ${url}`);
  };
  const terminal = new PollSession('http://test', { roomId: 'ABC123' }, {
    join: () => {},
    closed: () => { closed += 1; },
  });
  await waitFor(() => !terminal.active);
  assert.equal(closed, 1, 'terminal room errors close the polling session exactly once');

  // Signals do not share the history cursor or the retry queue.
  let releaseMessage;
  let signalRequests = 0;
  globalThis.fetch = async url => {
    if (url.endsWith('/join')) return response({ token: 'independent', envelopes: [] });
    if (url.includes('/poll?')) return response({ envelopes: [] });
    if (url.endsWith('/messages')) return new Promise(resolve => { releaseMessage = () => resolve(response({ ok: true })); });
    if (url.endsWith('/signals')) { signalRequests += 1; return response({ ok: true }); }
    if (url.endsWith('/leave')) return response({ ok: true });
    throw new Error(`unexpected request: ${url}`);
  };
  const independent = new PollSession('http://test', { roomId: 'ABC123' });
  await waitFor(() => independent.token);
  const pendingMessage = independent.send({});
  await waitFor(() => releaseMessage);
  await independent.send({}, 'signals');
  assert.equal(signalRequests, 1, 'signal must bypass a blocked history request');
  releaseMessage();
  await pendingMessage;
  independent.close();

  // Server clocks may be far behind the browser's wall clock.
  const serverTime = Date.now() - 3_600_000;
  const signal = { channel: 'signal', senderId: 'peer', sessionId: 's1', slot: 'status', clientSeq: 100,
    serverTime, expiresAt: serverTime + 60_000 };
  let signalPolls = 0;
  const order = [];
  const urls = [];
  let sendStatus = 200;
  globalThis.fetch = async url => {
    urls.push(url);
    if (url.endsWith('/join')) return response({ token: 'signal-token', signalSupported: true, serverTime,
      envelopes: [{ seq: 7 }], signals: [signal] });
    if (url.includes('/poll?')) {
      signalPolls += 1;
      return response({ signalSupported: true, serverTime, envelopes: [{ seq: 8 }], signals: [
        { ...signal, expiresAt: serverTime + 120_000 },
        { ...signal, clientSeq: 99 },
        { ...signal, slot: 'request', clientSeq: 1 },
        { ...signal, sessionId: 's2', clientSeq: 1 },
        { ...signal, sessionId: 'expired', expiresAt: serverTime - 1 },
      ] });
    }
    if (url.endsWith('/signals')) return response(sendStatus === 200 ? { ok: true } : { error: 'unsupported' }, sendStatus);
    if (url.endsWith('/leave')) return response({ ok: true });
    throw new Error(`unexpected request: ${url}`);
  };
  const signalSocket = pollingRoom('http://test');
  let signalJoined = false;
  const signalErrors = [];
  signalSocket.on('connect', () => signalSocket.emit('room:join', { roomId: 'ABC123' }, () => { signalJoined = true; }));
  signalSocket.on('room:snapshot', () => {
    assert.equal(signalSocket.signalSupported, true, 'capability must precede snapshot');
    order.push('snapshot');
  });
  signalSocket.on('room:msg', () => order.push('history'));
  signalSocket.on('room:signal', envelope => order.push(`${envelope.sessionId}/${envelope.slot}`));
  signalSocket.on('connect_error', error => signalErrors.push(error));
  signalSocket.on('room:closed', () => signalErrors.push('closed'));
  await waitFor(() => signalJoined && order.length >= 5);
  assert.deepEqual(order, ['snapshot', 's1/status', 'history', 's1/request', 's2/status']);
  assert(urls.some(url => url.endsWith('/poll?after=7')), 'signals must not advance history cursor');
  assert.equal(signalPolls, 1);
  signalSocket.connect();
  await waitFor(() => signalPolls === 2 && order.length === 6);
  assert.deepEqual(order, ['snapshot', 's1/status', 'history', 's1/request', 's2/status', 'history'],
    'repeated signals must not be delivered again or renew their TTL');
  assert(urls.some(url => url.endsWith('/poll?after=8')), 'history cursor must remain independent');
  let signalAck;
  assert.deepEqual(await signalSocket.emit('room:signal', signal, result => { signalAck = result; }), { ok: true });
  assert.deepEqual(signalAck, { ok: true });
  for (const status of [500, 404]) {
    sendStatus = status;
    await assert.rejects(signalSocket.emit('room:signal', signal, result => { signalAck = result; }), /unsupported/);
    assert.deepEqual(signalAck, { ok: false, error: 'unsupported' });
    assert.equal(signalSocket.connected, true, 'signal send failure must not disconnect room');
    assert.equal(signalSocket.active, true);
  }
  assert.equal(signalSocket.signalSupported, false, '404 marks unsupported signal endpoint');
  assert.deepEqual(signalErrors, [], 'signal send errors must not raise connection or closure events');
  signalSocket.disconnect();

  console.log('polling lifecycle checks passed');
} finally {
  globalThis.fetch = originalFetch;
}
