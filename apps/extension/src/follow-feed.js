// Extension adapter for the follow refresh in @wt/agent-core.
import { createFollowFeed, toFollowItem } from './agent-core/follow-feed.js';
import { createTabXProvider } from './feed.js';

export { toFollowItem };

let feed = null;

export function fetchFollowFeed(input) {
  if (!feed) feed = createFollowFeed({ xProvider: createTabXProvider() });
  return feed.fetchFollowFeed(input);
}
