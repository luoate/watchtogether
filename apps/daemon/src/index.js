// Room service for the daemon: computer-account login, key registration and
// one RoomAgent per live room. The browser-independent protocol lives in
// packages/agent-core; this file only wires it to the daemon's storage and the
// phase 1 hybrid X provider.

import { createComputerController } from '../../../packages/agent-core/src/index.js';

const COMPUTER_CONFIG_KEY = 'wtComputer';

// The server keeps one public key per computer account. Reuse the token the
// controller persisted on a previous run so a restart does not need the
// password again.
export async function ensureComputerToken({
  config,
  storage,
  fetchImpl = globalThis.fetch,
  logger = null,
}) {
  if (config.computerToken && config.computerToken.length >= 16) {
    return config.computerToken;
  }
  const stored = await storage.local.get(COMPUTER_CONFIG_KEY);
  const existing = stored?.[COMPUTER_CONFIG_KEY];
  if (existing?.computerToken
    && existing.serverUrl === config.serverUrl
    && existing.computerToken.length >= 16) {
    return existing.computerToken;
  }

  const username = config.account?.username || '';
  const password = config.account?.password || '';
  if (!username || !password) {
    throw new Error(
      '缺少电脑账号：请在 config.json 填写 account.username / account.password，'
      + '或使用 --username / --password（也可设置 WT_ACCOUNT_USERNAME / WT_ACCOUNT_PASSWORD）',
    );
  }

  const response = await fetchImpl(new URL('/api/auth/admin-login', config.serverUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  let data = {};
  try {
    data = await response.json();
  } catch {
    // An empty or non-JSON error body falls through to the status code.
  }
  if (!response.ok) {
    const error = new Error(data?.error || `电脑账号登录失败 HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  if (!data?.token) throw new Error('电脑账号登录没有返回 token');
  if (data.user && data.user.isComputer === false) {
    throw new Error('该账号不是电脑账号');
  }
  logger?.info('电脑账号登录成功', { username });
  return data.token;
}

export async function startRoomService({
  config,
  storage,
  xProvider,
  logger = null,
  fetchImpl = globalThis.fetch,
  pollMs = config?.computer?.pollMs,
  retryMs = config?.computer?.retryMs,
  apiTimeoutMs = config?.computer?.apiTimeoutMs,
  timers = {},
}) {
  if (!config.serverUrl) {
    throw new Error('未配置站点地址：请在 config.json 填写 serverUrl，或设置 WT_SERVER_URL');
  }
  const computerToken = await ensureComputerToken({
    config,
    storage,
    fetchImpl,
    logger,
  });
  const controller = createComputerController({
    storage,
    xProvider,
    fetch: fetchImpl,
    logger,
    pollMs,
    retryMs,
    apiTimeoutMs,
    timers,
  });
  const keyId = await controller.startComputer({
    serverUrl: config.serverUrl,
    computerToken,
  });
  logger?.info('电脑端已上线，开始服务房间', {
    serverUrl: config.serverUrl,
    keyId,
    engine: 'hybrid',
  });
  return {
    controller,
    keyId,
    updateConfig: patch => controller.updateConfig(patch),
    async stop() {
      // PollingAgent sends /leave from close(); the grace period lets those
      // requests leave before the transport and cookie jar are torn down.
      await controller.shutdown({ graceMs: 800 });
      logger?.info('已离开所有房间');
    },
  };
}
