import { setTimeout as delay } from 'node:timers/promises';
import { cleanFeedItem, SITE_NAMES, siteAccountUrl } from '@wt/shared';

// Executed only in a temporary Bilibili homepage tab.
function readBilibiliCards() {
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


// Read the links and the currently rendered recommendation cards from the site UI.
function readDouyinCards() {
  if (location.origin !== 'https://www.douyin.com' || !/^\/(?:recommend|jingxuan)?\/?$/.test(location.pathname)) return [];
  const items = new Map();
  const feed = document.querySelector('main, [role="main"], #douyin-right-container') || document;
  function add(id, node, fallbackTitle = '') {
    if (!/^\d{10,22}$/.test(id || '') || items.has(id) || items.size >= 36) return;
    const description = node.querySelector('[data-e2e="video-desc"], [data-e2e="feed-video-desc"], [data-e2e="video-info"] h1, h2, h3');
    const author = node.querySelector('[data-e2e="video-author"], [data-e2e="feed-video-nickname"], a[href*="/user/"]');
    items.set(id, { id: 'douyin:' + id, text: (description?.textContent || fallbackTitle).trim().slice(0, 300),
      handle: (author?.textContent || '').trim().replace(/^@/, '').slice(0, 60) });
  }
  const current = feed.querySelector('[data-e2e="feed-active-video"]');
  if (current) add(new URL(location.href).searchParams.get('modal_id'), current);
  for (const card of feed.querySelectorAll('[data-e2e-vid], [data-e2e-aweme-id]')) {
    if (card.querySelector('video')) add(card.getAttribute('data-e2e-vid') || card.getAttribute('data-e2e-aweme-id'), card);
  }
  for (const link of feed.querySelectorAll('a[href*="/video/"], a[href*="modal_id="]')) {
    if (link.origin !== location.origin) continue;
    const url = new URL(link.href);
    const id = /^\/video\/(\d{10,22})\/?$/.exec(url.pathname)?.[1]
      || (/^\/(?:recommend|jingxuan)?\/?$/.test(url.pathname) && url.searchParams.get('modal_id'));
    const card = link.closest('article, li, [data-e2e="feed-active-video"], [data-e2e="feed-video"]') || link;
    add(id, card, link.title || link.textContent || '');
  }
  return [...items.values()];
}

async function readPage(send, sessionId, frameId, site, loginExpression, timeout) {
  const readCards = site === 'douyin' ? readDouyinCards : readBilibiliCards;
  const label = SITE_NAMES[site];
  const deadline = Date.now() + timeout;
  let confirmed = false;
  do {
    const world = await send('Page.createIsolatedWorld', { frameId, worldName: 'WatchTogether homepage' }, sessionId)
      .catch(error => { if (/frame|context/i.test(error.message)) return null; throw error; });
    if (world) {
      const evaluate = async expression => {
        const { result } = await send('Runtime.evaluate', {
          expression, contextId: world.executionContextId, awaitPromise: true, returnByValue: true,
        }, sessionId).catch(error => { if (/cannot find context|context was destroyed/i.test(error.message)) return {}; throw error; });
        return result?.value;
      };
      if (!confirmed) {
        const login = await evaluate(loginExpression);
        if (login === false) throw Object.assign(new Error('请先在电脑端「各网站配置」登录' + label + '，再获取账号首页推荐'), { code: 'login_required' });
        confirmed = login === true;
      }
      if (confirmed) {
        const cards = await evaluate('(' + readCards.toString() + ')()');
        const items = Array.isArray(cards) ? cards.map(cleanFeedItem).filter(item => item?.platform === site) : [];
        if (items.length) return { items, cursor: '' };
      }
    }
    if (Date.now() < deadline) await delay(600);
  } while (Date.now() < deadline);
  throw new Error(confirmed ? label + '页面暂未显示推荐视频，请在专用窗口打开推荐页再试'
    : '未能确认' + label + '登录状态，请在专用窗口完成验证并打开账号菜单');
}

// One douyin video's metadata, read from the hydration JSON the share page
// embeds (yt-dlp DouyinIE reads the same __UNIVERSAL_DATA_FOR_REHYDRATION__
// blob). The daemon's dedicated profile already holds ttwid/s_v_web_id, so the
// page opens anonymously without any signature work.
export async function fetchDouyinMetadata(connection, rawId) {
  const send = (method, params, sessionId) => connection.send(method, params, sessionId, { timeoutMs: 8000 });
  let targetId;
  try {
    ({ targetId } = await send('Target.createTarget', { url: 'about:blank', background: true }));
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    try {
      const nav = await send('Page.navigate', { url: 'https://www.douyin.com/video/' + rawId }, sessionId);
      if (nav.errorText) throw new Error('无法打开抖音视频页');
      const { frameTree } = await send('Page.getFrameTree', {}, sessionId);
      const deadline = Date.now() + 10_000;
      do {
        const world = await send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'WatchTogether douyin metadata' }, sessionId)
          .catch(error => { if (/frame|context/i.test(error.message)) return null; throw error; });
        if (world) {
          const { result } = await send('Runtime.evaluate', {
            expression: '(' + readDouyinMetadata.toString() + ')(' + JSON.stringify(rawId) + ')',
            contextId: world.executionContextId, awaitPromise: true, returnByValue: true,
          }, sessionId).catch(error => { if (/cannot find context|context was destroyed/i.test(error.message)) return {}; throw error; });
          if (result?.value && typeof result.value === 'object') return result.value;
        }
        await delay(600);
      } while (Date.now() < deadline);
    } finally {
      await send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
    return null;
  } finally {
    if (targetId) await send('Target.closeTarget', { targetId }).catch(() => {});
  }
}

// Runs only inside a douyin.com tab: pulls the video entry out of the page's
// hydration JSON, falling back to the og: meta tags.
function readDouyinMetadata(rawId) {
  const pick = (detail) => ({
    text: String(detail?.desc || '').slice(0, 300),
    handle: String(detail?.author?.nickname || '').slice(0, 60),
    durationMs: Number(detail?.video?.duration) || 0,
    createdAt: Number(detail?.create_time) || 0 ? new Date(Number(detail.create_time) * 1000).toISOString() : '',
    aspect: (() => {
      const w = Number(detail?.video?.width) || 0;
      const h = Number(detail?.video?.height) || 0;
      return w > 0 && h > 0 ? w / h : 0;
    })(),
  });
  for (const script of document.querySelectorAll('script#__UNIVERSAL_DATA_FOR_REHYDRATION__, script#RENDER_DATA')) {
    try {
      const data = JSON.parse(decodeURIComponent(script.textContent));
      const scope = data.__DEFAULT_SCOPE__ || data;
      const detail = scope['video_detail_page']?.awemeDetail?.awemeId === rawId ? scope['video_detail_page'].awemeDetail
        : scope['video.page']?.awemeDetail?.awemeId === rawId ? scope['video.page'].awemeDetail : null;
      if (detail) { const meta = pick(detail); if (meta.text || meta.durationMs) return meta; }
    } catch {}
  }
  const title = document.querySelector('meta[property="og:title"]')?.content || '';
  if (title && location.pathname === '/video/' + rawId) {
    return { text: String(title).replace(/ \| 抖音$/i, '').slice(0, 300), handle: '', durationMs: 0, createdAt: '', aspect: 0 };
  }
  return null;
}

export async function fetchAccountHome(connection, site, loginExpression, interactive) {
  const send = (method, params, sessionId) => connection.send(method, params, sessionId, { timeoutMs: 8000 });
  let targetId;
  try {
    ({ targetId } = await send('Target.createTarget', { url: 'about:blank', background: true }));
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const nav = await send('Page.navigate', { url: siteAccountUrl(site, 'home') }, sessionId);
    if (nav.errorText) throw new Error('电脑端无法打开' + SITE_NAMES[site] + '首页');
    return await readPage(send, sessionId, nav.frameId, site, loginExpression, 12_000);
  } catch (error) {
    // Some Douyin layouts render the feed only in the foreground. Read the
    // user's existing recommendation tab without navigating or focusing it.
    if (!interactive || site !== 'douyin') throw error;
    const { targetInfos } = await send('Target.getTargets');
    for (const page of targetInfos) {
      if (page.type !== 'page' || page.targetId === targetId || !/^https:\/\/www\.douyin\.com\/(?:recommend|jingxuan)?\/?(?:[?#]|$)/.test(page.url)) continue;
      const { sessionId } = await send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
      try {
        const { frameTree } = await send('Page.getFrameTree', {}, sessionId);
        return await readPage(send, sessionId, frameTree.frame.id, site, loginExpression, 0);
      } catch (visibleError) {
        if (visibleError.code !== 'login_required') error = visibleError;
      } finally {
        await send('Target.detachFromTarget', { sessionId }).catch(() => {});
      }
    }
    throw error;
  } finally {
    if (targetId) await send('Target.closeTarget', { targetId }).catch(() => {});
  }
}
