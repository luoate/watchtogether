import assert from 'node:assert/strict';
import { computerKeyId } from '@wt/shared';
import { createComputerController, createMemoryStorage, createSettingsStore } from '../packages/agent-core/src/index.js';
import { normalizeAgentSettings } from '../packages/shared/src/agent-settings.js';

// Exercise the real controller with a fake server: no network, no Chrome. The
// fake keeps server-side settings just like D1, returns them from the room
// poll, and records the PUT the controller makes.
const storage = createMemoryStorage();

let serverSettings = {
  exploreTopics: ['space'],
  relatedEnabled: true,
  exploreEnabled: true,
  autoOpenXTab: false,
};
let serverKeyId = '';
const requests = [];
const jsonResponse = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  async json() {
    return data;
  },
});
const fetchImpl = async (input, options = {}) => {
  const url = new URL(String(input));
  const method = options.method || 'GET';
  const body = options.body ? JSON.parse(options.body) : null;
  requests.push({
    path: url.pathname,
    method,
    body,
    authorization: options.headers?.Authorization || '',
  });
  if (url.pathname === '/api/computer/key' && method === 'POST') {
    serverKeyId = await computerKeyId(body.publicKey);
    return jsonResponse({ keyId: serverKeyId, publicKey: body.publicKey });
  }
  if (url.pathname === '/api/computer/rooms' && method === 'GET') {
    return jsonResponse({ keyId: serverKeyId, settings: serverSettings, rooms: [] });
  }
  if (url.pathname === '/api/computer/settings' && method === 'PUT') {
    serverSettings = normalizeAgentSettings(body);
    return jsonResponse({ settings: serverSettings });
  }
  return jsonResponse({ error: 'not_found' }, 404);
};

const {
  computerSettings,
  forgetComputer,
  saveComputerSettings,
  startComputer,
  stopComputer,
} = createComputerController({ storage, fetch: fetchImpl, pollMs: 2_000 });
const settingsStore = createSettingsStore({ storage });

async function waitFor(check, message, timeoutMs = 6000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, stepMs));
  }
  throw new Error(message);
}

try {
  const keyId = await startComputer({
    serverUrl: 'https://settings.test',
    agentUrl: 'https://settings.test/api',
    computerToken: 'test-computer-token-123456',
  });
  assert.ok(keyId);
  await waitFor(() => serverKeyId === keyId, 'controller did not register its key');
  await waitFor(() => computerSettings().exploreTopics[0] === 'space',
    'controller did not apply settings from the room poll');
  assert.deepEqual(computerSettings(), normalizeAgentSettings(serverSettings));
  assert.deepEqual(await settingsStore.load(), normalizeAgentSettings(serverSettings));
  assert.deepEqual((await storage.local.get(settingsStore.key))[settingsStore.key], normalizeAgentSettings(serverSettings));

  // Another endpoint changes the account settings; the poll must replace the
  // local cache without restarting the controller.
  serverSettings = normalizeAgentSettings({
    exploreTopics: 'music, travel',
    relatedEnabled: false,
    exploreEnabled: true,
    autoOpenXTab: true,
  });
  await waitFor(() => computerSettings().exploreTopics.length === 2,
    'controller did not pick up remotely changed settings');
  assert.deepEqual(await settingsStore.load(), serverSettings);

  const saved = await saveComputerSettings({
    exploreTopics: ' Cats\ncats, art ',
    relatedEnabled: false,
    exploreEnabled: false,
    autoOpenXTab: true,
  });
  const expected = normalizeAgentSettings({
    exploreTopics: ['Cats', 'art'],
    relatedEnabled: false,
    exploreEnabled: false,
    autoOpenXTab: true,
  });
  assert.deepEqual(saved, expected);
  assert.deepEqual(serverSettings, expected);
  assert.deepEqual(await settingsStore.load(), expected);
  assert.deepEqual((await storage.local.get(settingsStore.key))[settingsStore.key], expected);
  const saveRequest = requests.find(entry => entry.path === '/api/computer/settings' && entry.method === 'PUT');
  assert.ok(saveRequest);
  assert.equal(saveRequest.authorization, 'Bearer test-computer-token-123456');
  assert.deepEqual(saveRequest.body, expected);

  await forgetComputer();
  await assert.rejects(() => saveComputerSettings({ exploreTopics: ['late'] }), /配对电脑端/);
  console.log('[ok] Node controller applies account settings from polls, caches them, and saves through the server');
} finally {
  stopComputer();
  await forgetComputer();
}
