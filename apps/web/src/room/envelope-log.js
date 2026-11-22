// Envelope diagnostics live outside React state: the room keeps an
// ENVELOPE_LOG_LIMIT-entry log, and copying that array on every message
// re-rendered the whole room. The settings tab only shows the count and the
// last few entries.

import { ENVELOPE_LOG_LIMIT } from '@wt/shared';
import { createValueStore } from './position-store.js';

const RECENT_LIMIT = 6;

export function createEnvelopeLog() {
  const store = createValueStore({ count: 0, recent: [] });
  return {
    store,
    reset(envelopes) {
      const list = envelopes || [];
      store.set({
        count: Math.min(list.length, ENVELOPE_LOG_LIMIT),
        recent: list.slice(-RECENT_LIMIT).reverse(),
      });
    },
    push(envelope) {
      const { count, recent } = store.get();
      store.set({
        count: Math.min(count + 1, ENVELOPE_LOG_LIMIT),
        recent: [envelope, ...recent].slice(0, RECENT_LIMIT),
      });
    },
  };
}
