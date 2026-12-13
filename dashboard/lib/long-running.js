// Long-running / hung-job detection from historical duration baselines.
//
// Expected duration comes from completed runs in SQLite, not from a guess.
// Active runs are compared against a percentile baseline with a configurable
// floor and multiplier so a fast workflow is not flagged at ten minutes while
// a slow one still gets a meaningful threshold.
//
// Baselines degrade in steps when history is sparse: workflow → repo → fleet.
// Without enough samples at any level, the run is left unflagged rather than
// compared to a meaningless number.
import { Worker } from 'node:worker_threads';

export const DEFAULTS = {
  historyDays: 45,
  percentile: 95,
  multiplier: 1.5,
  floorMs: 15 * 60 * 1000,
  minSamples: 3,
};

const timesWork = (c) => c === 'success' || c === 'failure' || c === 'timed_out';
const ZOMBIE_MS = 60 * 60 * 1000;
const isZombie = (r) => r.conclusion === 'cancelled' && (r.duration_ms ?? 0) > ZOMBIE_MS;

const pct = (sorted, p) => {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
};

const wfKey = (repo, workflow) => `${repo}\u0000${workflow ?? ''}`;
const repoKey = (repo) => `${repo}\u0000*`;

export function percentile(sorted, p) {
  return pct(sorted, p);
}

export function thresholdMs(expectedDurationMs, { multiplier = DEFAULTS.multiplier, floorMs = DEFAULTS.floorMs } = {}) {
  if (expectedDurationMs == null || !Number.isFinite(expectedDurationMs)) return floorMs;
  return Math.max(floorMs, Math.round(expectedDurationMs * multiplier));
}

/**
 * Build duration baselines from completed runs and jobs.
 *
 * @returns {{ byWorkflow: Map<string, { expectedMs: number, n: number, scope: string }>,
 *             byRepo: Map<string, { expectedMs: number, n: number, scope: string }>,
 *             fleet: { expectedMs: number|null, n: number, scope: string } }}
 */
export function buildDurationBaselines(db, opts = {}) {
  const {
    historyDays = DEFAULTS.historyDays,
    percentile: p = DEFAULTS.percentile,
    minSamples = DEFAULTS.minSamples,
    now = Date.now(),
  } = opts;

  const since = new Date(now - historyDays * 86400000).toISOString();
  const empty = {
    byWorkflow: new Map(),
    byRepo: new Map(),
    fleet: { expectedMs: null, n: 0, scope: 'fleet' },
  };

  if (!db) return empty;

  let runs;
  let jobs;
  try {
    runs = db.prepare(`
      SELECT repo, workflow_name, duration_ms, conclusion
      FROM runs
      WHERE +status = 'completed'
        AND conclusion IN ('success', 'failure', 'timed_out')
        AND run_started_at >= ?
        AND duration_ms IS NOT NULL
        AND duration_ms > 0`).all(since);
    // The unary + keeps the planner off idx_runs_status above (nearly every row
    // is completed) and the rowid range below (every real job has id > 0), so
    // both read their date index instead of the whole table.

    jobs = db.prepare(`
      SELECT repo, name, duration_ms, conclusion, runner_name
      FROM jobs
      WHERE started_at >= ?
        AND +id > 0
        AND duration_ms IS NOT NULL
        AND duration_ms > 0
        AND runner_name IS NOT NULL`).all(since);
  } catch {
    return empty;
  }

  const runDurs = new Map();
  const repoDurs = new Map();
  const fleetDurs = [];

  for (const r of runs) {
    if (isZombie(r) || !timesWork(r.conclusion)) continue;
    const d = r.duration_ms;
    if (!Number.isFinite(d)) continue;
    const wk = wfKey(r.repo, r.workflow_name);
    if (!runDurs.has(wk)) runDurs.set(wk, []);
    runDurs.get(wk).push(d);
    if (!repoDurs.has(r.repo)) repoDurs.set(r.repo, []);
    repoDurs.get(r.repo).push(d);
    fleetDurs.push(d);
  }

  // Job durations supplement repo/fleet baselines when run rows lack duration_ms.
  for (const j of jobs) {
    if (!timesWork(j.conclusion)) continue;
    const d = j.duration_ms;
    if (!Number.isFinite(d)) continue;
    if (!repoDurs.has(j.repo)) repoDurs.set(j.repo, []);
    repoDurs.get(j.repo).push(d);
    fleetDurs.push(d);
  }

  const byWorkflow = new Map();
  for (const [key, durs] of runDurs) {
    if (durs.length < minSamples) continue;
    durs.sort((a, b) => a - b);
    byWorkflow.set(key, { expectedMs: pct(durs, p), n: durs.length, scope: 'workflow' });
  }

  const byRepo = new Map();
  for (const [repo, durs] of repoDurs) {
    if (durs.length < minSamples) continue;
    durs.sort((a, b) => a - b);
    byRepo.set(repo, { expectedMs: pct(durs, p), n: durs.length, scope: 'repo' });
  }

  fleetDurs.sort((a, b) => a - b);
  const fleet = fleetDurs.length >= minSamples
    ? { expectedMs: pct(fleetDurs, p), n: fleetDurs.length, scope: 'fleet' }
    : { expectedMs: null, n: fleetDurs.length, scope: 'fleet' };

  return { byWorkflow, byRepo, fleet, minSamples, percentile: p };
}

export function resolveBaseline(baselines, repo, workflowName) {
  const wf = baselines.byWorkflow.get(wfKey(repo, workflowName));
  if (wf) return wf;
  const repoBl = baselines.byRepo.get(repo);
  if (repoBl) return repoBl;
  if (baselines.fleet.expectedMs != null) return baselines.fleet;
  return null;
}

function startedMs(run, now) {
  const raw = run.startedAt ?? run.run_started_at ?? run.createdAt ?? run.created_at;
  if (!raw) return null;
  const t = new Date(raw).getTime();
  return Number.isFinite(t) ? Math.max(0, now - t) : null;
}

/**
 * Annotate in-progress active runs with duration hints for fleetd/UI and alerts.
 * Mutates each matching entry in place and returns the same array.
 */
export function annotateActiveRuns(active, baselines, opts = {}) {
  const {
    multiplier = DEFAULTS.multiplier,
    floorMs = DEFAULTS.floorMs,
    now = Date.now(),
  } = opts;

  for (const run of active ?? []) {
    if (run.status !== 'in_progress') {
      run.longRunning = false;
      run.elapsedMs = null;
      run.expectedDurationMs = null;
      run.thresholdMs = null;
      run.reason = null;
      continue;
    }

    const elapsedMs = startedMs(run, now);
    run.elapsedMs = elapsedMs;

    const baseline = resolveBaseline(baselines, run.repo, run.workflowName ?? run.workflow_name);
    if (!baseline?.expectedMs) {
      run.expectedDurationMs = null;
      run.thresholdMs = floorMs;
      run.longRunning = false;
      run.reason = 'insufficient history for a baseline';
      continue;
    }

    run.expectedDurationMs = baseline.expectedMs;
    const thresh = thresholdMs(baseline.expectedMs, { multiplier, floorMs });
    run.thresholdMs = thresh;
    run.longRunning = elapsedMs != null && elapsedMs > thresh;
    run.reason = run.longRunning
      ? `elapsed ${elapsedMs}ms exceeds ${thresh}ms threshold `
        + `(p${baselines.percentile ?? DEFAULTS.percentile} ${baseline.expectedMs}ms `
        + `× ${multiplier}, floor ${floorMs}ms, ${baseline.scope} baseline, n=${baseline.n})`
      : null;
  }

  return active;
}

// How long a set of baselines is used before it is rebuilt. They are 95th
// percentiles over 45 days of history, which a few minutes of new runs cannot
// move in any way a long-running flag would notice.
export const BASELINE_TTL_MS = 10 * 60 * 1000;

const EMPTY_BASELINES = Object.freeze({
  byWorkflow: new Map(),
  byRepo: new Map(),
  fleet: { expectedMs: null, n: 0, scope: 'fleet' },
});

const spawnBaselineWorker = (dbPath) =>
  new Worker(new URL('./baselines-thread.js', import.meta.url), { workerData: { dbPath } });

/**
 * Duration baselines built on a worker thread, off the event loop, and reused
 * for BASELINE_TTL_MS.
 *
 * The fast loop used to rebuild them on every tick, synchronously: on forge on
 * 2026-12-12 that read 24,000 runs and 92,000 jobs and sorted them, about
 * 150 ms of SQLite and 550 ms of JavaScript in which fleetd answered no
 * request. A worker has its own connection (read-only; WAL lets it read while
 * the main thread writes) and its own event loop, so however long the build
 * takes on a loaded host, no request waits for it.
 *
 * get() never blocks: it returns the newest baselines it has (empty until the
 * first build lands, which reads as "not enough history" and flags nothing)
 * and starts a rebuild when they are older than the TTL.
 *
 * @param {object} opts
 * @param {string} opts.dbPath - the database file the worker opens read-only
 * @param {number} [opts.ttlMs]
 * @param {(msg: string) => void} [opts.warn]
 * @param {(dbPath: string) => import('node:worker_threads').Worker} [opts.spawn] - tests
 */
export function createBaselineCache({ dbPath, ttlMs = BASELINE_TTL_MS, warn = () => {}, spawn = spawnBaselineWorker } = {}) {
  let value = null;
  let requestedAt = -Infinity;
  let worker = null;
  let pending = null; // { resolve, reject } of the one build in flight

  const settle = (fn, arg) => {
    const p = pending;
    pending = null;
    if (p) p[fn](arg);
  };

  const ensureWorker = () => {
    if (worker) return worker;
    worker = spawn(dbPath);
    worker.unref?.();
    worker.on('message', (msg) => {
      if (msg?.error) settle('reject', new Error(msg.error));
      else {
        value = msg.baselines;
        settle('resolve', value);
      }
    });
    const lost = (err) => {
      worker = null;
      settle('reject', err);
    };
    worker.on('error', (err) => {
      warn(`duration baselines worker: ${err.message}`);
      lost(err);
    });
    worker.on('exit', (code) => lost(new Error(`duration baselines worker exited (${code})`)));
    return worker;
  };

  const cache = {
    /** Rebuild now; resolves with the new baselines. Joins a build already in flight. */
    refresh(opts = {}) {
      if (pending) return pending.promise;
      requestedAt = opts.now ?? Date.now();
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      pending = { resolve, reject, promise };
      try {
        ensureWorker().postMessage({ ...opts, now: requestedAt });
      } catch (err) {
        settle('reject', err);
      }
      return promise;
    },

    /** The newest baselines, without waiting; a rebuild starts when they are stale. */
    get(opts = {}) {
      const now = opts.now ?? Date.now();
      if (!pending && now - requestedAt >= ttlMs) {
        cache.refresh(opts).catch((err) => warn(`duration baselines: ${err.message}`));
      }
      return value ?? EMPTY_BASELINES;
    },

    close() {
      const w = worker;
      worker = null;
      return w ? w.terminate() : Promise.resolve();
    },
  };
  return cache;
}

export function annotateActiveFromDb(db, active, opts = {}) {
  const baselines = buildDurationBaselines(db, opts);
  return annotateActiveRuns(active, baselines, opts);
}

/** Findings for the alert engine from already-annotated snapshot.active entries. */
export function longRunningAlertFindings(active) {
  const out = [];
  for (const run of active ?? []) {
    if (run.status !== 'in_progress' || !run.longRunning) continue;
    const repoShort = (run.repo ?? '?').split('/').pop();
    const wf = run.workflowName ?? run.workflow_name ?? 'workflow';
    const elapsed = run.elapsedMs ?? 0;
    const expected = run.expectedDurationMs;
    const thresh = run.thresholdMs;
    out.push({
      key: `run:long-running:${run.id}`,
      rule: 'long-running-job',
      severity: 'warning',
      title: `${repoShort} · ${wf} running long`,
      body: [
        `Elapsed ${Math.round(elapsed / 60000)}m — expected p95 ${expected != null ? `${Math.round(expected / 60000)}m` : '?'}, `
          + `threshold ${Math.round(thresh / 60000)}m.`,
        run.reason,
        run.url ?? run.html_url ?? '',
      ].filter(Boolean).join('\n'),
      runId: run.id,
      repo: run.repo,
    });
  }
  return out;
}
