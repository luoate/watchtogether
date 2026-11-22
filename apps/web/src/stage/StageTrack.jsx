// StageTrack — the vertical three-card rail behind the stage picture.
//
// Only the middle card carries the real <video> (one decoder, one prefetch);
// the neighbours are posters, which is all a swipe needs to peek at. The track
// is the element the gesture drags, and the stage gesture writes its transform
// directly. Switches that did not come from a swipe (buttons, arrow keys, a
// remote echo) get a short directional enter animation so a queue change is
// never a silent cut.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';

const ENTER_MS = 300;

function StageCard({ item, role, emptyLabel }) {
  const poster = item?.poster || '';
  return (
    <div className={`stage-card${item ? '' : ' is-empty'}`} data-role={role} aria-hidden="true">
      {poster ? (
        <img className="stage-card-poster" src={poster} alt="" referrerPolicy="no-referrer" draggable="false" />
      ) : null}
      {item ? (
        <span className="stage-card-handle">{item.handle ? `@${item.handle}` : emptyLabel}</span>
      ) : null}
    </div>
  );
}

export function StageTrack({ trackRef, currentItem, prevItem, nextItem, api, children }) {
  const currentId = currentItem?.id || '';
  const prevId = prevItem?.id || '';
  const nextId = nextItem?.id || '';
  // Direction comes from the neighbours, not from the index: a queue change is
  // identified by item id, so the enter animation matches where the new card
  // sits relative to the one that was on screen.
  const seenRef = useRef({ id: currentId, prevId, nextId });
  const [enter, setEnter] = useState('');

  // A layout effect so the class lands in the same paint as the new card: the
  // animation then starts from its first frame instead of flashing in place.
  useLayoutEffect(() => {
    const seen = seenRef.current;
    seenRef.current = { id: currentId, prevId, nextId };
    if (seen.id === currentId) return;
    const track = trackRef?.current;
    const flip = api.current.stageConsumeGestureFlip?.();
    if (flip) {
      if (track) {
        const shift = Math.max(48, Math.round(Math.abs(flip.offset) * 0.6));
        track.style.setProperty('--stage-enter-from', flip.dir === 'next' ? `${shift}px` : `-${shift}px`);
        track.style.setProperty('--stage-enter-opacity', '0.72');
      }
      setEnter(flip.dir);
      return;
    }
    if (api.current.stageWasGestureFlip?.()) return;
    if (track) {
      track.style.removeProperty('--stage-enter-from');
      track.style.removeProperty('--stage-enter-opacity');
    }
    if (seen.nextId && currentId === seen.nextId) setEnter('next');
    else if (seen.prevId && currentId === seen.prevId) setEnter('prev');
  }, [currentId, prevId, nextId, api, trackRef]);

  useEffect(() => {
    if (!enter) return undefined;
    const timer = window.setTimeout(() => setEnter(''), ENTER_MS);
    return () => window.clearTimeout(timer);
  }, [enter]);

  return (
    <div ref={trackRef} className={`stage-track${enter ? ` is-enter-${enter}` : ''}`}>
      <StageCard item={prevItem} role="prev" emptyLabel="上一条" />
      <div className="stage-card" data-role="current">
        {currentItem?.poster ? (
          <img
            className="stage-card-poster"
            src={currentItem.poster}
            alt=""
            referrerPolicy="no-referrer"
            draggable="false"
          />
        ) : null}
        {children}
      </div>
      <StageCard item={nextItem} role="next" emptyLabel="下一条" />
    </div>
  );
}
