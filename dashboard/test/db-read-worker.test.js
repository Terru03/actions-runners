import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../lib/db.js';
import { createDbReadWorker } from '../lib/db-read-worker.js';
import { concurrencyByRepo, queueEffect } from '../lib/sizing.js';

// History aggregates moved here from fleetd's event loop, where on forge they
// held every request for seconds (lib/db-read-worker.js). The worker must give
// exactly what the same call on the main thread gives.
describe('createDbReadWorker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'db-read-'));
  const dbPath = join(dir, 'fleet.db');
  const db = openDb(dbPath);
  const workers = [];
  after(async () => {
    for (const w of workers) await w.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const make = () => { const w = createDbReadWorker({ dbPath }); workers.push(w); return w; };

  const t0 = Date.now() - 3 * 86400000;
  const iso = (ms) => new Date(ms).toISOString();
  let id = 1;
  for (const [repo, offs] of [['o/a', [0, 60e3, 90e3]], ['o/b', [0, 10e3]]]) {
    for (const off of offs) {
      db.prepare(`INSERT INTO jobs (id, run_id, repo, name, status, conclusion, started_at, completed_at, queued_ms, duration_ms)
        VALUES (?, ?, ?, 'build', 'completed', 'success', ?, ?, ?, ?)`)
        .run(id, id, repo, iso(t0 + off), iso(t0 + off + 120e3), 5000 + off / 10, 120e3);
      id++;
    }
  }

  test('sizing: the same concurrency and queue effect as on the main thread', async () => {
    const w = make();
    const splits = [{ repo: 'o/a', at: t0 + 30e3 }];
    const got = await w.run('sizing', { days: 60, splits });
    assert.deepEqual(got.concurrency, concurrencyByRepo(db, { days: 60 }));
    assert.deepEqual(got.effect, queueEffect(db, splits));
  });

  test('requests in flight together each get their own answer', async () => {
    const w = make();
    const [a, b] = await Promise.all([
      w.run('sizing', { days: 60, splits: [] }),
      w.run('baselines', { now: Date.now(), sets: [['95:45:3', { percentile: 95 }]] }),
    ]);
    assert.ok(a.concurrency);
    assert.equal(b[0][0], '95:45:3');
    assert.equal(w.posted, 2);
  });

  test('an unknown task is refused, and the worker keeps serving', async () => {
    const w = make();
    await assert.rejects(w.run('nope'), /unknown task nope/);
    assert.ok((await w.run('sizing', { days: 1, splits: [] })).concurrency);
  });

  test('a closed worker starts again on the next request', async () => {
    const w = make();
    await w.run('sizing', { days: 1, splits: [] });
    await w.close();
    assert.ok((await w.run('sizing', { days: 1, splits: [] })).concurrency);
  });

  test('jobTable: writes the hooks\' table from the workflow cache and the admission log', async () => {
    db.prepare(`INSERT INTO workflow_files (repo, path, ref, name, content, is_default, fetched_at)
      VALUES ('o/a', '.github/workflows/ci.yml', 'main', 'ci', ?, 1, ?)`)
      .run('on: push\njobs:\n  build:\n    timeout-minutes: 9\n    runs-on: self-hosted\n', Date.now());
    const w = make();
    const path = join(dir, '.admission', 'job-class.tsv');
    const got = await w.run('jobTable', { path, shortJobS: 90, now: Date.now() });
    assert.equal(got.rows, 2);
    const text = readFileSync(path, 'utf8');
    assert.match(text, /^# ts=\d+ rows=2 short=90\n/);
    assert.match(text, /\no_a__build__ci\.yml\t\w+\t\d*\t\d*\t540\n/);
  });
});
