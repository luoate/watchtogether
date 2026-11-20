// Stage layout metrics.
//
// The picture fills the whole stage and the controls float over it, so the
// dock has to know where the transport begins: its height depends on how many
// buttons wrap, which changes with width and text scale. Measure it and publish
// one custom property the stylesheet uses:
//
//   --stage-dock-bottom   where the dock's bottom edge goes (just above the transport)
//
// Recomputed when the stage or the transport resizes, which covers wrapped
// transport rows and rotation.
//
// Takes the element itself (a callback ref held in state) rather than a ref
// object: the room shows gates before the stage exists, so a ref would still be
// empty when `enabled` flips and the effect would never run again.

import { useLayoutEffect } from 'react';

export function useStageLayout({ enabled, stage }) {
  useLayoutEffect(() => {
    if (!enabled || !stage) return undefined;
    const transport = stage.querySelector('.transport');

    let frame = 0;
    const write = () => {
      frame = 0;
      if (!transport) return;
      const stageRect = stage.getBoundingClientRect();
      const rect = transport.getBoundingClientRect();
      stage.style.setProperty('--stage-dock-bottom', `${Math.max(0, Math.round(stageRect.bottom - rect.top + 10))}px`);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(write);
    };

    write();
    const observer = new ResizeObserver(schedule);
    observer.observe(stage);
    if (transport) observer.observe(transport);
    window.addEventListener('resize', schedule);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [enabled, stage]);
}
