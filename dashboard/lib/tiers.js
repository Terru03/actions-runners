// Standby tiers: run CI on the primary host first, spill to a standby host
// only when the primary is full or not working.
//
// GitHub decides which runner takes a job, not this daemon: a queued job goes
// to the first online, idle runner whose labels match, and a user account has
// no runner groups to express "prefer this host". The fleet's only lever is
// WHICH RUNNERS ARE ONLINE. So "primary first" is built as:
//
//   floor     a small set of standby-host runners (by repo) that are always
//             online. The controller never drains them.
//   overflow  every other standby-host runner. Drained (offline) while the
//             primary copes; resumed the moment it does not.
//   primary   the primary host's own runners. While a primary lane is at its
//             admission cap, the IDLE ones are drained too ("self-drain"), so
//             GitHub stops handing the primary jobs it would only hold at
//             "Set up runner"; they come back when the lane has room.
//   parked    a self-drained primary runner with NO standby twin (the standby
//             host is drained, cannot admit, or does not serve the repo). Its
//             jobs wait in GitHub's queue, where the wait does not count
//             against `timeout-minutes`, instead of in the admission hook,
//             where it does. While its lane sheds, the controller brings
//             parked runners back one per free slot, for the oldest queued
//             run first, so the hook rarely holds anything.
//   reserved  a lane a long-queued run is owed the next slot of. Busy runners
//             chain jobs between two steps, so a lane can stay over its cap
//             for hours and never free a slot for a parked runner. Once a run
//             only parked runners fit has waited starveAfterMs, the lane's busy
//             runners stop after their current job until that run has a slot.
//
// A host that CANNOT ADMIT (its hook would hold every job: the disk floor,
// lib/admit-gate.js) gets no runner online at all, floor runners included,
// and is no twin and no overflow target. A runner cannot refuse a job once
// GitHub has given it one; it can only be offline before that.
//
// Every drain this controller makes is written with `drain-runner.sh --by=tiers`
// and it only ever resumes runners whose marker says so. A runner an operator
// drained is never touched, on either host.
//
// THE NIGHT RULE (input.night, FLEET_TIERS_NIGHT_MODE). Inside the night cap's
// window (lib/night-cap.js: FLEET_NIGHT_CAP_WINDOW, _TZ, _MAX_BUSY) a standby
// host keeps at most maxBusy of its runners busy, whatever the overflow tier
// is doing, so the night queue on that host (studio/harness/night.py, which
// waits while more than 2 Runner.Workers run) gets the machine. Every standby
// runner on the host counts (floor, sole and overflow alike: night.py counts
// Workers). Each free slot keeps or brings back one runner for one queued run,
// runs only that host can take first, then the oldest; every other idle
// runner there is drained (--by=tiers) and its jobs wait in GitHub's queue
// for the primary, or for a slot, or for the window to end. A busy runner is
// never stopped; over the cap (the window opened on a busy host) it is drained
// so it stops after its current job. maxBusy 0 sends nothing to the host at
// night. Outside the window, or with the rule off, nothing here changes.
//
// This module is pure: inputs in, decision out, timers carried in `state`.
// fleetd gathers the inputs on every fast tick and carries out the actions.
// docs/design/tiers.md explains the thresholds.

export const TIER_MODES = ['off', 'observe', 'enforce'];

// The owner name written into .drain markers (drain-runner.sh --by=tiers).
export const DRAIN_OWNER = 'tiers';

export const TIERS_DEFAULTS = {
  mode: 'off',
  // null → the coordinator's own host.
  primaryHost: null,
  standbyHosts: [],
  floorRepos: [],
  // Repos the primary must keep serving itself, whatever the standby host has.
  primaryOnlyRepos: [],
  // Resume overflow when a primary lane has been at its cap this long.
  resumeAfterBusyMs: 60_000,
  // ...or when a queued run has waited this long with no idle primary runner.
  queueAgeMs: 120_000,
  // Drain overflow again after this long with headroom and nothing queued.
  drainAfterQuietMs: 600_000,
  // The primary counts as down when its heartbeat is older than this.
  primaryStaleMs: 180_000,
  // A standby host only receives commands while its heartbeat is this fresh
  // (the coordinator refuses to queue work for a staler host anyway).
  commandStaleMs: 120_000,
  selfDrain: true,
  // Self-drain a runner that has no standby twin too ("park" it), releasing
  // parked runners one per free lane slot. Off restores the older rule, which
  // left a twinless runner online at cap: every job it took then sat in the
  // admission hook, and that hold is charged to the job's own timeout-minutes
  // (2026-10-16, ultra drained: northwind release-check timed out at 30 min
  // after a 26 min hold for a 4 min job; `words` died at 10 min six times).
  park: true,
  // A queued run that only parked primary runners fit reserves its lane after
  // waiting this long (0: never). Until it is released, the lane's busy runners
  // are drained too, so each stops after its current job instead of taking its
  // repo's next one: the lane then falls below its cap and the free slot goes to
  // the oldest run. On forge 12-23 a primary-only repo's `postgres 17` job
  // waited over seven hours behind this: 117 of the 155 heavy jobs that started
  // meanwhile were taken within a minute of the same runner's last job, between
  // two steps, so those runners were never seen idle and never drained.
  starveAfterMs: 1_800_000,
  // Self-drain has hysteresis, because the cap is the lane's normal operating
  // point: with a build cap of 2 the lane crosses it every time a job starts or
  // ends, and with no hold each crossing drained or resumed ~50 runners
  // (runner-host, 10-10..10-13: 489 drain batches, a median hold of 2.9 min).
  // A lane starts shedding (drains its idle runners) after being at cap this
  // long...
  selfDrainAfterMs: 60_000,
  // ...stops (resumes them) once it has had room this long...
  selfResumeAfterMs: 300_000,
  // ...but never sooner than this after it started shedding...
  selfMinHoldMs: 600_000,
  // ...and does not start shedding again sooner than this after it stopped.
  selfMinOpenMs: 300_000,
  // A host that could not admit is trusted again only after it has been able
  // to for this long: the disk floor is crossed in both directions by every
  // job's checkout and cleanup, and each crossing would otherwise drain or
  // resume a whole host.
  admitResumeAfterMs: 300_000,
  // An action not yet reflected in the reported state is not re-sent for
  // this long.
  retryMs: 180_000,
  // ---- evidence and self-checks (12-05) -----------------------------------------
  // A repo whose admitted jobs on the primary (input.repoLanes, the hook's own
  // log) were at least this share light, over at least lightRepoMinJobs jobs, is
  // no member of the heavy lane: a full heavy lane does not drain its idle
  // runners. On forge 12-05 agents ran 2,217 light jobs and 63 heavy in 14 days,
  // and all four forge-bots runners sat drained for 14 hours while the light
  // lane was 0/12; its PRs queued behind ultra's heavy line instead. A heavy job
  // such a runner does take waits in the hook for a heavy slot, as it would on
  // the standby twin.
  lightRepoShare: 0.9,
  lightRepoMinJobs: 20,
  // A Worker on a runner GitHub has reported online and idle for this long is a
  // phantom (a leftover process, a job GitHub already finished): it is left out
  // of the lane counts and reported.
  phantomGraceMs: 180_000,
  // A lane the Worker count puts at its cap while the hook's own live holders
  // (input.hook) say it has room is trusted for this long, then counted as the
  // hook counts it and reported: the hook's slots are reaped by PID, so they are
  // what is really running.
  hookGraceMs: 180_000,
  // A lane sheds at most this long past its last evidence (the hook, or GitHub's
  // busy runners, agreeing that it is at its cap), whatever the hysteresis says.
  shedNoEvidenceMs: 1_800_000,
  // The primary's admission caps (hooks: FLEET_ADMIT_MAX_CONCURRENT and
  // FLEET_ADMIT_SIMULATOR_MAX_CONCURRENT). A cap of 0 means no such lane.
  // With the hook's lanes enforced (tiersLaneCaps) `heavy`, `light` and
  // `total` join them and replace `build`.
  caps: { build: 3, simulator: 0 },
  // Shell-style patterns for runners in the Simulator lane
  // (FLEET_SIMULATOR_RUNNERS, matched against the runner name like the hook).
  simulatorRunners: [],
};

// Verdict rungs that make the primary unfit to carry the load alone.
// `blind` is a cockpit-only rung (the viewer's network) and never reaches here.
export const UNFIT_RUNGS = ['host-down', 'disk-floor', 'dead-service', 'saturated'];

// Queue causes (lib/queue-cause.js) that no amount of online runners moves:
// GitHub holding a run for a concurrency group or approval, a job for
// GitHub-hosted runners, a label no runner has, or no telemetry at all. Such a
// run neither resumes the overflow tier nor keeps it online.
export const NOT_RUNNER_CAUSES = ['concurrency-block', 'github-hosted', 'label-mismatch', 'telemetry-unavailable'];

const list = (v) => String(v ?? '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
const int = (v, d) => {
  const n = Number(v);
  return v != null && v !== '' && Number.isFinite(n) && n >= 0 ? n : d;
};

/**
 * The hook's lane caps when it enforces lanes (FLEET_ADMIT_LANES=enforce),
 * resolved as hooks/common.sh resolves them, or null for the single lane.
 * FLEET_TIERS_BUILD_CAP set is an operator's override: the controller then
 * meters one build lane at that cap, as it did before lanes.
 * @param {object} env - the process environment with fleet.env over it
 * @returns {{ heavy: number, light: number, total: number } | null}
 */
export function tiersLaneCaps(env = {}) {
  if (String(env.FLEET_TIERS_BUILD_CAP ?? '').trim() !== '') return null;
  if (String(env.FLEET_ADMIT_LANES ?? '').trim() !== 'enforce') return null;
  const whole = (v, d) => (/^[0-9]+$/.test(String(v ?? '').trim()) ? Number(String(v).trim()) : d);
  const atLeastOne = (v, d) => Math.max(1, whole(v, d));
  return {
    heavy: atLeastOne(env.FLEET_ADMIT_HEAVY_MAX_CONCURRENT, 4),
    light: atLeastOne(env.FLEET_ADMIT_LIGHT_MAX_CONCURRENT || env.FLEET_ADMIT_SHORT_MAX_CONCURRENT, 12),
    total: atLeastOne(env.FLEET_ADMIT_TOTAL_MAX_CONCURRENT, whole(env.FLEET_ADMIT_MAX_CONCURRENT, 3)),
  };
}

/**
 * Config from the environment (fleet.env via the fleetd plist).
 * @param {object} env
 * @param {object} [opts]
 * @param {string} [opts.localHostId] - the coordinator's host id (default primary)
 */
export function tiersConfigFromEnv(env = {}, { localHostId = null } = {}) {
  const mode = String(env.FLEET_TIERS_MODE ?? 'off').trim().toLowerCase();
  const s = (key, d) => int(env[key], d / 1000) * 1000;
  return {
    ...TIERS_DEFAULTS,
    // Anything unrecognised is off, matching FLEET_ADMIT_MODE: a typo must
    // not read as the most expensive interpretation.
    mode: TIER_MODES.includes(mode) ? mode : 'off',
    primaryHost: String(env.FLEET_TIERS_PRIMARY_HOST ?? '').trim() || localHostId,
    standbyHosts: list(env.FLEET_TIERS_STANDBY_HOSTS),
    floorRepos: list(env.FLEET_TIERS_FLOOR_REPOS),
    primaryOnlyRepos: list(env.FLEET_TIERS_PRIMARY_ONLY_REPOS),
    resumeAfterBusyMs: s('FLEET_TIERS_RESUME_AFTER_S', TIERS_DEFAULTS.resumeAfterBusyMs),
    queueAgeMs: s('FLEET_TIERS_QUEUE_AGE_S', TIERS_DEFAULTS.queueAgeMs),
    drainAfterQuietMs: s('FLEET_TIERS_DRAIN_AFTER_S', TIERS_DEFAULTS.drainAfterQuietMs),
    primaryStaleMs: s('FLEET_TIERS_PRIMARY_STALE_S', TIERS_DEFAULTS.primaryStaleMs),
    selfDrain: String(env.FLEET_TIERS_SELF_DRAIN ?? '1') !== '0',
    park: String(env.FLEET_TIERS_PARK ?? '1') !== '0',
    starveAfterMs: s('FLEET_TIERS_STARVE_AFTER_S', TIERS_DEFAULTS.starveAfterMs),
    selfDrainAfterMs: s('FLEET_TIERS_SELF_DRAIN_AFTER_S', TIERS_DEFAULTS.selfDrainAfterMs),
    selfResumeAfterMs: s('FLEET_TIERS_SELF_RESUME_AFTER_S', TIERS_DEFAULTS.selfResumeAfterMs),
    selfMinHoldMs: s('FLEET_TIERS_SELF_MIN_HOLD_S', TIERS_DEFAULTS.selfMinHoldMs),
    selfMinOpenMs: s('FLEET_TIERS_SELF_MIN_OPEN_S', TIERS_DEFAULTS.selfMinOpenMs),
    admitResumeAfterMs: s('FLEET_TIERS_ADMIT_RESUME_AFTER_S', TIERS_DEFAULTS.admitResumeAfterMs),
    lightRepoShare: Math.min(100, int(env.FLEET_TIERS_LIGHT_REPO_PCT, TIERS_DEFAULTS.lightRepoShare * 100)) / 100,
    lightRepoMinJobs: int(env.FLEET_TIERS_LIGHT_REPO_MIN_JOBS, TIERS_DEFAULTS.lightRepoMinJobs),
    phantomGraceMs: s('FLEET_TIERS_PHANTOM_GRACE_S', TIERS_DEFAULTS.phantomGraceMs),
    hookGraceMs: s('FLEET_TIERS_HOOK_GRACE_S', TIERS_DEFAULTS.hookGraceMs),
    shedNoEvidenceMs: s('FLEET_TIERS_SHED_NO_EVIDENCE_S', TIERS_DEFAULTS.shedNoEvidenceMs),
    caps: {
      build: int(env.FLEET_TIERS_BUILD_CAP, int(env.FLEET_ADMIT_MAX_CONCURRENT, TIERS_DEFAULTS.caps.build)),
      simulator: int(env.FLEET_TIERS_SIMULATOR_CAP, int(env.FLEET_ADMIT_SIMULATOR_MAX_CONCURRENT, 0)),
      ...(tiersLaneCaps(env) ?? {}),
    },
    simulatorRunners: list(env.FLEET_SIMULATOR_RUNNERS),
  };
}

// The hook matches FLEET_SIMULATOR_RUNNERS with `case`, so `*` and `?` are the
// only metacharacters that matter.
function globToRegExp(glob) {
  const body = String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${body}$`);
}

export function isSimulatorRunner(name, patterns) {
  return (patterns ?? []).some((p) => globToRegExp(p).test(String(name ?? '')));
}

// "app-ios" matches "owner/app-ios"; "owner/app-ios" matches only itself.
export function repoIn(repo, entries) {
  const r = String(repo ?? '');
  return (entries ?? []).some((e) => e && (r === e || r.endsWith(`/${e}`)));
}

const lower = (labels) => (labels ?? []).map((l) => String(l).toLowerCase());
const covers = (have, need) => {
  const h = new Set(lower(have));
  return lower(need).every((l) => h.has(l));
};
const secs = (ms) => (ms >= 120_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`);

/**
 * A queued run as the controller's queue sees it: one entry per label set its
 * queued self-hosted jobs ask for, each with those jobs' lanes only.
 *
 * One entry per run, carrying its first queued job's labels, hid the others: a
 * contoso run whose first queued job asked for `ultra` fitted no runner on forge,
 * so its light `ci` jobs got no slot there while forge's `ci` runners sat parked
 * and the light lane had room (53 jobs over 10 min each, 2026-12-10..24). The
 * lanes came from all of the run's jobs, so the opposite could happen too: a
 * runner released into the light lane for a job it cannot take.
 *
 * @param {object} q - the snapshot's queued run: { id, repo, labels, queuedSinceMs, cause }
 * @param {object[]|null} jobs - the run's jobs: { name, status, labels }
 * @param {object} [opts]
 * @param {(repo: string, job: string) => ('heavy'|'light')} [opts.laneOf] -
 *   null: the hook enforces no lanes
 * @param {(labels: string[]) => (string|null)} [opts.causeOf] - the queue cause
 *   judged on these labels. `q.cause` was judged on the first queued job's.
 * @returns {object[]} decideTiers() queue entries; `key` tells a run's apart
 */
export function queueEntries(q, jobs, { laneOf = null, causeOf = null } = {}) {
  const base = { id: q.id, repo: q.repo, queuedSinceMs: q.queuedSinceMs ?? 0 };
  const lanesOf = (js) => {
    const lanes = laneOf ? [...new Set(js.filter((j) => j.name).map((j) => laneOf(q.repo, j.name)))] : [];
    return lanes.length ? lanes : null;
  };
  const queued = (jobs ?? []).filter((j) => j.status === 'queued');
  const groups = new Map();
  for (const j of queued) {
    const labels = lower(j.labels);
    if (!labels.includes('self-hosted')) continue;
    const key = [...new Set(labels)].sort().join(',');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(j);
  }
  if (!groups.size) return [{ ...base, key: `${q.repo}#${q.id}`, labels: q.labels ?? [], cause: q.cause ?? null, lanes: lanesOf(queued) }];
  return [...groups].map(([key, js], i) => ({
    ...base,
    key: `${q.repo}#${q.id}:${key}`,
    labels: js[0].labels,
    cause: (i === 0 || !causeOf ? q.cause : causeOf(js[0].labels)) ?? null,
    lanes: lanesOf(js),
  }));
}

/**
 * Which of the verdict's open rungs are about the primary host.
 *
 * The ladder is fleet-wide. disk-floor and saturated are read from the
 * coordinator's own vitals, so they describe the primary only when the primary
 * is the coordinator; dead-service counts when a runner on the primary is dead
 * or offline (never a GitHub-only registration, `unattributed`); host-down
 * when the primary itself is a stale remote host.
 *
 * @param {object} verdict         - { open: [{ id }] }
 * @param {Iterable} runnerStates  - verdict runner states: { hostId, state }
 * @param {object} opts
 * @param {string} opts.primaryId
 * @param {boolean} opts.primaryIsLocal
 * @param {string[]} [opts.staleHostIds]
 */
export function primaryRungs(verdict, runnerStates, { primaryId, primaryIsLocal, staleHostIds = [] }) {
  const open = new Set((verdict?.open ?? []).map((o) => o.id));
  const rungs = [];
  if (open.has('host-down') && !primaryIsLocal && staleHostIds.includes(primaryId)) rungs.push('host-down');
  // disk-floor names the hosts whose disk holds jobs (null = the coordinator):
  // a standby host's floor is not the primary's.
  const disk = (verdict?.open ?? []).find((o) => o.id === 'disk-floor');
  if (disk) {
    const hosts = disk.hosts ?? [null];
    if (hosts.some((h) => (h == null ? primaryIsLocal : h === primaryId))) rungs.push('disk-floor');
  }
  if (open.has('dead-service')) {
    // A GitHub-only registration is on no fleet host, whatever it is stamped.
    const dead = [...(runnerStates ?? [])].some((r) => r.hostId === primaryId && !r.unattributed
      && (r.state === 'dead' || r.state === 'offline'));
    if (dead) rungs.push('dead-service');
  }
  if (primaryIsLocal && open.has('saturated')) rungs.push('saturated');
  return rungs;
}

/**
 * One controller step.
 *
 * @param {object} input
 * @param {object} input.config     - tiersConfigFromEnv()
 * @param {number} input.now
 * @param {object|null} input.state - the previous step's `state`, or null at start
 * @param {object} input.primary    - { id, lastHeartbeat, memPressure, rungs: [], off, cannotAdmit }
 * @param {object[]} input.standby  - [{ id, name, lastHeartbeat, memPressure, off, cannotAdmit }]
 *   `off`: the host is switched off (host-drain.sh --off). It takes no jobs,
 *   so it is never sent an action, and an off primary wakes the overflow tier.
 *   `cannotAdmit`: lib/admit-gate.js admissionBlocker() as the host reported
 *   it ({ reason, ... }), or null. Its runners are kept offline.
 * @param {object[]} input.runners  - fleet runners: { name, dirName, repo, hostId,
 *   local, labels, ghStatus, ghUnknown, workingLocally, ghBusy, drainState,
 *   drainBy, ephemeral, lane }
 *   `lane`: 'heavy' or 'light', the hook's lane for the job the runner has now
 *   (null: none, or not known, which counts as heavy as in the hook).
 * @param {object[]} input.queue    - queued runs, one entry per label set (queueEntries()):
 *   { id, key, repo, labels, queuedSinceMs, cause, lanes }
 *   `lanes`: the lanes of its queued jobs ('heavy', 'light'); missing is heavy.
 *   `key`: tells two entries of one run apart; missing is the run id.
 * @param {object|null} [input.hook] - the primary's admission hook as its log
 *   says now: { runners: { [name]: { lane, waiting } } }, each runner whose
 *   newest line admitted or is holding a job. Null: not known (the lane counts
 *   are then trusted as they are).
 * @param {object|null} [input.repoLanes] - { [repo]: { light, heavy, simulator } },
 *   jobs the primary's hook admitted per lane lately.
 * @param {object|null} [input.night] - the night rule for standby hosts:
 *   { mode, active, maxBusy, until, window, timeZone }, `active` while inside
 *   the window. Null, or mode off: no rule.
 * @returns {{ state: object, decision: object }}
 */
export function decideTiers({ config, now, state = null, primary, standby = [], runners = [], queue = [], hook = null, repoLanes = null, night = null }) {
  const cfg = { ...TIERS_DEFAULTS, ...config, caps: { ...TIERS_DEFAULTS.caps, ...(config?.caps ?? {}) } };
  const prev = state ?? {};
  const standbyIds = new Set(standby.map((h) => h.id));
  const own = (r) => Boolean(r.drainState) && r.drainBy === DRAIN_OWNER;
  const operatorDrained = (r) => Boolean(r.drainState) && r.drainBy !== DRAIN_OWNER;
  const busy = (r) => Boolean(r.workingLocally || r.ghBusy);
  const online = (r) => r.ghStatus === 'online' && !r.ghUnknown;

  // The primary's runners are the ones it hosts and reports itself. Runners
  // GitHub knows about on machines with no agent (another host's release
  // runners) carry no hostId and are never the controller's to touch.
  const primaryRunners = runners.filter((r) => !r.ephemeral && r.hostId === primary.id && r.local !== false && r.dirName);
  const standbyRunners = runners.filter((r) => !r.ephemeral && standbyIds.has(r.hostId));
  const isFloor = (r) => repoIn(r.repo, cfg.floorRepos);
  const floorRunners = standbyRunners.filter(isFloor);

  // ---- sole runners --------------------------------------------------------------
  // A standby runner is overflow only while some runner outside the overflow
  // tier can take every job it can: same repo, a label set that covers its
  // own, and not drained by an operator. Without one, draining it does not
  // send its repo's jobs to the primary; it strands them. On 10-19/20
  // ultra-lamp-agent (labels ci) was lamp-agent's only `ci` runner, its twin
  // on the Mini a `release` runner, and every lamp-agent PR queued behind the
  // drain. Such a runner is "sole" and kept online like the floor. A runner
  // whose labels are unknown (GitHub did not answer) keeps its last reading.
  const notFloor = standbyRunners.filter((r) => !isFloor(r));
  const notFloorNames = new Set(notFloor.map((r) => r.name));
  const outside = runners.filter((r) => !r.ephemeral && !notFloorNames.has(r.name));
  const soleNames = new Set();
  for (const r of notFloor) {
    const known = (r.labels ?? []).length > 0;
    const sole = known
      ? !outside.some((o) => o.repo === r.repo && !operatorDrained(o) && covers(o.labels, r.labels))
      : (prev.sole ?? []).includes(r.name);
    if (sole) soleNames.add(r.name);
  }
  const soleRunners = notFloor.filter((r) => soleNames.has(r.name));
  const overflowRunners = notFloor.filter((r) => !soleNames.has(r.name));
  const extraLabels = (r) => lower(r.labels).filter((l) => !['self-hosted', 'macos', 'linux', 'windows', 'arm64', 'x64'].includes(l));
  const isSim = (r) => isSimulatorRunner(r.name, cfg.simulatorRunners);

  // ---- hosts that cannot admit -------------------------------------------------
  // On as soon as a host reports a blocker; off only after it has reported
  // none for admitResumeAfterMs. Null (an agent too old to say) is "can".
  const admit = {};
  for (const h of [primary, ...standby]) {
    if (!h?.id) continue;
    const p = prev.admit?.[h.id];
    if (h.cannotAdmit) {
      admit[h.id] = { on: true, since: p?.on ? p.since : now, clearSince: null, reason: h.cannotAdmit.reason ?? 'admission blocked' };
    } else if (p?.on) {
      const clearSince = p.clearSince ?? now;
      admit[h.id] = now - clearSince >= cfg.admitResumeAfterMs
        ? { on: false, since: now, clearSince: null, reason: null }
        : { ...p, clearSince };
    } else {
      admit[h.id] = { on: false, since: p?.since ?? null, clearSince: null, reason: null };
    }
  }
  const blockedWhy = (id) => {
    const a = admit[id];
    if (!a?.on) return null;
    return a.clearSince == null ? a.reason : `${a.reason} until ${secs(now - a.clearSince)} ago`;
  };
  const primaryBlocked = Boolean(admit[primary.id]?.on);

  // ---- primary lanes ---------------------------------------------------------
  // Busy is the number of jobs with a Runner.Worker on the primary, which
  // includes jobs the admission hook is holding: a held job means the lane is
  // full (or the disk floor is, which the disk-floor rung reports).
  //
  // With the hook's lanes enforced (caps.heavy and caps.light), each Worker
  // counts in the lane its job is in, as the hook counts it: `light`, or
  // `heavy` for everything else (a Simulator runner's job, an unknown one, one
  // the hook has not classified yet). The total is what the hook's slots
  // hold: each lane's Workers up to that lane's cap, since a held job has no
  // slot. Until 12-02 one build lane at FLEET_ADMIT_MAX_CONCURRENT counted
  // every Worker: forge read 10/8 with six heavy jobs held, so 65 of its 75
  // runners stayed parked while the light lane (12 slots) sat empty and light
  // jobs from every repo queued for hours.
  //
  // `busy` counts held jobs too, so heavy can read 5/4 while the total (slots
  // only) reads 4: `running` and `held` split it. On forge 12-05 that read as a
  // leaked count; the hook's log agreed with it on 143 of 156 steps (4 running,
  // 1 held), the rest off by one for a few seconds.
  const violations = [];
  const healed = [];
  const clock = (v) => (v != null && v > now ? (violations.push({ id: 'clock', detail: `a timer stood ${secs(v - now)} in the future; reset` }), now) : v);

  // ---- phantom Workers ---------------------------------------------------------
  // A Runner.Worker on a runner GitHub reports online and idle is not running a
  // job GitHub knows about. Trusted for phantomGraceMs (GitHub's busy flag lags
  // a job's start), then left out of every count and reported.
  const phantomSince = {};
  for (const r of primaryRunners) {
    if (r.workingLocally && online(r) && !r.ghBusy) {
      phantomSince[r.name] = clock(prev.phantomSince?.[r.name]) ?? now;
    }
  }
  const phantoms = Object.keys(phantomSince).filter((n) => now - phantomSince[n] >= cfg.phantomGraceMs).sort();
  if (phantoms.length) {
    violations.push({ id: 'phantom-worker', detail: `${phantoms.length} Worker(s) on runners GitHub reports idle for over ${secs(cfg.phantomGraceMs)}, left out of the lane counts: ${phantoms.slice(0, 6).join(', ')}` });
  }
  const phantomSet = new Set(phantoms);

  const split = cfg.caps.heavy > 0 && cfg.caps.light > 0;
  const working = primaryRunners.filter((r) => r.workingLocally && !phantomSet.has(r.name));
  const jobLane = (r) => (!isSim(r) && r.lane === 'light' ? 'light' : 'heavy');
  const heavyBusy = working.filter((r) => jobLane(r) === 'heavy').length;
  const lightBusy = working.length - heavyBusy;

  // ---- the hook's own view -------------------------------------------------------
  // Its live holders: a runner whose newest hook line admitted or is holding a
  // job AND that has a Worker now (a line with no Worker behind it is a job
  // whose end the log never got). A Simulator job takes a heavy slot as well.
  let hookView = null;
  if (hook?.runners) {
    hookView = { heavy: 0, light: 0, simulator: 0, total: 0, build: 0 };
    for (const r of working) {
      const h = hook.runners[r.name];
      if (!h) continue;
      const lane = h.lane === 'simulator' || isSim(r) ? 'simulator' : h.lane === 'light' ? 'light' : 'heavy';
      if (lane === 'light') hookView.light += 1;
      else hookView.heavy += 1;
      if (lane === 'simulator') hookView.simulator += 1;
      hookView.build += 1;
      if (!h.waiting) hookView.total += 1;
    }
  }

  const lanes = {};
  const laneDefs = split
    ? [
      ['heavy', cfg.caps.heavy, heavyBusy],
      ['light', cfg.caps.light, lightBusy],
      ['total', cfg.caps.total ?? 0, Math.min(heavyBusy, cfg.caps.heavy) + Math.min(lightBusy, cfg.caps.light)],
      ['simulator', cfg.caps.simulator, working.filter(isSim).length],
    ]
    : [
      ['build', cfg.caps.build, working.length],
      ['simulator', cfg.caps.simulator, working.filter(isSim).length],
    ];
  const atCapSince = { ...(prev.atCapSince ?? {}) };
  const freeSince = { ...(prev.freeSince ?? {}) };
  const disagreeSince = {};
  const evidenceAt = { ...(prev.evidenceAt ?? {}) };
  const ghBusyWorking = working.filter((r) => r.ghBusy).length;
  for (const [lane, cap, n] of laneDefs) {
    if (!cap) continue;
    const countAtCap = n >= cap;
    // The hook disagrees when its live holders leave the lane room. Within
    // hookGraceMs that is a job the hook has not logged yet; past it, the
    // count is wrong and the hook's is used.
    const hookN = hookView ? hookView[lane] : null;
    const disagrees = countAtCap && hookN != null && hookN < cap;
    if (disagrees) disagreeSince[lane] = clock(prev.disagreeSince?.[lane]) ?? now;
    const distrusted = disagrees && now - disagreeSince[lane] > cfg.hookGraceMs;
    if (distrusted) {
      violations.push({ id: 'hook-disagrees', lane, detail: `${lane} lane counted ${n}/${cap}, but the hook holds ${hookN} for over ${secs(now - disagreeSince[lane])}: counted as the hook counts it` });
    }
    const atCap = countAtCap && !distrusted;
    // Evidence the lane is really full: the hook agrees, or (no hook view)
    // GitHub reports at least that many of the primary's Workers busy.
    if (atCap && (hookN != null ? hookN >= cap : Math.min(n, ghBusyWorking) >= cap)) evidenceAt[lane] = now;
    atCapSince[lane] = atCap ? (clock(atCapSince[lane]) ?? now) : null;
    freeSince[lane] = atCap ? null : (clock(freeSince[lane]) ?? now);
    lanes[lane] = {
      busy: distrusted ? hookN : n,
      running: Math.min(distrusted ? hookN : n, cap),
      held: Math.max(0, (distrusted ? hookN : n) - cap),
      cap,
      atCap,
      hook: hookN,
      atCapForMs: atCap ? now - atCapSince[lane] : 0,
      freeForMs: atCap ? 0 : now - freeSince[lane],
      evidenceAt: evidenceAt[lane] ?? null,
      // Full by the count, and something other than the count agreed lately.
      evidenced: atCap && evidenceAt[lane] != null && now - evidenceAt[lane] <= cfg.hookGraceMs,
    };
  }
  // What the lanes report must add up: the total is the heavy and light slots
  // in use, never more than their caps allow and never more Workers than exist.
  if (split && lanes.total && lanes.heavy && lanes.light) {
    const sum = lanes.heavy.running + lanes.light.running;
    if (!lanes.total.atCap && lanes.total.busy !== sum && !violations.some((v) => v.id === 'hook-disagrees')) {
      violations.push({ id: 'lane-sum', detail: `total ${lanes.total.busy} is not heavy ${lanes.heavy.running} + light ${lanes.light.running} running` });
    }
  }
  for (const [lane, l] of Object.entries(lanes)) {
    if (l.busy > working.length) violations.push({ id: 'lane-over-workers', lane, detail: `${lane} lane counts ${l.busy} jobs with ${working.length} Workers on the primary` });
  }

  // ---- self-drain hysteresis ---------------------------------------------------
  // Whether each lane is shedding (its idle primary runners drained), with
  // `since` the time it last started or stopped. Entering needs the lane at cap
  // for selfDrainAfterMs and open for selfMinOpenMs; leaving needs room for
  // selfResumeAfterMs and a hold of selfMinHoldMs. At start a lane whose
  // runners the controller already drained is shedding, held from now.
  // Which lanes a runner's next job can land in: the Simulator lane only for a
  // Simulator runner, the light lane only for any other, the rest for all.
  // With two lanes, a runner of a repo whose jobs are nearly all light
  // (lightRepoShare of the hook's admissions lately) is no member of the heavy
  // lane: a full heavy lane leaves it online for the light lane.
  const lightRepos = new Set();
  if (split) {
    for (const [repo, c] of Object.entries(repoLanes ?? {})) {
      const n = (c.light ?? 0) + (c.heavy ?? 0) + (c.simulator ?? 0);
      if (n >= Math.max(1, cfg.lightRepoMinJobs) && (c.light ?? 0) / n >= cfg.lightRepoShare) lightRepos.add(repo);
    }
  }
  const lightRepo = (r) => !isSim(r) && lightRepos.has(r.repo);
  const memberOf = (r, lane) => (lane === 'simulator' ? isSim(r)
    : lane === 'light' ? !isSim(r)
      : lane === 'heavy' ? !lightRepo(r)
        : true);
  const shed = {};
  // At start, with two lanes, the controller's drains are put down to the
  // lanes at their cap now, if any: a drained runner is a member of every lane
  // it can take a job for, and holding the light lane shut for a drain the
  // heavy lane made kept light repos parked ten minutes after every restart.
  const atCapAtStart = Object.keys(lanes).filter((k) => lanes[k].atCap);
  for (const [lane, l] of Object.entries(lanes)) {
    let s = prev.shed?.[lane];
    if (s) s = { ...s, since: clock(s.since) };
    if (!s) {
      const members = primaryRunners.filter((r) => (lane === 'build' ? !isSim(r) : memberOf(r, lane)));
      const theirs = !split || !atCapAtStart.length || atCapAtStart.includes(lane);
      s = theirs && members.some(own) ? { on: true, since: now } : { on: false, since: null };
    }
    if (!s.on && l.atCap && l.evidenced && l.atCapForMs >= cfg.selfDrainAfterMs
      && (s.since == null || now - s.since >= cfg.selfMinOpenMs)) {
      s = { on: true, since: now };
    } else if (s.on && !l.atCap && l.freeForMs >= cfg.selfResumeAfterMs
      && now - s.since >= cfg.selfMinHoldMs) {
      s = { on: false, since: now };
    } else if (s.on && now - Math.max(s.since ?? now, l.evidenceAt ?? 0) > cfg.shedNoEvidenceMs) {
      // Shedding this long with nothing to show the lane is full: stop, and
      // let the resume below bring its runners back, past the hold.
      healed.push({ lane, detail: `${lane} lane shed for ${secs(now - s.since)} with no evidence it was full for ${secs(now - Math.max(s.since ?? now, l.evidenceAt ?? 0))}: stopped shedding` });
      s = { on: false, since: now, healed: true };
    }
    shed[lane] = s;
    l.shedding = s.on;
    l.shedSince = s.since;
  }
  // A runner is held drained while any of its lanes is shedding, and newly
  // drained only while such a lane is also at cap right now: a hold delays
  // resumes, it never drains more of a lane that has room.
  // Signing runners (`apple-release`) shed with the build lane like any other:
  // their jobs match `*:release*` in FLEET_ADMIT_HEAVY_PATTERNS, so a full
  // build lane holds them in the hook too. On forge over 11-17..12-01 a
  // release job waited 2-9 min for a heavy slot and ran 3-29 min. Kept online,
  // a signing runner would take the job only to hold it against its timeout
  // while ultra's release twin sat free.
  // With two lanes an idle runner is held while either lane it can take a job
  // for sheds: GitHub may hand it a heavy job or a light one.
  const lanesOf = (r) => Object.keys(shed).filter((k) => memberOf(r, k));
  // A primary that cannot admit holds every runner drained, whatever its lanes.
  const held = (r) => primaryBlocked || lanesOf(r).some((k) => shed[k].on);
  const drainLane = (r) => (primaryBlocked ? 'admission' : lanesOf(r).find((k) => shed[k].on && lanes[k].atCap) ?? null);

  // ---- standby hosts ---------------------------------------------------------
  const hostInfo = new Map(standby.map((h) => {
    const age = h.lastHeartbeat ? now - h.lastHeartbeat : Infinity;
    return [h.id, {
      id: h.id,
      name: h.name ?? h.id,
      reachable: age <= cfg.commandStaleMs,
      critical: h.memPressure === 'critical',
      off: Boolean(h.off),
      cannotAdmit: blockedWhy(h.id),
      heartbeatAgeMs: Number.isFinite(age) ? age : null,
    }];
  }));
  const usableHost = (id) => {
    const h = hostInfo.get(id);
    return Boolean(h && h.reachable && !h.critical && !h.off && !h.cannotAdmit);
  };

  // ---- queue -----------------------------------------------------------------
  const keyOf = (q) => q.key ?? q.id;
  const runCount = (qs) => new Set(qs.map((q) => q.id)).size;
  const jobFits = (q, r) => r.repo === q.repo && covers(r.labels, q.labels ?? []);
  const idlePrimaryFor = (q) => primaryRunners.some((r) => jobFits(q, r) && online(r) && !r.drainState && !busy(r));
  // Only work the fleet could actually run counts. A run waiting for a label
  // no runner carries is config drift; resuming a host would not move it.
  const servable = queue.filter((q) => !NOT_RUNNER_CAUSES.includes(q.cause)
    && (primaryRunners.some((r) => jobFits(q, r)) || standbyRunners.some((r) => jobFits(q, r))));
  // Waking the whole overflow tier only helps a run some overflow runner fits;
  // and only such runs, or the primary's, hold that tier online. A run only a
  // sole or floor runner fits is theirs, and they are online anyway.
  const tierQueue = servable.filter((q) => primaryRunners.some((r) => jobFits(q, r)) || overflowRunners.some((r) => jobFits(q, r)));
  const stuck = tierQueue.filter((q) => (q.queuedSinceMs ?? 0) > cfg.queueAgeMs
    && !idlePrimaryFor(q)
    && overflowRunners.some((r) => jobFits(q, r)));

  // A run that no runner outside the overflow tier can take soon (online and
  // not drained, or drained by this controller, which brings it back) wakes
  // one overflow runner that fits it at once, whatever the tier is doing. The
  // queue-age trigger would get there after FLEET_TIERS_QUEUE_AGE_S, by waking
  // every overflow runner on the host for one repo's job.
  const overflowNames = new Set(overflowRunners.map((r) => r.name));
  const takesSoon = (o, q) => !o.ephemeral && !overflowNames.has(o.name) && jobFits(q, o)
    && !operatorDrained(o) && ((online(o) && !o.drainState) || own(o));
  const wake = new Map();
  for (const q of [...servable].sort((a, b) => (b.queuedSinceMs ?? 0) - (a.queuedSinceMs ?? 0))) {
    if (runners.some((o) => takesSoon(o, q))) continue;
    const fit = overflowRunners.filter((r) => jobFits(q, r) && !operatorDrained(r) && usableHost(r.hostId) && !wake.has(r.name));
    const r = fit.find((x) => !x.drainState && online(x) && !busy(x))
      ?? fit.find(own)
      ?? fit.find((x) => !x.drainState);
    if (r) wake.set(r.name, q.id);
  }

  // ---- resume triggers ---------------------------------------------------------
  const triggers = [];
  const primaryAge = primary.lastHeartbeat ? now - primary.lastHeartbeat : Infinity;
  if (primaryAge > cfg.primaryStaleMs) {
    triggers.push({ id: 'primary-down', detail: Number.isFinite(primaryAge) ? `no heartbeat for ${secs(primaryAge)}` : 'never reported' });
  }
  if (primary.off) triggers.push({ id: 'primary-off', detail: 'the primary is switched off' });
  for (const rung of primary.rungs ?? []) {
    if (UNFIT_RUNGS.includes(rung)) triggers.push({ id: `primary-${rung}`, detail: `verdict rung ${rung} on the primary` });
  }
  if (primary.memPressure === 'critical') triggers.push({ id: 'primary-memory-critical', detail: 'memory pressure critical on the primary' });
  if (primaryBlocked) triggers.push({ id: 'primary-cannot-admit', detail: `the primary cannot start jobs: ${blockedWhy(primary.id)}` });
  for (const [lane, l] of Object.entries(lanes)) {
    if (l.atCap && l.evidenced && l.atCapForMs >= cfg.resumeAfterBusyMs) {
      triggers.push({ id: 'primary-at-cap', detail: `${lane} lane ${l.running}/${l.cap}${l.held ? ` +${l.held} held` : ''} for ${secs(l.atCapForMs)}` });
    }
  }
  if (stuck.length) {
    const repos = [...new Set(stuck.map((q) => String(q.repo).split('/').pop()))];
    triggers.push({ id: 'queue-age', detail: `${runCount(stuck)} run(s) queued over ${secs(cfg.queueAgeMs)} with no idle primary runner: ${repos.slice(0, 4).join(', ')}` });
  }

  const anyLaneAtCap = Object.values(lanes).some((l) => l.atCap);
  const quiet = !anyLaneAtCap && tierQueue.length === 0 && triggers.length === 0;
  const quietSince = quiet ? (prev.quietSince ?? now) : null;
  const quietForMs = quiet ? now - quietSince : 0;

  // ---- the overflow tier -------------------------------------------------------
  // At start, the tier is whatever the runners say: a fleet with overflow
  // runners online starts active and is drained only after a full quiet period.
  let overflow = prev.overflow
    ?? (overflowRunners.some((r) => !r.drainState) ? 'active' : 'standby');
  let since = clock(prev.since) ?? now;
  // `reason` says why the tier is where it is NOW; `entryReason` why it went
  // there. Until 12-05 the reason was written only on the switch, so forge's
  // log repeated "heavy lane 5/4 for 101s" from 00:17 to 14:00 while the lane
  // came and went: a stale sentence that read as a frozen timer.
  let entryReason = prev.entryReason ?? prev.reason
    ?? (overflow === 'active' ? 'overflow runners were online at start' : 'overflow runners were drained at start');
  const anyUsable = standby.some((h) => usableHost(h.id));
  if (triggers.length) {
    if (overflow !== 'active' && anyUsable) {
      overflow = 'active';
      since = now;
      entryReason = triggers.map((t) => t.detail).join('; ');
    }
  } else if (overflow === 'active' && quiet && quietForMs >= cfg.drainAfterQuietMs) {
    overflow = 'standby';
    since = now;
    entryReason = `primary had headroom and nothing queued for ${secs(quietForMs)}`;
  }
  let reason = entryReason;
  if (overflow === 'active' && triggers.length) {
    reason = triggers.map((t) => t.detail).join('; ');
  } else if (overflow === 'active') {
    const notQuiet = [
      ...Object.entries(lanes).filter(([, l]) => l.atCap).map(([k, l]) => `${k} lane ${l.running}/${l.cap}`),
      ...(tierQueue.length ? [`${runCount(tierQueue)} run(s) queued`] : []),
    ];
    reason = notQuiet.length
      ? `no trigger now; not quiet: ${notQuiet.join(', ')}`
      : `no trigger now; quiet for ${secs(quietForMs)}, drains after ${secs(cfg.drainAfterQuietMs)}`;
  }

  // ---- per-runner actions --------------------------------------------------------
  const pending = {};
  for (const [name, p] of Object.entries(prev.pending ?? {})) {
    if (now - p.at < cfg.retryMs) pending[name] = p;
  }
  const actions = [];
  const deferred = [];
  const drainingNow = new Set();
  const want = (r, action, tier, why) => {
    const done = action === 'drain' ? own(r) : !r.drainState;
    if (done) {
      delete pending[r.name];
      return;
    }
    // Counted as on its way out even while a drain sent earlier is in flight,
    // so nothing below leans on it as a twin.
    if (action === 'drain') drainingNow.add(r.name);
    if (pending[r.name]?.action === action) return;
    actions.push({ hostId: r.hostId, name: r.name, dirName: r.dirName ?? r.name, repo: r.repo, action, tier, reason: why });
  };

  const off = cfg.mode === 'off';

  // ---- the night rule for standby hosts (header, "THE NIGHT RULE") --------------
  const nightMode = TIER_MODES.includes(night?.mode) ? night.mode : 'off';
  const nightOn = !off && nightMode !== 'off' && Boolean(night?.active);
  const nightMax = Number.isFinite(Number(night?.maxBusy)) ? Math.max(0, Math.floor(Number(night.maxBusy))) : 2;
  const nightUntil = night?.until ?? 'the window ends';
  const nightHosts = {};
  const nightSlot = new Map();
  if (nightOn) {
    for (const h of standby) {
      if (!h?.id) continue;
      const mine = standbyRunners.filter((r) => r.hostId === h.id);
      const busyN = mine.filter(busy).length;
      const slots = Math.max(0, nightMax - busyN);
      let left = slots;
      // A run some runner off this host can take soon (online and not drained,
      // or drained by this controller, which brings it back) can wait for it.
      const elsewhere = (q) => runners.some((o) => !o.ephemeral && o.hostId !== h.id && jobFits(q, o)
        && !operatorDrained(o) && ((online(o) && !o.drainState) || own(o)));
      // Runs only this host can take come first; the rest only while the
      // overflow tier is active, as they would without the rule.
      const wanted = servable
        .filter((q) => mine.some((r) => jobFits(q, r)))
        .map((q) => ({ q, only: !elsewhere(q) }))
        .filter(({ q, only }) => only || (overflow === 'active' && overflowRunners.some((r) => r.hostId === h.id && jobFits(q, r))))
        .sort((a, b) => (Number(b.only) - Number(a.only)) || ((b.q.queuedSinceMs ?? 0) - (a.q.queuedSinceMs ?? 0)));
      const waitingRuns = new Set();
      const onlyRuns = new Set();
      for (const { q, only } of wanted) {
        const fit = left > 0 && usableHost(h.id)
          ? mine.filter((r) => jobFits(q, r) && !operatorDrained(r) && !busy(r) && !nightSlot.has(r.name))
          : [];
        const r = fit.find((x) => !x.drainState && online(x))
          ?? fit.find((x) => pending[x.name]?.action === 'resume')
          ?? fit.find(own);
        if (!r) {
          waitingRuns.add(q.id);
          if (only) onlyRuns.add(q.id);
          continue;
        }
        nightSlot.set(r.name, q.id);
        left -= 1;
      }
      nightHosts[h.id] = { id: h.id, name: h.name ?? h.id, busy: busyN, maxBusy: nightMax, slots, waiting: waitingRuns.size, onlyWaiting: onlyRuns.size };
    }
  }
  // What the rule wants for one standby runner: { action, why } (action null:
  // the rule leaves it to the tiers), or null for a runner it does not cover.
  const nightWant = (r) => {
    const nh = nightOn ? nightHosts[r.hostId] : null;
    if (!nh || operatorDrained(r)) return null;
    if (nightSlot.has(r.name)) {
      return { action: 'resume', why: `night rule: a slot on ${nh.name} for queued run ${nightSlot.get(r.name)} (at most ${nightMax} busy until ${nightUntil})` };
    }
    if (busy(r)) {
      return nh.busy > nightMax && r.workingLocally
        ? { action: 'drain', why: `night rule: ${nh.busy} busy on ${nh.name}, over ${nightMax}: stops after its current job, until ${nightUntil}` }
        : { action: null };
    }
    return { action: 'drain', why: `night rule: at most ${nightMax} busy CI runners on ${nh.name} until ${nightUntil}` };
  };
  const nightWould = [];
  // True when the rule decided this runner (enforce), so the tiers' own logic
  // is skipped for it. In observe it only records what it would do.
  const nightRules = (r, tier) => {
    const n = nightWant(r);
    if (!n?.action) return false;
    // An operator's drain was ruled out above, so any drain marker is ours.
    const done = n.action === 'drain' ? Boolean(r.drainState) : !r.drainState;
    if (nightMode === 'enforce') {
      // A slotted runner already online is simply kept so.
      if (n.action === 'resume' && done) return true;
      want(r, n.action, tier, n.why);
      return true;
    }
    if (!done) nightWould.push({ hostId: r.hostId, name: r.name, action: n.action, tier, reason: n.why });
    return false;
  };

  for (const [tier, r] of [...floorRunners.map((x) => ['floor', x]), ...soleRunners.map((x) => ['sole', x])]) {
    // Never drained by the controller, except on a host that cannot admit:
    // there a floor runner only takes jobs to hold them, and at night (the
    // night rule). One it drained (for that, under an older floor list, or
    // before it was known to be sole) goes back online.
    if (operatorDrained(r)) continue;
    if (nightRules(r, tier)) continue;
    const why = hostInfo.get(r.hostId)?.cannotAdmit;
    if (why && !off) {
      want(r, 'drain', tier, `${hostInfo.get(r.hostId).name} cannot start jobs: ${why}`);
      continue;
    }
    if (own(r)) {
      want(r, 'resume', tier, tier === 'floor' ? 'floor runners stay online'
        : `the only runner for ${String(r.repo).split('/').pop()} with labels ${extraLabels(r).join(',') || lower(r.labels).join(',')}`);
    }
  }

  for (const r of overflowRunners) {
    if (operatorDrained(r)) continue;
    const h = hostInfo.get(r.hostId);
    // Before the covering check: a primary runner whose twin the rule drains
    // is twinless from here on, so it is parked and its jobs queue for the
    // primary.
    if (!off && nightRules(r, 'overflow')) continue;
    if (off) {
      if (own(r)) want(r, 'resume', 'overflow', 'tiers switched off');
      continue;
    }
    const wantOnline = (overflow === 'active' || wake.has(r.name)) && !h?.critical && !h?.cannotAdmit;
    if (wantOnline) {
      if (own(r)) {
        want(r, 'resume', 'overflow', overflow === 'active' ? reason
          : `queued run ${wake.get(r.name)} fits no runner outside the overflow tier`);
      }
      continue;
    }
    if (r.drainState) continue;
    // Never drain the twin a self-drained primary runner is relying on: the
    // primary runner comes back first (its lane has room by now), then this.
    // A runner on a host that cannot admit is covering nothing: the primary
    // runner is resumed this same step (it has no twin), and this one goes.
    const covering = !h?.cannotAdmit
      && primaryRunners.some((p) => own(p) && p.repo === r.repo && covers(r.labels, p.labels));
    if (covering) {
      deferred.push({ name: r.name, reason: 'still covering a self-drained primary runner' });
      continue;
    }
    const why = h?.cannotAdmit ? `${h.name} cannot start jobs: ${h.cannotAdmit}`
      : h?.critical ? 'memory pressure critical on the standby host' : reason;
    want(r, 'drain', 'overflow', why);
  }

  // A standby runner that is online now and will stay online: what a primary
  // runner needs before it may be drained.
  const twinFor = (p) => standbyRunners.find((r) => r.repo === p.repo
    && covers(r.labels, p.labels)
    && online(r) && !r.drainState && !drainingNow.has(r.name)
    && usableHost(r.hostId));

  const selfDrain = cfg.selfDrain && !off;
  const park = selfDrain && cfg.park;
  // With parking on, a primary-only repo is simply twinless: it is never sent
  // to the standby host, but it may wait in GitHub's queue like any other.
  const twinOf = (p) => (repoIn(p.repo, cfg.primaryOnlyRepos) ? null : twinFor(p));

  // ---- metered release of parked runners ---------------------------------------
  // A parked runner coming back takes a queued job at once, so bringing every
  // parked runner back when one slot frees would only move the hold back into
  // the hook. Instead each lane's free slots (cap minus Workers, held jobs
  // included) go to the oldest queued runs a twinless primary runner can
  // serve: first a runner already online and idle for it, else a parked one.
  // A runner GitHub has handed a job whose Worker has not started yet is
  // already spending a slot. A primary that cannot admit has no slots.
  //
  // With two lanes a run is released into the lane its queued job classifies
  // into (lib/job-class.js admitLaneOf, the hook's order), and only while that
  // lane and the total have a slot: light runs keep moving while the heavy
  // lane is full. GitHub still hands a released runner any job its labels
  // match, so one released for a light run can take a heavy one. That costs
  // nothing extra: its Worker counts as heavy from the next step on, so no
  // further heavy run is released, and the job waits in the hook as it would
  // have before. Each release is one runner for one queue entry: a run's jobs
  // that ask for different labels are different entries (queueEntries()).
  //
  // Slots alone are not a fair order: a runner that stays awake never asks for
  // one. A run that only parked runners fit, and that has waited starveAfterMs
  // with no slot in its lane, reserves the lane: below, that lane's busy runners
  // are drained to stop after their job. It is still released only into a free
  // slot, so the cap holds and it spends none of its own timeout in the hook.
  // A run an awake runner fits (busy or idle, on either host) is not starved:
  // that runner takes it next.
  //
  // Two kinds of queued run would hold a reservation forever, since no runner can
  // start them, and stop the lane for everyone else. Both were live on forge when
  // this first ran (12-24: five runs GitHub had listed as queued for 16 days with
  // no job at all):
  //  - one with no job known (no labels): it stands behind every run that has
  //    one, and never reserves;
  //  - one GitHub holds itself (a concurrency group), which reads as waiting for
  //    a host while its runners are parked: its wait counts from the last step it
  //    had a slot, so it reserves again only after another starveAfterMs.
  const slotted = new Map();
  const slots = {};
  const reserved = new Map();
  const starving = [];
  const slotAt = {};
  for (const q of queue) if (prev.slotAt?.[keyOf(q)] != null) slotAt[keyOf(q)] = clock(prev.slotAt[keyOf(q)]);
  const jobKnown = (q) => (q.labels ?? []).length > 0;
  const starved = (q) => cfg.starveAfterMs > 0 && jobKnown(q)
    && Math.min(q.queuedSinceMs ?? 0, now - (slotAt[keyOf(q)] ?? -Infinity)) >= cfg.starveAfterMs
    && !primaryBlocked && !awakeFor(q);
  const awakeFor = (q) => [...primaryRunners, ...standbyRunners].some((r) => jobFits(q, r) && online(r) && !r.drainState);
  if (park) {
    for (const [k, l] of Object.entries(lanes)) slots[k] = primaryBlocked ? 0 : Math.max(0, l.cap - l.busy);
    // The lanes one job of `lane` on runner r takes a slot in.
    const meter = (r, lane) => (split
      ? (isSim(r) ? ['heavy', 'simulator', 'total'] : [lane === 'light' ? 'light' : 'heavy', 'total'])
      : ['build', 'simulator'].filter((k) => k === 'build' || isSim(r))
    ).filter((k) => k in slots);
    const spend = (ks) => { for (const k of ks) slots[k] -= 1; };
    for (const r of primaryRunners) if (r.ghBusy && !r.workingLocally) spend(meter(r, r.lane));
    // A runner with a standby twin is released too, but only into the light
    // lane: light work on the primary while the light lane has room is the
    // point of "primary first"; a heavy run goes to the twin as before. Until
    // 12-05 twinned runners were never released, so with overflow active every
    // repo with a standby twin sent its light jobs to the standby host, where
    // they queued behind its heavy line, while forge's light lane sat at 0/12.
    const parkable = (r) => !operatorDrained(r) && !busy(r)
      && (own(r) || (!r.drainState && online(r)));
    // `servable` leaves out runs GitHub itself is holding (concurrency-block,
    // which lib/queue-cause.js now reports only while a runner that fits is
    // idle and online): a slot kept for one would sit unused.
    const waiting = [...servable].sort((a, b) => (Number(jobKnown(b)) - Number(jobKnown(a)))
      || ((b.queuedSinceMs ?? 0) - (a.queuedSinceMs ?? 0)));
    for (const q of waiting) {
      const fit = primaryRunners.filter((r) => jobFits(q, r) && parkable(r) && !slotted.has(r.name));
      const order = (xs) => xs.find((x) => !x.drainState)
        ?? xs.find((x) => pending[x.name]?.action === 'resume')
        ?? xs[0];
      // Twinless runners first: a twinned one has somewhere else to go.
      const r = order(fit.filter((x) => !twinOf(x))) ?? order(fit);
      if (!r) continue;
      const ks = (q.lanes?.length ? q.lanes : ['heavy'])
        .map((lane) => meter(r, lane))
        .filter((x) => !twinOf(r) || x.includes('light'))
        .find((x) => x.every((k) => slots[k] > 0));
      if (!ks) {
        if (starved(q)) {
          const full = [...new Set((q.lanes?.length ? q.lanes : ['heavy']).flatMap((lane) => meter(r, lane)))].filter((k) => slots[k] <= 0);
          for (const k of full) if (!reserved.has(k)) reserved.set(k, q);
          starving.push({ run: q.id, repo: q.repo, queuedForMs: q.queuedSinceMs, lanes: full });
        }
        continue;
      }
      spend(ks);
      slotted.set(r.name, q.id);
      slotAt[keyOf(q)] = now;
    }
  }

  for (const p of primaryRunners) {
    if (operatorDrained(p)) continue;
    const pinned = repoIn(p.repo, cfg.primaryOnlyRepos);
    const twin = park ? twinOf(p) : twinFor(p);
    if (own(p)) {
      if (!selfDrain) want(p, 'resume', 'primary', off ? 'tiers switched off' : 'self-drain disabled');
      else if (!park && pinned) want(p, 'resume', 'primary', 'repo is primary-only');
      else if (!park && !twin) want(p, 'resume', 'primary', 'no online standby twin');
      else if (!held(p)) {
        const freeFor = Math.min(...lanesOf(p).map((k) => lanes[k].freeForMs));
        want(p, 'resume', 'primary', Number.isFinite(freeFor) ? `lane below cap for ${secs(freeFor)}` : 'no lane to shed');
      } else if (slotted.has(p.name)) {
        want(p, 'resume', 'primary', `a host slot is free for queued run ${slotted.get(p.name)}`);
      }
      // Otherwise it stays drained: onto its twin, or parked with its jobs
      // queued at GitHub.
      continue;
    }
    const lane = drainLane(p);
    if (!selfDrain || (!park && pinned) || p.drainState || !lane) continue;
    // An idle runner kept online for a queued run in a lane with room: with
    // two lanes the other lane can be the one at cap.
    if (slotted.has(p.name)) continue;
    // A repo is never left with only drained runners unless parking is on:
    // then its jobs wait in GitHub's queue and a parked runner comes back for
    // them as slots free. Idle only for a lane at cap, whose jobs start in
    // minutes; a busy runner on a primary that cannot admit is drained too (it
    // stops when its job ends), or it takes the next job to hold it.
    // So is one in a lane a starved run has reserved.
    if (!online(p)) continue;
    if (busy(p) && lane !== 'admission') {
      const k = lanesOf(p).find((x) => reserved.has(x) && shed[x].on && lanes[x].atCap);
      if (k) {
        const q = reserved.get(k);
        want(p, 'drain', 'primary', `${k} lane reserved for run ${q.id} (${String(q.repo).split('/').pop()}), queued ${secs(q.queuedSinceMs)} behind parked runners: stops after its current job`);
      }
      continue;
    }
    if (!twin) {
      if (!park) {
        deferred.push({ name: p.name, reason: 'no online standby twin' });
        continue;
      }
      want(p, 'drain', 'primary', lane === 'admission'
        ? `parked, no standby twin: the primary cannot start jobs: ${blockedWhy(primary.id)}`
        : `parked, no standby twin: ${lane} lane at cap, so its jobs wait in GitHub's queue, not against their timeout`);
      continue;
    }
    want(p, 'drain', 'primary', lane === 'admission' ? `the primary cannot start jobs: ${blockedWhy(primary.id)}` : `${lane} lane at cap`);
  }

  // Commands only reach a host whose agent is reporting, and never one that is
  // switched off: resuming even the controller's own drain there would put an
  // off host back to work.
  const issued = [];
  for (const a of actions) {
    const hostOff = a.hostId === primary.id ? Boolean(primary.off) : Boolean(hostInfo.get(a.hostId)?.off);
    if (hostOff) {
      deferred.push({ name: a.name, reason: `${hostInfo.get(a.hostId)?.name ?? a.hostId} is switched off` });
      continue;
    }
    if (a.hostId !== primary.id && !hostInfo.get(a.hostId)?.reachable) {
      deferred.push({ name: a.name, reason: `${hostInfo.get(a.hostId)?.name ?? a.hostId} is not reporting` });
      continue;
    }
    issued.push(a);
  }
  const acting = cfg.mode === 'enforce' || off;
  if (acting) for (const a of issued) pending[a.name] = { action: a.action, at: now };

  const count = (rs) => ({
    total: rs.length,
    online: rs.filter((r) => !r.drainState && online(r)).length,
    drainedByTiers: rs.filter(own).length,
    drainedByOperator: rs.filter(operatorDrained).length,
  });

  const nextState = {
    overflow, since, reason, entryReason, atCapSince, freeSince, quietSince, shed, admit, pending, sole: [...soleNames].sort(),
    phantomSince, disagreeSince, evidenceAt, slotAt,
  };
  return {
    state: nextState,
    decision: {
      mode: cfg.mode,
      ts: now,
      overflow,
      since,
      reason,
      entryReason,
      triggers,
      // Self-checks that failed this step (each already corrected for in the
      // decision) and lanes this step stopped shedding for want of evidence.
      violations,
      healed,
      lightRepos: [...lightRepos].sort(),
      phantoms,
      quietForMs,
      drainInMs: overflow === 'active' && quiet ? Math.max(0, cfg.drainAfterQuietMs - quietForMs) : null,
      lanes,
      primaryCannotAdmit: blockedWhy(primary.id),
      hosts: [...hostInfo.values()],
      counts: {
        floor: count(floorRunners),
        sole: count(soleRunners),
        overflow: count(overflowRunners),
        primary: count(primaryRunners),
      },
      // Parked runners kept or brought online this step, by the queued run
      // each one's slot is for, and the lane slots left over.
      // `starving`: the runs a lane is reserved for, oldest first.
      release: park ? { slots, runners: Object.fromEntries(slotted), starving } : null,
      // Standby runners no runner outside the overflow tier can stand in for,
      // kept online like the floor.
      sole: [...soleNames].sort(),
      // Overflow runners kept or brought online this step for a queued run no
      // other runner can take, by run id.
      wake: Object.fromEntries(wake),
      // What this step would do (observe) or does (enforce).
      actions: issued,
      applied: cfg.mode === 'enforce' || (off && issued.length > 0),
      deferred,
      night: nightDecision(),
    },
  };

  function nightDecision() {
    const win = night?.window ?? null;
    const hosts = Object.values(nightHosts);
    const reason = !nightOn
      ? (nightMode === 'off' || off ? 'off' : `outside the window${win ? ` (${win})` : ''}`)
      : hosts.map((h) => `${h.name}: at most ${h.maxBusy} busy CI runners until ${nightUntil}: ${h.busy} busy, `
        + `${h.slots} slot(s), ${h.waiting ? `${h.waiting} run(s) waiting${h.onlyWaiting ? ` (${h.onlyWaiting} only ${h.name} can run)` : ''}` : 'nothing waiting'}`).join('; ')
        || 'no standby host';
    return {
      mode: off ? 'off' : nightMode,
      active: nightOn,
      window: win,
      timeZone: night?.timeZone ?? null,
      maxBusy: nightMax,
      until: nightOn ? nightUntil : null,
      hosts,
      slotted: Object.fromEntries(nightSlot),
      reason,
      // Enforce: the actions above whose reason is the rule. Observe: what it
      // would have changed, none of it done.
      actions: nightMode === 'enforce'
        ? issued.filter((a) => String(a.reason).startsWith('night rule'))
        : nightWould,
    };
  }
}
