// Bridge between the WatchTogether service worker and x.com's private
// GraphQL API. Runs in the content-script world alongside content/xapi.js,
// so XRF_API is visible here.

(() => {
  // Re-injection must replace the previous listener instead of being skipped.
  // After an extension update the service worker re-injects this file into
  // tabs that were already open, and those tabs may still hold the previous
  // listener and its guard flag in the same isolated world.
  try {
    globalThis.__wtFeedBridgeRemove?.();
  } catch {
    // The old context may be gone; there is nothing to remove then.
  }
  globalThis.__wtFeedBridgeInstalled = true;
  globalThis.__wtFeedBridgeVersion = 5;

  function sendResponseSafe(sendResponse, payload) {
    try {
      sendResponse(payload);
    } catch {
      // The tab or message channel may be gone; nothing useful to do.
    }
  }

  function apiOrError(sendResponse, method) {
    const api = globalThis.XRF_API;
    if (!api) {
      sendResponseSafe(sendResponse, {
        ok: false,
        error: 'x.com 页面脚本尚未加载，请刷新这个 x.com 标签页后再试',
      });
      return null;
    }
    if (typeof api[method] !== 'function') {
      sendResponseSafe(sendResponse, { ok: false, error: 'x.com 页面脚本尚未加载所需能力，请重新注入或刷新标签页' });
      return null;
    }
    return api;
  }

  function onMessage(message, _sender, sendResponse) {
    // Cheap handshake before a real request. The service worker uses it to
    // tell a live tab from one whose content script predates this version.
    if (message?.type === 'wt-ping') {
      const api = globalThis.XRF_API;
      sendResponseSafe(sendResponse, {
        ok: true,
        pong: true,
        bridgeVersion: globalThis.__wtFeedBridgeVersion,
        hasSearch: Boolean(api?.searchVideos),
        hasUserMedia: Boolean(api?.userMedia),
        hasFeed: Boolean(api?.relatedVideos),
        hasTweet: Boolean(api?.tweet),
        hasLike: Boolean(api?.setLike),
      });
      return false;
    }

    if (message?.type === 'wt-like') {
      const api = apiOrError(sendResponse, 'setLike');
      if (!api?.setLike) return false;

      const tweetId = String(message.tweetId || '');
      if (!/^\d{5,25}$/.test(tweetId)) {
        sendResponseSafe(sendResponse, { ok: false, error: 'invalid tweet id' });
        return false;
      }

      const liked = Boolean(message.liked);
      api.setLike(tweetId, liked)
        .then(() => {
          sendResponseSafe(sendResponse, { ok: true, tweetId, liked });
        })
        .catch((error) => {
          sendResponseSafe(sendResponse, {
            ok: false,
            error: String(error?.message || error).slice(0, 400),
          });
        });
      return true;
    }

    if (message?.type === 'wt-tweet') {
      const api = apiOrError(sendResponse, 'tweet');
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
      const api = apiOrError(sendResponse, 'searchVideos');
      if (!api?.searchVideos) return false;

      const query = String(message.query || '')
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, 500);
      if (!query) {
        sendResponseSafe(sendResponse, { ok: false, error: 'empty search query' });
        return false;
      }
      const cursor = typeof message.cursor === 'string' ? message.cursor.slice(0, 4000) : '';

      api.searchVideos(query, cursor, { product: message.product })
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

    if (message?.type === 'wt-user-media') {
      const api = apiOrError(sendResponse, 'userMedia');
      if (!api?.userMedia) return false;

      const handle = String(message.handle || '')
        .replace(/[^A-Za-z0-9_]/g, '')
        .slice(0, 30);
      if (!handle) {
        sendResponseSafe(sendResponse, { ok: false, error: 'invalid handle' });
        return false;
      }

      const cursor = typeof message.cursor === 'string' ? message.cursor.slice(0, 4000) : '';

      api.userMedia(handle, cursor)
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

    const api = apiOrError(sendResponse, 'relatedVideos');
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
  }

  chrome.runtime.onMessage.addListener(onMessage);
  globalThis.__wtFeedBridgeRemove = () => {
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch {
      // The extension context may have been invalidated.
    }
    delete globalThis.__wtFeedBridgeRemove;
  };
})();
