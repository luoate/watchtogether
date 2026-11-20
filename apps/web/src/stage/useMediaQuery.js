// Reactive media query.
//
// The stage picks a different queue surface by width (inline dock on desktop,
// bottom sheet on phones), so it needs the same breakpoint the stylesheet uses
// — read it from matchMedia rather than duplicating a resize listener.
//
// Rotation also re-reads: some in-app browsers (and devtools viewport
// emulation) resize the page without delivering a matchMedia change event, and
// then the sheet would only appear after a reload.

import { useEffect, useState } from 'react';

export function useMediaQuery(query) {
  const [matches, setMatches] = useState(() => (
    typeof window !== 'undefined' && window.matchMedia?.(query).matches === true
  ));

  useEffect(() => {
    const list = window.matchMedia?.(query);
    if (!list) return undefined;
    const onChange = () => setMatches(list.matches);
    onChange();
    list.addEventListener('change', onChange);
    window.addEventListener('resize', onChange);
    window.addEventListener('orientationchange', onChange);
    return () => {
      list.removeEventListener('change', onChange);
      window.removeEventListener('resize', onChange);
      window.removeEventListener('orientationchange', onChange);
    };
  }, [query]);

  return matches;
}
