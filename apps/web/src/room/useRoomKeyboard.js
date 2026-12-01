import { useEffect } from 'react';

// Global keyboard shortcuts for the Room player (Space, arrows, M, F, J/K, Esc).
export function useRoomKeyboard({ playerRef, playerApiRef, setTheater, siteControls }) {
  useEffect(() => {
    function onKeyDown(event) {
      if (event.defaultPrevented || event.isComposing
        || document.querySelector('dialog[open], [role="menu"], [role="dialog"]:not([aria-hidden="true"])')) return;
      const target = event.target;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === 'Escape') {
        // Native fullscreen handles its own Escape; this closes the iOS
        // fixed-overlay fallback.
        setTheater(false);
        return;
      }
      if (!playerRef.current) return;
      if (siteControls && [' ', 'arrowleft', 'arrowright', 'm'].includes(event.key.toLowerCase())) return;
      // Holding a seek key keeps stepping. Toggle and queue actions should
      // happen once per physical press, including on keyboards with fast repeat.
      if (event.repeat && [' ', 'm', 'f', 'j', 'k', 'arrowup', 'arrowdown'].includes(event.key.toLowerCase())) {
        event.preventDefault();
        return;
      }
      if (event.key === ' ') {
        if (tag === 'BUTTON' || tag === 'A') return;
        event.preventDefault();
        void playerApiRef.current?.togglePlay();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        playerApiRef.current?.seekBy(-10);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        playerApiRef.current?.seekBy(10);
      } else if (event.key === 'm' || event.key === 'M') {
        event.preventDefault();
        playerApiRef.current?.toggleMute();
      } else if (event.key === 'f' || event.key === 'F') {
        event.preventDefault();
        playerApiRef.current?.toggleFullscreen();
      } else if (event.key === 'ArrowDown' || event.key === 'j' || event.key === 'J') {
        event.preventDefault();
        playerApiRef.current?.queueNext();
      } else if (event.key === 'ArrowUp' || event.key === 'k' || event.key === 'K') {
        event.preventDefault();
        playerApiRef.current?.queuePrev();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [playerRef, playerApiRef, setTheater, siteControls]);
}
