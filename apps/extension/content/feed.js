// Bridge between the WatchTogether service worker and x.com's private
// GraphQL API. Runs in the content-script world alongside content/xapi.js,
// so XRF_API is visible here.

(() => {
  if (globalThis.__wtFeedBridgeInstalled) return;
  globalThis.__wtFeedBridgeInstalled = true;

  function sendResponseSafe(sendResponse, payload) {
    try {
      sendResponse(payload);
    } catch {
      // The tab or message channel may be gone; nothing useful to do.
    }
  }

  function apiOrError(sendResponse) {
    const api = globalThis.XRF_API;
    if (!api) {
      sendResponseSafe(sendResponse, {
        ok: false,
        error: 'x.com 页面脚本尚未加载，请刷新这个 x.com 标签页后再试',
      });
      return null;
    }
    return api;
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'wt-tweet') {
      const api = apiOrError(sendResponse);
      if (!api?.tweet) return false;

      const tweetId = String(message.tweetId || '');
      if (!/^\d{5,25}$/.test(tweetId)) {
        sendResponseSafe(sendResponse, { ok: false, error: 'invalid tweet id' });
        return false;
      }

      api.tweet(tweetId)
        .then((tweet) => {
          if (!tweet?.video?.variants?.length) {
            sendResponseSafe(sendResponse, {
              ok: false,
              error: '这条推文在登录态下也没有可播放的视频',
            });
            return;
          }
          sendResponseSafe(sendResponse, { ok: true, tweet });
        })
        .catch((error) => {
          sendResponseSafe(sendResponse, {
            ok: false,
            error: String(error?.message || error).slice(0, 400),
          });
        });
      return true;
    }

    if (message?.type === 'wt-search') {
      const api = apiOrError(sendResponse);
      if (!api?.searchVideos) return false;

      const query = String(message.query || '')
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, 120);
      if (!query) {
        sendResponseSafe(sendResponse, { ok: false, error: 'empty search query' });
        return false;
      }
      const cursor = typeof message.cursor === 'string' ? message.cursor.slice(0, 4000) : '';

      api.searchVideos(query, cursor)
        .then((result) => {
          sendResponseSafe(sendResponse, {
            ok: true,
            items: Array.isArray(result?.items) ? result.items : [],
            cursor: typeof result?.cursor === 'string' ? result.cursor : '',
          });
        })
        .catch((error) => {
          sendResponseSafe(sendResponse, {
            ok: false,
            error: String(error?.message || error).slice(0, 400),
          });
        });
      return true;
    }

    if (message?.type !== 'wt-feed') return false;

    const api = apiOrError(sendResponse);
    if (!api?.relatedVideos) return false;

    const seedId = String(message.seedId || '');
    if (!/^\d{5,25}$/.test(seedId)) {
      sendResponseSafe(sendResponse, { ok: false, error: 'invalid seed id' });
      return false;
    }

    const seedHandle = String(message.seedHandle || '')
      .replace(/[^A-Za-z0-9_]/g, '')
      .slice(0, 30);
    const cursor = typeof message.cursor === 'string' ? message.cursor.slice(0, 4000) : '';

    api.relatedVideos(seedId, seedHandle, cursor)
      .then((result) => {
        sendResponseSafe(sendResponse, {
          ok: true,
          items: Array.isArray(result?.items) ? result.items : [],
          cursor: typeof result?.cursor === 'string' ? result.cursor : '',
        });
      })
      .catch((error) => {
        sendResponseSafe(sendResponse, {
          ok: false,
          error: String(error?.message || error).slice(0, 400),
        });
      });
    return true;
  });
})();
