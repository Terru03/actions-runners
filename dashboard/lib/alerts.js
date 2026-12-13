// Alerts — being told, instead of watching.
//
// The rules mostly do not invent new conditions. Drift already computes the
// states where launchd and GitHub disagree, so the alert engine consumes that
// rather than reimplementing it; what it adds is the part drift has no opinion
// about: *when* a condition deserves to interrupt someone.
//
// Three things make that difference:
//
//   TRANSITIONS, NOT LEVELS. An alert fires when a condition opens and again
//   when it closes. A rule evaluated every 15 seconds that notified every time
//   it was true would send 240 notifications an hour for one dead runner, and
//   the second one would already be ignored.
//
//   SUSTAIN WINDOWS. Disk and swap cross their thresholds constantly during a
//   build and come straight back. A threshold alone measures the sample; a
//   threshold plus a duration measures the problem.
//
//   A STORM GUARD. If a host reboots, every runner is briefly down at once.
//   Sixteen notifications is not sixteen times as useful as one that says
//   sixteen.
//
// Deliberately absent: a load-average rule. Measured on this host, a single
// ordinary Xcode build drives load past 100 on 12 cores. Alerting on that would
// fire on healthy behaviour every day, which is how people learn to ignore
// alerts.

import { execFile } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { FAILURE_CLASSES } from './failures.js';
import { shmPressure } from './shm.js';
import { parseDiskHold } from './verdict.js';
import {
  annotateActiveFromDb,
  annotateActiveRuns,
  longRunningAlertFindings,
  DEFAULTS as LONG_RUNNING_DEFAULTS,
} from './long-running.js';

export const DEFAULTS = {
  diskWarnGb: 40,
  diskCriticalGb: 20,
  // Pages per second read back FROM swap, sustained. Not a swap level — see the
  // rule itself for why a level is not a condition.
  swapinWarnPerSec: 50,
  pressureSustainMs: 5 * 60 * 1000,
  // Sustain windows, in milliseconds. Both of these cross and re-cross during a
  // normal build; the duration is what separates a spike from a problem.
  swapSustainMs: 10 * 60 * 1000,
  diskSustainMs: 5 * 60 * 1000,
  stormThreshold: 5,
  // Offline runners in one tick that read as the host rather than the runners.
  // Every offline alert means the listener is running here and GitHub cannot
  // hear it, so several at once is the network or a starved host, and one
  // alert saying so replaces one per runner. See offlineFindings().
  offlineHostThreshold: 3,
  // How long an offline alert stays open after its condition clears, so a
  // runner that drops and reconnects inside it is one alert, not one per flap.
  // On 2026-10-03, 5,873 of the 7,646 offline re-opens came within an hour of
  // the same runner's previous alert closing.
  offlineDebounceMs: 15 * 60 * 1000,
  // How long one runner must stay offline before it gets an alert: the verdict's
  // settle window, inside which a listener usually reconnects. In the week to
  // 2026-10-20, 234 of 238 per-runner offline alerts closed within 20 minutes,
  // most within a minute, 199 of them within 5 minutes of the runner coming back
  // from a drain. Every one notified.
  offlineSettleMs: 5 * 60 * 1000,
  // How long a runner must have run zero jobs before the unused-runner alert fires.
  unusedRunnerWindowMs: 7 * 24 * 60 * 60 * 1000,
  // A runner_state row the collector has not refreshed for this long is a runner
  // that was deregistered: the row keeps its last gh_status ('online') for ever.
  // Long enough that a collector stall or a rate-limit backoff does not close
  // and re-sustain every unused alert.
  runnerSeenWithinMs: 6 * 60 * 60 * 1000,
  // Long-running in-progress runs vs historical p95 baselines (see lib/long-running.js).
  longRunningHistoryDays: LONG_RUNNING_DEFAULTS.historyDays,
  longRunningPercentile: LONG_RUNNING_DEFAULTS.percentile,
  longRunningMultiplier: LONG_RUNNING_DEFAULTS.multiplier,
  longRunningFloorMs: LONG_RUNNING_DEFAULTS.floorMs,
  longRunningMinSamples: LONG_RUNNING_DEFAULTS.minSamples,
  // Channels. macOS notifications are on by default because they cost nothing
  // and stay on the machine. The webhook is off and stays off until someone
  // fills it in — it sends fleet state to a third party, which is a decision
  // for the operator, not a default.
  macos: true,
  webhook: null, // { url, method?, headers?, template? }
};

export function loadConfig(path, log) {
  if (!existsSync(path)) return { ...DEFAULTS };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    log(`alert config loaded from ${path}`);
    return { ...DEFAULTS, ...raw };
  } catch (err) {
    log(`alert config at ${path} is unreadable (${err.message}) — using defaults`);
    return { ...DEFAULTS };
  }
}

// Drift severities that are worth waking someone for, and what to call them.
const DRIFT_ALERTS = {
  'launchd-missing': { severity: 'critical', title: 'Runner has no LaunchAgent' },
  'launchd-dead': { severity: 'critical', title: 'Runner service is dead' },
  offline: { severity: 'critical', title: 'Runner is offline' },
  orphan: { severity: 'warning', title: 'Orphan runner' },
  'label-mismatch': { severity: 'warning', title: 'Runner label mismatch' },
  'stuck-queue': { severity: 'warning', title: 'Run is stuck in the queue' },
  'no-listener': { severity: 'warning', title: 'Runner has no listener process' },
};

// The one alert a host-wide offline condition raises, and the rules whose
// alerts wait out offlineDebounceMs before closing.
const OFFLINE_HOST_KEY = 'host:offline';
const DEBOUNCED_RULES = new Set(['offline', 'offline-host']);

// One entry per queue cause, because the severity of a stuck job depends
// entirely on why it is stuck.
//
// The two criticals are the ones nothing will fix on its own: a repo with no
// runner and a runner that has stopped talking both mean work will sit there
// until a person intervenes. A capacity shortage is a warning because the
// autoscaler may well clear it without help, and a probable dispatch delay is
// informational because the usual outcome is that it resolves in seconds.
const QUEUE_CAUSE_ALERTS = {
  'telemetry-unavailable': { severity: 'info', title: 'Queue diagnosis unavailable' },
  unserved: { severity: 'critical', title: 'No runner exists for this repo' },
  'role-unserved': { severity: 'warning', title: 'No runner exists for this job role' },
  'label-mismatch': { severity: 'critical', title: 'Job labels match no runner' },
  'runner-down': { severity: 'critical', title: 'Runner is down and work is queued' },
  'concurrency-block': { severity: 'warning', title: 'Run held before GitHub dispatch' },
  'host-saturation': { severity: 'warning', title: 'Host is saturated and work is queued' },
  'repo-capacity': { severity: 'warning', title: 'Every runner for this repo is busy' },
  'github-delay': { severity: 'info', title: 'Probable GitHub dispatch delay' },
  // Held on purpose (lib/night-cap.js); it starts as slots free or at the end.
  'night-cap': { severity: 'info', title: 'Held by the night cap' },
};

// The condition, not the instance it was noticed on.
//
// A newly-failing key ends in the run id, so every push mints a new one. An
// operator dismissing "this workflow is failing" means the workflow, and would
// be very surprised to be told again by the next commit. Every other rule's key
// already names its condition, so it is its own scope.
export function alertScope(alert) {
  return alert.key.startsWith('newfail:')
    ? alert.key.split(':').slice(0, 3).join(':')
    : alert.key;
}

export class Alerts {
  // durationBaselines: (opts) => baselines without waiting (fleetd passes its
  // worker-built cache, lib/long-running.js createBaselineCache). Without it
  // the long-running rule builds them here, synchronously, on every run.
  constructor({ db, config, log, warn, durationBaselines = null }) {
    this.db = db;
    this.durationBaselines = durationBaselines;
    this.config = config;
    this.log = log;
    this.warn = warn;
    this.open = new Map(); // key -> alert
    this.pending = new Map(); // key -> first time the condition was seen
    this.clearing = new Map(); // key -> when a debounced condition was first seen gone
    this.ticks = 0;

    this.insert = db.prepare(`
      INSERT INTO alerts (key, rule, severity, title, body, opened_at, closed_at, notified)
      VALUES (?,?,?,?,?,?,?,?)`);
    this.close = db.prepare('UPDATE alerts SET closed_at = ? WHERE key = ? AND closed_at IS NULL');
    this.causeRows = db.prepare(`
      SELECT failure_class, COUNT(*) AS n FROM jobs
      WHERE run_id = ? AND conclusion IN ('failure', 'timed_out') AND failure_class IS NOT NULL
      GROUP BY failure_class ORDER BY n DESC`);

    this.dismissalRows = db.prepare('SELECT scope, dismissed_at FROM dismissals');
    this.insertDismissal = db.prepare(
      'INSERT OR REPLACE INTO dismissals (scope, dismissed_at) VALUES (?, ?)');
    this.deleteDismissal = db.prepare('DELETE FROM dismissals WHERE scope = ?');

    // Anything left open from a previous process is reloaded, so a restart does
    // not re-announce every condition that was already known.
    for (const row of db.prepare('SELECT * FROM alerts WHERE closed_at IS NULL').all()) {
      this.open.set(row.key, row);
    }
    if (this.open.size) log(`alerts: ${this.open.size} still open from a previous run`);
  }

  // A condition that must hold for `windowMs` before it counts. Returns true
  // once it has held that long; resets the moment it stops being true.
  sustained(key, isTrue, windowMs, now) {
    if (!isTrue) {
      this.pending.delete(key);
      return false;
    }
    const since = this.pending.get(key);
    if (since == null) {
      this.pending.set(key, now);
      return false;
    }
    return now - since >= windowMs;
  }

  // ---- dismissals --------------------------------------------------------
  //
  // Dismissing decides one thing: whether a condition is allowed to interrupt
  // someone. It never closes the interval.

  dismissals() {
    return new Map(this.dismissalRows.all().map((d) => [d.scope, d.dismissed_at]));
  }

  // Takes an alert key rather than a scope, because the caller is a person
  // clicking a row and the scope is this module's business.
  dismiss(key, now = Date.now()) {
    const alert = this.open.get(key);
    if (!alert) return null;
    const scope = alertScope(alert);
    this.insertDismissal.run(scope, now);
    this.log(`dismissed ${scope}`);
    return { key, scope, dismissed_at: now };
  }

  restore(key) {
    const alert = this.open.get(key);
    if (!alert) return false;
    return this.deleteDismissal.run(alertScope(alert)).changes > 0;
  }

  // A dismissal dies with the condition it was about. Doing this instead of
  // storing an expiry is what keeps the whole feature to two columns — and it
  // is the more honest rule anyway, since a condition that clears and comes
  // back is genuinely new rather than a continuation of what was waved away.
  forgetClearedDismissals(dismissed) {
    if (!dismissed.size) return;
    const live = new Set([...this.open.values()].map(alertScope));
    for (const scope of dismissed.keys()) {
      if (!live.has(scope)) {
        this.deleteDismissal.run(scope);
        this.log(`dismissal of ${scope} forgotten — the condition cleared`);
      }
    }
  }

  // What the header badge counts. A badge reading 6 while the Alerts tab shows
  // two open and four dismissed is a badge nobody trusts twice.
  counts() {
    const dismissed = this.dismissals();
    let hidden = 0;
    for (const a of this.open.values()) if (dismissed.has(alertScope(a))) hidden++;
    return { open: this.open.size - hidden, dismissed: hidden, total: this.open.size };
  }

  evaluate(snapshot, now = Date.now()) {
    const c = this.config;
    const found = new Map();
    const add = (key, rule, severity, title, body) => found.set(key, { key, rule, severity, title, body });
    const offline = [];

    for (const d of snapshot.drift ?? []) {
      const meta = DRIFT_ALERTS[d.kind];
      if (!meta) continue;
      if (d.kind === 'offline') {
        offline.push(d);
        continue;
      }

      // A stuck queue is not one condition, it is seven, and they do not all
      // deserve the same words or the same severity. Before the classifier every
      // one of them arrived as "Run is stuck in the queue", which told whoever
      // was woken up nothing about whether to add a runner, fix a label, or go
      // back to sleep.
      //
      // The cause is part of the KEY, deliberately. A run whose diagnosis changes
      // from a capacity shortage to a downed runner is new information and gets a
      // new alert, while the same diagnosis holding for an hour stays one open
      // interval rather than re-announcing itself every tick.
      if (d.kind === 'stuck-queue' && d.cause) {
        const spec = QUEUE_CAUSE_ALERTS[d.cause] ?? { severity: meta.severity, title: meta.title };
        // Low confidence means the evidence was circumstantial. Waking someone
        // for a guess is how a channel gets muted, so those stay informational
        // and are visible on the dashboard without being pushed anywhere.
        const severity = d.confidence === 'low' ? 'info' : spec.severity;
        add(`drift:stuck-queue:${d.cause}:${d.subject}`, 'stuck-queue', severity,
          `${spec.title}: ${d.subject}`,
          [
            d.detail,
            d.evidence?.length ? `\nEvidence:\n${d.evidence.map((e) => `  · ${e}`).join('\n')}` : null,
            d.hint ? `\n${d.hint}` : null,
            d.confidence ? `\n(${d.confidence} confidence)` : null,
          ].filter(Boolean).join(''));
        continue;
      }

      add(`drift:${d.kind}:${d.subject}`, d.kind, meta.severity, `${meta.title}: ${d.subject}`,
        `${d.detail}${d.hint ? `\n${d.hint}` : ''}`);
    }

    const host = snapshot.host ?? {};
    const superseded = this.offlineFindings(offline, host, add, now);

    if (host.diskFreeGb != null) {
      const critical = host.diskFreeGb < c.diskCriticalGb;
      const warn = host.diskFreeGb < c.diskWarnGb;
      if (this.sustained('disk', warn, c.diskSustainMs, now)) {
        add('host:disk', 'disk-low', critical ? 'critical' : 'warning',
          `Disk low: ${Math.round(host.diskFreeGb)} GB free`,
          `Below the ${critical ? c.diskCriticalGb : c.diskWarnGb} GB threshold. ` +
            `Runner directories are ~7 GB each; Playwright browser caches can add several GB per runner. ` +
            `./cleanup.sh --apply erases idle CI simulators and prunes DerivedData, superseded runner versions, stale Playwright locks and old _diag; under the pressure line it also removes idle runners' Playwright browsers.`);
      }
    }

    // The trend, before the level: free disk heading for the admission floor
    // within 12 hours (lib/disk-forecast.js). On 2026-09-28 a line through the
    // previous six hours called the freeze eight hours before it happened.
    const floorEta = host.diskFloorEtaMs;
    if (this.sustained('disk-floor-soon', floorEta != null && floorEta < (c.diskFloorSoonMs ?? 12 * 3600 * 1000),
      10 * 60 * 1000, now)) {
      const rate = host.diskForecast?.rate6hGbPerHour ?? host.diskForecast?.rate72hGbPerHour;
      add('host:disk-floor-soon', 'disk-floor-soon', floorEta < 3 * 3600 * 1000 ? 'critical' : 'warning',
        `Disk reaches the admission floor in about ${Math.max(1, Math.round(floorEta / 3600000))} h`,
        `${Math.round(host.diskFreeGb ?? 0)} GB free, falling ${rate != null ? `${Math.abs(rate)} GB/h` : ''}. ` +
          'When it crosses the floor every job is held at "Set up runner". Preview cleanup now; ' +
          'CoreSimulator devices and DerivedData are usually the largest.');
    }

    // Swap LEVEL is not a condition. macOS never reclaims swap space, so the
    // number only ever climbs and a level rule eventually fires forever on a
    // machine that is completely healthy — this host sat at 84% with 71% memory
    // free and zero swap I/O. What is worth waking someone for is the machine
    // actually paging: a sustained swap-IN rate means threads are stopped
    // waiting for memory, and the kernel's own pressure level says the same.
    const swapinRate = host.swapinsPerSec;
    if (swapinRate != null) {
      if (this.sustained('swapin', swapinRate >= c.swapinWarnPerSec, c.swapSustainMs, now)) {
        add('host:swapin', 'swap-thrashing', 'warning',
          `Paging in ${Math.round(swapinRate)} pages/s, sustained`,
          `Sustained for over ${Math.round(c.swapSustainMs / 60000)} minutes. Threads are stopping to ` +
            'wait for memory. Concurrent heavy builds are the usual cause. ' +
            `(${Math.round((host.swapUsedMb ?? 0) / 1024)} GB is parked in swap, which on its own means nothing.)`);
      }
    }

    if (host.memPressure && host.memPressure !== 'normal') {
      if (this.sustained('mempressure', true, c.pressureSustainMs, now)) {
        add('host:pressure', 'memory-pressure', host.memPressure === 'critical' ? 'critical' : 'warning',
          `Kernel reports ${host.memPressure} memory pressure`,
          `${host.memFreePct ?? '?'}% of memory free. This is the signal macOS itself broadcasts to ` +
            'applications, and it is the one that precedes processes being killed.');
      }
    } else {
      this.sustained('mempressure', false, c.pressureSustainMs, now);
    }

    // The System V shared memory table (lib/shm.js). When it fills, every new
    // Postgres cluster fails in shmget and the job reads as a broken test; the
    // error is in the step log, which lib/failures.js never sees. Every host,
    // because Postgres suites run wherever a runner picks them up. Not
    // sustained: the hook's `low` event already records a moment that has
    // usually passed by the next tick, and its window is the debounce.
    const tables = [];
    const localIds = new Set((snapshot.hosts ?? []).filter((h) => h.local).map((h) => h.id));
    for (const h of snapshot.hosts ?? []) {
      if (h.stale || h.hostStale || (!h.local && localIds.has(h.id))) continue;
      tables.push({ id: h.local ? 'local' : h.id, name: h.name ?? h.id, shm: (h.host ?? (h.local ? host : null))?.shm });
    }
    if (!localIds.size) tables.push({ id: 'local', name: host.hostname ?? 'this host', shm: host.shm });
    for (const t of tables) {
      const p = shmPressure(t.shm, now);
      if (!p?.low) continue;
      const where = t.id === 'local' ? '' : ` on ${t.name}`;
      const freeNow = p.free != null ? `${p.free} of ${p.limit} segments free now` : 'no live sample';
      const event = p.recentLow
        ? `; ${p.recentLow.free ?? '?'} free after reaping at ${new Date(p.recentLow.at).toISOString().slice(11, 16)}Z`
        : '';
      add(t.id === 'local' ? 'host:shm-low' : `host:shm-low:${t.id}`, 'shm-low', p.full ? 'critical' : 'warning',
        p.full ? `Shared memory table is full${where}` : `Shared memory table nearly full${where}`,
        `${freeNow}${event}. ${p.reaped24h} orphaned segment${p.reaped24h === 1 ? '' : 's'} reaped in the last 24 h. ` +
          'Postgres clusters fail in shmget with "No space left on device" when it fills; that red suite is the host, ' +
          'not the code. The job hooks remove only their own orphans, so what is left is live clusters or another ' +
          "user's segments: `ipcs -m -o -p` lists them.");
    }

    // Admission holds. The hook's disk floor freezes every runner at once and
    // says so nowhere: jobs sit at "Set up runner" with busy=0 and no error, and
    // on 2026-09-29 that read as load for most of an hour. disk-low above does
    // not cover it — its threshold is a separate number, and the floor can hold
    // jobs while the disk rule is still quiet. A long slot wait is the milder
    // cousin: normal serialization, until it outlives the hook's own max wait.
    const holdTtlMs = c.admissionHoldTtlMs ?? 6 * 60 * 60 * 1000;
    const waiters = (snapshot.admission?.waiting ?? []).filter((w) => {
      const sinceMs = w.since == null ? null : w.since * (w.since < 1e12 ? 1000 : 1);
      return sinceMs == null || now - sinceMs <= holdTtlMs;
    });
    // Only while disk is still under the floor: the reason on a held row is
    // the reason the hold began, and it does not change once disk is freed.
    const diskHeld = waiters.filter((w) => {
      const d = parseDiskHold(w.reason);
      return d && (host.diskFreeGb == null || host.diskFreeGb < d.floorGb);
    });
    if (this.sustained('admission-disk', diskHeld.length > 0, c.admissionDiskSustainMs ?? 2 * 60 * 1000, now)) {
      const floor = parseDiskHold(diskHeld[0].reason);
      add('admission:disk-floor', 'admission-hold', 'critical',
        `Disk floor is holding ${diskHeld.length} job${diskHeld.length === 1 ? '' : 's'}`,
        `${floor.freeGb} GB free, below the ${floor.floorGb} GB admission floor. Held: ` +
          `${diskHeld.map((w) => String(w.repo ?? w.runner).split('/').pop()).join(', ')}. ` +
          'Jobs wait at "Set up runner" with no error until disk is freed — waiting does not fix this. ' +
          'Preview cleanup, then apply it.');
    }
    const maxWaitMs = (c.admissionMaxWaitS ?? 600) * 1000;
    const longSlot = waiters.filter((w) => !diskHeld.includes(w) && w.since != null
      && now - w.since * (w.since < 1e12 ? 1000 : 1) > maxWaitMs);
    if (longSlot.length) {
      add('admission:slot-wait', 'admission-hold', 'warning',
        `${longSlot.length} job${longSlot.length === 1 ? '' : 's'} held past the admission max wait`,
        `Held longer than ${Math.round(maxWaitMs / 60000)} min for a slot: ` +
          `${longSlot.map((w) => `${String(w.repo ?? w.runner).split('/').pop()} (${w.reason})`).join('; ')}. ` +
          'Something is occupying the slots for longer than usual — check the long-running jobs first.');
    }

    // Two jobs losing contact with GitHub mid-step inside an hour is the
    // saturated-host signature (2026-09-12: 03:13 and 04:10, Spotlight indexing
    // _work, the host up for three days). One is a network blip. The jobs table
    // already carries the class; this is the rule that reads it while it is
    // still happening rather than in the runs table afterwards.
    try {
      const lost = this.db.prepare(`
        SELECT runner_name, repo, completed_at FROM jobs
        WHERE failure_class = 'runner-lost' AND completed_at >= ?
        ORDER BY completed_at DESC`)
        .all(new Date(now - 60 * 60 * 1000).toISOString());
      if (lost.length >= (c.runnerLostThreshold ?? 2)) {
        add('host:saturated', 'host-saturated', 'warning',
          `${lost.length} jobs lost contact with GitHub in the last hour`,
          `${lost.slice(0, 5).map((l) => `${String(l.repo).split('/').pop()} at ${String(l.completed_at).slice(11, 16)}Z`).join(', ')}. ` +
            'This is host starvation, not the code: check `uptime` and the top CPU processes ' +
            '(Spotlight indexing _work has done this before) before re-running.');
      }
    } catch { /* pre-migration db — skip silently */ }

    // The collector losing its GitHub connection is itself an outage: every
    // other rule here goes quiet at the same time, so silence would otherwise
    // read as "all clear".
    const err = snapshot.collector?.lastError;
    if (this.sustained('collector', Boolean(err), 5 * 60 * 1000, now)) {
      add('collector:error', 'collector-error', 'warning',
        'Collector cannot reach GitHub',
        String(err).slice(0, 300));
    }

    // Sustained low API rate headroom. GitHub's REST rate limit is 5,000/hr for
    // a PAT and 1,000/hr for an OAuth app. Dropping below 10% for 10 minutes
    // means the collector is burning budget faster than it can recover, and the
    // next quiet spell will not restore it in time. Does not fire at all when
    // remaining is unknown — a missing header is not a low limit.
    const apiRemaining = snapshot.api?.remaining;
    const apiLimit = snapshot.api?.limit;
    if (apiRemaining != null && apiLimit != null && apiLimit > 0) {
      const fraction = apiRemaining / apiLimit;
      if (this.sustained('api-rate', fraction < 0.10, 10 * 60 * 1000, now)) {
        add('api:rate-low', 'api-rate-low', 'warning',
          `API rate limit low: ${apiRemaining}/${apiLimit} remaining`,
          'Under 10% of the hourly budget for 10+ minutes. The fast loop polls every repo every ' +
            `${Math.round((snapshot.collector?.fastMs ?? 15000) / 1000)}s; fewer repos or a longer ` +
            'cadence (FLEET_FAST_MS) would reduce consumption. collector.apiUsage in /api/state ' +
            'says what this daemon spent; the rest of the login\'s spending is elsewhere.');
      }
    }

    // Repeated account-blocked failures. A single block fires the "newly-failing"
    // alert. This separate rule fires when the same condition keeps blocking jobs
    // across MULTIPLE repos within 24 hours — a pattern that means the block is
    // account-wide and still active, not a one-off that self-resolved.
    const recentBlockedCount = (() => {
      try {
        return this.db.prepare(`
          SELECT COUNT(DISTINCT repo) AS n FROM jobs
          WHERE failure_class = 'account-blocked'
            AND started_at >= ? AND id > 0`)
          .get(new Date(now - 24 * 60 * 60 * 1000).toISOString())?.n ?? 0;
      } catch { return 0; }
    })();
    if (recentBlockedCount >= 2) {
      add('account:blocked', 'account-blocked-recurring', 'critical',
        `Account blocked on ${recentBlockedCount} repos in the last 24h`,
        'Actions is refusing to start jobs across multiple repos — this is a billing or spending-limit block. ' +
          'Nothing on this machine is wrong; go to github.com/settings/billing.');
    } else {
      this.sustained('account-blocked', false, 0, now);
    }

    // Registered runners unused for an extended period. A runner that has never
    // run a job in the configured window is consuming a slot while doing nothing.
    // The window is long by default (7 days) to avoid alerting on a runner added
    // just before a repo goes quiet over a weekend.
    try {
      const unusedWindowMs = c.unusedRunnerWindowMs ?? 7 * 24 * 60 * 60 * 1000;
      const unusedSince = new Date(now - unusedWindowMs).toISOString();
      const seenSince = now - (c.runnerSeenWithinMs ?? 6 * 60 * 60 * 1000);
      const unusedRunners = this.db.prepare(`
        SELECT name FROM runner_state
        WHERE gh_status = 'online' AND updated_at >= ? AND name NOT IN (
          SELECT DISTINCT runner_name FROM jobs
          WHERE runner_name IS NOT NULL AND started_at >= ?
        )`).all(seenSince, unusedSince);
      for (const r of unusedRunners) {
        const key = `runner:unused:${r.name}`;
        if (this.sustained(key, true, unusedWindowMs * 0.1, now)) {
          add(key, 'runner-unused', 'warning',
            `Runner idle for over ${Math.round(unusedWindowMs / 86400000)} days: ${r.name}`,
            'This runner is registered and online but has not run a job in the window. ' +
              'Check that the workflow runs-on: label matches, or remove the runner if the repo is inactive.');
        }
      }
      // Clear sustain timers for runners that have since run a job.
      for (const key of [...this.pending.keys()]) {
        if (!key.startsWith('runner:unused:')) continue;
        const name = key.slice('runner:unused:'.length);
        if (!unusedRunners.some((r) => r.name === name)) this.pending.delete(key);
      }
    } catch { /* pre-migration db — skip silently */ }

    // In-progress runs that exceed their historical p95 threshold. Annotated here
    // so alerts work even before fleetd wires the same call into the snapshot;
    // when fleetd does, the fields are already present and this is a no-op merge.
    try {
      const active = snapshot.active ?? [];
      const lr = {
        now,
        historyDays: c.longRunningHistoryDays ?? LONG_RUNNING_DEFAULTS.historyDays,
        percentile: c.longRunningPercentile ?? LONG_RUNNING_DEFAULTS.percentile,
        multiplier: c.longRunningMultiplier ?? LONG_RUNNING_DEFAULTS.multiplier,
        floorMs: c.longRunningFloorMs ?? LONG_RUNNING_DEFAULTS.floorMs,
        minSamples: c.longRunningMinSamples ?? LONG_RUNNING_DEFAULTS.minSamples,
      };
      if (this.durationBaselines) annotateActiveRuns(active, this.durationBaselines(lr), lr);
      else annotateActiveFromDb(this.db, active, lr);
      for (const f of longRunningAlertFindings(active)) found.set(f.key, f);
    } catch { /* pre-migration db or empty history — skip silently */ }

    // Newly-failing workflows go through the SAME reconcile as everything else.
    // They used to be inserted straight into `open`, which meant the next tick
    // found them missing from `found` and closed them, and the tick after that
    // reopened them — a notification each way, every 15 seconds, for one broken
    // deploy. Alert fatigue engineered by hand. Producing them as ordinary
    // findings makes open/close fall out of the same code path as the rest, and
    // the condition closes exactly when a newer green run appears.
    for (const f of this.newlyFailing(now)) found.set(f.key, f);

    // Checks fleetd runs on its own clock rather than every tick (the weekly
    // lane-pin check, the nightly dispatcher's report): each hands over a
    // finished { key, rule, severity, title, body } and stays open while it is
    // handed over.
    for (const f of snapshot.periodicAlerts ?? []) {
      if (f?.key && f.rule && f.title) found.set(f.key, { severity: 'info', body: '', ...f });
    }

    return this.reconcile(found, now, superseded);
  }

  // Offline runners, one alert per host outage instead of one per runner.
  //
  // Measured on this fleet before this rule: 7,706 offline alerts in two months,
  // 2,763 of them opened 31-or-more in the same tick. On 2026-09-20 alone 39
  // runners opened 1,284 between them while the host came and went — each one a
  // critical, every one saying the same thing about a different runner.
  //
  // While the host alert is open, including the debounce after the count drops,
  // every offline runner is folded into it. Once it closes, a runner still
  // offline is a runner problem again and gets its own alert. Returns the keys
  // of per-runner alerts the host alert replaces, which close at once rather
  // than sitting out a debounce for a condition that is now reported elsewhere.
  offlineFindings(offline, host, add, now = Date.now()) {
    const c = this.config;
    const threshold = c.offlineHostThreshold ?? DEFAULTS.offlineHostThreshold;
    const hostWide = offline.length >= threshold;

    if (hostWide) {
      const names = offline.map((d) => d.subject);
      const of = host.runnerCount ? ` of ${host.runnerCount}` : '';
      add(OFFLINE_HOST_KEY, 'offline-host', 'critical',
        `${offline.length}${of} runners offline — host unreachable or saturated`,
        `Every one of these listeners is running on this host, and GitHub reports them offline ` +
          'at the same time. That is the host or its network, not the runners: check ' +
          `connectivity, \`uptime\` and memory pressure (now ${host.memPressure ?? 'unknown'}) ` +
          'before repairing any one runner.\n' +
          `Offline: ${names.slice(0, 8).join(', ')}${names.length > 8 ? `, …and ${names.length - 8} more` : ''}.`);
    }

    const superseded = new Set();
    if (hostWide || this.open.has(OFFLINE_HOST_KEY)) {
      for (const key of this.open.keys()) {
        if (key.startsWith('drift:offline:')) superseded.add(key);
      }
      return superseded;
    }

    const meta = DRIFT_ALERTS.offline;
    const settleMs = c.offlineSettleMs ?? DEFAULTS.offlineSettleMs;
    for (const d of offline) {
      const key = `drift:offline:${d.subject}`;
      const settled = settleMs <= 0 || this.sustained(`settle:${key}`, true, settleMs, now);
      if (!settled && !this.open.has(key)) continue;
      add(key, 'offline', meta.severity, `${meta.title}: ${d.subject}`,
        `${d.detail}${d.hint ? `\n${d.hint}` : ''}`);
    }
    for (const key of [...this.pending.keys()]) {
      if (key.startsWith('settle:drift:offline:') && !offline.some((d) => key === `settle:drift:offline:${d.subject}`)) {
        this.pending.delete(key);
      }
    }
    return superseded;
  }

  // The cause worth putting in an alert title, or null.
  //
  // 'job-failed' returns null on purpose. "Started failing" already means a step
  // exited non-zero, so "· Job failed" is a title that says the same thing
  // twice, and a title that adds nothing trains people to stop reading them.
  // Only causes that send the reader somewhere other than the diff qualify.
  //
  // Returns null when nothing is classified yet — the backfill may not have
  // reached this run — so the alert falls back to its original wording rather
  // than claiming an unknown cause.
  causeOf(runId) {
    let rows;
    try {
      rows = this.causeRows.all(runId);
    } catch {
      return null; // pre-migration database; not worth failing an alert over
    }
    const top = rows.find((r) => r.failure_class !== 'job-failed' && r.failure_class !== 'unknown');
    if (!top) return null;
    return FAILURE_CLASSES[top.failure_class] ?? null;
  }

  // Newly-failing workflows come from the database rather than the snapshot: it
  // needs the run *before* this one, which the live snapshot does not carry.
  // Only a green-to-red edge counts — a workflow that is already red does not
  // re-alert on every subsequent failure.
  newlyFailing(now = Date.now()) {
    const rows = this.db.prepare(`
      SELECT repo, workflow_name, conclusion, head_branch, run_started_at, html_url, id
      FROM runs
      WHERE status = 'completed' AND conclusion IN ('success','failure','timed_out')
        AND run_started_at >= ?
      ORDER BY repo, workflow_name, run_started_at DESC`)
      .all(new Date(now - 7 * 86400000).toISOString());

    const seen = new Map();
    const out = [];
    for (const r of rows) {
      const key = `${r.repo}\u0000${r.workflow_name}`;
      const prior = seen.get(key);
      if (!prior) {
        seen.set(key, [r]);
      } else if (prior.length === 1) {
        prior.push(r);
        const [latest, previous] = prior;
        if (latest.conclusion !== 'success' && previous.conclusion === 'success') {
          // Say *why*, when it is known. "Started failing" sends someone to read
          // a diff; "Account blocked" sends them to the billing page. Measured on
          // this fleet, 55 job failures across 9 repos in eleven days were the
          // account's spending limit refusing to start the job — every one of
          // them would have alerted here as an ordinary regression.
          const cause = this.causeOf(latest.id);
          out.push({
            key: `newfail:${r.repo}:${r.workflow_name}:${latest.id}`,
            rule: 'newly-failing',
            severity: 'warning',
            title: cause
              ? `${r.repo.split('/').pop()} · ${r.workflow_name} — ${cause.label}`
              : `${r.repo.split('/').pop()} · ${r.workflow_name} started failing`,
            body: `${latest.conclusion} on ${latest.head_branch ?? '?'} — the previous run was green.`
              + (cause ? `\n${cause.hint}` : '')
              + `\n${latest.html_url ?? ''}`,
          });
        }
      }
    }
    return out;
  }

  reconcile(found, now, superseded = new Set()) {
    const opened = [];
    const closed = [];
    const debounceMs = this.config.offlineDebounceMs ?? DEFAULTS.offlineDebounceMs;

    for (const [key, a] of found) {
      const existing = this.open.get(key);
      if (existing) {
        // Back inside the debounce: the same alert carries on.
        if (this.clearing.delete(key)) delete existing.clearing_since;
        continue;
      }
      this.insert.run(key, a.rule, a.severity, a.title, a.body, now, null, 0);
      this.open.set(key, { ...a, opened_at: now });
      opened.push(a);
    }

    for (const key of [...this.open.keys()]) {
      if (found.has(key)) continue;
      const alert = this.open.get(key);

      // A debounced rule stays open, marked as clearing, until its condition
      // has been gone for the whole window. The interval is then closed at the
      // moment it actually cleared, so the recorded duration stays the outage
      // and not the outage plus the wait.
      const since = this.clearing.get(key) ?? now;
      if (DEBOUNCED_RULES.has(alert.rule) && !superseded.has(key) && now - since < debounceMs) {
        this.clearing.set(key, since);
        alert.clearing_since = since;
        continue;
      }

      this.clearing.delete(key);
      this.close.run(since, key);
      closed.push(alert);
      this.open.delete(key);
    }

    return { opened, closed };
  }

  // A reboot puts every runner down at once. Sixteen notifications is not
  // sixteen times as useful as one that says sixteen.
  summarise(opened, closed) {
    const messages = [];
    if (opened.length >= this.config.stormThreshold) {
      const worst = opened.some((a) => a.severity === 'critical') ? 'critical' : 'warning';
      messages.push({
        severity: worst,
        title: `${opened.length} alerts opened`,
        body: opened.slice(0, 6).map((a) => `• ${a.title}`).join('\n') +
          (opened.length > 6 ? `\n…and ${opened.length - 6} more` : ''),
      });
    } else {
      messages.push(...opened);
    }
    if (closed.length >= this.config.stormThreshold) {
      messages.push({ severity: 'info', title: `${closed.length} alerts resolved`, body: '' });
    } else {
      messages.push(...closed.map((a) => ({ severity: 'info', title: `Resolved: ${a.title}`, body: '' })));
    }
    return messages;
  }

  async notify(messages) {
    for (const m of messages) {
      this.log(`ALERT [${m.severity}] ${m.title}`);
      if (this.config.macos) await this.notifyMacos(m).catch((e) => this.warn('macos notify:', e.message));
      if (this.config.webhook?.url) await this.notifyWebhook(m).catch((e) => this.warn('webhook:', e.message));
    }
    if (messages.length) {
      this.db.prepare('UPDATE alerts SET notified = 1 WHERE closed_at IS NULL AND notified = 0').run();
    }
  }

  // The title and body are passed as ARGUMENTS to the script, never interpolated
  // into it. AppleScript string concatenation with a repo name in it is a script
  // injection waiting for a branch called `" & (do shell script "…") & "`.
  //
  // execFile's own `timeout` only signals the child; its callback still waits
  // for stdio to reach EOF, which any surviving descendant can hold open
  // indefinitely. Notification Center on a loaded host does exactly that, and
  // because notify() is awaited from inside the fast tick, a promise that never
  // settles here stops the whole collection loop — observed on this fleet as
  // the fleet view freezing for 65 minutes with the process completely idle.
  // A notification is the least important thing this daemon does; it is never
  // allowed to outlive its own deadline.
  notifyMacos({ title, body }) {
    const script =
      'on run argv\n' +
      '  display notification (item 1 of argv) with title "Fleet" subtitle (item 2 of argv)\n' +
      'end run';
    return new Promise((resolve, reject) => {
      let guard;
      let settled = false;
      const settle = (fn, arg) => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        fn(arg);
      };
      const child = execFile(
        'osascript', ['-e', script, (body || ' ').slice(0, 400), title.slice(0, 200)],
        { timeout: 15000, killSignal: 'SIGKILL' },
        (err) => (err ? settle(reject, err) : settle(resolve)),
      );
      // Backstop for the case the callback never arrives at all.
      guard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        settle(reject, new Error('osascript did not exit within 20s'));
      }, 20000);
      guard.unref?.();
    });
  }

  // Generic JSON POST. Whatever is configured — ntfy, Pushover, a Slack webhook —
  // receives the alert; nothing is sent anywhere unless a URL is configured.
  async notifyWebhook({ severity, title, body }) {
    const w = this.config.webhook;
    const payload = { severity, title, body, host: 'fleet', at: new Date().toISOString() };
    const res = await fetch(w.url, {
      method: w.method ?? 'POST',
      headers: { 'content-type': 'application/json', ...(w.headers ?? {}) },
      body: JSON.stringify(w.template ? renderTemplate(w.template, payload) : payload),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`${res.status} ${(await res.text().catch(() => '')).slice(0, 160)}`);
  }

  async run(snapshot) {
    this.ticks++;
    const now = Date.now();
    const { opened, closed } = this.evaluate(snapshot, now);

    // Read before the cleanup below, so an alert that was dismissed and has now
    // closed stays quiet on the way out rather than announcing its own
    // resolution to someone who asked not to hear about it.
    const dismissed = this.dismissals();
    const audible = (a) => !dismissed.has(alertScope(a));
    this.forgetClearedDismissals(dismissed);

    const speaking = opened.filter(audible);
    const messages = this.summarise(speaking, closed.filter(audible));
    if (messages.length) await this.notify(messages);
    return {
      opened: opened.length,
      closed: closed.length,
      dismissed: opened.length - speaking.length,
    };
  }

  snapshot() {
    const dismissed = this.dismissals();
    const order = { critical: 0, warning: 1, info: 2 };
    return {
      // Dismissed conditions stay in `open` rather than being filtered out of
      // it. The bridge prunes its per-alert state for anything it stops seeing
      // here, so hiding them would both stop the repair and quietly reset the
      // attempt budgets — a notification preference changing what an unattended
      // process may do to the fleet. Consumers read the flag and decide.
      open: [...this.open.values()]
        .map((a) => {
          const at = dismissed.get(alertScope(a));
          return at ? { ...a, dismissed_at: at } : a;
        })
        .sort((a, b) => {
          if (Boolean(a.dismissed_at) !== Boolean(b.dismissed_at)) return a.dismissed_at ? 1 : -1;
          return (order[a.severity] ?? 3) - (order[b.severity] ?? 3) || b.opened_at - a.opened_at;
        }),
      counts: this.counts(),
      channels: {
        macos: Boolean(this.config.macos),
        webhook: Boolean(this.config.webhook?.url),
      },
      recent: this.db.prepare(
        'SELECT key, rule, severity, title, body, opened_at, closed_at FROM alerts ORDER BY opened_at DESC LIMIT 40'
      ).all(),
    };
  }
}

function renderTemplate(template, payload) {
  const out = {};
  for (const [k, v] of Object.entries(template)) {
    out[k] = typeof v === 'string'
      ? v.replace(/\{(\w+)\}/g, (_, name) => String(payload[name] ?? ''))
      : v;
  }
  return out;
}
