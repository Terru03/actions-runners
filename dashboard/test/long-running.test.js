import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../lib/db.js';
import {
  buildDurationBaselines,
  annotateActiveRuns,
  annotateActiveFromDb,
  percentile,
  thresholdMs,
  resolveBaseline,
  longRunningAlertFindings,
  createBaselineCache,
  DEFAULTS,
} from '../lib/long-running.js';
import { createDbReadWorker } from '../lib/db-read-worker.js';

const dirs = [];
let db;
let dbPath;

function insertCompletedRun(id, repo, workflow, startedAt, durationMs) {
  db.prepare(`
    INSERT INTO runs (id, repo, workflow_name, status, conclusion, run_started_at, duration_ms)
    VALUES (?, ?, ?, 'completed', 'success', ?, ?)`).run(id, repo, workflow, startedAt, durationMs);
}

function activeRun(id, repo, workflow, startedAt, status = 'in_progress') {
  return {
    id,
    repo,
    workflowName: workflow,
    status,
    startedAt,
    url: `https://github.com/${repo}/actions/runs/${id}`,
  };
}

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'long-running-'));
  dirs.push(dir);
  dbPath = join(dir, 'test.db');
  db = openDb(dbPath);
});

after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe('percentile and threshold', () => {
  test('p95 of ten values picks the 95th rank', () => {
    const sorted = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000];
    assert.equal(percentile(sorted, 95), 1000);
    assert.equal(percentile(sorted, 50), 500);
  });

  test('thresholdMs applies multiplier then floor', () => {
    assert.equal(thresholdMs(600000, { multiplier: 1.5, floorMs: 900000 }), 900000);
    assert.equal(thresholdMs(800000, { multiplier: 1.5, floorMs: 900000 }), 1200000);
  });
});

describe('buildDurationBaselines', () => {
  test('builds workflow baseline from completed runs in the lookback window', () => {
    const since = new Date(Date.now() - 5 * 86400000).toISOString();
    for (let i = 0; i < 5; i++) {
      insertCompletedRun(100 + i, 'org/web', 'CI', since, (i + 1) * 60000);
    }

    const bl = buildDurationBaselines(db, { minSamples: 3, percentile: 95 });
    const wf = bl.byWorkflow.get('org/web\u0000CI');
    assert.ok(wf);
    assert.equal(wf.expectedMs, 300000);
    assert.equal(wf.n, 5);
    assert.equal(wf.scope, 'workflow');
  });

  test('degrades to repo baseline when workflow history is sparse', () => {
    const since = new Date(Date.now() - 5 * 86400000).toISOString();
    insertCompletedRun(1, 'org/web', 'CI', since, 120000);
    insertCompletedRun(2, 'org/web', 'Deploy', since, 180000);
    insertCompletedRun(3, 'org/web', 'Deploy', since, 240000);

    const bl = buildDurationBaselines(db, { minSamples: 3, percentile: 95 });
    assert.equal(bl.byWorkflow.has('org/web\u0000CI'), false);
    const repo = bl.byRepo.get('org/web');
    assert.ok(repo);
    assert.equal(repo.scope, 'repo');
    assert.equal(resolveBaseline(bl, 'org/web', 'CI').scope, 'repo');
  });

  test('returns empty baselines safely when db has no history', () => {
    const bl = buildDurationBaselines(db);
    assert.equal(bl.byWorkflow.size, 0);
    assert.equal(bl.fleet.expectedMs, null);
  });
});

describe('annotateActiveRuns', () => {
  test('flags in-progress run when elapsed exceeds threshold', () => {
    const since = new Date(Date.now() - 5 * 86400000).toISOString();
    for (let i = 0; i < 5; i++) {
      insertCompletedRun(200 + i, 'org/app', 'Build', since, 600000);
    }
    const bl = buildDurationBaselines(db, { minSamples: 3 });

    const now = Date.now();
    const startedAt = new Date(now - 20 * 60 * 1000).toISOString();
    const active = [activeRun(999, 'org/app', 'Build', startedAt)];

    annotateActiveRuns(active, bl, { multiplier: 1.5, floorMs: 900000, now });

    assert.equal(active[0].expectedDurationMs, 600000);
    assert.equal(active[0].thresholdMs, 900000);
    assert.ok(active[0].elapsedMs >= 19 * 60 * 1000);
    assert.equal(active[0].longRunning, true);
    assert.match(active[0].reason, /exceeds/);
  });

  test('does not flag when elapsed is under threshold', () => {
    const since = new Date(Date.now() - 5 * 86400000).toISOString();
    for (let i = 0; i < 5; i++) {
      insertCompletedRun(300 + i, 'org/app', 'Build', since, 600000);
    }
    const bl = buildDurationBaselines(db, { minSamples: 3 });

    const now = Date.now();
    const startedAt = new Date(now - 5 * 60 * 1000).toISOString();
    const active = [activeRun(888, 'org/app', 'Build', startedAt)];

    annotateActiveRuns(active, bl, { multiplier: 1.5, floorMs: 900000, now });

    assert.equal(active[0].longRunning, false);
    assert.equal(active[0].reason, null);
  });

  test('leaves queued runs unflagged', () => {
    const active = [activeRun(777, 'org/app', 'Build', new Date().toISOString(), 'queued')];
    annotateActiveRuns(active, buildDurationBaselines(db));
    assert.equal(active[0].longRunning, false);
    assert.equal(active[0].elapsedMs, null);
  });

  test('annotateActiveFromDb end-to-end', () => {
    const since = new Date(Date.now() - 5 * 86400000).toISOString();
    for (let i = 0; i < 4; i++) {
      insertCompletedRun(400 + i, 'org/x', 'Test', since, 300000);
    }
    const now = Date.now();
    const active = [activeRun(555, 'org/x', 'Test', new Date(now - 30 * 60 * 1000).toISOString())];
    annotateActiveFromDb(db, active, { now, multiplier: 1.5, floorMs: 600000, minSamples: 3 });
    assert.equal(active[0].longRunning, true);
  });
});

describe('longRunningAlertFindings', () => {
  test('emits one finding per flagged active run', () => {
    const active = [{
      id: 42,
      repo: 'org/web',
      workflowName: 'CI',
      status: 'in_progress',
      longRunning: true,
      elapsedMs: 1200000,
      expectedDurationMs: 600000,
      thresholdMs: 900000,
      reason: 'elapsed 1200000ms exceeds threshold',
      url: 'https://github.com/org/web/actions/runs/42',
    }];
    const findings = longRunningAlertFindings(active);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].key, 'run:long-running:42');
    assert.equal(findings[0].rule, 'long-running-job');
    assert.match(findings[0].title, /web · CI running long/);
  });
});

// The fast loop, the queue ETA and the alert engine used to rebuild these
// synchronously, seconds of forge's event loop at a time. Now the read worker
// builds them and callers read the last result (createBaselineCache).
describe('createBaselineCache', () => {
  const workers = [];
  after(async () => { for (const w of workers) await w.close(); });

  function cacheOn(path, opts = {}) {
    const worker = createDbReadWorker({ dbPath: path, warn: opts.warn });
    workers.push(worker);
    return { cache: createBaselineCache({ worker, ...opts }), worker };
  }

  test('builds on the worker what buildDurationBaselines builds, and get() never waits for it', async () => {
    const since = new Date(Date.now() - 5 * 86400000).toISOString();
    for (let i = 0; i < 6; i++) insertCompletedRun(700 + i, 'org/y', 'Build', since, 100000 * (i + 1));
    const { cache, worker } = cacheOn(dbPath, { ttlMs: 60_000 });

    const now = Date.now();
    const first = cache.get({ now });
    assert.equal(first.byWorkflow.size, 0, 'nothing until the first build lands: flags nothing');
    assert.equal(worker.posted, 1, 'and that build has started');
    const built = await cache.refresh({ now }); // joins the build in flight
    assert.equal(worker.posted, 1, 'joined, not a second build');

    const direct = buildDurationBaselines(db, { now });
    assert.deepEqual(built.byWorkflow, direct.byWorkflow);
    assert.deepEqual(built.byRepo, direct.byRepo);
    assert.deepEqual(built.fleet, direct.fleet);
    assert.deepEqual(cache.get({ now: now + 1000 }).byWorkflow, direct.byWorkflow);
    assert.equal(worker.posted, 1, 'inside the TTL: no rebuild');

    // Past the TTL: the old baselines are served while the new ones build.
    for (const id of [797, 798, 799]) insertCompletedRun(id, 'org/z', 'Deploy', since, 50000);
    const stale = cache.get({ now: now + 61_000 });
    assert.deepEqual(stale.byWorkflow, direct.byWorkflow);
    assert.equal(worker.posted, 2);
    const fresh = await cache.refresh({ now: now + 61_000 });
    assert.ok(fresh.byWorkflow.has('org/z\u0000Deploy'), 'the rebuild read the new rows');
  });

  test('each percentile is its own set, all built by one rebuild', async () => {
    const since = new Date(Date.now() - 5 * 86400000).toISOString();
    for (let i = 0; i < 10; i++) insertCompletedRun(900 + i, 'org/q', 'CI', since, 60000 * (i + 1));
    const { cache, worker } = cacheOn(dbPath, { ttlMs: 60_000 });
    const now = Date.now();
    await cache.refresh({ now });
    await cache.refresh({ now, percentile: 50 });
    const p95 = cache.get({ now });
    const p50 = cache.get({ now, percentile: 50 });
    assert.equal(p95.byWorkflow.get('org/q\u0000CI').expectedMs, buildDurationBaselines(db, { now }).byWorkflow.get('org/q\u0000CI').expectedMs);
    assert.equal(p50.byWorkflow.get('org/q\u0000CI').expectedMs, 300000);
    const posted = worker.posted;
    cache.get({ now: now + 61_000, percentile: 50 });
    await cache.refresh({ now: now + 61_000 });
    assert.equal(worker.posted, posted + 1, 'one rebuild past the TTL serves both');
  });

  test('a worker that cannot open the database is a warning, and an empty answer', async () => {
    const warns = [];
    const { cache } = cacheOn(join(tmpdir(), 'no-such-dir-for-baselines', 'x.db'), { warn: (m) => warns.push(m) });
    assert.equal(cache.get().byRepo.size, 0);
    await assert.rejects(cache.refresh());
    await new Promise((r) => setImmediate(r));
    assert.ok(warns.some((w) => /duration baselines/.test(w)), warns.join('\n'));
    assert.equal(cache.get().fleet.expectedMs, null);
  });
});
