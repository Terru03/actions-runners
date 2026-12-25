// The verdict ladder, checked against the incidents that wrote it.
//
// Each scenario in fixtures/scenarios.js reproduces a real failure on a real
// fleet. If a change makes the 09-29 disk-floor freeze read as anything but
// "disk floor", this is where it fails — before an operator reads "load" at
// 2 a.m. and waits for a queue that will never move.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  computeVerdict, createVerdictTracker, buildGlance, loadFailureFacts, parseDiskHold, LADDER, GLANCE_SCHEMA,
  RUNNER_STATES, NOT_YOUR_CODE,
} from '../lib/verdict.js';
import { heldSeconds, classifyCancelled, HOLD_BLAME_MIN_S, FAILURE_CLASSES } from '../lib/failures.js';
import { openDb } from '../lib/db.js';
import { SCENARIOS, LIVE_TS } from './fixtures/scenarios.js';

const run = (name) => {
  const s = SCENARIOS[name]();
  return { s, r: computeVerdict(s.snapshot, s.facts, { now: s.now, floorGb: s.floorGb ?? 40 }) };
};

describe('every scenario lands on its rung', () => {
  for (const name of Object.keys(SCENARIOS)) {
    test(name, () => {
      const { s, r } = run(name);
      assert.equal(r.verdict.id, s.expect, `${name}: ${r.verdict.title} — ${r.verdict.sentence}`);
      assert.equal(r.verdict.rung, LADDER.findIndex((l) => l.id === s.expect));
      assert.ok(r.verdict.sentence, 'every verdict says something in words');
      assert.ok(r.verdict.next?.label, 'every verdict names one next move');
      if (s.runner) {
        const [name2, state] = s.runner;
        assert.equal(r.runners.get(name2)?.state, state, `${name2} state`);
      }
      for (const x of r.runners.values()) assert.ok(RUNNER_STATES.includes(x.state), x.state);
    });
  }
});

describe('precedence', () => {
  test('a disk-floor hold outranks the dead service and queue it causes', () => {
    const disk = SCENARIOS.diskHold();
    const dead = SCENARIOS.dead();
    disk.snapshot.drift = dead.snapshot.drift;
    disk.snapshot.queue = dead.snapshot.queue;
    const r = computeVerdict(disk.snapshot, disk.facts, { now: disk.now, floorGb: 40 });
    assert.equal(r.verdict.id, 'disk-floor');
    assert.deepEqual(r.verdict.open.map((o) => o.id), ['disk-floor', 'dead-service']);
  });

  test('every open rung is listed in ladder order', () => {
    const s = SCENARIOS.saturated();
    s.facts.account = SCENARIOS.accountBlocked().facts.account;
    s.snapshot.drift = SCENARIOS.drift().snapshot.drift;
    const r = computeVerdict(s.snapshot, s.facts, { now: s.now });
    const ids = r.verdict.open.map((o) => o.id);
    assert.deepEqual(ids, [...ids].sort((a, b) => LADDER.findIndex((l) => l.id === a) - LADDER.findIndex((l) => l.id === b)));
    assert.equal(ids[0], 'saturated');
    assert.ok(ids.includes('account-blocked') && ids.includes('config-drift'));
  });

  test('a queue alongside a real fault does not soften the verdict', () => {
    const s = SCENARIOS.dead();
    s.snapshot.queue.push({ ...SCENARIOS.waiting().snapshot.queue[0], id: 99 });
    const r = computeVerdict(s.snapshot, s.facts, { now: s.now });
    assert.equal(r.verdict.id, 'dead-service');
  });
});

// forge, 2026-12-06: two GitHub-only registrations (no runner directory on the
// coordinator, no agent), stamped as the coordinator's, opened dead-service on
// the primary 18 times and woke ultra's whole overflow tier each time.
describe('a GitHub-only registration offline', () => {
  const ghOnly = (extra = {}) => ({
    name: 'OLDMAC01-woodgrove-suite', repo: 'acme/woodgrove-suite', launchdState: 'dead', drainState: null,
    registered: true, ghUnknown: false, ghStatus: 'offline', ghBusy: false, workingLocally: false,
    labels: ['self-hosted', 'macOS', 'woodgrove-suite'], hostId: null, unattributed: true, ...extra,
  });
  const after = (snapshot, now) => {
    const t = createVerdictTracker();
    t.observe(snapshot, {}, now - 60 * 60_000);
    return t.observe(snapshot, {}, now);
  };

  test('is not a dead service, however long it stays offline', () => {
    const s = SCENARIOS.quiet();
    s.snapshot.fleetRunners = [...(s.snapshot.fleetRunners ?? []), ghOnly()];
    const r = after(s.snapshot, s.now);
    assert.ok(!r.verdict.open.some((o) => o.id === 'dead-service'), r.verdict.open.map((o) => o.id).join(','));
    const st = r.runners.get('OLDMAC01-woodgrove-suite');
    assert.equal(st.state, 'offline');
    assert.equal(st.unattributed, true);
    assert.match(st.detail, /machine the fleet does not watch/);
  });

  test('even when it was stamped with the coordinator\'s host id', () => {
    const s = SCENARIOS.quiet();
    s.snapshot.fleetRunners = [...(s.snapshot.fleetRunners ?? []), ghOnly({ hostId: 'forge' })];
    const r = after(s.snapshot, s.now);
    assert.ok(!r.verdict.open.some((o) => o.id === 'dead-service'));
  });

  test('a runner that lives on the host and died still opens it', () => {
    const s = SCENARIOS.quiet();
    s.snapshot.fleetRunners = [...(s.snapshot.fleetRunners ?? []), ghOnly({ name: 'forge-woodgrove-suite', unattributed: false, hostId: 'forge' })];
    const r = after(s.snapshot, s.now);
    assert.equal(r.verdict.id, 'dead-service');
  });
});

describe('what does not count', () => {
  test('one lost job is a blip, not saturation', () => {
    const s = SCENARIOS.saturated();
    s.facts.runnerLost = s.facts.runnerLost.slice(0, 1);
    const r = computeVerdict(s.snapshot, s.facts, { now: s.now });
    assert.notEqual(r.verdict.id, 'saturated');
    assert.equal(r.runners.get('build-host-comet-web').lostAt, s.facts.runnerLost[0].at);
  });

  test('a run held by the headroom gate is waiting, not saturation', () => {
    // Seen live: memory pressure "warning" is this host's normal, so the gate
    // refuses additions most of the day and a queued run reads host-saturation.
    const s = SCENARIOS.quiet();
    s.snapshot.queue = [{ ...SCENARIOS.waiting().snapshot.queue[0], cause: 'host-saturation', confidence: 'high' }];
    assert.equal(computeVerdict(s.snapshot, s.facts, { now: s.now }).verdict.id, 'waiting');
  });

  test('warning memory pressure alone is not saturation', () => {
    const s = SCENARIOS.quiet();
    s.snapshot.host.memPressure = 'warning';
    assert.equal(computeVerdict(s.snapshot, s.facts, { now: s.now }).verdict.id, 'clear');
  });

  test('an account block names the refused repos, not the quota ones', () => {
    const s = SCENARIOS.accountBlocked();
    s.facts.account = { ...s.facts.account, quota: 2, repos: ['acme/ion', 'acme/vault', 'acme/watchtower'], blockedRepos: ['acme/ion', 'acme/watchtower'] };
    const f = computeVerdict(s.snapshot, s.facts, { now: s.now }).verdict.open.find((o) => o.id === 'account-blocked');
    assert.deepEqual(f.repos, ['acme/ion', 'acme/watchtower']);
    assert.equal(f.title, 'GitHub is refusing jobs on 2 repos');
  });

  test('an account block older than the window has left the glance', () => {
    const s = SCENARIOS.accountBlocked();
    s.facts.account.lastAt = s.now - 7 * 60 * 60 * 1000;
    assert.equal(computeVerdict(s.snapshot, s.facts, { now: s.now }).verdict.id, 'clear');
  });

  test('disk under the floor with admission off holds nothing', () => {
    const s = SCENARIOS.diskBelowIdle();
    s.snapshot.admission.mode = 'observe';
    assert.equal(computeVerdict(s.snapshot, s.facts, { now: s.now, floorGb: 40 }).verdict.id, 'clear');
  });

  test('a slot hold is waiting, not a fault', () => {
    const s = SCENARIOS.quiet();
    s.snapshot.admission.waiting = [{
      runner: 'build-host-comet-web', repo: 'acme/comet-web', since: Math.floor(s.now / 1000) - 60,
      reason: '2 job(s) already running, at the limit of 2', busy: 2, limit: 2,
    }];
    const r = computeVerdict(s.snapshot, s.facts, { now: s.now, floorGb: 40 });
    assert.equal(r.verdict.id, 'waiting');
    assert.equal(r.runners.get('build-host-comet-web').state, 'held-slot');
  });

  test('a priority hold says so, on the PR\'s job and on the jobs it is ahead of', () => {
    const s = SCENARIOS.quiet();
    const since = Math.floor(s.now / 1000) - 60;
    s.snapshot.admission.waiting = [
      { runner: 'build-host-comet-web', repo: 'acme/comet-web', since, priority: 'label', pr: 12,
        reason: '4 heavy job(s) already running, at the heavy limit of 4', busy: 4, limit: 16 },
      { runner: 'build-host-ember-ios', repo: 'acme/ember-ios', since,
        reason: 'a priority PR is next: comet-web#12', busy: 4, limit: 16 },
    ];
    const r = computeVerdict(s.snapshot, s.facts, { now: s.now, floorGb: 40 });
    assert.equal(r.verdict.id, 'waiting');
    assert.equal(r.runners.get('build-host-comet-web').detail,
      'held (priority PR #12): 4 heavy job(s) already running, at the heavy limit of 4');
    assert.equal(r.runners.get('build-host-ember-ios').detail, 'held: a priority PR is next: comet-web#12');
  });

  test('once disk is freed, a job held at 38 GB is waiting for a slot, not disk-held', () => {
    // Seen live 2026-09-30: after cleanup took the host to 46.8 GB, two jobs
    // still carried "38 GB disk free, below the 40 GB floor" from when their
    // hold began, and the verdict stayed on disk-floor.
    const s = SCENARIOS.diskHold();
    s.snapshot.host.diskFreeGb = 46.8;
    const r = computeVerdict(s.snapshot, s.facts, { now: s.now, floorGb: 40 });
    assert.equal(r.verdict.id, 'waiting');
    assert.equal(r.runners.get('build-host-comet-web').state, 'held-slot');
  });

  test('a standby host\'s disk hold is judged by that host\'s disk, not the coordinator\'s', () => {
    // Seen live 2026-10-15: ultra at 97 GB under its own 100 GB floor held every
    // job, while runner-host (the coordinator) had 107 GB, so the hold read
    // "waiting for a slot (disk freed)" and the fleet read all clear.
    const s = SCENARIOS.diskHold();
    s.snapshot.host.diskFreeGb = 107;
    s.snapshot.hosts = [
      { id: 'build-host', name: 'build-host', local: true, host: s.snapshot.host },
      { id: 'studio', name: 'studio', host: { diskFreeGb: 96.5 } },
    ];
    s.snapshot.admission.waiting = s.snapshot.admission.waiting.map((w) => ({
      ...w, host: 'studio', reason: '96 GB disk free, below the 100 GB floor',
    }));
    const r = computeVerdict(s.snapshot, s.facts, { now: s.now, floorGb: 40 });
    assert.equal(r.verdict.id, 'disk-floor');
    assert.deepEqual(r.verdict.open[0].hosts, ['studio']);
    assert.ok(r.verdict.open[0].evidence.includes('studio: 96.5 GB free, floor 100 GB'), r.verdict.open[0].evidence.join(' | '));
    // Once the standby host itself has room, it is a slot wait like any other.
    s.snapshot.hosts[1].host.diskFreeGb = 104;
    assert.equal(computeVerdict(s.snapshot, s.facts, { now: s.now, floorGb: 40 }).verdict.id, 'waiting');
  });

  test('a public repo queued for GitHub-hosted runners is waiting, not drift; a private one is drift', () => {
    const s = SCENARIOS.quiet();
    const q = { ...SCENARIOS.waiting().snapshot.queue[0], repo: 'acme/public-tool', cause: 'github-hosted', confidence: 'high' };
    s.snapshot.queue = [q];
    s.snapshot.repos = [...s.snapshot.repos, { fullName: 'acme/public-tool', private: false, hasRunner: false, workflows: 2 }];
    assert.equal(computeVerdict(s.snapshot, s.facts, { now: s.now }).verdict.id, 'waiting');
    s.snapshot.repos.at(-1).private = true;
    assert.equal(computeVerdict(s.snapshot, s.facts, { now: s.now }).verdict.id, 'config-drift');
  });

  test('a held job is not counted as running, even though GitHub calls it in progress', () => {
    const s = SCENARIOS.quiet();
    s.snapshot.active = [{
      id: 7, repo: 'acme/ember-ios', workflowName: 'ios-ci', status: 'in_progress',
      jobs: [{ status: 'in_progress', runnerName: 'build-host-ember-ios', name: 'test', startedAt: new Date(s.now - 60000).toISOString() }],
    }];
    s.snapshot.admission.waiting = [{
      runner: 'build-host-ember-ios', repo: 'acme/ember-ios', since: Math.floor(s.now / 1000) - 60,
      reason: '2 job(s) already running, at the limit of 2', busy: 2, limit: 2,
    }];
    const r = computeVerdict(s.snapshot, s.facts, { now: s.now, floorGb: 40 });
    assert.equal(r.runners.get('build-host-ember-ios').state, 'held-slot');
    assert.equal(r.counts.running, 0);
    assert.equal(r.counts.held, 1);
    assert.match(r.verdict.sentence, /^0 running, 1 waiting for an admission slot/);
  });

  test('a held row older than the slot TTL is a dead hook, not a wait', () => {
    const s = SCENARIOS.diskHold();
    for (const w of s.snapshot.admission.waiting) w.since -= 7 * 3600;
    s.snapshot.host.diskFreeGb = 80;
    s.snapshot.hosts[0].host.diskFreeGb = 80;
    assert.equal(computeVerdict(s.snapshot, s.facts, { now: s.now, floorGb: 40 }).verdict.id, 'clear');
  });

  test('a partial collector failure is noted, not promoted to unknown', () => {
    const s = SCENARIOS.quiet();
    s.snapshot.collector.lastError = 'acme/ion: 502';
    s.snapshot.collector.failedRepos = 1;
    const r = computeVerdict(s.snapshot, s.facts, { now: s.now });
    assert.equal(r.verdict.id, 'clear');
    assert.match(r.verdict.evidence.join(' '), /1 repo could not be read/);
  });
});

describe('a coordinator listed twice', () => {
  test('its own stale self-record is not a host that went down', () => {
    const s = SCENARIOS.quiet();
    s.snapshot.hosts.push({ ...s.snapshot.hosts[0], local: false, stale: true, staleForMs: 6 * 60 * 1000 });
    const r = computeVerdict(s.snapshot, s.facts, { now: s.now });
    assert.equal(r.verdict.id, 'clear');
    const g = buildGlance(s.snapshot, r, { now: s.now, localHostId: 'build-host' });
    assert.equal(g.hosts.filter((h) => h.id === s.snapshot.hosts[0].id).length, 1);
  });
});

describe('the offline tracker', () => {
  test('offline under five minutes is settling, then becomes a dead service', () => {
    const s = SCENARIOS.quiet();
    const snap = s.snapshot;
    for (const list of [snap.runners, snap.fleetRunners]) {
      Object.assign(list.find((r) => r.name === 'build-host-ember-web'), { ghStatus: 'offline' });
    }
    const tracker = createVerdictTracker();
    const first = tracker.observe(snap, s.facts, s.now);
    assert.equal(first.runners.get('build-host-ember-web').state, 'settling');
    assert.equal(first.verdict.id, 'clear');
    const later = tracker.observe(snap, s.facts, s.now + 6 * 60 * 1000);
    assert.equal(later.runners.get('build-host-ember-web').state, 'offline');
    assert.equal(later.verdict.id, 'dead-service');
  });

  test('coming back online resets the clock', () => {
    const s = SCENARIOS.quiet();
    const snap = s.snapshot;
    const set = (status) => {
      for (const list of [snap.runners, snap.fleetRunners]) {
        list.find((r) => r.name === 'build-host-ember-web').ghStatus = status;
      }
    };
    const tracker = createVerdictTracker();
    set('offline'); tracker.observe(snap, s.facts, s.now);
    set('online'); tracker.observe(snap, s.facts, s.now + 2 * 60 * 1000);
    set('offline');
    const r = tracker.observe(snap, s.facts, s.now + 6 * 60 * 1000);
    assert.equal(r.runners.get('build-host-ember-web').state, 'settling');
  });
});

describe('parseDiskHold', () => {
  test('reads the hook\'s own wording', () => {
    assert.deepEqual(parseDiskHold('36 GB disk free, below the 40 GB floor'), { freeGb: 36, floorGb: 40 });
    assert.equal(parseDiskHold('2 job(s) already running, at the limit of 2'), null);
    assert.equal(parseDiskHold(null), null);
  });
});

describe('the glance payload', () => {
  const glanceOf = (name) => {
    const { s, r } = run(name);
    return buildGlance(s.snapshot, r, { now: s.now, staleMs: 240000, floorGb: 40, localHostId: 'build-host' });
  };

  test('carries the schema, the verdict, and every runner', () => {
    const g = glanceOf('live');
    assert.equal(g.schema, GLANCE_SCHEMA);
    assert.equal(g.verdict.id, 'account-blocked');
    assert.equal(g.runners.length, 54);
    assert.equal(g.stale, false);
  });

  test('runners registered on another machine get their own lane', () => {
    const g = glanceOf('live');
    const mini = g.hosts.find((h) => h.id === 'elsewhere:mini');
    assert.ok(mini, JSON.stringify(g.hosts.map((h) => h.id)));
    assert.equal(mini.ghOnly, true);
    assert.equal(g.runners.filter((r) => r.host === 'elsewhere:mini').length, 6);
    assert.equal(g.runners.filter((r) => r.host === 'build-host').length, 48);
  });

  test('the local host lane carries the disk floor', () => {
    const g = glanceOf('diskHold');
    const local = g.hosts.find((h) => h.local);
    assert.equal(local.vitals.diskFloorGb, 40);
    assert.equal(local.vitals.diskFreeGb, 36.6);
  });

  test('carries active runs and the last two hours of finished ones, compact', () => {
    const g = glanceOf('live');
    assert.ok(Array.isArray(g.runs) && Array.isArray(g.recent));
    assert.ok(g.runs.every((r) => r.id && r.repo && r.status));
    assert.ok(g.recent.every((r) => r.conclusion));
    assert.ok((g.runs.find((r) => r.status === 'in_progress')?.sha?.length ?? 0) >= 7);
  });

  test("a PR run carries the PR's head commit, so a wait judges the head", () => {
    const { s, r } = run('live');
    const active = s.snapshot.active ?? [];
    assert.ok(active.length > 0);
    const snapshot = { ...s.snapshot, active: [{ ...active[0], prNumber: 79, prHeadSha: '16c0536773bcd1c6cb6a' }, ...active.slice(1)] };
    const g = buildGlance(snapshot, r, { now: s.now, staleMs: 240000, floorGb: 40, localHostId: 'build-host' });
    assert.equal(g.runs.find((x) => x.id === active[0].id).prHead, '16c0536773bc');
    assert.ok(g.runs.slice(1).every((x) => x.prHead === undefined || x.prHead === null));
  });

  test('is small enough to stream every tick over a phone link', () => {
    const bytes = Buffer.byteLength(JSON.stringify(glanceOf('live')));
    assert.ok(bytes < 16 * 1024, `${bytes} bytes`);
  });

  test('recent failures carry whether the code is to blame', () => {
    const { s, r } = run('saturated');
    const g = buildGlance(s.snapshot, r, { now: s.now, failures: s.facts.recentFailures });
    assert.deepEqual(g.failures.map((f) => [f.cls, f.notYourCode]), [['runner-lost', true], ['job-failed', false]]);
  });

  test('posture carries risks and unchecked items, never the passing ones', () => {
    const { s, r } = run('quiet');
    const posture = { checkedAt: s.now, items: [
      { id: 'spotlight', title: 'Spotlight indexing', ok: null, detail: 'mdfind did not answer' },
      { id: 'auto-login', title: 'No auto-login', ok: false },
      { id: 'sleep', title: 'Does not sleep', ok: true },
    ] };
    const g = buildGlance(s.snapshot, r, { now: s.now, posture });
    assert.deepEqual(g.posture.items.map((i) => [i.id, i.ok ?? null]), [['spotlight', null], ['auto-login', false]]);
  });

  test('a snapshot older than the stale window says so', () => {
    const { s, r } = run('quiet');
    const g = buildGlance(s.snapshot, r, { now: s.now + 300000, staleMs: 240000 });
    assert.equal(g.stale, true);
  });
});

describe('loadFailureFacts', () => {
  test('reads runner-lost and account classes from the jobs table', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-verdict-'));
    try {
      const db = openDb(join(dir, 't.db'));
      const now = LIVE_TS;
      const iso = (m) => new Date(now - m * 60000).toISOString();
      const ins = db.prepare(`INSERT INTO jobs (id, run_id, repo, name, status, conclusion, started_at, completed_at,
        runner_name, failure_class) VALUES (?,?,?,?,?,?,?,?,?,?)`);
      ins.run(1, 1, 'acme/a', 'j', 'completed', 'failure', iso(20), iso(10), 'build-host-a', 'runner-lost');
      ins.run(2, 2, 'acme/a', 'j', 'completed', 'failure', iso(200), iso(190), 'build-host-a', 'runner-lost');
      ins.run(3, 3, 'acme/b', 'j', 'completed', 'failure', iso(30), iso(29), null, 'account-blocked');
      ins.run(4, 4, 'acme/c', 'j', 'completed', 'failure', iso(60), iso(59), null, 'account-quota');
      const f = loadFailureFacts(db, now);
      assert.equal(f.runnerLost.length, 1);
      assert.equal(f.runnerLost[0].runner, 'build-host-a');
      assert.equal(f.account.blocked, 1);
      assert.equal(f.account.quota, 1);
      assert.deepEqual(f.account.repos, ['acme/b', 'acme/c']);
      assert.deepEqual(f.account.blockedRepos, ['acme/b'], 'a storage quota is not a refusal');
      assert.equal(f.account.lastAt, Date.parse(iso(29)));
      assert.deepEqual(f.recentFailures.map((x) => x.cls).sort(), ['account-blocked', 'account-quota', 'runner-lost']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A product PR, 2026-10-16: release-check passed every step, then was
  // cancelled at 30m26s for timeout-minutes after a 26 min admission hold.
  // GitHub concludes such a job `cancelled`, which this query used to skip.
  test('a timeout after an admission hold is listed, and is not your code', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-verdict-'));
    try {
      const db = openDb(join(dir, 't.db'));
      const now = LIVE_TS;
      const iso = (m) => new Date(now - m * 60000).toISOString();
      const ins = db.prepare(`INSERT INTO jobs (id, run_id, repo, name, status, conclusion, started_at, completed_at,
        runner_name, failure_class) VALUES (?,?,?,?,?,?,?,?,?,?)`);
      ins.run(1, 9, 'acme/a', 'release-check', 'completed', 'cancelled', iso(40), iso(10), 'host-a-2', 'admission-hold');
      // Superseded by a newer push: cancelled, no class, not a failure.
      ins.run(2, 8, 'acme/a', 'words', 'completed', 'cancelled', iso(30), iso(28), 'host-a-2', null);
      const f = loadFailureFacts(db, now);
      assert.deepEqual(f.recentFailures.map((x) => [x.runId, x.cls]), [[9, 'admission-hold']]);
      assert.ok(NOT_YOUR_CODE.includes('admission-hold'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // agents run 47752325867 attempt 3, 2026-12-07: kit-library held 25.5 min
  // and cancelled at 30 with its steps passed, then `gate` failed for it. The
  // gate ended last, so the run used to read job-failed: the code's.
  test('a gate that failed only for a held job does not make the run the code\'s', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-verdict-'));
    try {
      const db = openDb(join(dir, 't.db'));
      const now = LIVE_TS;
      const iso = (m) => new Date(now - m * 60000).toISOString();
      db.prepare('INSERT INTO runs (id, repo, workflow_name, status, conclusion, run_started_at) VALUES (?,?,?,?,?,?)')
        .run(47752325867, 'addisdev/bots', 'ci', 'completed', 'failure', iso(35));
      const ins = db.prepare(`INSERT INTO jobs (id, run_id, repo, name, status, conclusion, started_at, completed_at,
        runner_name, failure_class, hold_s, work_passed) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
      // Attempt 1, hours earlier: before this attempt began, so not this result.
      ins.run(1, 47752325867, 'addisdev/bots', 'kit-library', 'completed', 'cancelled', iso(100), iso(70), 'forge-bots-2', 'admission-hold', 1472, 0);
      ins.run(2, 47752325867, 'addisdev/bots', 'kit-library', 'completed', 'cancelled', iso(31), iso(1.1), 'forge-bots-4', 'admission-hold', 1535, 1);
      ins.run(3, 47752325867, 'addisdev/bots', 'gate', 'completed', 'failure', iso(1.05), iso(1), 'forge-bots-3', 'job-failed', null, null);
      const f = loadFailureFacts(db, now);
      assert.equal(f.recentFailures.length, 1);
      const r = f.recentFailures[0];
      assert.deepEqual([r.cls, r.heldS, r.workPassed, r.runner], ['admission-hold', 1535, true, 'forge-bots-4']);
      const { s: sc, r: rv } = run('quiet');
      const row = buildGlance(sc.snapshot, rv, { now: sc.now, failures: f.recentFailures }).failures[0];
      assert.deepEqual([row.cls, row.notYourCode, row.heldS, row.workPassed], ['admission-hold', true, 1535, true]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('held-timeout classification (lib/failures.js)', () => {
  const T0 = Date.UTC(2026, 9, 16, 10, 24, 54);
  const job = { runner_name: 'host-app-2', started_at: new Date(T0).toISOString(), completed_at: new Date(T0 + 1826 * 1000).toISOString() };
  const ev = (dt, event, waited = 0, runner = 'host-app-2') => ({ ts: Math.round(T0 / 1000) + dt, event, runner, waited_s: waited });
  const TIMEOUT = ['The job has exceeded the maximum execution time of 30m0s'];

  test('heldSeconds takes the closing event\'s total', () => {
    assert.equal(heldSeconds([ev(36, 'held'), ev(630, 'continued-hold', 600), ev(1556, 'admitted', 1520)], job), 1520);
  });

  test('heldSeconds: held to the end when the job was cancelled before any closing event', () => {
    assert.equal(heldSeconds([ev(36, 'held'), ev(636, 'continued-hold', 600)], job), 1790);
    // As fleetd reads them: admission_events.ts is in milliseconds.
    const ms = (e) => ({ ...e, ts: e.ts * 1000 });
    assert.equal(heldSeconds([ev(36, 'held'), ev(630, 'continued-hold', 600), ev(1556, 'admitted', 1520)].map(ms), job), 1520);
  });

  test('heldSeconds ignores other runners, other attempts and runs with no hold', () => {
    assert.equal(heldSeconds([ev(36, 'held', 0, 'host-app'), ev(900, 'admitted', 864, 'host-app')], job), 0);
    assert.equal(heldSeconds([ev(-4000, 'held'), ev(-3000, 'admitted', 1000)], job), 0);
    assert.equal(heldSeconds([ev(10, 'admitted', 0)], job), 0);
  });

  test('a timeout after a hold is admission-hold; a short hold or no timeout is not', () => {
    assert.equal(classifyCancelled(TIMEOUT, 1520), 'admission-hold');
    assert.equal(classifyCancelled(TIMEOUT, HOLD_BLAME_MIN_S - 1), null, 'a 4 min job that timed out after a 1 min hold is its own');
    assert.equal(classifyCancelled(['Canceling since a higher priority waiting request for product-ci-refs/heads/main exists'], 900), null);
    assert.equal(classifyCancelled([], 900), null);
  });

  test('the class has a label and blames the host', () => {
    assert.equal(FAILURE_CLASSES['admission-hold'].blame, 'host');
  });
});
