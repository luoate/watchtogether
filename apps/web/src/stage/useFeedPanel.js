import { useEffect, useRef } from 'react';

// One history entry covers the open sheet, including switches between tabs.
export function useFeedPanel(open, close) {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return undefined;
    if (!history.state?.feedPanel) history.pushState({ ...history.state, feedPanel: true }, '');
    let start;
    function onTouchStart(event) {
      start = null;
      const panel = event.target.closest?.('.drawer-open, .stage-sheet.is-on');
      if (!panel || event.touches.length !== 1 || event.target.closest('button, input, select, textarea, a')) return;
      // A list that started partway down should scroll normally all the way to its top.
      for (let node = event.target; node; node = node.parentElement) {
        if (node.scrollTop > 1) return;
        if (node === panel) break;
      }
      start = event.touches[0];
    }
    function onTouchEnd(event) {
      const touch = event.changedTouches[0];
      if (start && touch?.identifier === start.identifier) {
        const dy = touch.clientY - start.clientY;
        if (dy > 72 && dy > Math.abs(touch.clientX - start.clientX) * 1.5) closeRef.current();
      }
      start = null;
    }
    function onCancel() { start = null; }
    function onBack() { closeRef.current(); }
    window.addEventListener('popstate', onBack);
    document.addEventListener('touchstart', onTouchStart, { passive: true });
    document.addEventListener('touchend', onTouchEnd, { passive: true });
    document.addEventListener('touchcancel', onCancel);
    return () => {
      window.removeEventListener('popstate', onBack);
      document.removeEventListener('touchstart', onTouchStart);
      document.removeEventListener('touchend', onTouchEnd);
      document.removeEventListener('touchcancel', onCancel);
      if (history.state?.feedPanel) history.back();
    };
  }, [open]);
}
