// Evidence-based queue-cause classifier.
//
// Every queued run that has waited past a threshold gets a structured
// diagnosis: one primary cause, a confidence level, a list of evidence
// items that drove it, and a recommended action.
//
// WHY A CLASSIFIER OVER A BOOLEAN FLAG
//
// The existing `stuck-queue` drift rule forks on a single question: is there an
// idle runner or not? That answers two of ten causes. The others are invisible
// — a label mismatch looks like a capacity problem when you can see only that
// "all runners are busy", and host saturation looks like a capacity problem when
// the headroom gate is refusing additions. Misreading the cause leads to the
// wrong remedy: duplicating a runner into a label mismatch adds a second runner
// that also never matches. The fleet has already made that mistake.
//
// CAUSE PRECEDENCE (conservative order: most definitive first)
//
// 1. telemetry-unavailable  — GitHub or local probes failed; cannot diagnose
// 2. github-hosted          — the job asked for a GitHub-hosted runner, not this fleet
// 3. unserved               — no runner registered for this repo at all
// 4. role-unserved          — repo has runners, but not for this known job role
// 5. label-mismatch         — no runner matches the job's runs-on labels
// 6. runner-down            — the repo's runner exists but is offline/dead/draining, and the
//                             host agrees: GitHub's "offline" alone, for a runner the host
//                             shows working, is not enough (lib/state.js ownLifeEvidence)
// 7. concurrency-block      — workflow concurrency group limit reached, or account blocked
//    night-cap              — the night cap (lib/night-cap.js) parked the runner, or every
//                             runner for it is busy while the cap holds the host at its limit
// 8. host-saturation        — the headroom gate is refusing additions
// 9. repo-capacity          — all matching runners are busy; adding one would help
// 10. github-delay          — eligible idle runner exists; probable GitHub dispatch lag
//
// "probable" for github-delay because the API does not expose a dispatch-reason
// field — an idle runner that should have accepted a job is strong circumstantial
// evidence, but not proof.
//
// CONFIDENCE LEVELS
// high   — structural proof (no runner exists, labels do not match, all probes present)
// medium — corroborated but not definitive (busy + no capacity issues)
// low    — indirect evidence only (everything looks fine, still queued)

import { roleLabel, gitHubDisagreement } from './state.js';

export const CAUSES = {
  TELEMETRY_UNAVAILABLE: 'telemetry-unavailable',
  GITHUB_HOSTED: 'github-hosted',
  UNSERVED: 'unserved',
  ROLE_UNSERVED: 'role-unserved',
  LABEL_MISMATCH: 'label-mismatch',
  RUNNER_DOWN: 'runner-down',
  CONCURRENCY_BLOCK: 'concurrency-block',
  HOST_SATURATION: 'host-saturation',
  REPO_CAPACITY: 'repo-capacity',
  GITHUB_DELAY: 'github-delay',
  NIGHT_CAP: 'night-cap',
};

export const RECOMMENDED = {
  [CAUSES.TELEMETRY_UNAVAILABLE]: 'Wait for the next collector tick; act only once telemetry is restored.',
  [CAUSES.GITHUB_HOSTED]: 'Nothing to do here — this job runs on GitHub-hosted runners. If it is not starting, check GitHub Actions minutes, spending limits and the service status page.',
  [CAUSES.UNSERVED]: 'Register a runner for this repo.',
  [CAUSES.ROLE_UNSERVED]: 'Register a runner carrying this job role and its required labels.',
  [CAUSES.LABEL_MISMATCH]: 'Check that runs-on labels match a runner\'s labels. Do NOT add a runner — it will share the mismatch.',
  [CAUSES.RUNNER_DOWN]: 'Run health.sh --repair or restart the runner from the dashboard.',
  [CAUSES.CONCURRENCY_BLOCK]: 'GitHub is holding this run before dispatch. Check workflow concurrency, required approvals, billing, and GitHub Actions status.',
  [CAUSES.HOST_SATURATION]: 'Do not add another runner on this host. Let running jobs finish, reduce workflow fan-out, or add capacity on another host.',
  [CAUSES.REPO_CAPACITY]: 'Add a runner for this repo. The Capacity tab shows whether the host can take one.',
  [CAUSES.GITHUB_DELAY]: 'Probably fine — GitHub dispatch takes a few seconds. If the job is still queued in 2 minutes, check for GitHub API errors.',
  [CAUSES.NIGHT_CAP]: 'Nothing to do, and not your code: the night cap starts this run when a slot frees or its window ends.',
};

// The night cap's words for one run, from the fast tick's context:
// { active, until, maxBusy, window, busy, host }.
function nightCapResult(nightCap, evidence) {
  const host = nightCap.host ?? 'this host';
  evidence.push(`Night cap: ${host} runs at most ${nightCap.maxBusy} CI jobs from ${String(nightCap.window).replace('-', ' to ')}; ${nightCap.busy} running now`);
  return result(CAUSES.NIGHT_CAP, 'high', evidence, false, {
    recommended: `Held by the night cap until ${nightCap.until}. It starts when a slot frees or the window ends. Not your code: do not re-run or change it.`,
  });
}

/**
 * Classify why a single queued run has not been picked up.
 *
 * @param {object} opts
 * @param {object}   opts.run      - Shaped run from shapeRun(); must have status='queued'
 * @param {object[]} opts.runners  - Current snapshot.runners
 * @param {object}   opts.capacity - Current snapshot.capacity from headroom()
 * @param {object}   opts.api      - Current snapshot.api (remaining, etc.)
 * @param {object}   [opts.collector] - Current snapshot.collector
 * @param {string[]} [opts.runLabels] - Labels the queued run's jobs need (from jobsForRun)
 * @param {boolean}  [opts.hasLintFindings] - Whether this run's own workflow job has a critical
 *                                            label finding (see lintFindingForRun)
 * @param {object}   [opts.lintFinding] - That finding, to cite in the evidence
 * @param {object}   [opts.nightCap] - The night cap while it enforces: { active, until, maxBusy, window, busy, host }
 * @returns {{ cause, confidence, evidence: string[], recommended, actionEligible }}
 */
export function classifyQueueCause({ run, runners, capacity, api = {}, collector = {}, runLabels = null, hasLintFindings = false, lintFinding = null, nightCap = null } = {}) {
  const evidence = [];

  // ---- telemetry availability -------------------------------------------
  // `lastError` is the fleet-wide collector summary shown in the footer. It
  // must not poison every queued run when one unrelated repository fails. New
  // snapshots carry the underlying errors keyed by repository; retain the
  // summary fallback only for older snapshots and direct callers.
  const hasScopedErrors = collector?.repoErrors
    && typeof collector.repoErrors === 'object'
    && !Array.isArray(collector.repoErrors);
  const collectorError = hasScopedErrors
    ? collector.repoErrors[run?.repo] ?? null
    : collector?.lastError;
  const apiFailure = collectorError || (api.remaining != null && api.remaining < 10);
  const repoRunners = runners.filter((r) => r.repo === run.repo);
  const anyGhUnknown = repoRunners.some((r) => r.ghUnknown);

  if (apiFailure || anyGhUnknown) {
    if (apiFailure) evidence.push(`GitHub API: ${collectorError ?? `only ${api.remaining} requests remaining`}`);
    if (anyGhUnknown) evidence.push('GitHub runner status unavailable for this repo this tick');
    return result(CAUSES.TELEMETRY_UNAVAILABLE, 'low', evidence, false);
  }

  // ---- the job was never going to run here -------------------------------
  // A `runs-on:` without `self-hosted` names a GitHub-hosted image, and no fact
  // about this fleet explains or changes why it is queued. Checked before the
  // repo's own runners are considered, because the answer does not depend on
  // them: a repo with no runner is not `unserved` if its work does not want one.
  //
  // Without this the fleet reported `label-mismatch` at CRITICAL for a
  // example Android job asking for `ubuntu-latest` — evidence reading "Job
  // needs labels [ubuntu-latest] / Runners carry [self-hosted, macOS, ARM64]",
  // which is true, and a recommendation to go and reconcile those labels, which
  // would mean editing a workflow that is behaving correctly. A job queued on
  // GitHub's side is usually minutes, a spending limit or an incident, and all
  // three are somewhere this dashboard cannot see.
  if (runLabels && runLabels.length > 0 && !runLabels.some((l) => l.toLowerCase() === 'self-hosted')) {
    evidence.push(`Job asked for [${runLabels.join(', ')}], which is a GitHub-hosted runner`);
    evidence.push('No self-hosted runner can take this job, and none should');
    return result(CAUSES.GITHUB_HOSTED, 'high', evidence, false);
  }

  // ---- no runners at all -------------------------------------------------
  if (repoRunners.length === 0) {
    evidence.push('No runner is registered for this repo');
    // Action-eligible, like role-unserved and repo-capacity and unlike the
    // rest. The field means "adding a runner would help", and for the seven
    // causes marked false it genuinely would not — a second runner shares a label mismatch, and another
    // runner on a saturated host makes the saturation worse. A repo with no
    // runner is the opposite case: one runner is the entire remedy, and
    // RECOMMENDED has said so all along.
    //
    // This was false only because nothing could carry the recommendation out.
    // planScaleUp now registers a first runner for this cause; whether it may is
    // decided by the provisionUnserved setting, which gates the sizing row that
    // reaches the planner, not by pretending here that the remedy is unknown.
    return result(CAUSES.UNSERVED, 'high', evidence, true);
  }

  // ---- label mismatch ----------------------------------------------------
  // Only run if we have label information from the job API call.
  const needsLabels = (runLabels ?? []).filter((l) => !['self-hosted', 'macos', 'linux', 'windows', 'x64', 'arm64'].includes(l.toLowerCase()));
  const fits = (r) => needsLabels.every((l) => (r.labels ?? []).map((x) => x.toLowerCase()).includes(l.toLowerCase()));
  if (needsLabels.length > 0) {
    const registered = repoRunners.filter((r) => r.registered && r.ghStatus === 'online');
    // Any registered runner that fits, online or not: a fitting runner that
    // is offline or parked (lib/tiers.js) is runner-down, not config drift.
    const anyMatch = repoRunners.some((r) => r.registered && fits(r));
    if (!anyMatch && registered.length > 0) {
      evidence.push(`Job needs labels [${needsLabels.join(', ')}]`);
      evidence.push(`Runners carry [${[...new Set(registered.flatMap((r) => r.labels))].join(', ')}]`);
      const role = roleLabel(needsLabels);
      const roleExists = role
        && registered.some((r) => roleLabel(r.extraLabels ?? r.labels) === role);
      if (role && !roleExists) {
        evidence.push(`No ${role} runner is registered for this repo`);
        return result(CAUSES.ROLE_UNSERVED, 'high', evidence, true);
      }
      return result(CAUSES.LABEL_MISMATCH, 'high', evidence, false);
    }
  }

  // ---- lint-detected mismatch (structural, pre-job) ----------------------
  if (hasLintFindings || lintFinding) {
    if (lintFinding) {
      const file = String(lintFinding.path ?? '').split('/').pop() || lintFinding.workflow;
      evidence.push(`Workflow lint: ${file}${lintFinding.job ? ` job ${lintFinding.job}` : ''} — ${lintFinding.message}`);
    } else {
      evidence.push('Workflow lint detected a label mismatch or unmatched runs-on');
    }
    return result(CAUSES.LABEL_MISMATCH, 'medium', evidence, false);
  }

  // ---- runners exist but are down/draining --------------------------------
  // Judged on the runners that can take this job. The repo's other runners say
  // nothing about it: on 2026-10-16 one repo's `ci` runner was parked while
  // its idle `release` runner on another host was online, and every parked run
  // read "an idle runner exists, GitHub is holding this run" (concurrency-block),
  // which also dropped it from the tiers controller's queue.
  const serving = needsLabels.length > 0 && repoRunners.some(fits) ? repoRunners.filter(fits) : repoRunners;
  // "Online" needs GitHub OR the host: a runner GitHub lists as offline while
  // the host shows it working is up, and GitHub's list is behind
  // (lib/state.js markGitHubDisagreement; 2026-11-24 northwind). Only a runner
  // both sides call down can make this run runner-down.
  const disagree = new Map(serving.map((r) => [r.name, r.registered ? gitHubDisagreement(r) : null]));
  const up = (r) => r.ghStatus === 'online' || Boolean(disagree.get(r.name));
  const onlineRunners = serving.filter((r) => r.registered && up(r) && r.launchdState === 'running' && !r.drainState);
  const downRunners = serving.filter((r) => r.registered && !onlineRunners.includes(r));
  // Busy by GitHub, by the host's Runner.Worker, or by the disagreement's own
  // evidence (a job in progress on it).
  const busyNow = (r) => r.ghBusy || r.workingLocally || Boolean(disagree.get(r.name)?.working);
  const disagreeing = onlineRunners.filter((r) => disagree.get(r.name));
  for (const r of disagreeing.slice(0, 3)) evidence.push(disagree.get(r.name).reason);
  if (disagreeing.length > 3) evidence.push(`and ${disagreeing.length - 3} more runner(s) GitHub calls offline that the host shows alive`);

  if (onlineRunners.length === 0 && downRunners.length > 0) {
    for (const r of downRunners) {
      if (r.drainState && r.hostOff) {
        evidence.push(`${r.name} is ${r.drainState}: host ${r.hostName ?? r.hostId} is switched off`);
      } else if (r.drainState && r.drainBy === 'night-cap' && !r.hostOff) {
        evidence.push(`${r.name} is parked by the night cap${nightCap?.until ? ` until ${nightCap.until}` : ''}`);
      } else if (r.drainState && r.drainBy === 'tiers') {
        // No twin is serving the job either, or it would be online above.
        evidence.push(`${r.name} is ${r.drainState} by the tiers controller: parked until a host slot frees, so the job waits here and not against its timeout`);
      } else if (r.drainState) {
        evidence.push(`${r.name} is ${r.drainState}`);
      } else if (r.launchdState !== 'running') {
        evidence.push(`${r.name} launchd state: ${r.launchdState}`);
      } else {
        evidence.push(`${r.name} GitHub status: ${r.ghStatus}`);
      }
    }
    // A runner the tiers controller parked comes back when a lane slot frees,
    // and this run is in the queue it reads to choose which. That is a wait for
    // capacity, and runner-down would say the run never starts: a critical
    // alert, a repair to run, and "pointless" to anyone waiting on its checks.
    // The night cap parked it: a runner comes back for this run when a slot
    // frees, and every one comes back when the window ends. Not runner-down,
    // which says the run never starts on its own.
    if (downRunners.some((r) => r.drainState && r.drainBy === 'night-cap' && !r.hostOff)) {
      return nightCap?.active
        ? nightCapResult(nightCap, evidence)
        : result(CAUSES.NIGHT_CAP, 'medium', evidence, false);
    }
    if (downRunners.some((r) => r.drainState && r.drainBy === 'tiers' && !r.hostOff)) {
      return result(CAUSES.HOST_SATURATION, 'high', evidence, false, {
        recommended: 'Nothing to do: the tiers controller resumes a parked runner for this run when a build-lane slot frees.',
      });
    }
    return result(CAUSES.RUNNER_DOWN, 'high', evidence, false);
  }

  // ---- workflow concurrency group ----------------------------------------
  // If an online idle runner exists but is not accepting work, the likely cause
  // is GitHub's workflow concurrency mechanism rather than anything on this host.
  // We have no API access to concurrency slot state, so this is inferential.
  const idleOnline = onlineRunners.filter((r) => !busyNow(r));
  if (idleOnline.length > 0) {
    // This is GitHub-delay if the wait is short, concurrency-block if it is not.
    // We'll distinguish by wait time: >3 min with an idle runner is a strong
    // signal that something is holding the slot.
    const queuedSince = Math.max(
      new Date(run.createdAt).getTime(),
      new Date(run.startedAt ?? run.createdAt).getTime()
    );
    const waitMs = Date.now() - queuedSince;

    if (waitMs > 3 * 60 * 1000) {
      evidence.push(`${idleOnline.length} idle online runner(s) exist but the run is not dispatched`);
      evidence.push(`Queued ${Math.round(waitMs / 60000)}m — longer than typical GitHub dispatch latency`);
      // GitHub exposes the queued state, but not the reason it has not created
      // or dispatched a job. Calling this a definite concurrency block was
      // false precision: approvals, billing and a GitHub-side incident look
      // identical from here. An unchanged run with no jobs for an hour is,
      // however, safe to identify as stale and offer for explicit cancellation.
      const jobs = Array.isArray(run.jobs) ? run.jobs : [];
      const updatedAt = new Date(run.updatedAt ?? run.createdAt).getTime();
      const unchangedMs = Date.now() - updatedAt;
      const stale = jobs.length === 0
        && Number.isFinite(unchangedMs)
        && waitMs > 60 * 60 * 1000
        && unchangedMs > 60 * 60 * 1000;
      if (jobs.length === 0) evidence.push('GitHub has not created any jobs for this workflow run');
      if (stale) {
        evidence.push(`Run state has not changed for ${Math.round(unchangedMs / 60000)}m`);
        return result(CAUSES.CONCURRENCY_BLOCK, 'low', evidence, false, {
          recommended: 'This run is stale on GitHub. Cancel it, then rerun the workflow if the work is still needed.',
          remediation: { action: 'run.cancel', label: 'Cancel stale run' },
        });
      }
      return result(CAUSES.CONCURRENCY_BLOCK, 'low', evidence, false);
    }

    evidence.push(`${idleOnline.length} idle online runner(s) exist`);
    evidence.push(`Queued ${Math.round(waitMs / 1000)}s — within normal dispatch latency`);
    return result(CAUSES.GITHUB_DELAY, 'low', evidence, false);
  }

  // ---- the night cap --------------------------------------------------------
  // Every runner that can take it is busy, and the cap is what keeps another
  // from starting (and the headroom gate from adding one).
  const capped = nightCap?.active
    && serving.some((r) => nightCap.hostId == null || r.hostId == null || r.hostId === nightCap.hostId);
  if (capped) {
    const busyHere = onlineRunners.filter(busyNow);
    if (busyHere.length) evidence.push(`All ${busyHere.length} runner(s) for this repo are executing a job`);
    return nightCapResult(nightCap, evidence);
  }

  // ---- host saturation ----------------------------------------------------
  if (capacity && !capacity.ok) {
    for (const reason of capacity.reasons ?? []) {
      evidence.push(reason);
    }
    evidence.push('Headroom gate is refusing scale-up additions');
    return result(CAUSES.HOST_SATURATION, 'high', evidence, false);
  }

  // ---- repo capacity (all runners busy) ------------------------------------
  const busyRunners = onlineRunners.filter(busyNow);
  if (busyRunners.length > 0) {
    evidence.push(`All ${busyRunners.length} runner(s) for this repo are executing a job`);
    if (capacity?.ok) evidence.push('Host has headroom to accept a new runner');
    return result(CAUSES.REPO_CAPACITY, 'high', evidence, true);
  }

  // ---- fallback: something unclear happened --------------------------------
  evidence.push('No clear structural cause found; telemetry is present and runners appear healthy');
  return result(CAUSES.GITHUB_DELAY, 'low', evidence, false);
}

function result(cause, confidence, evidence, actionEligible, { recommended, remediation } = {}) {
  return {
    cause,
    confidence,
    evidence,
    recommended: recommended ?? RECOMMENDED[cause] ?? 'Investigate manually.',
    actionEligible,
    remediation: remediation ?? null,
  };
}

/**
 * The labels to diagnose a queued run against.
 *
 * A run's jobs each carry their own `runs-on:`, so their label sets must never
 * be merged. An example Android repo had a branch whose `build` ran on
 * `ubuntu-latest` and whose `instrumentation` ran on `[self-hosted, macOS]`;
 * merging them produced `[self-hosted, macOS, ubuntu-latest]`, a set no machine
 * can ever carry. That set cleared the GitHub-hosted check (it contains
 * `self-hosted`) and then failed the label check, so a correct workflow was
 * reported as a critical label-mismatch, and autoscale, reading the same merged
 * set, would have registered a runner advertising `ubuntu-latest`.
 *
 * Only jobs that are themselves queued explain why a run is queued — a sibling
 * that is running or finished has by definition already found a runner. Among
 * those, a self-hosted job wins, because it is the only kind this fleet can do
 * anything about; a GitHub-hosted sibling is waiting somewhere we cannot see.
 *
 * @param {object} run - A shaped run, with `jobs` from shapeJob
 * @returns {string[]|null} One job's labels, or null when there is nothing to go on
 */
export function queuedJobLabels(run) {
  const jobs = run?.jobs;
  if (!Array.isArray(jobs) || jobs.length === 0) return null;

  const waiting = jobs.filter((j) => j.status === 'queued');
  const pool = waiting.length ? waiting : jobs;

  const chosen =
    pool.find((j) => (j.labels ?? []).some((l) => String(l).toLowerCase() === 'self-hosted')) ?? pool[0];

  return chosen?.labels?.length ? [...chosen.labels] : null;
}

// The lint rules that prove a job's runs-on can never be satisfied.
const LABEL_RULES = new Set(['unserved', 'unmatched-label']);

// GitHub reports a run's path as `.github/workflows/ci.yml`, and for some
// events with an `@ref` suffix. The lint keys on the bare path.
const barePath = (p) => String(p ?? '').split('@')[0];

const sameLabels = (a, b) => {
  const x = new Set(a.map((l) => String(l).toLowerCase()));
  const y = new Set(b.map((l) => String(l).toLowerCase()));
  return x.size === y.size && [...x].every((l) => y.has(l));
};

/**
 * The critical lint finding that explains THIS queued run, if any.
 *
 * A lint finding is about one job in one workflow file, not about a repo. This
 * used to be a repo-level set, so a `CI` run queued behind a busy runner
 * was labelled label-mismatch because a different file (hardware.yml, asking
 * for a `device-lab` label) had a finding — and the remedy it gave, "do not add a
 * runner", was the opposite of the truth.
 *
 * A finding applies when it is in the run's repo AND its workflow file AND,
 * when the queued job's labels are known, it is about a job asking for exactly
 * those labels. A finding is also set aside when the run's branch was linted
 * and the finding does not appear on it; a branch the lint never read keeps
 * the finding, since that is the best evidence there is.
 *
 * @param {object}   run       - shaped run (repo, workflowPath, branch)
 * @param {object[]} findings  - lintAll output
 * @param {string[]|null} [runLabels] - the queued job's labels (queuedJobLabels)
 * @returns {object|null}
 */
export function lintFindingForRun(run, findings, runLabels = null) {
  if (!run || !Array.isArray(findings) || findings.length === 0) return null;
  const path = barePath(run.workflowPath);
  for (const f of findings) {
    if (f.severity !== 'critical' || !LABEL_RULES.has(f.rule)) continue;
    if (f.repo !== run.repo) continue;
    // No path on the run means nothing ties the finding to it; claiming a
    // mismatch on a repo-level guess is the bug this function replaced.
    if (!path || barePath(f.path) !== path) continue;
    if (runLabels?.length && Array.isArray(f.labels) && !sameLabels(f.labels, runLabels)) continue;
    const checked = f.refsChecked ?? [];
    if (run.branch && checked.includes(run.branch) && !(f.refs ?? []).includes(run.branch)) continue;
    return f;
  }
  return null;
}

/**
 * Classify all queued runs in the snapshot.
 *
 * @param {object} snap - snapshot from fleetd
 * @param {object[]|Set} [lint] - lintAll findings (preferred: matched per run by
 *   lintFindingForRun), or the legacy Set of repos with critical findings
 * @returns {Map<number, ReturnType<classifyQueueCause>>}  Keyed by run.id
 */
export function classifyQueuedRuns(snap, lint = []) {
  const results = new Map();
  for (const run of snap.active ?? []) {
    if (run.status !== 'queued') continue;
    const labels = queuedJobLabels(run);
    const classification = classifyQueueCause({
      run,
      runners: snap.runners ?? [],
      capacity: snap.capacity ?? { ok: true, reasons: [] },
      api: snap.api ?? {},
      collector: snap.collector ?? {},
      // shapeRun does not hoist labels onto the run — they belong to individual
      // jobs, since a run's jobs can target different runners. Reading
      // run.labels here meant this path never saw any labels at all and so
      // could never reach label-mismatch, while the daemon's own call site
      // could. Same derivation as fleetd.js now.
      runLabels: labels,
      ...(lint instanceof Set
        ? { hasLintFindings: lint.has(run.repo) }
        : { lintFinding: lintFindingForRun(run, lint, labels) }),
    });
    results.set(run.id, classification);
  }
  return results;
}
