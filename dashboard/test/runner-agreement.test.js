// "Runner down" needs GitHub and the host to agree.
//
// 2026-11-24 ~02:30–03:08Z on ultra: GitHub's runner list called
// ultra-northwind-2..-5 `offline busy=false` while northwind-2's _diag logged
// "Successfully renew job" every minute and five northwind runs were building.
// `cockpit why northwind` read every queued run as "runner down (high); will not
// start on its own → Run health.sh --repair", wait_for_checks returned
// `pointless`, and the advice would have restarted runners in the middle of
// other sessions' jobs. At 22:00 EST the night cap then parked the same runners
// (launchd unloaded, `.drain` by=night-cap). Each case below is one of those
// readings, plus the ones that must still say runner-down.

import { test, describe, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { classifyQueueCause, CAUSES } from '../lib/queue-cause.js';
import { markGitHubDisagreement, ownLifeEvidence, deriveDrift, buildRunners } from '../lib/state.js';
import { buildFleetRunners } from '../lib/fleet.js';
import { computeVerdict, createVerdictTracker } from '../lib/verdict.js';
import { estimateQueue } from '../lib/eta.js';
import { decide } from '../lib/checks.js';
import { Alerts } from '../lib/alerts.js';
import { openDb } from '../lib/db.js';
import { makeRunner, makeActiveRun } from './fixtures/index.js';

const REPO = 'addisdev/northwind';
const ULTRA = '__local__';
const goodCapacity = { ok: true, reasons: [] };
const fullHost = { ok: false, reasons: ['35 job(s) already running, at the limit of 6 for adding more'] };
const ciLabels = ['self-hosted', 'macOS', 'ARM64', 'ci'];
const releaseLabels = ['self-hosted', 'macOS', 'ARM64', 'release'];

// A northwind runner on ultra as fleetd builds it, the way GitHub listed it
// that night: offline, not busy.
function northwind(suffix, patch = {}) {
  const name = `ultra-northwind${suffix ? `-${suffix}` : ''}`;
  return makeRunner({
    name,
    repo: REPO,
    dirName: `northwind${suffix ? `-${suffix}` : ''}`,
    hostId: ULTRA,
    hostName: 'ultra',
    labels: suffix === 'release' ? releaseLabels : ciLabels,
    extraLabels: [suffix === 'release' ? 'release' : 'ci'],
    ghStatus: 'offline',
    ghBusy: false,
    workingLocally: false,
    launchdState: 'running',
    drainState: null,
    drainBy: null,
    ...patch,
  });
}

// 02:59Z: four ci runners building (Runner.Worker up), the release runner idle.
function workingNight() {
  return [
    northwind('', { workingLocally: true }),
    northwind('2', { workingLocally: true }),
    northwind('3', { workingLocally: true }),
    northwind('4', { workingLocally: true }),
    northwind('5', { workingLocally: true }),
    northwind('release'),
  ];
}

// 03:08Z: the night cap has parked them. Parked runners keep their marker;
// two still finish the job they had (`draining`).
function parkedNight() {
  return [
    northwind('', { drainState: 'draining', drainBy: 'night-cap', workingLocally: true }),
    northwind('2', { drainState: 'drained', drainBy: 'night-cap', launchdState: 'not-loaded', rssMb: null, pid: null }),
    northwind('3', { drainState: 'drained', drainBy: 'night-cap', launchdState: 'not-loaded', rssMb: null, pid: null }),
    northwind('4', { drainState: 'draining', drainBy: 'night-cap', workingLocally: true }),
    northwind('5', { drainState: 'drained', drainBy: 'night-cap', launchdState: 'not-loaded', rssMb: null, pid: null }),
    northwind('release', { drainState: 'drained', drainBy: 'night-cap', launchdState: 'not-loaded', rssMb: null, pid: null }),
  ];
}

const nightCap = {
  active: true, until: '06:00', maxBusy: 2, window: '22:00-06:00', busy: 34, host: 'ultra', hostId: ULTRA,
  endsAt: Date.now() + 3 * 3600_000,
};

const queuedRun = (id = 1, name = 'ios-ci') => makeActiveRun({
  id, repo: REPO, workflowName: name, status: 'queued',
  createdAt: new Date(Date.now() - 40 * 60_000).toISOString(),
  startedAt: new Date(Date.now() - 40 * 60_000).toISOString(),
  jobs: [{ name: 'build', status: 'queued', labels: ciLabels }],
});

const classify = (runners, extra = {}) => classifyQueueCause({
  run: extra.run ?? queuedRun(), runners, capacity: extra.capacity ?? goodCapacity,
  runLabels: extra.runLabels ?? ciLabels, nightCap: extra.nightCap ?? null,
});

describe('GitHub says offline, the host shows the runner working', () => {
  test('busy locally is not runner-down: it is a full repo, with the disagreement as evidence', () => {
    const r = classify(workingNight());
    assert.notEqual(r.cause, CAUSES.RUNNER_DOWN);
    assert.equal(r.cause, CAUSES.REPO_CAPACITY);
    assert.match(r.evidence.join('\n'), /GitHub says ultra-northwind(-\d)? is offline; the host shows it running a job/);
    assert.doesNotMatch(r.recommended, /health\.sh --repair/);
  });

  test('before the window on a full host it reads host-saturation, as fleetd did at 02:56Z', () => {
    assert.equal(classify(workingNight(), { capacity: fullHost }).cause, CAUSES.HOST_SATURATION);
  });

  test('in the tick the night cap opens (03:00:36Z), it is the night cap, with its resume time', () => {
    const r = classify(workingNight(), { nightCap });
    assert.equal(r.cause, CAUSES.NIGHT_CAP);
    assert.match(r.recommended, /until 06:00/);
  });

  test('a job GitHub shows in progress on it, with its listener up, is evidence too', () => {
    const runners = [northwind('2')];
    const active = [{ id: 9, repo: REPO, status: 'in_progress', jobs: [{ status: 'in_progress', runnerName: 'ultra-northwind-2' }] }];
    assert.equal(markGitHubDisagreement(runners, active), 1);
    assert.equal(runners[0].ghDisagrees.working, true);
    assert.match(runners[0].ghDisagrees.reason, /job in progress on it/);
    // Busy, so the queued run waits for it rather than reading an idle runner.
    assert.equal(classify(runners).cause, CAUSES.REPO_CAPACITY);
  });

  test('an idle sibling on the same host is believed alive when its repo-mates disagree with GitHub', () => {
    // A release job only northwind-release can take, while GitHub's list calls
    // every northwind runner offline and the ci ones are visibly building.
    const runners = workingNight();
    markGitHubDisagreement(runners, []);
    const release = runners.find((r) => r.name === 'ultra-northwind-release');
    assert.equal(release.ghDisagrees.working, false);
    assert.match(release.ghDisagrees.reason, /GitHub's runner list is behind/);
    const r = classify(runners, { runLabels: releaseLabels, run: queuedRun(2, 'release') });
    assert.notEqual(r.cause, CAUSES.RUNNER_DOWN);
    assert.match(r.evidence.join('\n'), /GitHub says ultra-northwind-release is offline/);
  });

  test('the sibling rule stays on its host', () => {
    const runners = [northwind('2', { workingLocally: true }), northwind('release', { hostId: 'other-host' })];
    markGitHubDisagreement(runners, []);
    assert.equal(runners[1].ghDisagrees, undefined);
    assert.equal(classify(runners, { runLabels: releaseLabels }).cause, CAUSES.RUNNER_DOWN);
  });
});

describe('true runner-down still fires', () => {
  test('GitHub offline and the host shows nothing: runner-down', () => {
    const runners = [northwind('2'), northwind('3')];
    assert.equal(markGitHubDisagreement(runners, []), 0);
    const r = classify(runners);
    assert.equal(r.cause, CAUSES.RUNNER_DOWN);
    assert.match(r.evidence.join('\n'), /ultra-northwind-2 GitHub status: offline/);
  });

  test('launchd not running for an un-parked runner: runner-down, whatever the Worker says', () => {
    for (const launchdState of ['dead', 'not-loaded']) {
      const runners = [northwind('2', { launchdState, workingLocally: true })];
      assert.equal(ownLifeEvidence(runners[0]), null);
      assert.equal(classify(runners).cause, CAUSES.RUNNER_DOWN, launchdState);
    }
  });

  test('a job on a runner whose listener is gone is not evidence of life', () => {
    const runners = [northwind('2', { rssMb: null })];
    const active = [{ id: 9, repo: REPO, jobs: [{ status: 'in_progress', runnerName: 'ultra-northwind-2' }] }];
    assert.equal(markGitHubDisagreement(runners, active), 0);
    assert.equal(classify(runners).cause, CAUSES.RUNNER_DOWN);
  });

  test('a runner drained by hand is still runner-down', () => {
    const r = classify([northwind('2', { drainState: 'drained', drainBy: null, launchdState: 'not-loaded' })]);
    assert.equal(r.cause, CAUSES.RUNNER_DOWN);
  });

  test('GitHub unknown still abstains', () => {
    assert.equal(classify([northwind('2', { ghUnknown: true, workingLocally: true })]).cause, CAUSES.TELEMETRY_UNAVAILABLE);
  });
});

describe('parked by the night cap is not down', () => {
  test('every serving runner parked: the night cap, until its end', () => {
    const r = classify(parkedNight(), { nightCap });
    assert.equal(r.cause, CAUSES.NIGHT_CAP);
    assert.match(r.evidence.join('\n'), /ultra-northwind-2 is parked by the night cap until 06:00/);
    assert.match(r.recommended, /until 06:00/);
  });

  test('parked plus one GitHub calls offline and idle (the cap leaves those alone): still the night cap', () => {
    const runners = parkedNight();
    runners[2] = northwind('3');
    assert.equal(classify(runners, { nightCap }).cause, CAUSES.NIGHT_CAP);
  });

  test('parked runners, the window just ended and the resume not yet seen: still the night cap', () => {
    assert.equal(classify(parkedNight(), { nightCap: null }).cause, CAUSES.NIGHT_CAP);
  });

  test('its ETA is the end of the window, never "will not start"', () => {
    const eta = estimateQueue({
      queue: [{ id: 1, repo: REPO, workflowName: 'ios-ci', cause: CAUSES.NIGHT_CAP, queuedSinceMs: 60_000 }],
      active: [], nightCap,
      baselines: {
        p50: { byWorkflow: new Map(), byRepo: new Map(), fleet: { expectedMs: null, n: 0 } },
        p90: { byWorkflow: new Map(), byRepo: new Map(), fleet: { expectedMs: null, n: 0 } },
      },
    });
    assert.doesNotMatch(eta.get(1).basis, /will not start/);
    assert.ok(eta.get(1).etaStartMs);
  });
});

describe('drift, alerts and the verdict agree', () => {
  const dirs = [];
  let db;
  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-agreement-'));
    dirs.push(dir);
    db = openDb(join(dir, 'test.db'));
  });
  after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

  const alertsFor = (drift) => {
    const alerts = new Alerts({ db, config: { macos: false, webhook: null, offlineSettleMs: 0 }, log: () => {}, warn: () => {} });
    alerts.evaluate({ drift }, Date.now());
    return [...alerts.open.values()];
  };

  const driftFor = (runners, nc = null) => {
    const run = queuedRun();
    run.createdAt = run.startedAt = new Date(Date.now() - 40 * 60_000).toISOString();
    return deriveDrift({
      runners, elsewhere: [], active: [run], repos: [],
      classify: (x) => classifyQueueCause({ run: x, runners, capacity: goodCapacity, runLabels: ciLabels, nightCap: nc }),
    });
  };

  test('working runners GitHub calls offline raise no offline drift and no critical alert', () => {
    const runners = workingNight();
    markGitHubDisagreement(runners, []);
    const drift = driftFor(runners);
    assert.equal(drift.filter((d) => d.kind === 'offline').length, 0);
    assert.deepEqual(alertsFor(drift).filter((a) => a.severity === 'critical'), []);
  });

  test('parked runners raise no critical alert either', () => {
    const drift = driftFor(parkedNight(), nightCap);
    assert.deepEqual(drift.filter((d) => d.severity === 'critical'), []);
    assert.deepEqual(alertsFor(drift).filter((a) => a.severity === 'critical'), []);
  });

  test('runners both sides call down still raise the critical offline-host alert', () => {
    const runners = [northwind('2'), northwind('3'), northwind('4')];
    const drift = driftFor(runners);
    assert.equal(drift.filter((d) => d.kind === 'offline').length, 3);
    assert.ok(alertsFor(drift).some((a) => a.rule === 'offline-host' && a.severity === 'critical'));
  });

  test('the verdict reads them busy, names the disagreement, and opens no dead-service rung', () => {
    const runners = workingNight();
    markGitHubDisagreement(runners, []);
    const snapshot = { runners, fleetRunners: runners, active: [], drift: [], queue: [], hosts: [], admission: {} };
    const tracker = createVerdictTracker();
    const now = Date.now();
    tracker.observe(snapshot, {}, now);
    const r = tracker.observe(snapshot, {}, now + 10 * 60_000);
    assert.equal(r.runners.get('ultra-northwind-2').state, 'busy');
    assert.match(r.runners.get('ultra-northwind-2').detail, /GitHub says ultra-northwind-2 is offline/);
    assert.equal(r.runners.get('ultra-northwind-release').state, 'idle');
    assert.ok(!r.verdict.open.some((o) => o.id === 'dead-service'), r.verdict.open.map((o) => o.id).join(','));
  });

  test('the verdict still calls a runner both sides see as down offline', () => {
    const runners = [northwind('2')];
    const snapshot = { runners, fleetRunners: runners, active: [], drift: [], queue: [], hosts: [], admission: {} };
    const now = Date.now();
    const tracker = createVerdictTracker();
    tracker.observe(snapshot, {}, now);
    const r = tracker.observe(snapshot, {}, now + 10 * 60_000);
    assert.equal(r.runners.get('ultra-northwind-2').state, 'offline');
    assert.equal(r.verdict.id, 'dead-service');
  });

  test('computeVerdict without the tick\'s mark still trusts the Worker', () => {
    const runners = [northwind('2', { workingLocally: true })];
    const r = computeVerdict({ runners, fleetRunners: runners, active: [], drift: [], queue: [], hosts: [] }, {}, { now: Date.now() });
    assert.equal(r.runners.get('ultra-northwind-2').state, 'busy');
  });
});

describe('wait_for_checks', () => {
  const glance = (runners, queue) => ({
    verdict: { id: 'waiting', open: [] },
    runs: [{ id: 1, repo: REPO, workflow: 'ios-ci', status: 'queued', prNumber: 7 }],
    recent: [],
    queue,
    runners,
    nightCap: { mode: 'enforce', active: true, until: '06:00', maxBusy: 2, window: '22:00-06:00', busy: 10, host: 'ultra', held: [1] },
  });
  const nightRow = { id: 1, repo: REPO, workflow: 'ios-ci', cause: 'night-cap', etaBasis: 'held by the night cap until 06:00: the next job to finish on the host, or the end of the window' };

  test('a run the night cap holds is pending, not pointless', () => {
    const d = decide(glance([{ name: 'ultra-northwind-2', repo: REPO, state: 'draining' }], [nightRow]), { repo: REPO, pr: 7 });
    assert.equal(d.state, 'pending');
    assert.equal(d.heldBy, 'night-cap');
  });

  test('parked runners plus one GitHub calls offline: still pending under the night cap', () => {
    const d = decide(glance([
      { name: 'ultra-northwind-2', repo: REPO, state: 'draining' },
      { name: 'ultra-northwind-3', repo: REPO, state: 'offline' },
    ], [nightRow]), { repo: REPO, pr: 7 });
    assert.equal(d.state, 'pending');
    assert.equal(d.heldBy, 'night-cap');
  });

  test('a real runner-down is still pointless', () => {
    const g = glance([], [{ ...nightRow, cause: 'runner-down', etaBasis: 'runner-down: will not start on its own' }]);
    g.nightCap = null;
    assert.equal(decide(g, { repo: REPO, pr: 7 }).state, 'pointless');
  });
});

// The same night, live after the first fix: ultra's social runners still say
// addisdev/social in .runner, the repo is now addisdev/social-hub, and GitHub
// answers the runner list under both names. The night cap parked them (.drain
// by=night-cap), but social-hub's queued runs saw only the copies listed
// under the new name: no drain state, launchd "dead" guessed from `offline`.
// queue_events: 87 runner-down rows for social-hub 03:01–03:50Z while the
// same runs read night-cap under addisdev/social.
describe('a runner listed under its repo\'s old and new names', () => {
  const NEW = 'addisdev/social-hub';
  const OLD = 'addisdev/social';
  const gh = (name, id) => ({ id, name, status: 'offline', busy: false, labels: ciLabels.map((n) => ({ name: n })) });
  const dir = (name, dirName, patch = {}) => ({
    name, repo: OLD, dir: `/fleet/${dirName}`, dirName, launchdLabel: `actions.runner.addisdev-social.${name}`,
    drainState: 'drained', drainBy: 'night-cap', ...patch,
  });
  const build = (dirs, launchd = new Map(), workers = new Map()) => {
    const list = [gh('ultra-social', 11), gh('ultra-social-2', 12)];
    const { runners, elsewhere } = buildRunners({
      dirs,
      ghRunnersByRepo: new Map([[OLD, list], [NEW, list]]),
      launchd,
      processes: { listeners: new Map(), workers },
    });
    const fleet = buildFleetRunners(runners, elsewhere, new Map()).map((r) => (r.hostId ? r : { ...r, hostId: ULTRA }));
    return { runners, elsewhere, fleet };
  };
  const run = () => makeActiveRun({ id: 5, repo: NEW, workflowName: 'ci', status: 'queued', jobs: [{ status: 'queued', labels: ciLabels }] });

  test('the copy under the new name carries the parked state, so it reads night-cap', () => {
    const { elsewhere, fleet } = build([dir('ultra-social', 'social'), dir('ultra-social-2', 'social-2')]);
    assert.equal(elsewhere.length, 2);
    assert.equal(elsewhere[0].sameAs, 'ultra-social');
    const copy = fleet.find((r) => r.repo === NEW && r.name === 'ultra-social');
    assert.equal(copy.drainState, 'drained');
    assert.equal(copy.drainBy, 'night-cap');
    assert.equal(copy.launchdState, 'not-loaded');
    const r = classifyQueueCause({ run: run(), runners: fleet, capacity: goodCapacity, runLabels: ciLabels, nightCap });
    assert.equal(r.cause, CAUSES.NIGHT_CAP);
    assert.match(r.evidence.join('\n'), /ultra-social is parked by the night cap until 06:00/);
  });

  test('a working copy is busy, not runner-down', () => {
    const { fleet } = build(
      [dir('ultra-social', 'social', { drainState: null, drainBy: null }), dir('ultra-social-2', 'social-2', { drainState: null, drainBy: null })],
      new Map([['actions.runner.addisdev-social.ultra-social', { pid: 10 }], ['actions.runner.addisdev-social.ultra-social-2', { pid: 11 }]]),
      new Map([['/fleet/social', { pid: 20 }], ['/fleet/social-2', { pid: 21 }]]),
    );
    const r = classifyQueueCause({ run: run(), runners: fleet, capacity: goodCapacity, runLabels: ciLabels });
    assert.equal(r.cause, CAUSES.REPO_CAPACITY);
  });

  test('un-parked and not loaded is still runner-down under either name', () => {
    const { fleet } = build([dir('ultra-social', 'social', { drainState: null, drainBy: null }), dir('ultra-social-2', 'social-2', { drainState: null, drainBy: null })]);
    const r = classifyQueueCause({ run: run(), runners: fleet, capacity: goodCapacity, runLabels: ciLabels, nightCap });
    assert.equal(r.cause, CAUSES.RUNNER_DOWN);
  });

  test('a runner of the same name on another machine (different id) keeps GitHub\'s word', () => {
    const { runners, elsewhere } = buildRunners({
      dirs: [dir('ultra-social', 'social')],
      ghRunnersByRepo: new Map([[OLD, [gh('ultra-social', 11)]], [NEW, [gh('ultra-social', 99)]]]),
      launchd: new Map(),
      processes: { listeners: new Map(), workers: new Map() },
    });
    assert.equal(runners.length, 1);
    assert.equal(elsewhere[0].sameAs, undefined);
    assert.equal(elsewhere[0].local, undefined);
  });

  // forge, 2026-12-06: repo runner ids are counted per repo. litware-mac (id
  // 24 in addisdev/litware) took forge-acme-site's directory, launchd
  // job and pid because that runner is id 24 in addisdev/acme-site.
  test('the same id in another repo under another name is another runner', () => {
    const site = { name: 'forge-acme-site', repo: 'addisdev/acme-site', dir: '/fleet/acme-site', dirName: 'acme-site', launchdLabel: 'actions.runner.addisdev-acme-site.forge-acme-site' };
    const { runners, elsewhere } = buildRunners({
      dirs: [site],
      ghRunnersByRepo: new Map([
        ['addisdev/acme-site', [{ ...gh('forge-acme-site', 24), status: 'online' }]],
        ['addisdev/litware', [gh('litware-mac', 24)]],
      ]),
      launchd: new Map([[site.launchdLabel, { pid: 9360 }]]),
      processes: { listeners: new Map(), workers: new Map() },
    });
    assert.equal(runners.length, 1);
    assert.equal(elsewhere.length, 1);
    assert.equal(elsewhere[0].sameAs, undefined);
    assert.equal(elsewhere[0].local, undefined);
    const mac = buildFleetRunners(runners, elsewhere, new Map()).find((r) => r.name === 'litware-mac');
    assert.equal(mac.dirName, 'litware-mac');
    assert.equal(mac.pid, null);
    assert.equal(mac.unattributed, true);
  });
});
