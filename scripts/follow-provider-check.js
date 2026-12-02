import assert from 'node:assert/strict';

// The follow fetcher prefers the author's media timeline and falls back to
// search when X refuses it. Runs the real agent-core follow feed against a stub XProvider.
{
  const { createFollowFeed } = await import('../packages/agent-core/src/follow-feed.js');

  function runFetch(timeline, search) {
    const calls = [];
    const feed = createFollowFeed({
      xProvider: {
        userMedia: (options) => { calls.push(['timeline', options]); return timeline(options); },
        searchVideos: (options) => { calls.push(['search', options]); return search(options); },
      },
    });
    return { fetchFollowFeed: feed.fetchFollowFeed, calls };
  }

  const item = (id) => ({
    id,
    screenName: 'alice',
    text: `video ${id}`,
    video: {
      poster: 'https://pbs.twimg.com/p.jpg',
      aspect: [16, 9],
      variants: [{ url: `https://video.twimg.com/${id}.mp4`, bitrate: 1000 }],
    },
  });

  // a. The timeline answers: only timeline calls are made.
  {
    const { fetchFollowFeed, calls } = runFetch(
      async ({ cursor }) => ({
        items: Array.from({ length: 10 }, (_, i) => item(`1000${i}`)).reverse(),
        cursor: cursor ? '' : 'T-CUR',
      }),
      async () => { throw new Error('search must not run'); },
    );
    const reply = await fetchFollowFeed({ handles: ['alice'] });
    assert(calls.every(([kind]) => kind === 'timeline'), 'a working timeline excludes search');
    assert(reply.groups[0].items.length === 10, 'the timeline fills a full page');
    assert(reply.groups[0].cursor === 'T-CUR', 'the timeline cursor reaches the reply');
  }

  // b. The timeline is refused: the whole page falls back to search.
  {
    const { fetchFollowFeed, calls } = runFetch(
      async () => { throw new Error('X refused the request'); },
      async ({ cursor }) => ({
        items: Array.from({ length: 10 }, (_, i) => item(`2000${i}`)).reverse(),
        cursor: cursor ? '' : 'S-CUR',
      }),
    );
    const reply = await fetchFollowFeed({ handles: ['alice'] });
    assert(calls[0][0] === 'timeline', 'the timeline is tried first');
    assert(calls.slice(1).every(([kind]) => kind === 'search'), 'search takes over after a refusal');
    assert(reply.groups[0].items.length === 10, 'the fallback fills a full page');
    assert(reply.groups[0].cursor === 'S-CUR', 'the fallback cursor reaches the reply');
  }

  // c. Paging continues: the next refresh refetches the page and excludes.
  {
    const { fetchFollowFeed, calls } = runFetch(
      async ({ cursor }) => {
        // One 20-item page, so the first call takes the newest ten and leaves
        // the rest on X's page — an empty cursor that means "come back", not
        // "the end".
        return { items: Array.from({ length: 20 }, (_, i) => item(`3000${String(i).padStart(2, '0')}`)).reverse(), cursor: cursor || '' };
      },
      async () => { throw new Error('unused'); },
    );
    const first = await fetchFollowFeed({ handles: ['alice'] });
    assert(first.groups[0].cursor === '' && first.groups[0].exhausted === false,
      'a page with videos left is not exhausted');
    const second = await fetchFollowFeed({
      handles: ['alice'],
      cursor: first.groups[0].cursor,
      exclude: first.groups[0].items.map((i) => i.id),
    });
    const firstIds = new Set(first.groups[0].items.map((entry) => entry.id));
    assert(second.groups[0].items.length === 10, 'the refetch fills the next ten');
    assert(!second.groups[0].items.some((entry) => firstIds.has(entry.id)),
      'the refetch skips the ids the first page showed');
    assert(second.groups[0].exhausted, 'the second page ends the author\'s timeline');
    assert(calls.every(([kind]) => kind === 'timeline'), 'paging never falls back mid-stream');
    assert(calls.length === 2, 'two refreshes are two timeline calls');
  }
}

console.log('[ok] follow provider timeline, search fallback and paging');
