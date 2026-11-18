// A callback with a stable identity that always runs the latest render's
// implementation. Memoized panels can then take handlers as props without
// re-rendering every time the room rebuilds its closures.

import { useCallback, useRef } from 'react';

export function useEvent(handler) {
  const ref = useRef(handler);
  ref.current = handler;
  return useCallback((...args) => ref.current(...args), []);
}
