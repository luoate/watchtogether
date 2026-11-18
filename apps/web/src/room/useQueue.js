// Queue state and queue-related state mutations.
// Manages queue/cursor React state, keeps refs in sync via useLayoutEffect,
// and exposes the high-level operations used by the Room component.
// Pure queue algorithms (insert/remove/reorder) live in ../queue.js.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

export function useQueue() {
  const [queue, setQueue] = useState([]);
  const [queueCursor, setQueueCursorState] = useState(-1);

  // Stable refs that other hooks and the room sync layer can read freely.
  const queueRef = useRef([]);
  const queueCursorRef = useRef(-1);

  // Tracks the current item so auto-feed does not re-request the same batch.
  const autoFeedSuppressedItemRef = useRef('');

  // Keep refs in sync with state whenever either changes.
  useLayoutEffect(() => { queueRef.current = queue; }, [queue]);
  useLayoutEffect(() => { queueCursorRef.current = queueCursor; }, [queueCursor]);

  // setQueueCursor mirrors to both state and ref in one call.
  const setQueueCursor = useCallback((value) => {
    queueCursorRef.current = value;
    setQueueCursorState(value);
  }, []);

  // Persist to state + ref simultaneously.
  const commitQueue = useCallback((items) => {
    queueRef.current = items;
    setQueue(items);
  }, []);

  // Switch to a new queue item; resets all player clocks so the new video
  // starts cleanly without inheriting the previous item's seek/timer state.
  // The caller (Room) clears timer refs before calling this if needed.
  const showQueueItem = useCallback((items, index, options = {}) => {
    commitQueue(items);
    queueCursorRef.current = index;
    // Use functional update so both state changes land in the same render.
    setQueueCursorState(prev => {
      if (prev !== index) queueCursorRef.current = index;
      return index;
    });
    return { items, index, item: items[index] };
  }, [commitQueue]);

  // Jump the cursor to a specific index without rebuilding the queue array.
  const jumpToIndex = useCallback((index) => {
    setQueueCursor(index);
  }, [setQueueCursor]);

  // nextItem for the prefetch hook: the item that will play after the current one.
  const nextItem = queueCursor >= 0 ? queue[queueCursor + 1] || null : queue[0] || null;

  return {
    queue,
    queueCursor,
    queueRef,
    queueCursorRef,
    autoFeedSuppressedItemRef,
    commitQueue,
    showQueueItem,
    setQueueCursor,
    jumpToIndex,
    nextItem,
    // Expose raw setters for handlers that push server echo directly.
    setQueue,
    setQueueCursorState,
  };
}