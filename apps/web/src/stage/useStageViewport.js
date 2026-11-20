// Stage viewport height.
//
// `100dvh` already tracks the address bar on most browsers, but iOS Safari
// still reports the old height for a frame while the bar collapses, which
// shows as the picture jumping. Read visualViewport and publish the corrected
// height as --stage-h on the shell.
//
// A shrunken visual viewport is also what an open keyboard looks like; there
// the stage must keep its layout height (the sheet scrolls instead), so large
// gaps are ignored rather than followed.

import { useLayoutEffect } from 'react';

const KEYBOARD_GAP_PX = 140;

export function useStageViewport({ enabled, ref }) {
  useLayoutEffect(() => {
    const target = ref.current;
    if (!enabled || !target) return undefined;
    const viewport = window.visualViewport;
    if (!viewport) return undefined;

    let frame = 0;
    const write = () => {
      frame = 0;
      const height = Math.round(viewport.height);
      if (!height) return;
      if (window.innerHeight - height > KEYBOARD_GAP_PX) return;
      target.style.setProperty('--stage-h', `${height}px`);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(write);
    };

    write();
    viewport.addEventListener('resize', schedule);
    viewport.addEventListener('scroll', schedule);
    return () => {
      viewport.removeEventListener('resize', schedule);
      viewport.removeEventListener('scroll', schedule);
      if (frame) cancelAnimationFrame(frame);
      target.style.removeProperty('--stage-h');
    };
  }, [enabled, ref]);
}
