// Private page → extension channel for the follow list.
//
// Room messages are broadcast to every participant, so the followed handles
// must not travel through them. The page asks the extension that its own
// browser runs instead: the extension is listed in `externally_connectable`
// for localhost, the LAN dev address and the hosted site, and answers
// `wt-follow-feed` from background.js. Nothing about the follow list reaches the server.

const EXTENSION_ID_KEY = 'wt:extensionId';
const EXTENSION_ID_RE = /^[a-p]{16,32}$/;
const REQUEST_TIMEOUT_MS = 45_000;

// Same storage key the admin console already writes, so a browser that was
// paired there needs no extra setup here.
export function loadExtensionId() {
  try {
    const id = String(localStorage.getItem(EXTENSION_ID_KEY) || '').trim();
    return EXTENSION_ID_RE.test(id) ? id : '';
  } catch {
    return '';
  }
}

export function saveExtensionId(value) {
  const id = String(value || '').trim().replace(/^chrome-extension:\/\//, '').replace(/\/$/, '');
  if (!EXTENSION_ID_RE.test(id)) {
    return { ok: false, error: '扩展 ID 是 16–32 位小写字母' };
  }
  try {
    localStorage.setItem(EXTENSION_ID_KEY, id);
    return { ok: true, id };
  } catch {
    return { ok: false, error: '浏览器不允许保存扩展 ID' };
  }
}

export function extensionBridgeAvailable() {
  return Boolean(globalThis.chrome?.runtime?.sendMessage);
}

function describe(error) {
  const text = String(error?.message || error || '');
  if (/Receiving end does not exist|Could not establish connection/i.test(text)) {
    return '找不到扩展：确认已加载 WatchTogether 扩展并处于启用状态，ID 是否填写正确。';
  }
  if (/not allowed|Access to extension/i.test(text)) {
    return '当前站点不在扩展的白名单里，无法直接读取关注更新。';
  }
  return text || '扩展没有响应';
}

export function requestFollowFeed(extensionId, request, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const id = String(extensionId || '').trim();
    if (!EXTENSION_ID_RE.test(id)) {
      reject(new Error('先填写浏览器扩展 ID'));
      return;
    }
    if (!extensionBridgeAvailable()) {
      reject(new Error('这个浏览器不支持扩展，请用 Chrome 或 Edge 打开'));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('扩展没有响应，确认 x.com 已登录后重试'));
    }, timeoutMs);
    const message = {
      type: 'wt-follow-feed',
      handles: Array.isArray(request?.handles) ? request.handles : [],
    };
    if (request?.cursor) message.cursor = String(request.cursor);
    if (Array.isArray(request?.exclude) && request.exclude.length) message.exclude = request.exclude;
    if (request?.limit) message.limit = request.limit;
    try {
      chrome.runtime.sendMessage(id, message, (reply) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          reject(new Error(describe(lastError)));
          return;
        }
        if (!reply || reply.ok !== true) {
          reject(new Error(describe(reply?.error || '扩展拒绝了请求')));
          return;
        }
        resolve({
          groups: (Array.isArray(reply.groups) ? reply.groups : []).map((group) => ({
            handle: group?.handle,
            items: Array.isArray(group?.items) ? group.items : [],
            cursor: typeof group?.cursor === 'string' ? group.cursor : '',
            exhausted: group?.exhausted === true,
          })),
          fetchedAt: Number(reply.fetchedAt) || Date.now(),
        });
      });
    } catch (error) {
      settled = true;
      clearTimeout(timer);
      reject(new Error(describe(error)));
    }
  });
}
