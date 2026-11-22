// Stage scrub HUD.
//
// While a horizontal drag scrubs, a pill near the top shows the target time,
// how far it moved, and a thin progress bar. Pointer moves must not re-render
// the room, so the HUD is driven imperatively: the gesture writes text and one
// custom property straight to the DOM, and CSS owns the fade.

import { forwardRef, useImperativeHandle, useRef } from 'react';
import { formatTime } from '../utils/time.js';

const StageHud = forwardRef(function StageHud(_props, ref) {
  const rootRef = useRef(null);
  const timeRef = useRef(null);
  const deltaRef = useRef(null);
  const barRef = useRef(null);

  useImperativeHandle(ref, () => ({
    show({ time, duration, delta }) {
      const root = rootRef.current;
      if (!root) return;
      root.dataset.mode = 'scrub';
      if (timeRef.current) timeRef.current.textContent = formatTime(time);
      if (deltaRef.current) {
        const whole = Math.round(delta);
        deltaRef.current.textContent = whole === 0 ? '拖动调整进度' : `${whole > 0 ? '+' : '−'}${Math.abs(whole)} 秒`;
        deltaRef.current.dataset.tone = whole === 0 ? 'idle' : whole > 0 ? 'ahead' : 'behind';
      }
      if (barRef.current) {
        const pct = duration > 0 ? Math.min(100, Math.max(0, (time / duration) * 100)) : 0;
        barRef.current.style.setProperty('--hud-progress', `${pct}%`);
      }
      root.classList.add('is-on');
    },
    showRate(label = '2.0× 快进中') {
      const root = rootRef.current;
      if (!root) return;
      root.dataset.mode = 'rate';
      if (timeRef.current) timeRef.current.textContent = label;
      if (deltaRef.current) {
        deltaRef.current.textContent = '松手恢复';
        deltaRef.current.dataset.tone = 'ahead';
      }
      root.classList.add('is-on');
    },
    hide() {
      rootRef.current?.classList.remove('is-on');
    },
  }), []);

  return (
    <div className="stage-hud" ref={rootRef} aria-hidden="true">
      <div className="stage-hud-row">
        <span className="stage-hud-time" ref={timeRef}>0:00</span>
        <span className="stage-hud-delta" ref={deltaRef} />
      </div>
      <div className="stage-hud-bar"><i ref={barRef} /></div>
    </div>
  );
});

export default StageHud;
