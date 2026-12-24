// CI speed plan S1, the guard: heavy jobs that run short and light jobs that
// run long, from the slot log, raised once a week as one alert row.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../lib/db.js';
import { lanePinFindings, lanePinAlert, createLanePinCheck } from '../lib/lane-pins.js';
import { Alerts } from '../lib/alerts.js';

const dirs = [];
function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'lanepins-'));
  dirs.push(dir);
  return openDb(join(dir, 'test.db'));
}
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const now = Date.parse('2026-12-01T12:00:00Z');
function jobRuns(db, { repo, job, lane, source, runs }) {
  const ins = db.prepare(`INSERT INTO admission_events (ts, event, runner, repo, run_id, job, waited_s, ran_s, lane, lane_source)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  runs.forEach((ranS, i) => {
    const ts = now - 86_400_000 + i * 60_000;
    ins.run(ts, 'admitted', 'forge-x', repo, String(i), job, 0, 0, lane, source);
    ins.run(ts + 30_000, 'released', 'forge-x', repo, String(i), job, 0, ranS, lane, null);
  });
}

describe('lanePinFindings', () => {
  test('a heavy job whose p90 is under 90 s with 20 runs is listed; with 19 it is not', () => {
    const db = freshDb();
    jobRuns(db, { repo: 'addisdev/fabrikam', job: 'web', lane: 'heavy', source: 'pattern', runs: Array(20).fill(40) });
    jobRuns(db, { repo: 'addisdev/contoso', job: 'web', lane: 'heavy', source: 'pattern', runs: Array(19).fill(30) });
    jobRuns(db, { repo: 'addisdev/northwind', job: 'test', lane: 'heavy', source: 'pattern', runs: [...Array(17).fill(60), 900, 900, 900] });
    const r = lanePinFindings(db, { now });
    assert.deepEqual(r.heavyShort.map((x) => x.pattern), ['fabrikam:web']);
    assert.equal(r.heavyShort[0].source, 'pattern');
    assert.equal(r.lightLong.length, 0);
  });

  test('a light job whose median is over 3 minutes is listed with its source', () => {
    const db = freshDb();
    jobRuns(db, { repo: 'addisdev/tailspin', job: 'e2e', lane: 'light', source: 'pattern', runs: Array(20).fill(400) });
    jobRuns(db, { repo: 'addisdev/x', job: 'lint', lane: 'light', source: 'history', runs: Array(20).fill(20) });
    const r = lanePinFindings(db, { now });
    assert.deepEqual(r.lightLong.map((x) => [x.pattern, x.source, x.p50S]), [['tailspin:e2e', 'pattern', 400]]);
  });

  test('runs outside the window do not count', () => {
    const db = freshDb();
    jobRuns(db, { repo: 'o/a', job: 'web', lane: 'heavy', source: 'pattern', runs: Array(25).fill(10) });
    const r = lanePinFindings(db, { now: now + 20 * 86_400_000 });
    assert.equal(r.heavyShort.length, 0);
  });
});

describe('lanePinAlert', () => {
  test('clean pins raise nothing', () => {
    assert.equal(lanePinAlert({ heavyShort: [], lightLong: [], checkedAt: now, windowDays: 14 }), null);
  });

  test('one row naming the repo:job entries to add and remove', () => {
    const a = lanePinAlert({
      checkedAt: now, windowDays: 14,
      heavyShort: [{ pattern: 'fabrikam:web', n: 40, p90S: 36, source: 'pattern' }],
      lightLong: [{ pattern: 'tailspin:e2e', n: 22, p50S: 400, source: 'pattern' }],
    });
    assert.equal(a.key, 'lanes:pins');
    assert.equal(a.rule, 'lane-pins');
    assert.equal(a.title, '2 jobs in the wrong admission lane');
    assert.match(a.body, /Add to FLEET_ADMIT_LIGHT_PATTERNS:\n {2}fabrikam:web/);
    assert.match(a.body, /tailspin:e2e: median 6\.7 min, 22 runs, light by pattern \(remove its light pattern\)/);
  });
});

describe('createLanePinCheck', () => {
  test('runs once a week and keeps its answer across a restart', () => {
    const db = freshDb();
    jobRuns(db, { repo: 'o/a', job: 'web', lane: 'heavy', source: 'pattern', runs: Array(20).fill(10) });
    const first = createLanePinCheck({ db }).current(now);
    assert.equal(first.heavyShort.length, 1);
    jobRuns(db, { repo: 'o/b', job: 'web', lane: 'heavy', source: 'pattern', runs: Array(20).fill(10) });
    const restarted = createLanePinCheck({ db });
    assert.equal(restarted.current(now + 86_400_000).heavyShort.length, 1, 'not re-run inside the week');
    assert.equal(restarted.current(now + 8 * 86_400_000).heavyShort.length, 2, 're-run after a week');
  });
});

describe('periodic alerts', () => {
  test('a handed-over finding opens a row and closes when it is no longer handed over', () => {
    const db = freshDb();
    const alerts = new Alerts({ db, config: { macos: false }, log: () => {}, warn: () => {} });
    const finding = { key: 'lanes:pins', rule: 'lane-pins', severity: 'info', title: '1 job in the wrong admission lane', body: 'x' };
    const opened = alerts.evaluate({ periodicAlerts: [finding] }, now);
    assert.deepEqual(opened.opened.map((a) => a.key), ['lanes:pins']);
    const closed = alerts.evaluate({ periodicAlerts: [] }, now + 1000);
    assert.deepEqual(closed.closed.map((a) => a.key), ['lanes:pins']);
  });
});
