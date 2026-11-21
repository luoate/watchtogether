// Sleep/wake detection.
//
// A timer that fires far later than scheduled means the machine slept, the
// process was frozen, or the wall clock jumped. Both the server connection and
// any open CDP socket are stale at that point, so the daemon reconnects and
// drops caches. Ordinary timer lateness (a busy event loop) stays far below
// the threshold.

export function createClockWatch({
  intervalMs = 30_000,
  thresholdMs = 90_000,
  onJump = null,
  logger = null,
  now = Date.now,
  timers = {},
} = {}) {
  const setIntervalImpl = timers.setInterval || setInterval;
  const clearIntervalImpl = timers.clearInterval || clearInterval;
  let last = 0;
  let timer = null;
  let handling = false;

  async function check() {
    const current = now();
    const previous = last || current;
    last = current;
    const drift = current - previous;
    if (Math.abs(drift) <= intervalMs + thresholdMs) return false;
    logger?.warn('检测到休眠或时钟跳跃', {
      driftMs: drift,
      direction: drift > 0 ? 'forward' : 'backward',
    });
    if (onJump && !handling) {
      handling = true;
      try {
        await onJump({ driftMs: drift, at: current });
      } catch (error) {
        logger?.warn('唤醒重连失败', { message: String(error?.message || error).slice(0, 200) });
      } finally {
        handling = false;
      }
    }
    return true;
  }

  return {
    start() {
      if (timer) return;
      last = now();
      timer = setIntervalImpl(() => {
        check().catch(() => {});
      }, intervalMs);
      timer?.unref?.();
    },
    stop() {
      if (timer) {
        clearIntervalImpl(timer);
        timer = null;
      }
    },
    check,
    running: () => Boolean(timer),
  };
}
