import { setTimeout as delay } from 'node:timers/promises';
import { cleanFeedItem } from '@wt/shared';

// Executed only in a temporary Bilibili homepage tab.
function readHomeCards() {
  if (location.origin !== 'https://www.bilibili.com' || location.pathname !== '/') return [];
  const items = new Map();
  for (const card of document.querySelectorAll('.bili-feed-card .bili-video-card, .feed-card .bili-video-card, .bili-feed4 .bili-video-card, .recommended-container_floor-aside .bili-video-card, .recommended-container .bili-video-card')) {
    const link = card.querySelector('a[href*="/video/BV"]');
    if (!link || link.origin !== location.origin) continue;
    const id = /^\/video\/(BV[a-zA-Z0-9]{10})(?:\/|$)/.exec(link.pathname)?.[1];
    const title = card.querySelector('.bili-video-card__info--tit, h3');
    const text = (title?.title || title?.textContent || link.title || '').trim();
    if (!id || !text || items.has(id)) continue;
    const author = card.querySelector('a[href*="space.bilibili.com/"]');
    const authorId = author?.origin === 'https://space.bilibili.com' ? /^\/(\d{1,20})\/?$/.exec(author.pathname)?.[1] : '';
    items.set(id, { id: 'bilibili:' + id, text: text.slice(0, 300), authorId,
      handle: (card.querySelector('.bili-video-card__info--author')?.textContent || '').trim().slice(0, 60) });
    if (items.size >= 36) break;
  }
  return [...items.values()];
}

export async function fetchBilibiliHome(connection, readLoginFlag) {
  const send = (method, params, sessionId) => connection.send(method, params, sessionId, { timeoutMs: 8000 });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', background: true });
  try {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const nav = await send('Page.navigate', { url: 'https://www.bilibili.com/' }, sessionId);
    if (nav.errorText) throw new Error('电脑端无法打开哔哩哔哩首页');
    const deadline = Date.now() + 12_000;
    let confirmed = false;
    while (Date.now() < deadline) {
      const world = await send('Page.createIsolatedWorld', { frameId: nav.frameId, worldName: 'WatchTogether homepage' }, sessionId)
        .catch(error => { if (/frame|context/i.test(error.message)) return null; throw error; });
      if (!world) { await delay(300); continue; }
      const evaluate = async expression => {
        const { result } = await send('Runtime.evaluate', {
          expression, contextId: world.executionContextId, awaitPromise: true, returnByValue: true,
        }, sessionId).catch(error => { if (/cannot find context|context was destroyed/i.test(error.message)) return {}; throw error; });
        return result?.value;
      };
      if (!confirmed) {
        const login = await evaluate('(' + readLoginFlag.toString() + ')()');
        if (login === false) throw Object.assign(new Error('请先在电脑端「各网站配置」登录哔哩哔哩，再获取账号首页推荐'), { code: 'login_required' });
        confirmed = login === true;
      }
      if (confirmed) {
        const cards = await evaluate('(' + readHomeCards.toString() + ')()');
        const items = Array.isArray(cards) ? cards.map(cleanFeedItem).filter(item => item?.platform === 'bilibili') : [];
        if (items.length) return { items, cursor: '' };
      }
      await delay(600);
    }
    throw new Error(confirmed ? '哔哩哔哩首页暂未返回推荐视频，请在电脑端打开本站检查后再试' : '未能确认哔哩哔哩登录状态，请在电脑端打开本站检查');
  } finally {
    await send('Target.closeTarget', { targetId }).catch(() => {});
  }
}
