// Service-worker side of the x.com bridge: find a logged-in x.com tab and ask
// its content script to run GraphQL. No X parsing happens in the server or in
// this worker.

const X_TAB_PATTERNS = [
  'https://x.com/*',
  'https://www.x.com/*',
  'https://twitter.com/*',
];

const MESSAGE_TIMEOUT_MS = 20_000;

function sendToTab(tabId, payload) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('x.com 标签页响应超时'));
    }, MESSAGE_TIMEOUT_MS);

    try {
      chrome.tabs.sendMessage(tabId, payload, (reply) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          reject(new Error(lastError.message));
          return;
        }
        resolve(reply);
      });
    } catch (error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    }
  });
}

// Sends one payload to every x.com tab until one accepts it. The caller sees
// either the successful reply or an error that names the last tab's reason.
async function askXTabs(payload, action) {
  let tabs;
  try {
    tabs = await chrome.tabs.query({ url: X_TAB_PATTERNS });
  } catch (error) {
    throw new Error(`无法查询 x.com 标签页：${error?.message || error}`);
  }

  if (!tabs.length) {
    throw new Error('没有找到 x.com 标签页。请在电脑的 Chrome 中打开并登录 x.com，刷新页面后重试。');
  }

  let lastError = '未知错误';
  for (const tab of tabs) {
    if (!Number.isInteger(tab.id)) continue;
    try {
      const reply = await sendToTab(tab.id, payload);
      if (reply?.ok) return reply;
      lastError = String(reply?.error || 'x.com 页面拒绝了请求');
    } catch (error) {
      lastError = String(error?.message || error);
    }
  }

  throw new Error(`${action}失败：${lastError}。请刷新已登录的 x.com 标签页，确认扩展已重新加载后再试。`);
}

export async function fetchRelatedFromTab({ seedId, seedHandle, cursor }) {
  const reply = await askXTabs(
    { type: 'wt-feed', seedId, seedHandle, cursor },
    '从 x.com 获取相关视频',
  );
  return {
    items: Array.isArray(reply.items) ? reply.items : [],
    cursor: typeof reply.cursor === 'string' ? reply.cursor : '',
  };
}

export async function searchVideosFromTab({ query, cursor }) {
  const reply = await askXTabs(
    { type: 'wt-search', query, cursor },
    '在 x.com 搜索视频',
  );
  return {
    items: Array.isArray(reply.items) ? reply.items : [],
    cursor: typeof reply.cursor === 'string' ? reply.cursor : '',
  };
}

export async function fetchTweetFromTab({ tweetId }) {
  const reply = await askXTabs(
    { type: 'wt-tweet', tweetId },
    '用 x.com 登录态解析这条推文',
  );
  if (!reply.tweet || typeof reply.tweet !== 'object') {
    throw new Error('x.com 没有返回可用的推文数据');
  }
  return reply.tweet;
}
