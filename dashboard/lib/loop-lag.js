// Says when the event loop was blocked, and what was running when it was.
//
// fleetd is one thread. While any synchronous piece of work runs (a SQLite
// query, a big JSON build) no request is answered, /api/health included, and
// the hooks' 3 s calls to /api/job-class fall back to guessing. On forge in
// December 2026 that happened for 20-40 s about once a minute and nothing in
// the log said so: the requests just timed out, and the stall had to be found
// with a profiler (the fast tick's full-table scans, see lib/admission.js and
// createBaselineCache in lib/long-running.js). This keeps the next one from
// being silent.
//
// A timer that should fire every intervalMs measures how late it fired. Late
// by more than thresholdMs means the loop was held that long; the warning
// names the fast tick's stage and the newest request at that moment, which is
// where the block was or had just been.

/**
 * @param {object} opts
 * @param {(msg: string) => void} opts.warn
 * @param {() => string|null} [opts.context] - what was running, for the warning
 * @param {number} [opts.intervalMs]
 * @param {number} [opts.thresholdMs]
 * @param {() => number} [opts.now] - monotonic ms (tests)
 * @param {boolean} [opts.start] - false in tests, which drive check() by hand
 */
export function createLoopLagWatch({
  warn, context = () => null, intervalMs = 500, thresholdMs = 1000,
  now = () => performance.now(), wallNow = Date.now, start = true,
} = {}) {
  let last = now();
  const state = { stalls: 0, worstMs: 0, lastMs: null, lastAt: null, lastContext: null };
  let timer = null;

  const watch = {
    /** One timer tick: how late it is, and a warning when it is late enough. */
    check() {
      const t = now();
      const lateMs = Math.round(t - last - intervalMs);
      last = t;
      if (lateMs < thresholdMs) return 0;
      const ctx = context();
      state.stalls += 1;
      state.worstMs = Math.max(state.worstMs, lateMs);
      state.lastMs = lateMs;
      state.lastAt = wallNow();
      state.lastContext = ctx;
      warn(`event loop blocked ${(lateMs / 1000).toFixed(1)}s${ctx ? ` (${ctx})` : ''}: no request was answered meanwhile`);
      return lateMs;
    },
    state: () => ({ ...state, thresholdMs }),
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
  if (start) {
    timer = setInterval(() => watch.check(), intervalMs);
    timer.unref?.();
  }
  return watch;
}
