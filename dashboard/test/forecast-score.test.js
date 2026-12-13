import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../lib/db.js';
import { scoreWindow } from '../lib/forecast-score.js';
import { buildBaseline, forecastDemand, extractSchedules, evaluatePrediction } from '../lib/forecast.js';
import { createDbReadWorker } from '../lib/db-read-worker.js';

// fleetd's hourly forecast score moved to the read worker (2026-12-13: up to
// 630 ms on the event loop on forge). It must score exactly as the inline code did.
const HOUR = 3600_000;
const dir = mkdtempSync(join(tmpdir(), 'forecast-score-'));
const dbPath = join(dir, 'fleet.db');
const db = openDb(dbPath);
const workers = [];
after(async () => {
  for (const w of workers) await w.close();
  rmSync(dir, { recursive: true, force: true });
});

const windowStart = Math.floor(Date.parse('2026-12-14T15:30:00Z') / HOUR) * HOUR; // a Monday, 15:00Z
const windowEnd = windowStart + HOUR;
let id = 1;
const ins = db.prepare(`INSERT INTO jobs (id, run_id, repo, name, conclusion, started_at, queued_ms, duration_ms)
  VALUES (?, ?, ?, 'build', 'success', ?, 1000, 300000)`);
// Six Mondays of the same burst at 15:00Z for o/a, and a little for o/b; the window itself has three.
for (let w = 1; w <= 6; w++) {
  for (let k = 0; k < 4; k++) ins.run(id, id++, 'o/a', new Date(windowStart - w * 7 * 86400000 + k * 60000).toISOString());
  ins.run(id, id++, 'o/b', new Date(windowStart - w * 7 * 86400000).toISOString());
}
for (let k = 0; k < 3; k++) ins.run(id, id++, 'o/a', new Date(windowStart + k * 60000).toISOString());

// The inline code as it was in fleetd.js before the move.
function inline() {
  const since = new Date(windowStart - 60 * 86400000).toISOString();
  const history = db.prepare(`SELECT id, repo, started_at, queued_ms, duration_ms FROM jobs
    WHERE started_at >= ? AND started_at < ? AND duration_ms IS NOT NULL`).all(since, new Date(windowStart).toISOString());
  const baseline = buildBaseline(history, { now: windowStart });
  const files = db.prepare('SELECT repo, path, ref, name, content, is_default FROM workflow_files').all();
  const predictions = forecastDemand({ baseline, schedules: extractSchedules(files), hoursAhead: 1, now: windowStart });
  const actual = db.prepare(`SELECT id, repo, started_at, queued_ms, duration_ms FROM jobs WHERE started_at >= ? AND started_at < ?`)
    .all(new Date(windowStart - HOUR).toISOString(), new Date(windowEnd + HOUR).toISOString());
  const rows = [];
  for (const prediction of predictions) {
    for (const r of prediction.repos) {
      const ev = evaluatePrediction({ prediction, actualJobs: actual, repo: r.repo });
      rows.push([r.repo, ev.predictedPeak, ev.actualPeak, ev.falsePositive]);
    }
  }
  return rows;
}

describe('scoreWindow', () => {
  test('the same rows as the inline score', () => {
    const want = inline();
    assert.ok(want.length > 0, 'the fixture makes a prediction');
    assert.deepEqual(scoreWindow(db, { windowStart, windowEnd }), want);
  });

  test('no history is no rows', () => {
    assert.deepEqual(scoreWindow(db, { windowStart: Date.parse('2020-01-06T15:00:00Z'), windowEnd: Date.parse('2020-01-06T16:00:00Z') }), []);
  });

  test('the read worker gives the same answer', async () => {
    const w = createDbReadWorker({ dbPath });
    workers.push(w);
    assert.deepEqual(await w.run('forecastScore', { windowStart, windowEnd }), inline());
  });
});
