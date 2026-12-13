import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, appendFileSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../lib/db.js';
import { createAdmission, STALE_HOLD_MS } from '../lib/admission.js';

// createAdmission reads a real file and a real database rather than mocks: the
// two things that have actually broken here are the byte cursor into a file
// being appended to by another process, and column semantics. Neither survives
// being stubbed.
const now = Math.floor(Date.now() / 1000);

// The shape hooks/common.sh emits. Overridden per case.
const line = (o) => JSON.stringify({
  ts: now, mode: 'enforce', runner: 'r1', repo: 'testowner/app', run: '7',
  job: 'build', waited_s: 0, ran_s: 0, busy: 0, limit: 3,
  owner_kind: 'worker', owner_pid: '111', reason: '', ...o,
});

// One database and log per case. Sharing them let rows from one test into the
// counts of another, which is how a passing suite hid a real ordering bug.
const dirs = [];
function fresh(lines = null) {
  const dir = mkdtempSync(join(tmpdir(), 'admission-'));
  dirs.push(dir);
  const log = join(dir, 'admission.ndjson');
  const db = openDb(join(dir, 'test.db'));
  const admission = createAdmission({ db, logPath: log, warn: () => {} });
  if (lines) {
    writeFileSync(log, lines.join('\n') + '\n');
    admission.ingest();
  }
  return { dir, log, db, admission };
}

after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe('ingest', () => {
  test('a missing log is not an error', () => {
    const { admission } = fresh();
    assert.equal(admission.ingest(), 0);
    assert.equal(admission.summary().mode, null);
  });

  test('reads every complete line once', () => {
    const { admission } = fresh([
      line({ event: 'admitted', runner: 'r1', busy: 0 }),
      line({ event: 'admitted', runner: 'r2', busy: 1 }),
      line({ event: 'held', runner: 'r3', busy: 3, reason: 'at the limit of 3' }),
    ]);
    assert.equal(admission.ingest(), 0, 'second pass must not re-read');
    assert.equal(admission.summary().last24h.admitted, 2);
  });

  // A hook appends while this runs. Consuming a half-written object would drop
  // it permanently, because the cursor would already be past it.
  test('leaves a partial trailing line for the next pass', () => {
    const { log, db, admission } = fresh([line({ event: 'admitted', runner: 'r1' })]);
    appendFileSync(log, '{"ts":123,"event":"admi');
    assert.equal(admission.ingest(), 0);
    appendFileSync(log, 'tted","runner":"r9","mode":"enforce","limit":3}\n');
    assert.equal(admission.ingest(), 1);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM admission_events WHERE runner='r9'").get().n, 1);
  });

  test('skips a malformed line instead of retrying it forever', () => {
    const { log, admission } = fresh([line({ event: 'admitted', runner: 'r1' })]);
    appendFileSync(log, 'not json at all\n');
    appendFileSync(log, line({ event: 'admitted', runner: 'r10' }) + '\n');
    assert.equal(admission.ingest(), 1);
    assert.equal(admission.ingest(), 0, 'cursor must advance past the junk');
  });

  // Reading from the old offset after a truncation lands mid-line and stays
  // wrong for the life of the process.
  test('restarts when the log shrinks', () => {
    const { log, db, admission } = fresh([
      line({ event: 'admitted', runner: 'r1' }),
      line({ event: 'admitted', runner: 'r2' }),
      line({ event: 'admitted', runner: 'r3' }),
    ]);
    writeFileSync(log, line({ event: 'admitted', runner: 'fresh' }) + '\n');
    assert.equal(admission.ingest(), 1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM admission_events').get().n, 4);
  });
});

describe('summary', () => {
  let s;

  before(() => {
    s = fresh([
      line({ event: 'admitted', runner: 'a1', busy: 0 }),
      line({ event: 'held', runner: 'a2', busy: 3, reason: 'at the limit of 3' }),
      line({ event: 'admitted', runner: 'a2', waited_s: 42, busy: 2 }),
      line({ event: 'timeout', runner: 'a3', waited_s: 600, busy: 3, owner_kind: 'fallback', owner_pid: '9' }),
      line({ event: 'held', runner: 'a4', busy: 3, reason: 'at the limit of 3' }),
    ]).admission.summary();
  });

  test('reports mode and limit from the events, not from config', () => {
    assert.equal(s.mode, 'enforce');
    assert.equal(s.limit, 3);
  });

  test('counts each decision', () => {
    assert.equal(s.last24h.admitted, 2);
    assert.equal(s.last24h.held, 2);
    assert.equal(s.last24h.timeout, 1);
  });

  // Only a wait that ended in the job starting is time the mechanism cost. A
  // `held` row announces a wait and carries 0 by construction, so summing it
  // would double-count nothing and summing `ran_s` would add job durations.
  test('attributes only real waits', () => {
    assert.equal(s.heldSeconds, 642);
  });

  test('lists the runners whose newest event is a hold', () => {
    assert.deepEqual(s.waiting.map((w) => w.runner), ['a4']);
    assert.equal(s.waiting[0].limit, 3);
  });

  test('a runner stops waiting once admitted', () => {
    assert.equal(s.waiting.some((w) => w.runner === 'a2'), false);
  });
});

// A hold whose host went away never gets its closing line. Until 12-06
// RL6P9G7WYT-channelsmith-3, from a host retired in October, read "held 67d".
describe('stale holds', () => {
  const DAY = 86_400;
  let a;
  before(() => {
    ({ admission: a } = fresh([
      line({ event: 'held', runner: 'RL6P9G7WYT-channelsmith-3', ts: now - 67 * DAY, lane: 'heavy', lanes: 'enforce', reason: 'at the limit of 3' }),
      line({ event: 'held', runner: 'gone-2', ts: now - DAY - 60, reason: 'at the limit of 3' }),
      line({ event: 'held', runner: 'quiet', ts: now - 5 * 3600, reason: 'at the limit of 3' }),
      line({ event: 'held', runner: 'live', ts: now - 60, lane: 'heavy', lanes: 'enforce', reason: 'at the limit of 3' }),
    ]));
  });

  test('a hold older than STALE_HOLD_MS is not waiting; a quiet one inside it still is', () => {
    const s = a.summary({ now: now * 1000 });
    assert.deepEqual(s.waiting.map((w) => w.runner).sort(), ['live', 'quiet']);
    assert.equal(s.lanes.waiting.heavy, 1, 'the lane count drops it too');
  });

  test('the bound is 24 hours', () => {
    assert.equal(STALE_HOLD_MS, 24 * 3600 * 1000);
    // Seen from a day before, the "gone-2" hold was live.
    const s = a.summary({ now: (now - DAY) * 1000 });
    assert.ok(s.waiting.some((w) => w.runner === 'gone-2'));
  });

  test('no row is deleted', () => {
    assert.ok(a.recent(10).some((r) => r.runner === 'RL6P9G7WYT-channelsmith-3'));
  });
});

// Regressions. Each of these shipped once.
describe('fields named for what they hold', () => {
  test('a release reports occupancy as ran_s, not as a wait', () => {
    const { db, admission } = fresh([
      line({ event: 'admitted', runner: 'b1', waited_s: 10 }),
      line({ event: 'released', runner: 'b1', ran_s: 3300, owner_kind: '', owner_pid: '' }),
    ]);
    assert.equal(admission.summary().heldSeconds, 10, 'occupancy must not count as a wait');
    assert.equal(db.prepare("SELECT ran_s FROM admission_events WHERE event='released'").get().ran_s, 3300);
  });

  // job-completed.sh resolves no owner, so the newest row is usually a release
  // carrying none. Reading the owner and the mode off one row reported "no
  // owner" permanently, hiding the fallback condition the field exists for.
  test('a release does not erase the last known owner', () => {
    const { admission } = fresh([
      line({ event: 'admitted', runner: 'c1', owner_kind: 'fallback', owner_pid: '5' }),
      line({ event: 'released', runner: 'c1', owner_kind: '', owner_pid: '' }),
    ]);
    assert.equal(admission.summary().ownerKind, 'fallback');
  });

  // Taking mode from the newest row regardless would let a row written without
  // one read as "installed but switched off" mid-enforcement.
  test('a row with no mode does not read as mode off', () => {
    const { admission } = fresh([
      line({ event: 'admitted', runner: 'd1' }),
      JSON.stringify({ ts: now, event: 'admitted', runner: 'd2', waited_s: 0 }),
    ]);
    assert.equal(admission.summary().mode, 'enforce');
  });

  // The hooks emitted the kind under a key called `owner` before it was renamed.
  test('a log written before the rename still reads', () => {
    const { admission } = fresh([JSON.stringify({
      ts: now, event: 'admitted', mode: 'observe', runner: 'e1', limit: 2, owner: 'fallback',
    })]);
    const s = admission.summary();
    assert.equal(s.ownerKind, 'fallback');
    assert.equal(s.mode, 'observe');
  });
});

// Without this the dashboard cannot tell "installed but switched off" from
// "never installed", and those need opposite responses from an operator.
describe('countInstalled', () => {
  test('distinguishes installed, absent and unreadable', () => {
    const { dir, admission } = fresh();
    mkdirSync(join(dir, 'runner-a'), { recursive: true });
    mkdirSync(join(dir, 'runner-b'), { recursive: true });
    writeFileSync(join(dir, 'runner-a/.env'), 'PATH=/usr/bin\nACTIONS_RUNNER_HOOK_JOB_STARTED=/x/job-started.sh\n');
    writeFileSync(join(dir, 'runner-b/.env'), 'PATH=/usr/bin\n');
    const counted = admission.countInstalled([
      { dir: join(dir, 'runner-a') },
      { dir: join(dir, 'runner-b') },
      { dir: join(dir, 'runner-missing') },
    ]);
    assert.equal(counted.installed, 1);
    assert.equal(counted.total, 3);
    assert.equal(admission.summary().hooks.installed, 1);
  });

  // The UI shows "checking" until this is set, rather than claiming 0 of 0
  // means none installed — which it would say on every restart.
  test('is uncounted until it has run, not zero', () => {
    const { dir, admission } = fresh();
    assert.equal(admission.summary().hooks.checkedAt, null);
    admission.countInstalled([{ dir: join(dir, 'runner-a') }]);
    assert.ok(admission.summary().hooks.checkedAt > 0);
  });
});

describe('lanes', () => {
  const lane = (o) => line({ lanes: 'observe', lane: 'heavy', lane_source: 'pattern', heavy_busy: 1,
    light_busy: 0, heavy_limit: 4, light_limit: 12, total_limit: 16, lane_would_hold: false,
    lane_wait_s: null, lane_reason: '', ...o });

  test('a line from a hook with lanes off has no lane summary', () => {
    const { admission } = fresh([line({ event: 'admitted' })]);
    assert.equal(admission.summary().lanes, null);
  });

  test('lane fields are stored as written', () => {
    const { db } = fresh([lane({ event: 'held', runner: 'r1', lane_would_hold: true,
      lane_reason: '4 heavy job(s) already running, at the heavy limit of 4', lane_wait_s: 0 })]);
    const r = db.prepare('SELECT * FROM admission_events').get();
    assert.equal(r.lanes, 'observe');
    assert.equal(r.lane, 'heavy');
    assert.equal(r.lane_source, 'pattern');
    assert.equal(r.lane_would_hold, 1);
    assert.equal(r.lane_wait_s, 0);
    assert.equal(r.total_limit, 16);
    assert.equal(r.lane_reason, '4 heavy job(s) already running, at the heavy limit of 4');
  });

  test('the summary counts running and waiting jobs per lane, and what the lanes would have done', () => {
    const { admission } = fresh([
      lane({ event: 'admitted', runner: 'h1', lane: 'heavy' }),
      lane({ event: 'admitted', runner: 'h2', lane: 'heavy', lane_would_hold: true }),
      lane({ event: 'admitted', runner: 'l1', lane: 'light' }),
      lane({ event: 'admitted', runner: 's1', lane: 'simulator' }),
      lane({ event: 'held', runner: 'l2', lane: 'light', reason: '8 job(s) already running, at the limit of 8',
        lane_would_hold: false, lane_wait_s: 0 }),
      lane({ event: 'admitted', runner: 'l3', lane: 'light', waited_s: 40, lane_wait_s: 0 }),
      lane({ event: 'admitted', runner: 'x', lane: 'light' }),
      lane({ event: 'released', runner: 'x', lane: 'light' }),
    ]);
    const s = admission.summary();
    assert.equal(s.lanes.mode, 'observe');
    assert.deepEqual(s.lanes.limits, { heavy: 4, light: 12, total: 16 });
    assert.deepEqual(s.lanes.running, { heavy: 2, light: 2, simulator: 1 });
    assert.deepEqual(s.lanes.waiting, { heavy: 0, light: 1, simulator: 0 });
    assert.equal(s.lanes.last24h.heldLanesWouldAdmit, 1);
    assert.equal(s.lanes.last24h.admittedLanesWouldHold, 1);
    assert.equal(s.lanes.last24h.waitedS, 40);
    assert.equal(s.lanes.last24h.laneWaitS, 0);
    assert.equal(s.waiting[0].lane, 'light');
    assert.equal(s.waiting[0].laneWouldHold, false);
  });

  test('currentLanes: each runner\'s lane while its newest line is a running or waiting job', () => {
    const { admission } = fresh([
      lane({ event: 'admitted', runner: 'h1', lane: 'heavy', run: '11' }),
      lane({ event: 'held', runner: 'h2', lane: 'heavy', run: '12' }),
      lane({ event: 'admitted', runner: 'l1', lane: 'light', run: '13' }),
      lane({ event: 'admitted', runner: 'x', lane: 'light' }),
      lane({ event: 'released', runner: 'x', lane: 'light' }),
      line({ event: 'admitted', runner: 'nolane' }),
    ]);
    const m = admission.currentLanes();
    assert.deepEqual([...m.keys()].sort(), ['h1', 'h2', 'l1']);
    assert.deepEqual(m.get('h2'), { lane: 'heavy', run: '12', waiting: true });
    assert.equal(m.get('h1').waiting, false);
    assert.equal(m.get('l1').lane, 'light');
    assert.equal(admission.currentLanes('elsewhere').size, 0, 'another host\'s runners are not this host\'s');
  });

  test('repoLanes: admitted jobs per repo and lane, this host only, since a time', () => {
    const { admission } = fresh([
      lane({ event: 'admitted', runner: 'a1', repo: 'o/agents', lane: 'light' }),
      lane({ event: 'released', runner: 'a1', repo: 'o/agents', lane: 'light' }),
      lane({ event: 'admitted', runner: 'a1', repo: 'o/agents', lane: 'light', run: '8' }),
      lane({ event: 'admitted', runner: 'a2', repo: 'o/agents', lane: 'heavy' }),
      lane({ event: 'held', runner: 'w1', repo: 'o/web', lane: 'heavy' }),
      lane({ event: 'admitted', runner: 'w1', repo: 'o/web', lane: 'simulator' }),
      lane({ ts: now - 86_400 * 30, event: 'admitted', runner: 'old', repo: 'o/old', lane: 'light' }),
    ]);
    const r = admission.repoLanes(undefined, (now - 86_400 * 14) * 1000);
    assert.deepEqual(r, {
      'o/agents': { light: 2, heavy: 1, simulator: 0 },
      'o/web': { light: 0, heavy: 0, simulator: 1 },
    });
    assert.deepEqual(admission.repoLanes('elsewhere', 0), {});
  });
});

describe('priority lane', () => {
  test('a job held for a priority PR, and the PR\'s own job, are both waiting', () => {
    const t = now - 120;
    const { admission } = fresh([
      line({ ts: t, event: 'held', runner: 'r1', reason: '4 heavy job(s) already running, at the heavy limit of 4' }),
      line({ ts: t + 60, event: 'hold-reason', runner: 'r1', waited_s: 60, reason: 'a priority PR is next: app#12' }),
      line({ ts: t + 30, event: 'held', runner: 'r2', reason: 'an older job is waiting for the next heavy slot', priority: 'label', pr: '12' }),
      line({ ts: t, event: 'held', runner: 'r3', reason: 'x' }),
      line({ ts: t + 90, event: 'continued-hold', runner: 'r3', waited_s: 90, reason: 'x' }),
    ]);
    const byRunner = Object.fromEntries(admission.summary().waiting.map((w) => [w.runner, w]));
    assert.deepEqual(Object.keys(byRunner).sort(), ['r1', 'r2', 'r3'], 'a later hold line is still a wait');
    assert.equal(byRunner.r1.reason, 'a priority PR is next: app#12');
    assert.equal(byRunner.r1.yieldingToPriority, true);
    assert.equal(byRunner.r1.since, t * 1000, 'the wait began at the first hold, not the reason change');
    assert.equal(byRunner.r3.since, t * 1000);
    assert.deepEqual([byRunner.r2.priority, byRunner.r2.pr, byRunner.r2.yieldingToPriority], ['label', 12, false]);
    assert.equal(byRunner.r3.priority, null);
    assert.equal(admission.summary().last24h.held, 3, 'a reason change is not a second hold');
  });

  test('priority fields are stored as written, and absent on other lines', () => {
    const { admission } = fresh([
      line({ event: 'admitted', runner: 'r1', priority: 'starved' }),
      line({ event: 'admitted', runner: 'r2' }),
    ]);
    const rows = Object.fromEntries(admission.recent().map((r) => [r.runner, r]));
    assert.deepEqual([rows.r1.priority, rows.r1.pr], ['starved', null]);
    assert.deepEqual([rows.r2.priority, rows.r2.pr], [null, null]);
  });
});

// The newest row per runner and per host's mode is kept in memory and topped
// up from the rows added since, rather than asked of the whole table on every
// call: at 519,000 rows that GROUP BY held forge's event loop for 20-40 s under
// load (lib/admission.js). These pin that the cache answers exactly as the
// GROUP BY did, keeps up with new rows, and is not re-run once seeded.
describe('newest row per runner, kept in memory', () => {
  const GROUP_RUNNERS = `SELECT runner, event, host_id, lane, run_id FROM admission_events
    WHERE id IN (SELECT MAX(id) FROM admission_events WHERE runner IS NOT NULL GROUP BY host_id, runner)
    ORDER BY id`;
  const GROUP_MODES = `SELECT host_id, ts, mode, limit_n FROM admission_events
    WHERE id IN (SELECT MAX(id) FROM admission_events WHERE mode IS NOT NULL AND mode != ''
      AND host_id IS NOT NULL GROUP BY host_id) ORDER BY id`;

  // Counts every statement run through the store, by its SQL.
  function counting(db) {
    const runs = [];
    const wrapped = Object.create(db);
    wrapped.prepare = (sql) => {
      const st = db.prepare(sql);
      return {
        all: (...a) => { runs.push(sql); return st.all(...a); },
        get: (...a) => { runs.push(sql); return st.get(...a); },
        run: (...a) => { runs.push(sql); return st.run(...a); },
      };
    };
    return { db: wrapped, runs };
  }

  test('answers as the GROUP BY did, through new rows from this host and others', () => {
    const { db, log } = fresh();
    const admission = createAdmission({ db, logPath: log, warn: () => {}, hostId: 'here' });
    const check = () => {
      const expected = new Map(db.prepare(GROUP_RUNNERS).all()
        .filter((r) => (r.host_id ?? 'here') === 'here' && r.lane)
        .map((r) => [r.runner, r]));
      const got = admission.currentLanes();
      for (const [runner, r] of expected) {
        if (['admitted', 'timeout', 'observed', 'would-hold', 'held', 'continued-hold', 'hold-reason', 'promoted',
          'budget-spent'].includes(r.event)) {
          assert.equal(got.get(runner)?.lane, r.lane, `${runner}'s lane`);
          assert.equal(got.get(runner)?.run, r.run_id, `${runner}'s run`);
        } else {
          assert.equal(got.has(runner), false, `${runner} is idle`);
        }
      }
      const byHost = admission.summary().byHost;
      for (const r of db.prepare(GROUP_MODES).all()) {
        assert.deepEqual([byHost[r.host_id].mode, byHost[r.host_id].limit], [r.mode, r.limit_n], `${r.host_id}'s mode`);
      }
      assert.deepEqual(Object.keys(byHost).sort(), db.prepare(GROUP_MODES).all().map((r) => r.host_id).sort());
    };

    admission.ingestLines([
      line({ event: 'admitted', runner: 'r1', lane: 'heavy', run: '1' }),
      line({ event: 'held', runner: 'r2', lane: 'light', run: '2' }),
      line({ event: 'admitted', runner: 'r9', lane: 'heavy', run: '9', mode: 'observe', limit: 6 }),
    ], 'here');
    admission.ingestLines([line({ event: 'admitted', runner: 'r1', lane: 'light', run: '5', limit: 8 })], 'elsewhere');
    check();

    // After the first read: every one of these must show on the next.
    admission.ingestLines([
      line({ event: 'released', runner: 'r1', lane: 'heavy', run: '1', mode: '' }),
      line({ event: 'admitted', runner: 'r2', lane: 'light', run: '2', limit: 4 }),
      line({ event: 'held', runner: 'r3', lane: 'heavy', run: '3', limit: 4 }),
    ], 'here');
    check();
    assert.equal(admission.currentLanes().has('r1'), false, 'released: idle');
    assert.equal(admission.summary().byHost.here.limit, 4);

    admission.ingestLines([line({ event: 'held', runner: 'r1', lane: 'heavy', run: '6', mode: 'enforce', limit: 2 })], 'elsewhere');
    check();
    assert.equal(admission.summary().byHost.elsewhere.limit, 2);
    assert.deepEqual(admission.summary().waiting.map((w) => [w.host, w.runner]).sort(), [['elsewhere', 'r1'], ['here', 'r3']]);
  });

  test('a hold that arrives after the first summary is waiting on the next one', () => {
    const { db, log, admission } = fresh();
    writeFileSync(log, line({ event: 'admitted', runner: 'r1' }) + '\n');
    admission.ingest();
    assert.equal(admission.summary().waiting.length, 0);
    appendFileSync(log, line({ event: 'held', runner: 'r2', reason: 'at the limit of 1' }) + '\n');
    admission.ingest();
    assert.deepEqual(admission.summary().waiting.map((w) => w.runner), ['r2']);
    appendFileSync(log, line({ event: 'admitted', runner: 'r2' }) + '\n');
    admission.ingest();
    assert.deepEqual(admission.summary().waiting, [], 'and gone once it is let in');
    assert.ok(db);
  });

  test('the whole-table GROUP BY runs once per process, not on every read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-'));
    dirs.push(dir);
    const real = openDb(join(dir, 'test.db'));
    const { db, runs } = counting(real);
    const admission = createAdmission({ db, logPath: join(dir, 'none.ndjson'), warn: () => {}, hostId: 'here' });
    const ins = (o) => admission.ingestLines([line(o)], 'here');
    for (let i = 0; i < 50; i++) ins({ event: i % 2 ? 'released' : 'admitted', runner: `r${i % 7}`, lane: 'heavy' });

    const grouped = () => runs.filter((s) => /GROUP BY host_id(, runner)?\s*\)/.test(s)).length;
    admission.summary();
    admission.currentLanes();
    const seeded = grouped();
    assert.equal(seeded, 2, 'one seed for the runners, one for the modes');
    for (let i = 0; i < 20; i++) {
      ins({ event: 'held', runner: `r${i}`, lane: 'light' });
      admission.summary();
      admission.currentLanes();
    }
    assert.equal(grouped(), seeded, 'later reads only read the rows added since');
    assert.equal(admission.currentLanes().size, 20);
  });
});
