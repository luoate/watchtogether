// Stage controls idle timer.
//
// While the picture plays, the floating controls fade out after five seconds
// without input. A paused picture keeps them up, and any pointer or key press
// re-arms the timer. Anything that opens a panel or asks the viewer to act
// blocks it, so controls never disappear from under an open menu or an error.

import { useEffect } from 'react';

const IDLE_MS = 5000;

export function useStageIdle({ enabled, paused, awake, blocked, sleep }) {
  useEffect(() => {
    if (!enabled || !awake || paused || blocked) return undefined;
    let timer = 0;
    const arm = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(sleep, IDLE_MS);
    };
    arm();
    // Capture phase: the picture, the transport and the dock all count as
    // activity, and a pointerdown that starts a swipe wakes the controls
    // before the gesture decides what it is.
    window.addEventListener('pointerdown', arm, true);
    window.addEventListener('keydown', arm, true);
    window.addEventListener('input', arm, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pointerdown', arm, true);
      window.removeEventListener('keydown', arm, true);
      window.removeEventListener('input', arm, true);
    };
  }, [enabled, awake, paused, blocked, sleep]);
}
