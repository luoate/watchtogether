import { generateRoomKey, randomToken } from '@wt/shared';
import { createCipher } from './crypto.js';
import { wrapRoomKeyForComputer } from './computer-key.js';
import { SERVER_URL } from './config.js';

// Solo playback stays on this device. Only explicit resolver requests and
// the computer's advertised capabilities cross the encrypted request queue.
export function createSoloResolver({ account, onEvent, onConnection, serverUrl = SERVER_URL }) {
  const lifetime = new AbortController();
  let computer = null;
  let timer;
  let ready = false;
  let settingsAt = 0;

  function connected(value) {
    if (lifetime.signal.aborted || ready === value) return;
    ready = value;
    onConnection(value);
  }

  async function api(path, method = 'GET', body) {
    if (lifetime.signal.aborted) throw new Error('已离开单人观看');
    const controller = new AbortController();
    const abort = () => controller.abort();
    lifetime.signal.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(abort, 12_000);
    try {
      const response = await fetch(serverUrl + path, {
        method, signal: controller.signal,
        headers: { Authorization: 'Bearer ' + account.token, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}));
        const message = detail.error === 'solo_request_limit' ? '找片请求较多，请稍后重试'
          : detail.error === 'solo_resolver_offline' ? '单人找片需要连接新版电脑端'
            : '电脑端找片请求失败（' + response.status + '）';
        throw Object.assign(new Error(message), { status: response.status });
      }
      return await response.json();
    } finally {
      clearTimeout(timeout);
      lifetime.signal.removeEventListener('abort', abort);
    }
  }

  async function send(event) {
    if (!computer || lifetime.signal.aborted) throw new Error('电脑端尚未连接');
    const id = randomToken(24);
    const scope = 'solo-job-' + id;
    const secret = generateRoomKey();
    const [cipher, wrappedKey] = await Promise.all([createCipher(secret, scope), wrapRoomKeyForComputer(computer.publicKey, secret, scope)]);
    const path = '/api/solo/requests/' + id;
    await api(path, 'POST', { wrappedKey, request: await cipher.seal('viewer', 1, event) });
    const deadline = Date.now() + 95_000;
    do {
      await new Promise(resolve => setTimeout(resolve, 900));
      let result;
      try { result = await api(path); }
      catch (error) {
        if (lifetime.signal.aborted || (error.status && error.status < 500)) throw error;
        continue;
      }
      if (result.reply?.failed) throw new Error('电脑端未能处理这次找片请求');
      if (!result.reply) continue;
      const { replies } = await cipher.open(result.reply);
      for (const reply of replies) {
        if (lifetime.signal.aborted) throw new Error('已离开单人观看');
        await onEvent(reply);
      }
      return true;
    } while (Date.now() < deadline);
    throw new Error('电脑端找片超时，请重试');
  }

  async function check() {
    try {
      const info = await api('/api/computer/key');
      if (info.soloAvailable && info.publicKey) {
        const changed = computer?.keyId !== info.keyId;
        computer = info;
        if (changed || !ready || Date.now() - settingsAt > 90_000) {
          await send({ type: 'solo:settings' });
          settingsAt = Date.now();
        }
        connected(true);
      } else {
        computer = null;
        connected(false);
      }
    } catch {
      connected(false);
    } finally {
      if (!lifetime.signal.aborted) timer = setTimeout(check, 12_000);
    }
  }
  void check();
  return { send, close() { clearTimeout(timer); lifetime.abort(); } };
}
