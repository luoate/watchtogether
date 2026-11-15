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

  let adapterPolls = 0;
  const adapterEvents = [];
  globalThis.fetch = async (url) => {
    if (url.endsWith('/join')) return response({ token: 'adapter-token', participants: [], agentConnected: false, envelopes: [] });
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
  adapter.on('room:snapshot', () => adapterEvents.push('snapshot'));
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

  console.log('polling lifecycle checks passed');
} finally {
  globalThis.fetch = originalFetch;
}
