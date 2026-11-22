// Checks the follow list without a browser or an x.com session. Everything
// below is the same code the page and the extension run, so a passing run means
// both sides agree on normalization, batching and "what is new".
import {
  FOLLOW_CURSOR_MAX,
  FOLLOW_EXCLUDE_MAX,
  FOLLOW_FETCH_MAX,
  FOLLOW_ITEMS_PER_HANDLE,
  FOLLOW_PAGE_MAX_PAGES,
  FOLLOW_PAGE_SIZE,
  FOLLOWS_LIMIT,
  cleanFeedItem,
  cleanFollow,
  cleanFollowFeed,
  cleanFollowRequest,
  cleanFollows,
  followPageRequest,
  followPagingFromReply,
  compareIds,
  feedStateFromCache,
  followQuery,
  followQueryBatches,
  groupFollowItems,
  handleKey,
  mergeFollowFeed,
  mergeFollows,
  normalizeHandle,
  pageFollowItems,
  toggleFollow,
} from '../packages/shared/src/follows.js';
import {
  loadFollowCursor,
  loadFollowFeedCache,
  loadFollows,
  persistFollowFeedCache,
  persistFollows,
  saveFollowCursor,
} from '../apps/web/src/follows.js';
import { isLibraryKind } from '../packages/shared/src/library.js';
import { b64urlEncode, randomBytes } from '../packages/shared/src/crypto.js';
import {
  generateComputerKeyPair,
  openFollowReply,
  openFollowRequest,
  sealFollowReply,
  sealFollowRequest,
} from '../packages/shared/src/computer.js';

const store = new Map();
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key),
};

let passed = 0;
function assert(condition, message) {
  if (!condition) throw new Error(message);
  passed += 1;
}

const now = 1_735_689_600_000;

// 1. Handles accept the forms people actually paste and reject site paths.
{
  assert(normalizeHandle('@alice') === 'alice', 'a leading @ is dropped');
  assert(normalizeHandle(' https://x.com/Alice/video/1 ') === 'Alice', 'a video URL yields its author');
  assert(normalizeHandle('twitter.com/alice') === 'alice', 'twitter.com URLs work without a scheme');
  assert(normalizeHandle('x.com/home') === '', 'site paths are not handles');
  assert(normalizeHandle('not a handle') === '', 'spaces are rejected');
  assert(normalizeHandle('a'.repeat(31)) === '', 'handles are capped at 30 characters');
  assert(handleKey('@ALICE') === 'alice', 'handle keys are case-insensitive');
  assert(normalizeHandle('https://evil.example/x.com/alice') === '', 'other hosts are rejected');
}

// 2. Stored entries are sanitized and deduped case-insensitively.
{
  const list = cleanFollows([
    { handle: '@alice', name: '  Alice ', avatar: 'https://pbs.twimg.com/a.jpg', lastItemId: '900' },
    { handle: 'ALICE', name: 'duplicate' },
    { handle: 'bad handle' },
    { handle: 'bob', avatar: 'https://evil.example/a.jpg', lastItemId: 'nope' },
  ]);
  assert(list.length === 2, 'duplicates and invalid handles are dropped');
  assert(list[0].name === 'Alice', 'names are trimmed');
  assert(list[0].avatar === 'https://pbs.twimg.com/a.jpg', 'pbs.twimg.com avatars are kept');
  assert(list[1].avatar === '', 'other avatar hosts are dropped');
  assert(list[1].lastItemId === '', 'invalid ids are dropped');
  assert(cleanFollow({ handle: 'x' }).lastItemId === '', 'a fresh follow starts empty');
}

// 3. Toggle adds newest first, removes on the second call, and caps at 50.
{
  const first = toggleFollow([], { handle: 'alice' });
  assert(first.changed && first.added, 'a handle is followed');
  const second = toggleFollow(first.follows, { handle: 'bob' });
  assert(second.follows[0].handle === 'bob', 'the newest follow is first');
  const removed = toggleFollow(second.follows, { handle: '@ALICE' });
  assert(removed.changed && !removed.added, 'the second toggle removes');
  assert(removed.follows.length === 1, 'only the target is removed');
  assert(toggleFollow([], { handle: 'bad handle' }).reason === 'invalid', 'invalid handles are refused');

  let full = [];
  for (let index = 0; index < FOLLOWS_LIMIT; index += 1) full = toggleFollow(full, { handle: `u${index}` }).follows;
  const overflow = toggleFollow(full, { handle: 'extra' });
  assert(!overflow.changed && overflow.reason === 'full', 'the follow limit is enforced');

  // The account's saved follows limit replaces the 50 default, bounded 10–200.
  let small = [];
  for (let index = 0; index < 10; index += 1) small = toggleFollow(small, { handle: `s${index}` }, 10).follows;
  assert(small.length === 10, 'the saved follow limit is honoured');
  assert(toggleFollow(small, { handle: 's10' }, 10).reason === 'full', 'the saved limit refuses one more');
  assert(toggleFollow(small, { handle: 's10' }, 200).follows.length === 11, 'a wider saved limit accepts it');
  assert(cleanFollows(Array.from({ length: 250 }, (_, index) => ({ handle: `c${index}` })), 10).length === 10,
    'cleanFollows honours the saved limit');
}

// 4. Merge keeps local order and takes the newer progress from either device.
{
  const merged = mergeFollows(
    [{ handle: 'alice', lastCheckedAt: now, lastItemId: '500000' }],
    [
      { handle: 'bob', lastCheckedAt: now - 1000 },
      { handle: 'ALICE', lastCheckedAt: now + 60_000, lastItemId: '800000' },
    ],
  );
  assert(merged.map((entry) => entry.handle).join(',') === 'alice,bob', 'merge keeps local order and dedupes');
  assert(merged[0].lastItemId === '800000', 'newer progress wins');
}

// 5. The search query uses X operators and batches by count and length.
{
  assert(followQuery(['alice']) === 'from:alice filter:videos', 'one author is a plain from: query');
  assert(followQuery(['alice', 'bob']) === '(from:alice OR from:bob) filter:videos',
    'several authors become an OR group');
  const long = Array.from({ length: 6 }, () => 'a'.repeat(30));
  const batches = followQueryBatches(long);
  assert(batches.length >= 2, 'long handles still split into several queries');
  assert(batches.every((batch) => followQuery(batch).length <= 500), 'every query fits the search limit');
  assert(batches.flat().length === 6, 'batching loses no author');
}

// 6. Items are grouped by requested author, newest first, capped per author.
{
  const items = [
    { id: '100001', screenName: 'alice', text: 'old' },
    { id: '100003', screenName: 'ALICE', text: 'new' },
    { id: '100002', screenName: 'alice', text: 'mid' },
    { id: '100004', screenName: 'carol', text: 'not followed' },
    { id: '100005', screenName: 'bob', text: 'only one' },
  ];
  const groups = groupFollowItems(items, ['alice', 'bob', 'dave']);
  assert(groups.length === 3, 'every requested author gets a group');
  const alice = groups.find((group) => group.handle === 'alice');
  assert(alice.items.map((item) => item.text).join(',') === 'new,mid,old', 'items are newest first');
  assert(groups.find((group) => group.handle === 'dave').items.length === 0, 'empty authors keep an empty group');
  assert(!groups.some((group) => group.handle === 'carol'), 'items from unfollowed authors are ignored');

  const capped = groupFollowItems(items, ['alice'], 2).find((group) => group.handle === 'alice');
  assert(capped.items.length === 2, 'the per-author cap is honored');
  assert(compareIds('99999', '100000') < 0, 'ids compare by length before text');
}

// 7. One page keeps the newest items and skips what earlier batches showed.
{
  const items = Array.from({ length: 14 }, (_, index) => ({ id: `1000${String(index).padStart(2, '0')}` }));
  const page = pageFollowItems(items, [], FOLLOW_PAGE_SIZE);
  assert(page.length === FOLLOW_PAGE_SIZE, 'a page holds ten videos');
  assert(page[0].id === '100013', 'a page starts with the newest video');
  assert(FOLLOW_PAGE_SIZE === 10, 'the page size is ten');

  const older = pageFollowItems(items, page.map((item) => item.id), FOLLOW_PAGE_SIZE);
  assert(older.length === 4, 'the next page excludes the ten already shown');
  assert(!older.some((item) => page.some((shown) => shown.id === item.id)), 'no video repeats across pages');
  assert(pageFollowItems(items, [], 3).length === 3, 'the limit is honored');
  const duplicated = pageFollowItems([{ id: '100001' }, { id: '100001' }, { id: 'bad' }], []);
  assert(duplicated.length === 1, 'duplicate and invalid ids are dropped from a page');
  assert(pageFollowItems(items, items.map((item) => item.id), 10).length === 0,
    'a fully excluded page is empty');
}

// 8. A paging request carries a cursor and at most a finite exclusion list.
{
  const replyKey = b64urlEncode(randomBytes(32));
  const ids = Array.from({ length: FOLLOW_EXCLUDE_MAX + 8 }, (_, index) => `1000${String(index).padStart(2, '0')}`);
  const request = cleanFollowRequest({
    v: 1,
    requestId: 'f-paging01',
    handles: ['alice'],
    replyKey,
    cursor: 'DAAJ',
    exclude: ids,
    limit: 99,
  });
  assert(request.cursor === 'DAAJ', 'the cursor is kept');
  assert(request.exclude.length === FOLLOW_EXCLUDE_MAX, 'the exclusion list is capped');
  assert(request.limit === FOLLOW_PAGE_SIZE * 2, 'the limit is capped at two pages');
  assert(FOLLOW_CURSOR_MAX > 0 && FOLLOW_PAGE_MAX_PAGES >= 1, 'paging limits exist');
  const fallback = cleanFollowRequest({ v: 1, requestId: 'f-paging02', handles: ['alice'], replyKey });
  assert(fallback.cursor === '' && fallback.exclude.length === 0 && fallback.limit === FOLLOW_PAGE_SIZE,
    'a request without paging fields asks for the newest page');
}

// 9. The browser mirror is per account and the cursor survives a reload.
{
  const list = [{ handle: 'alice', addedAt: now }];
  assert(persistFollows('user-a', list), 'follows persist');
  assert(loadFollows('user-a').length === 1, 'follows load for the same account');
  assert(loadFollows('user-b').length === 0, 'other accounts see their own empty list');
  assert(loadFollowCursor('user-a') === 0, 'the cursor starts at zero');
  saveFollowCursor('user-a', 7);
  assert(loadFollowCursor('user-a') === 7, 'the cursor persists');
  saveFollowCursor('user-a', -3);
  assert(loadFollowCursor('user-a') === 0, 'a negative cursor is clamped');
}

// 10. The server-side library accepts the new kind without any Worker change.
{
  assert(isLibraryKind('follows'), 'follows is a library kind');
  assert(isLibraryKind('followfeed'), 'the refresh cache is a library kind');
  assert(isLibraryKind('favorites') && !isLibraryKind('follow'), 'unknown kinds are still rejected');
}

// 11. Cached items pass the same URL allowlist as room items.
{
  const video = (url) => [{ url, bitrate: 1000 }];
  const good = cleanFeedItem({ id: '100001', variants: video('https://video.twimg.com/a.mp4') });
  assert(good && good.variants.length === 1, 'a valid item survives the cache');
  assert(cleanFeedItem({ id: '12', variants: video('https://video.twimg.com/a.mp4') }) === null,
    'short ids are rejected');
  assert(cleanFeedItem({ id: '100001', variants: video('https://evil.example/a.mp4') }) === null,
    'off-host video URLs are rejected');
  assert(cleanFeedItem({ id: '100001', variants: [] }) === null, 'an item needs a playable variant');
  const poster = cleanFeedItem({
    id: '100002',
    poster: 'https://evil.example/p.jpg',
    variants: video('https://video.twimg.com/b.mp4'),
  });
  assert(poster.poster === '', 'off-host posters are dropped');

  const multiline = cleanFeedItem({
    id: '100009',
    text: '  First line\nsecond line  ',
    variants: video('https://video.twimg.com/m.mp4'),
  });
  assert(multiline.text === 'First line\nsecond line',
    'post line breaks are kept so the card can split title and description');

  const cache = cleanFollowFeed({
    v: 1,
    updatedAt: now,
    groups: [
      {
        handle: '@alice',
        checkedAt: now,
        items: [
          { id: '100003', variants: video('https://video.twimg.com/c.mp4') },
          { id: '100002', variants: video('https://video.twimg.com/d.mp4') },
          { id: '100001', variants: video('https://video.twimg.com/e.mp4') },
          { id: '100000', variants: video('https://video.twimg.com/f.mp4') },
        ],
      },
      { handle: 'bad handle', items: [] },
    ],
  });
  assert(cache.groups.length === 1, 'invalid cached authors are dropped');
  assert(cache.groups[0].items.length === 4, 'every cached item in a small batch is kept');

  const many = Array.from({ length: FOLLOW_ITEMS_PER_HANDLE + 3 }, (_, index) => ({
    id: `1000${String(index).padStart(2, '0')}`,
    variants: video(`https://video.twimg.com/${index}.mp4`),
  }));
  const capped = cleanFollowFeed({ v: 1, updatedAt: now, groups: [{ handle: 'alice', items: many }] });
  assert(capped.groups[0].items.length === FOLLOW_ITEMS_PER_HANDLE,
    'the per-author cache cap is one page');
  assert(FOLLOW_ITEMS_PER_HANDLE === FOLLOW_PAGE_SIZE, 'the cache holds exactly one page per author');
}

// 12. The cache keeps authors a batch did not cover and takes the newer check.
{
  const item = (id) => ({ id, variants: [{ url: `https://video.twimg.com/${id}.mp4` }] });
  const base = { v: 1, updatedAt: now, groups: [
    { handle: 'alice', checkedAt: now, items: [item('100001')] },
    { handle: 'bob', checkedAt: now, items: [item('100002')] },
  ] };
  const merged = mergeFollowFeed(base, {
    v: 1,
    updatedAt: now + 5000,
    groups: [
      { handle: 'ALICE', checkedAt: now + 5000, items: [item('100003')] },
      { handle: 'carol', checkedAt: now + 5000, items: [item('100004')] },
    ],
  });
  assert(merged.groups.length === 3, 'merging adds a newly covered author');
  assert(merged.groups.find((g) => g.handle.toLowerCase() === 'alice').items[0].id === '100003',
    'a newer check wins');
  assert(merged.groups.find((g) => g.handle === 'bob').items[0].id === '100002', 'untouched authors stay');
  assert(merged.updatedAt === now + 5000, 'the cache keeps the newest timestamp');

  const older = mergeFollowFeed(merged, {
    v: 1,
    updatedAt: now - 1000,
    groups: [{ handle: 'alice', checkedAt: now - 1000, items: [item('100000')] }],
  });
  assert(older.groups.find((g) => g.handle.toLowerCase() === 'alice').items[0].id === '100003',
    'an older check does not overwrite a newer one');
}

// 13. A device without the extension derives its feed from the cache.
{
  const item = (id) => ({ id, variants: [{ url: `https://video.twimg.com/${id}.mp4` }] });
  const cache = {
    v: 1,
    updatedAt: now,
    groups: [
      { handle: 'alice', checkedAt: now, items: [item('100003'), item('100002')] },
      { handle: 'carol', checkedAt: now, items: [item('100004')] },
    ],
  };
  const feed = feedStateFromCache(cache, [
    { handle: 'alice', lastItemId: '100002' },
    { handle: 'bob' },
  ]);
  assert(Object.keys(feed).join(',') === 'alice', 'only followed authors with a cache entry appear');
  assert(feed.alice.items.map((entry) => entry.id).join(',') === '100003,100002',
    'the whole stored page is offered, including videos already watched');
  assert(feed.alice.checkedAt === now, 'the stored check time is shown');
  assert(feed.alice.handle === 'alice', 'the cache entry carries its handle');
  assert(feedStateFromCache(cache, []).alice === undefined, 'an empty follow list shows nothing');

  persistFollowFeedCache('user-a', cache);
  assert(loadFollowFeedCache('user-a').groups.length === 2, 'the cache persists for its account');
  assert(loadFollowFeedCache('user-b').groups.length === 0, 'other accounts start empty');
}

// 14. A phone's refresh request only admits well-formed handles and a reply key.
{
  const replyKey = b64urlEncode(randomBytes(32));
  const request = cleanFollowRequest({
    v: 1,
    requestId: 'f-abcdefgh',
    handles: ['@alice', 'ALICE', 'bob', 'bad handle', 'x.com/carol/video/1'],
    replyKey,
  });
  assert(request && request.handles.join(',') === 'alice,bob,carol',
    'request handles are normalized and deduped');
  assert(cleanFollowRequest({ ...request, v: 2 }) === null, 'another request version is refused');
  assert(cleanFollowRequest({ ...request, requestId: 'ab' }) === null, 'short request ids are refused');
  assert(cleanFollowRequest({ ...request, replyKey: 'too-short' }) === null, 'a malformed reply key is refused');
  assert(cleanFollowRequest({ ...request, handles: [] }) === null, 'an empty request is refused');
  const many = Array.from({ length: 20 }, (_, index) => `u${index}`);
  assert(cleanFollowRequest({ ...request, handles: many }).handles.length === FOLLOW_FETCH_MAX,
    'the request asks for at most one batch');
}

// 15. A decrypted reply is one page per author, and the first page is what the
// encrypted library stores.
{
  const item = (id) => ({ id, handle: 'alice', variants: [{ url: `https://video.twimg.com/${id}.mp4` }] });
  const reply = {
    v: 1,
    requestId: 'f-abcdefgh',
    fetchedAt: now,
    groups: [
      { handle: 'alice', cursor: 'CURSOR1', exhausted: false, items: [item('100001')] },
      { handle: 'bad handle', items: [] },
    ],
  };
  const page = followPagingFromReply(reply, 'f-abcdefgh');
  assert(page && page.groups.length === 1, 'invalid reply authors are dropped');
  assert(page.fetchedAt === now, 'the reply timestamp is kept');
  assert(page.groups[0].cursor === 'CURSOR1' && page.groups[0].exhausted === false,
    'the cursor and exhaustion flag reach the page');
  assert(page.groups[0].items[0].id === '100001', 'reply items survive the feed allowlist');
  assert(followPagingFromReply(reply, 'f-another1') === null, 'a reply answering another request is dropped');
  assert(followPagingFromReply({ ...reply, fetchedAt: 0 }) === null, 'a reply without a timestamp is dropped');
  assert(followPagingFromReply({ ...reply, v: 2 }) === null, 'another reply version is dropped');

  const published = cleanFollowFeed({
    updatedAt: page.fetchedAt,
    groups: [{
      handle: page.groups[0].handle,
      checkedAt: page.fetchedAt,
      items: page.groups[0].items,
    }],
  });
  assert(published.groups[0].items.length === 1 && published.groups[0].checkedAt === now,
    'the newest page becomes the stored cache entry');

  const many = Array.from({ length: FOLLOW_PAGE_SIZE + 4 },
    (_, index) => item(`1001${String(index).padStart(2, '0')}`));
  const cappedPage = followPagingFromReply({ ...reply, groups: [{ handle: 'alice', items: many }] }, 'f-abcdefgh');
  assert(cappedPage.groups[0].items.length === FOLLOW_PAGE_SIZE, 'a reply page is capped at ten');
}

// 16. The request and reply round-trip under the shared computer key.
{
  const computer = await generateComputerKeyPair();
  const other = await generateComputerKeyPair();
  const requestId = 'f-roundtrip1';
  const replyKey = randomBytes(32);
  const request = { v: 1, requestId, handles: ['alice', 'bob'], replyKey: b64urlEncode(replyKey) };

  const sealed = await sealFollowRequest(computer.publicKey, request, requestId);
  const opened = await openFollowRequest(computer.privateKey, requestId, sealed);
  assert(opened.handles.join(',') === 'alice,bob', 'the computer opens the request');
  assert(!JSON.stringify(sealed).includes('alice'), 'the handles stay out of the sealed blob');

  let rejected = false;
  try {
    await openFollowRequest(other.privateKey, requestId, sealed);
  } catch {
    rejected = true;
  }
  assert(rejected, 'another computer key cannot open the request');

  let mismatched = false;
  try {
    await openFollowRequest(computer.privateKey, 'f-different1', sealed);
  } catch {
    mismatched = true;
  }
  assert(mismatched, 'a different request id cannot open the request');

  const payload = {
    v: 1,
    requestId,
    fetchedAt: now,
    groups: [{
      handle: 'alice',
      cursor: 'NEXT1',
      exhausted: false,
      items: [{ id: '100001', variants: [{ url: 'https://video.twimg.com/a.mp4' }] }],
    }],
  };
  const reply = await sealFollowReply(replyKey, requestId, payload);
  const openedReply = await openFollowReply(replyKey, requestId, reply);
  assert(openedReply.groups[0].handle === 'alice', 'the requester opens the reply');
  const openedPage = followPagingFromReply(openedReply, requestId);
  assert(openedPage?.groups[0].items.length === 1, 'the opened reply feeds the panel');
  assert(openedPage.groups[0].cursor === 'NEXT1' && openedPage.groups[0].exhausted === false,
    'the paging cursor survives sealing');

  let wrongKey = false;
  try {
    await openFollowReply(randomBytes(32), requestId, reply);
  } catch {
    wrongKey = true;
  }
  assert(wrongKey, 'another reply key cannot open the reply');
}

// 17. The next refresh continues the page it was on. An empty cursor does not
// mean "start over": only an exhausted pager returns to the newest page.
{
  const fresh = followPageRequest(undefined);
  assert(fresh.restart && fresh.cursor === '' && fresh.exclude.length === 0,
    'a session starts at the newest page');

  const shown = ['100003', '100002', '100001'];
  const samePage = followPageRequest({ cursor: '', exhausted: false, shown });
  assert(!samePage.restart, 'a pager with videos left on its page does not restart');
  assert(samePage.cursor === '', 'the empty cursor is sent back so the page is refetched');
  assert(samePage.exclude.join(',') === '100003,100002,100001',
    'the ids already shown are excluded on the refetch');

  const older = followPageRequest({ cursor: 'DAAJ', exhausted: false, shown });
  assert(!older.restart && older.cursor === 'DAAJ', 'a cursor continues to the next page');
  assert(older.exclude.length === shown.length, 'a paging request still excludes shown ids');

  const done = followPageRequest({ cursor: 'DAAJ', exhausted: true, shown });
  assert(done.restart && done.cursor === '' && done.exclude.length === 0,
    'an exhausted author goes back to the newest page');

  const capped = followPageRequest({
    cursor: 'DAAJ',
    shown: Array.from({ length: FOLLOW_EXCLUDE_MAX + 5 }, (_, index) => `1000${String(index).padStart(2, '0')}`),
  });
  assert(capped.exclude.length === FOLLOW_EXCLUDE_MAX, 'the exclusion list is capped');
}

console.log(`follows-check: ${passed} assertions passed`);
