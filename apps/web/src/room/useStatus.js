// The room's status line: one toast at a time, with playback chatter kept quiet.

import { useCallback, useEffect, useState } from 'react';

// Progress and playback state remain available to the app but should not
// generate repetitive popups over the room.
const ROUTINE = /^(正在|已连接|等待电脑端|已暂停|正在同步播放|正在播放|声音已开启|已静音)/;

export function useStatus() {
  const [message, setMessage] = useState('');

  const setStatus = useCallback((value) => {
    const text = String(value || '');
    // A routine status clears whatever popup is up rather than replacing it.
    setMessage(ROUTINE.test(text) ? '' : text);
  }, []);

  useEffect(() => {
    if (!message) return undefined;
    const timer = setTimeout(() => setMessage(''), message.length > 120 ? 3600 : 2400);
    return () => clearTimeout(timer);
  }, [message]);

  return { statusMessage: message, setStatus };
}
