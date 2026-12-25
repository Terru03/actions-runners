// CI speed plan S3: the counting faults (paged job lists, setup steps on every
// job, the trigger on the slot log, deduplicated slot log) and the measures
// `cockpit speed` prints.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../lib/db.js';
import { createAdmission } from '../lib/admission.js';
import { GitHub } from '../lib/github.js';
import { StepRecorder } from '../lib/steps.js';
import { speedMeasures } from '../lib/speed.js';

const dirs = [];
function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'speed-'));
  dirs.push(dir);
  return { dir, db: openDb(join(dir, 'test.db')) };
}
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const insertEvent = (db, o) => db.prepare(`
  INSERT INTO admission_events (ts, event, runner, repo, run_id, job, waited_s, ran_s, lane, host_id, gh_event)
  VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(o.ts, o.event, o.runner ?? 'forge-a', o.repo ?? 'o/a', o.run ?? '1',
  o.job ?? 'test', o.waited_s ?? 0, o.ran_s ?? 0, o.lane ?? 'heavy', o.host ?? 'forge', o.gh_event ?? null);

describe('jobsForRun pages', () => {
  const json = (body) => new Response(JSON.stringify(body), {
    status: 200, headers: { 'content-type': 'application/json', etag: `"${Math.random()}"` },
  });

  test('asks for 100 a page and follows pages until total_count', async () => {
    const real = globalThis.fetch;
    const urls = [];
    const page = (n, from) => Array.from({ length: n }, (_, i) => ({ id: from + i }));
    const queue = [json({ total_count: 130, jobs: page(100, 1) }), json({ total_count: 130, jobs: page(30, 101) })];
    globalThis.fetch = async (u) => { urls.push(String(u)); return queue.shift(); };
    try {
      const gh = new GitHub({ log: () => {} });
      gh.token = 't';
      const jobs = await gh.jobsForRun('o/r', 9);
      assert.equal(jobs.length, 130);
      assert.match(urls[0], /runs\/9\/jobs\?per_page=100$/);
      assert.match(urls[1], /per_page=100&page=2$/);
    } finally { globalThis.fetch = real; }
  });

  test('a run of up to 100 jobs is one call', async () => {
    const real = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => { calls++; return json({ total_count: 47, jobs: Array.from({ length: 47 }, (_, i) => ({ id: i + 1 })) }); };
    try {
      const gh = new GitHub({ log: () => {} });
      gh.token = 't';
      assert.equal((await gh.jobsForRun('o/r', 1)).length, 47);
      assert.equal(calls, 1);
    } finally { globalThis.fetch = real; }
  });
});

describe('StepRecorder', () => {
  const steps = (status = 'completed') => [
    { number: 1, name: 'Set up job', status: 'completed', conclusion: 'success', started_at: '2026-12-01T10:00:00Z', completed_at: '2026-12-01T10:00:02Z' },
    { number: 2, name: 'Set up runner', status, conclusion: status === 'completed' ? 'success' : null, started_at: '2026-12-01T10:00:02Z', completed_at: status === 'completed' ? '2026-12-01T10:06:02Z' : null },
    { number: 3, name: 'Run tests', status: 'in_progress', conclusion: null, started_at: '2026-12-01T10:06:02Z', completed_at: null },
  ];

  test('keeps the setup steps only, with their durations', () => {
    const { db } = freshDb();
    const rec = new StepRecorder(db);
    assert.equal(rec.record(42, steps()), 2);
    const rows = db.prepare('SELECT number, name, duration_ms FROM steps WHERE job_id = 42 ORDER BY number').all();
    assert.deepEqual(rows.map((r) => [r.number, r.name, r.duration_ms]), [[1, 'Set up job', 2000], [2, 'Set up runner', 360000]]);
  });

  test('an unchanged step set is not written again; a changed one is', () => {
    const { db } = freshDb();
    const rec = new StepRecorder(db);
    assert.equal(rec.record(7, steps('in_progress')), 2);
    assert.equal(rec.record(7, steps('in_progress')), 0);
    assert.equal(rec.record(7, steps('completed')), 2);
    assert.equal(db.prepare('SELECT duration_ms FROM steps WHERE job_id = 7 AND number = 2').get().duration_ms, 360000);
  });

  test('ignores marker jobs and empty lists', () => {
    const { db } = freshDb();
    const rec = new StepRecorder(db);
    assert.equal(rec.record(-5, steps()), 0);
    assert.equal(rec.record(5, []), 0);
    assert.equal(rec.record(5, null), 0);
  });
});

describe('the slot log', () => {
  test('stores the trigger a hook sends, and null for an older hook', () => {
    const { dir, db } = freshDb();
    const log = join(dir, 'admission.ndjson');
    const now = Math.floor(Date.now() / 1000);
    writeFileSync(log, [
      JSON.stringify({ ts: now, event: 'admitted', runner: 'r', repo: 'o/a', run: '1', job: 'x', gh_event: 'schedule' }),
      JSON.stringify({ ts: now, event: 'released', runner: 'r', repo: 'o/a', run: '1', job: 'x' }),
    ].join('\n') + '\n');
    createAdmission({ db, logPath: log }).ingest();
    assert.deepEqual(db.prepare('SELECT event, gh_event FROM admission_events ORDER BY id').all().map((r) => [r.event, r.gh_event]),
      [['admitted', 'schedule'], ['released', null]]);
  });

  test('admission_events_dedup drops the second of a pair within 5 s, keeps everything else', () => {
    const { db } = freshDb();
    const t = Date.parse('2026-11-20T15:00:00Z');
    insertEvent(db, { ts: t, event: 'admitted', waited_s: 600 });
    insertEvent(db, { ts: t + 1000, event: 'admitted', waited_s: 600 }); // the duplicate
    insertEvent(db, { ts: t + 1000, event: 'admitted', runner: 'forge-b', waited_s: 60 }); // another runner
    insertEvent(db, { ts: t + 9000, event: 'admitted', waited_s: 30 }); // later than 5 s
    insertEvent(db, { ts: t + 1000, event: 'released', ran_s: 900 }); // another event
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM admission_events').get().n, 5);
    const kept = db.prepare('SELECT ts, event, runner FROM admission_events_dedup ORDER BY id').all();
    assert.equal(kept.length, 4);
    assert.equal(kept.filter((r) => r.event === 'admitted' && r.runner === 'forge-a').length, 2);
  });

  test('admission summary counts read the deduplicated rows', () => {
    const { dir, db } = freshDb();
    const t = Date.now() - 60_000;
    insertEvent(db, { ts: t, event: 'admitted', waited_s: 100 });
    insertEvent(db, { ts: t + 500, event: 'admitted', waited_s: 100 });
    const adm = createAdmission({ db, logPath: join(dir, 'none.ndjson') });
    const s = adm.summary();
    assert.equal(s.last24h.admitted, 1);
    assert.equal(s.heldSeconds, 100);
  });
});

describe('speedMeasures', () => {
  test('lane figures from the deduplicated log, by host and trigger', () => {
    const { db } = freshDb();
    const until = Date.parse('2026-12-01T05:00:00Z');
    const t = until - 86_400_000;
    insertEvent(db, { ts: t, event: 'admitted', waited_s: 1200, gh_event: 'pull_request', run: '1' });
    insertEvent(db, { ts: t + 1000, event: 'admitted', waited_s: 1200, gh_event: 'pull_request', run: '1' }); // dup
    insertEvent(db, { ts: t + 2000, event: 'admitted', waited_s: 0, gh_event: 'schedule', run: '2', host: 'ultra', runner: 'ultra-x' });
    insertEvent(db, { ts: t + 3600_000, event: 'released', ran_s: 3600, gh_event: 'pull_request', run: '1' });
    insertEvent(db, { ts: t + 3600_000, event: 'released', ran_s: 1800, gh_event: 'schedule', run: '2', host: 'ultra', runner: 'ultra-x' });
    insertEvent(db, { ts: t, event: 'admitted', waited_s: 5, lane: 'light', run: '3' });
    const m = speedMeasures(db, { days: 14, until });
    const heavy = m.lanes.heavy;
    assert.equal(heavy.admits, 2);
    assert.equal(heavy.slotHours, 1.5);
    assert.equal(heavy.waitHours, 0.3);
    assert.equal(heavy.waitP90Min, 20);
    assert.equal(heavy.byHost.forge.slotHours, 1);
    assert.equal(heavy.byTrigger.schedule.slotHours, 0.5);
    assert.equal(m.measures.find((x) => x.id === 'heavySlotHours').value, 1.5);
    assert.equal(m.measures.find((x) => x.id === 'heavyWaitP90Min').target, 8);
  });

  test('scheduled day hours in Eastern time, push to the default branch, tag-push release runs', () => {
    const { db } = freshDb();
    db.prepare("INSERT INTO repos (full_name, default_branch) VALUES ('o/a', 'develop')").run();
    const run = db.prepare(`INSERT INTO runs (id, repo, event, head_branch, created_at, workflow_path, status)
      VALUES (?,?,?,?,?,?, 'completed')`);
    const job = db.prepare(`INSERT INTO jobs (id, run_id, repo, name, status, conclusion, started_at, runner_name, duration_ms)
      VALUES (?,?,?,?, 'completed', ?, ?, ?, ?)`);
    // 15:00Z = 10:00 EST (day); 07:00Z = 02:00 EST (night)
    run.run(1, 'o/a', 'schedule', 'develop', '2026-11-20T15:00:00Z', '.github/workflows/ci.yml');
    job.run(11, 1, 'o/a', 'test', 'success', '2026-11-20T15:00:00Z', 'forge-a', 3_600_000);
    run.run(2, 'o/a', 'schedule', 'develop', '2026-11-21T07:00:00Z', '.github/workflows/ci.yml');
    job.run(21, 2, 'o/a', 'test', 'success', '2026-11-21T07:00:00Z', 'forge-a', 3_600_000);
    job.run(22, 2, 'o/a', 'skipped', 'skipped', '2026-11-21T07:00:00Z', 'forge-a', 3_600_000);
    run.run(3, 'o/a', 'push', 'develop', '2026-11-22T15:00:00Z', '.github/workflows/ci.yml');
    job.run(31, 3, 'o/a', 'test', 'success', '2026-11-22T15:00:00Z', 'forge-a', 1_800_000);
    run.run(4, 'o/a', 'push', 'feature/x', '2026-11-22T15:00:00Z', '.github/workflows/ci.yml');
    job.run(41, 4, 'o/a', 'test', 'success', '2026-11-22T15:00:00Z', 'forge-a', 1_800_000);
    run.run(5, 'o/a', 'push', 'ios/v1.0.2', '2026-11-23T15:00:00Z', '.github/workflows/ios-release.yml');
    run.run(6, 'o/a', 'push', 'ios/v1.0.2', '2026-11-23T16:00:00Z', '.github/workflows/ios-release.yml');
    run.run(7, 'o/a', 'push', 'develop', '2026-11-23T16:00:00Z', '.github/workflows/ios-release.yml');
    const m = speedMeasures(db, { days: 14, until: Date.parse('2026-12-01T00:00:00Z') });
    const v = (id) => m.measures.find((x) => x.id === id).value;
    assert.equal(v('scheduledDayJobHours'), 1);
    assert.equal(m.scheduled.jobHours, 2);
    assert.equal(v('pushDefaultJobHours'), 0.5);
    assert.equal(v('releaseTagRuns'), 2);
    assert.equal(m.releaseTagRuns.tags, 1);
    assert.equal(m.jobHoursByTrigger.push, 1);
  });

  test('runner queue: created to taken, self-hosted only, by the labels asked for (audit A2)', () => {
    const { db } = freshDb();
    db.prepare(`INSERT INTO runs (id, repo, event, head_branch, created_at, status) VALUES (1, 'o/a', 'pull_request', 'x', '2026-11-20T15:00:00Z', 'completed')`).run();
    const job = db.prepare(`INSERT INTO jobs (id, run_id, repo, name, status, conclusion, started_at, runner_name, labels, queued_ms, duration_ms)
      VALUES (?, 1, 'o/a', ?, 'completed', ?, '2026-11-20T15:00:00Z', ?, ?, ?, ?)`);
    const one = JSON.stringify(['self-hosted', 'macOS', 'northwind']);
    const pool = JSON.stringify(['self-hosted', 'macOS', 'ci']);
    job.run(1, 'test', 'success', 'forge-northwind', one, 3_600_000, 1_800_000);
    job.run(2, 'test', 'failure', 'ultra-northwind', one, 1_800_000, 1_800_000);
    job.run(3, 'lint', 'success', 'forge-a', pool, 60_000, 360_000);
    job.run(4, 'lint', 'skipped', 'forge-a', pool, 9_000_000, 0);                      // skipped: never ran
    job.run(5, 'probe', 'success', 'GitHub Actions 1000011479', '["macos-latest"]', 9_000_000, 60_000); // hosted
    const m = speedMeasures(db, { days: 14, until: Date.parse('2026-12-01T00:00:00Z') });
    const q = m.runnerQueue;
    assert.equal(q.jobs, 3);
    assert.equal(q.queueHours, 1.5);
    assert.equal(q.runHours, 1.1);
    assert.equal(q.p90Min, 60);
    assert.deepEqual(q.byLabels[0], { labels: 'self-hosted,macOS,northwind', jobs: 2, queueHours: 1.5, runHours: 1, avgMin: 45 });
    assert.equal(q.byLabels[1].labels, 'self-hosted,macOS,ci');
    const measure = m.measures.find((x) => x.id === 'runnerQueueHours');
    assert.equal(measure.value, 1.5);
    assert.equal(measure.target, null);
    assert.equal(measure.met, null);
  });
});
