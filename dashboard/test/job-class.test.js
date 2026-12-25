import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../lib/db.js';
import { createJobClass, admitLaneOf, admitLaneSettings, admitJobId, admitJobMatches } from '../lib/job-class.js';
import { loadByBusy } from '../lib/load-table.js';

const NOW = Date.parse('2026-10-22T20:00:00Z');
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'job-class-'));
  dirs.push(dir);
  return openDb(join(dir, 'test.db'));
}

// The admission log's release lines, which carry the job id and ran_s.
function releases(db, repo, job, secs, { ageMs = 3600_000 } = {}) {
  const ins = db.prepare(`INSERT INTO admission_events (ts, event, repo, job, ran_s, host_id)
                          VALUES (?, 'released', ?, ?, ?, 'ultra')`);
  secs.forEach((s, i) => ins.run(NOW - ageMs - i * 1000, repo, job, s));
}
let jobId = 1;
function jobRows(db, repo, name, secs, { conclusion = 'success' } = {}) {
  const ins = db.prepare(`INSERT INTO jobs (id, run_id, repo, name, conclusion, started_at, duration_ms)
                          VALUES (?, 1, ?, ?, ?, ?, ?)`);
  secs.forEach((s, i) => ins.run(jobId++, repo, name, conclusion,
    new Date(NOW - 3600_000 - i * 1000).toISOString(), s * 1000));
}

describe('job class', () => {
  test('a job whose recent median run is under the threshold is light', () => {
    const db = fresh();
    releases(db, 'acme/site', 'words', [10, 12, 14, 11, 13, 200]);
    const c = createJobClass({ db, now: () => NOW });
    const r = c.lookup({ repo: 'acme/site', job: 'words' });
    assert.equal(r.class, 'light');
    assert.equal(r.n, 6);
    assert.equal(r.p50Ms, 12500);
    assert.equal(r.p90Ms, 200_000, 'nearest rank: the 6th of 6');
    assert.equal(r.source, 'admission');
  });

  test('p90 is the nearest-rank 90th percentile, and none below the sample floor', () => {
    const db = fresh();
    releases(db, 'acme/site', 'build', [100, 110, 120, 130, 140, 150, 160, 170, 180, 900]);
    const c = createJobClass({ db, now: () => NOW });
    assert.equal(c.lookup({ repo: 'acme/site', job: 'build' }).p90Ms, 180_000);
    releases(db, 'acme/site', 'rare', [100, 200]);
    assert.equal(c.lookup({ repo: 'acme/site', job: 'rare' }).p90Ms, null);
  });

  test('a long job is heavy, and the hook can send its own threshold', () => {
    const db = fresh();
    releases(db, 'acme/mobile', 'test', [500, 533, 610, 480, 520]);
    const c = createJobClass({ db, now: () => NOW });
    assert.equal(c.lookup({ repo: 'acme/mobile', job: 'test' }).class, 'heavy');
    assert.equal(c.lookup({ repo: 'acme/mobile', job: 'test', shortS: '900' }).class, 'light');
    assert.equal(c.lookup({ repo: 'acme/mobile', job: 'test', shortS: 'banana' }).shortJobS, 90);
  });

  test('too few runs is unknown, which the hook treats as heavy', () => {
    const db = fresh();
    releases(db, 'acme/mobile', 'new', [3, 4]);
    const r = createJobClass({ db, now: () => NOW }).lookup({ repo: 'acme/mobile', job: 'new' });
    assert.equal(r.class, 'unknown');
    assert.equal(r.n, 2);
  });

  test('a job never seen has no samples at all', () => {
    const r = createJobClass({ db: fresh(), now: () => NOW }).lookup({ repo: 'a/b', job: 'x' });
    assert.deepEqual([r.class, r.n, r.p50Ms, r.source], ['unknown', 0, null, 'none']);
  });

  test('releases older than the window do not count', () => {
    const db = fresh();
    releases(db, 'a/b', 'old', [5, 5, 5, 5, 5], { ageMs: 30 * 86_400_000 });
    assert.equal(createJobClass({ db, now: () => NOW }).lookup({ repo: 'a/b', job: 'old' }).class, 'unknown');
  });

  test('a display name falls back to GitHub job rows, by its last part too', () => {
    const db = fresh();
    jobRows(db, 'acme/mobile', 'ios / test', [540, 600, 580, 560, 610]);
    const c = createJobClass({ db, now: () => NOW });
    const r = c.lookup({ repo: 'acme/mobile', job: 'ios / test' });
    assert.deepEqual([r.class, r.source, r.n], ['heavy', 'jobs', 5]);
    // The id alone finds the same rows through "% / test".
    assert.equal(c.lookup({ repo: 'acme/mobile', job: 'test' }).source, 'jobs');
  });

  test('only successful job rows count, and LIKE wildcards in a name are literal', () => {
    const db = fresh();
    jobRows(db, 'a/b', 'ci / a_b', [5, 5, 5, 5, 5], { conclusion: 'failure' });
    jobRows(db, 'a/b', 'ci / axb', [5, 5, 5, 5, 5]);
    assert.equal(createJobClass({ db, now: () => NOW }).lookup({ repo: 'a/b', job: 'a_b' }).n, 0);
  });

  test('a malformed query is a 400', () => {
    const c = createJobClass({ db: fresh(), now: () => NOW });
    assert.throws(() => c.lookup({ repo: 'nope', job: 'x' }), (e) => e.status === 400);
    assert.throws(() => c.lookup({ repo: 'a/b', job: '' }), (e) => e.status === 400);
  });

  test('answers are cached for a minute', () => {
    const db = fresh();
    let t = NOW;
    const c = createJobClass({ db, now: () => t });
    assert.equal(c.lookup({ repo: 'a/b', job: 'j' }).class, 'unknown');
    releases(db, 'a/b', 'j', [1, 1, 1, 1, 1]);
    assert.equal(c.lookup({ repo: 'a/b', job: 'j' }).class, 'unknown');
    t += 61_000;
    assert.equal(c.lookup({ repo: 'a/b', job: 'j' }).class, 'light');
  });
});

describe('load by busy runners', () => {
  test('p50 and p90 of load1 per busy-runner count, this host only', () => {
    const db = fresh();
    const ins = db.prepare('INSERT INTO host_samples (ts, load1, busy_runners, host_id) VALUES (?,?,?,?)');
    let ts = NOW - 3600_000;
    for (const l of [10, 12, 14, 30]) ins.run(ts++, l, 2, 'ultra');
    for (const l of [3, 4]) ins.run(ts++, l, 0, null);
    ins.run(ts++, 99, 2, 'other-host');
    ins.run(NOW - 30 * 86_400_000, 500, 2, 'ultra');
    const t = loadByBusy(db, { days: 7, hostId: 'ultra', now: NOW });
    assert.equal(t.samples, 6);
    assert.deepEqual(t.rows, [
      { busy: 0, n: 2, p50: 3, p90: 4 },
      { busy: 2, n: 4, p50: 12, p90: 30 },
    ]);
  });
});

describe('admitLaneOf: the hook\'s lane order (hooks/common.sh admit_classify_lane)', () => {
  // forge's fleet.env on 12-02, trimmed.
  const env = {
    FLEET_ADMIT_HEAVY_PATTERNS: '*:test *:build *:e2e *:release* northwind:agent-shots',
    FLEET_ADMIT_LIGHT_PATTERNS: 'tailspin:e2e adventure-web:test northwind:docs',
  };
  const p = admitLaneSettings(env);
  const lane = (repo, job, history = null) => admitLaneOf({ repo, job, ...p, history });

  test('patterns split on spaces and commas', () => {
    assert.deepEqual(admitLaneSettings({ FLEET_ADMIT_LIGHT_PATTERNS: 'a:b, c:d' }).lightPatterns, ['a:b', 'c:d']);
  });

  test('an exact light pin beats a heavy wildcard; an exact heavy pin beats everything', () => {
    assert.deepEqual(lane('addisdev/tailspin', 'e2e'), { lane: 'light', source: 'pattern' });
    assert.deepEqual(lane('addisdev/adventure-web', 'test'), { lane: 'light', source: 'pattern' });
    assert.deepEqual(lane('addisdev/northwind', 'agent-shots', () => 'light'), { lane: 'heavy', source: 'pattern' });
    assert.deepEqual(lane('addisdev/northwind', 'test'), { lane: 'heavy', source: 'pattern' });
    assert.deepEqual(lane('addisdev/contoso', 'release-ios'), { lane: 'heavy', source: 'pattern' });
  });

  test('a display name is matched by the id in it: reusable workflow and matrix', () => {
    assert.equal(admitJobId('ci / test'), 'test');
    assert.equal(admitJobId('build (ios, 17)'), 'build');
    assert.equal(lane('addisdev/northwind', 'ci / docs').lane, 'light');
    assert.equal(lane('addisdev/fabrikam', 'test (web)').lane, 'heavy');
  });

  test('no pattern: the history decides, and unknown or no answer is heavy', () => {
    let asked = null;
    assert.deepEqual(lane('addisdev/bots', 'lint (node 22)', (r, j) => { asked = [r, j]; return 'light'; }),
      { lane: 'light', source: 'history' });
    assert.deepEqual(asked, ['addisdev/bots', 'lint'], 'asked without the matrix suffix');
    assert.deepEqual(lane('addisdev/bots', 'lint', () => 'unknown'), { lane: 'heavy', source: 'unknown' });
    assert.deepEqual(lane('addisdev/bots', 'lint', () => { throw new Error('400'); }), { lane: 'heavy', source: 'fallback' });
    assert.deepEqual(lane('addisdev/bots', 'lint'), { lane: 'heavy', source: 'fallback' });
  });

  test('shell globs: ? and brackets, and the full owner/repo form', () => {
    assert.ok(admitJobMatches(['o/app:t?st'], 'wild', 'o/app', 'test'));
    assert.ok(admitJobMatches(['app:[bt]est'], 'wild', 'o/app', 'best'));
    assert.ok(!admitJobMatches(['app:[!bt]est'], 'wild', 'o/app', 'best'));
    assert.ok(admitJobMatches(['o/app:test'], 'exact', 'o/app', 'test'));
    assert.ok(!admitJobMatches(['o/app:test'], 'wild', 'o/app', 'test'), 'an exact entry is not a wildcard');
    assert.ok(!admitJobMatches(['other:test'], 'exact', 'o/app', 'test'));
  });
});
