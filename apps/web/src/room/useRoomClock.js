import { useEffect, useRef, useState } from 'react';
import { useEvent } from './useEvent.js';

// Estimates room server clock offset using the minimum-RTT sample over a
// rolling 90-second window so a single jittery reply never skews sync.
export function useRoomClock({ socketRef, isPlaying, onClockSample }) {
  const [clockState, setClockState] = useState('unknown');
  const offsetRef = useRef(0);
  const clockSamplesRef = useRef([]);
  const clockSampleAtRef = useRef(0);
  const clockPingRef = useRef(0);
  const clockTimersRef = useRef(new Set());
  const clockRttRef = useRef(0);
  const checkPlaying = useEvent(() => Boolean(isPlaying?.()));
  const handleClockSample = useEvent(() => onClockSample?.());

  function serverNow() {
    return Date.now() + offsetRef.current;
  }

  function pingClock() {
    return new Promise((resolve) => {
      const id = ++clockPingRef.current;
      const socket = socketRef.current;
      if (!socket || !socket.connected) {
        clockSampleAtRef.current = 0;
        setClockState('stale');
        resolve(false);
        return;
      }
      const t0 = Date.now();
      const timer = setTimeout(() => {
        clockTimersRef.current.delete(timer);
        if (id === clockPingRef.current && socket === socketRef.current) {
          clockSampleAtRef.current = 0;
          setClockState('stale');
        }
        resolve(false);
      }, 5500);
      clockTimersRef.current.add(timer);
      socket.emit('time:ping', { t0, playing: checkPlaying() }, (response) => {
        clearTimeout(timer);
        clockTimersRef.current.delete(timer);
        if (id !== clockPingRef.current || socket !== socketRef.current || !socket.connected || Date.now() - t0 >= 5500) {
          resolve(false);
          return;
        }
        if (!response || !Number.isFinite(response.tServer)) {
          clockSampleAtRef.current = 0;
          setClockState('stale');
          resolve(false);
          return;
        }
        const rtt = Date.now() - t0;
        const offset = response.tServer - (t0 + Date.now()) / 2;
        // A single round trip can be queued behind other traffic. Keep a few
        // recent samples and trust the fastest one, which is the least biased by
        // jitter, instead of letting one slow reply move the whole room clock.
        const samples = clockSamplesRef.current;
        samples.push({ offset, rtt, at: Date.now() });
        while (samples.length > 6) samples.shift();
        const fresh = samples.filter((sample) => Date.now() - sample.at < 90_000);
        const best = (fresh.length ? fresh : samples).reduce(
          (a, b) => (b.rtt < a.rtt ? b : a),
        );
        clockSamplesRef.current = fresh;
        clockRttRef.current = best.rtt;
        offsetRef.current = best.offset;
        clockSampleAtRef.current = Date.now();
        setClockState('fresh');
        resolve(true);
        handleClockSample();
      });
    });
  }

  // A fresh estimate should not wait out the 15-second tick: the first sample
  // after joining or reconnecting may be the slowest one for minutes. Chain a
  // few pings back-to-back so the min-RTT estimator gets real competition
  // right away; each ping only adds a tiny /api/time request.
  async function warmClock() {
    for (let i = 0; i < 3; i += 1) {
      // Stop early once a sample is comfortably good; the interval keeps it fresh.
      if (clockRttRef.current > 0 && clockRttRef.current < 250) break;
      // eslint-disable-next-line no-await-in-loop
      const ok = await pingClock();
      if (!ok) break;
    }
  }

  const pingClockStable = useEvent(pingClock);

  useEffect(() => {
    const timer = setInterval(pingClockStable, 15_000);
    return () => {
      clearInterval(timer);
      clockPingRef.current += 1;
      for (const pending of clockTimersRef.current) clearTimeout(pending);
      clockTimersRef.current.clear();
    };
  }, [pingClockStable]);

  // A phone that was asleep, a tab that was hidden or a reconnect can all
  // leave the clock estimate stale. Refresh it as soon as the page is usable
  // again instead of waiting for the next 15-second tick.
  useEffect(() => {
    function refreshClock() {
      pingClockStable();
    }
    function onVisibility() {
      if (document.visibilityState === 'visible') refreshClock();
    }
    window.addEventListener('online', refreshClock);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('online', refreshClock);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [pingClockStable]);

  return {
    clockState,
    setClockState,
    offsetRef,
    clockSamplesRef,
    clockSampleAtRef,
    clockPingRef,
    clockTimersRef,
    clockRttRef,
    serverNow,
    pingClock,
    warmClock,
  };
}
