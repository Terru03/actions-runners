# Changelog

All notable changes to this project will be documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
This project does not use Semantic Versioning — it uses simple sequential
version numbers (`v0.1.0`, `v0.1.1`, etc.).

## [Unreleased]

### Fixed

- **`cleanup.sh` asks the dashboard which runners are busy, not GitHub.** Each full
  pass asked GitHub once per repository and never for free, since `gh api` sends no
  ETag: 83 calls a pass on two hosts, about 290 an hour. The dashboard already
  holds the list, so a pass reads it once and asks GitHub only for repositories it
  cannot answer for, or for all of them when it is down or more than
  `FLEET_CLEANUP_STATE_MAX_AGE_S` (180) seconds behind. A runner with a live
  `Runner.Worker` counts as busy whatever the dashboard says. The log names the
  source and counts the calls.
- **The daemon keeps to its share of GitHub's allowance again.** GitHub gives one
  login two allowances of 5,000 calls an hour, each with its own reset: Actions
  calls, check runs and statuses use one, pulls, labels and the repository list
  the other. The daemon kept one count and started it over whenever the reset
  changed, which is every few seconds, so it read 1 after 220 calls and
  `FLEET_GITHUB_SHARE` never slowed anything; `remaining` was whichever allowance
  answered last. Each is now counted and paced on its own and the tightest one
  decides. The count survives a restart, and backfill waits while the daemon is
  behind its share. Each window that ends is logged once, with who spent it.
- **Refreshing the workflow files no longer costs 876 calls an hour.** Every
  workflow was asked for on every branch, and a branch without it answers 404,
  which is never free. Each branch's folder is listed once instead, a free 304
  while nothing changed, and only a file whose content changed is downloaded.
- **Running the dashboard tests spends nothing of the login's allowance.** The route
  tests start a real daemon, which used the developer's own `gh` login and read
  the whole account from an empty cache: about 700 calls a run. It now gets no
  login, as in CI, and a daemon that misses its start deadline is stopped.

### Added

- **Who spends the GitHub allowance.** `collector.apiWindows` in `/api/state` splits
  each allowance into this daemon's calls and the rest of the login's, and the
  daemon's log gets a line with both when a window ends.

### Changed

- **`cleanup.sh` asks GitHub for busy runners eight repositories at a time, 30 s
  each at most.** It asked one after another: ultra's 35 repositories at 6-9 s a
  call (2026-12-19, a slow router) took over five minutes of every pass and ran
  the disk steward's 300 s preview out of time. A call that is given up counts
  as no answer, as before: the admission slots decide, or nothing is deleted.
  `FLEET_CLEANUP_GH_TIMEOUT_S` changes the 30 s.

- **A draining runner's listener is held up to 300 s, not 120 s.** The hold
  covers its last job's tail, mostly the runner's orphan sweep. Over
  2026-12-10..13, 7 of 4,911 jobs on ultra had a tail past 120 s (longest
  214 s), and past the bound a drain falls back to waiting for an idle moment,
  which can let the runner take one more job. 300 s covers all of them and is
  half the ten minutes a job lock survives without renewals.
  `FLEET_DRAIN_FREEZE_MAX_S` still overrides it.

### Added

- **`cleanup.sh` can remove the empty folders tests leave in the temp folder.**
  macOS deletes temp files unused for three days but keeps their folders until a
  restart: after nine days two hosts held 57,000 and 82,000 items.
  `FLEET_CLEANUP_TMP_NAMES` lists the names this host's suites leave; empty, the
  default, the step is off. A folder goes when it holds no file, is unchanged for
  `FLEET_CLEANUP_TMP_DAYS` (4) days and no process has it open or names it; rmdir
  does it, so no file can go. `scripts/temp-leftovers.py --names "..."` alone is
  a dry run with counts by name.

- **`cockpit speed` shows the wait before a runner takes a job.** The speed
  measures counted only the admission lanes, which start after a runner took
  the job; a label too few runners carry queued before that and never showed.
  New measure "Hours queued before a runner took the job" (self-hosted
  `jobs.queued_ms`, no target yet) and a `runnerQueue` block by the labels jobs
  asked for. From 2026-12-02 to 12-06 it read 849 hours queued for 568 run,
  291 of them on Northwind's one-runner `northwind` label (CI speed plan, audit
  A2).

### Fixed

- **Standby tiers: a run whose queued jobs ask for different labels no longer
  hides its light jobs.** The run stood in the controller's queue with its first
  queued job's labels. When that job could only run on the standby host, the
  run's other jobs got no slot on the primary, however empty its light lane:
  53 of contoso's jobs waited over ten minutes that way in two weeks. A run now has
  one queue entry per label set, each with its own lanes and cause.

- **A job behind parked runners no longer waits for hours while newer jobs
  start.** A busy primary runner took its repo's next job seconds after the last
  one, between two steps of the tiers controller, so the heavy lane stayed over
  its cap and no slot ever freed for a parked runner (2026-12-23: a job of a
  primary-only repo queued over seven hours). A run only parked runners fit now
  reserves its lane after `FLEET_TIERS_STARVE_AFTER_S` (1800): busy runners in
  that lane stop after their current job, and the next free slot goes to the
  oldest run. A run with no known job (one GitHub lists as queued for days) never
  reserves and comes last for a slot. No cap changes; `0` turns it off.

- **`cleanup.sh` removes a checkout whose `.git` has grown far past its
  repository.** CI checkouts are partial clones (`blob:none`) with `gc.auto=0`,
  so every job adds packs and nothing joins them. On ultra (2026-12-21) one idle
  northwind runner held 963 packs, 10.7 GB, for 0.33 GB of objects, five held
  about 24 GB, and the disk fell to 43 GB, under the admission floor. When a
  runner is idle and its checkout's `.git` is over `FLEET_CLEANUP_GIT_MAX_GB`
  (2) and in more than `FLEET_CLEANUP_GIT_MAX_PACKS` (300) packs, that one
  folder goes and the next job clones it fresh; the warm caches beside it stay.
  It does not repack: `git repack -a -d` dropped commits from these shallow
  partial clones. `FLEET_CLEANUP_GIT_MAX_GB=0` turns it off.
- **A cancelled job's web servers no longer run on for days.** Playwright starts
  its `webServer` processes detached; a run that is SIGKILLed leaves them with
  launchd, and the runner's own orphan scan, which would have found them, is
  answered by `shims/ps`. On ultra a Contoso web e2e job cancelled on 2026-12-17
  left two `wrangler dev` trees and a stub API; three days later one `workerd`
  held 5 GB. `hooks/proc-reap.sh` now stops what a finished job left in its
  runner's `_work`: as the job ends, before the next one starts, and on every
  `cleanup.sh` pass for a runner with no job. It never touches a running job,
  another runner's `_work`, a person's shell or server, or a shared daemon
  (adb, Gradle, emulators). `FLEET_PROC_REAP=0` turns it off.
- **`xcode-26.6` is no longer config drift where 26.6 is installed.** The kit's
  runners on forge and ultra carry it for one job, which selects that Xcode
  itself and fails if it cannot, while their other jobs build with the selected
  27.2. A label with a minor version now holds for an Xcode installed in
  `/Applications` beside the selected one. A bare `xcode-26` still has to be
  the selected Xcode, and a runner with its own `DEVELOPER_DIR` is held to it.
- **A drain no longer kills the job it is waiting for.** Holding a draining
  runner's listener frozen through the end of its last job (#175) could take the
  whole service down: macOS hangs up (SIGHUP) a process group that is orphaned
  while a member is stopped, and in a service that had just started, the first
  detached helper of the completion hook to exit did that. The worker died
  before it reported, so a job whose steps all passed went red with "lost
  communication with the server". launchd logged it for 25 runners on ultra on
  2026-12-18, a day of many drains and resumes. The group is now settled before
  the listener is frozen, and a listener whose group cannot be settled is not
  frozen. `scripts/test-drain.sh` runs the drain under a real launchd job, which
  is the only place this happens.
- **fleetd's event loop, fourth pass: the stalls left after #173.** A
  profile on forge at load 25-40 and the stall log since the 12-13 restart
  named three: the test-outcome import inserted a whole Playwright run
  (2,000-2,900 records from one northwind web job) in one transaction, held
  1.1-1.2 s, and now goes in chunks of 400 with the loop let go between them;
  the hourly forecast score read 60 days of jobs on the main thread (350-630
  ms) and now runs on the read worker (`lib/forecast-score.js`), with only its
  inserts left on the loop; and blocks between fast ticks named only the last
  request, so the slow loop's steps now appear in the stall warning
  (`slow tick in "<step>"`). Plan lab/2026-12-fleetd-stalls S3.

- **A drained busy runner takes no new job and stops after its current one.**
  `drain-stop-when-idle.sh` waited for the worker to exit and then stopped the
  service, but with jobs queued the listener acquired the next one first: on
  forge 2026-12-13 a drained runner logged "completed" at 18:07:16Z and
  "Running job" for the next at 18:07:18Z, after every job for 70 minutes, and
  `host-drain.sh --off` never finished. Started by the completion hook, it now
  freezes the listener while the worker is still finishing (GitHub cannot offer
  a busy runner anything), waits for the worker, which reports its own result on
  the broker flow, and stops the service with the listener still frozen. Bounded
  by the new `FLEET_DRAIN_FREEZE_MAX_S` (120); `--resume` lets the listener go
  at once; freezes take a lock so no other drain thaws a held listener; the hook
  starts it with an empty `RUNNER_TRACKING_ID` so the runner's orphan sweep
  cannot kill it mid-hold.

- **Job hooks read the job table instead of asking fleetd.** fleetd writes
  every job's class, p50, p90 and timeout to `.admission/job-class.tsv` every
  5 minutes from its read worker, and `job-started.sh` reads its row before it
  calls `/api/job-class`, so starting a job no longer waits on fleetd's event
  loop (316 of 2,147 holds on forge over 12-05..12 got no answer). The call
  stays for jobs the table does not hold; an old table stands in when fleetd
  is silent. New settings `FLEET_ADMIT_CLASS_TABLE_MAX_AGE_S`,
  `FLEET_ADMIT_CLASS_TABLE_S`, `FLEET_ADMIT_CLASS_TABLE` (plan
  lab/2026-12-fleetd-stalls S2).

- **fleetd's event loop, third pass: priority and the workflow lint.** With
  #172 live, forge's stalls fell from 20-40 s to 1-3 s, and a profile at load
  87-104 on 18 cores showed why the rest remained: each 1 ms profiler sample
  took 22 ms of wall clock, because fleetd ran as launchd's Standard process
  type beneath runner jobs that GitHub's svc.sh starts as Interactive. The
  fleetd plist (`fleetctl.sh install`) now says Interactive too, the runners'
  footing and no higher. The largest piece of fleetd's own CPU was re-parsing
  all 730 workflow files on every fast tick (16% of its samples); parseYaml now
  keeps parsed documents by their text, frozen, so the lint costs 9 ms of CPU
  a tick instead of 90 ms with the same 358 findings.
- **fleetd's event loop, second pass: what the daytime profile found.** After
  #171, forge still logged `event loop blocked` lines of 2-30 s under daytime
  load (load 38-83 on 18 cores, swapping). A 5-minute profile named the rest.
  The queue ETA (p50 and p90) and the alert engine (p95) each rebuilt duration
  baselines synchronously, 12.8 s of the five minutes; they now read the same
  worker-built cache as the long-running flag, which became a general read
  worker (`lib/db-read-worker.js`) that also builds the slow loop's 60-day
  concurrency history (a single 2.5 s block). The admission-hold check read
  `admission_events` by `run_id` with no index, a 519,000-row scan for every
  failed or cancelled run of the last two hours on every tick (4.4 s); the
  stranded-run settler scanned all runs (824 ms with a cold page cache); both
  are indexed. The GitHub ETag cache kept every response forever: 32,363 of
  them, 537 MB on disk, 26 s to read at start, too big to save since 12-10
  ("Invalid string length"), and a 2.8 GB daemon whose garbage collector took
  7.6 s of the five minutes. It is now least-recently-used, at most 3,000, and
  saved a slice at a time. Run upserts and runner transitions are written in
  one transaction each tick, and job-class lookups use their (repo, job)
  index (7.3 ms to 1.5 ms each). Several long blocks in the profile were the
  host, not code (seconds between samples: fleetd paged out or not
  scheduled); less memory and less work is what this daemon can do about it.
- **fleetd no longer stops answering for seconds at a time.** On forge it held
  every request, `/api/health` and the hooks' `/api/job-class` included, for
  20-40 s about once a minute, so 316 of 2,147 holds from 12-05 to 12-12 got no
  lane or budget from it. A profile of the live daemon (2026-12-13) put it in
  the fast tick, which ran about 2 s of synchronous SQLite on a quiet night,
  stretched by the build box's daytime load and swap: the admission summary's
  newest-row-per-runner GROUP BY over 519,000 rows (about 400 ms, three times
  per tick) and newest mode per host (200 ms), the 45-day duration baselines
  (150 ms of SQL and 550 ms of JavaScript), and two full-table sorts. Now the
  admission store keeps the newest rows in memory and reads only rows added
  since (summary plus two lane reads: 1.2-1.5 s down to 46 ms on a copy of
  forge's database, same output), the baselines are built on a worker thread
  every 10 minutes, `jobs(completed_at)` and `alerts(opened_at)` are indexed,
  and the tick yields to waiting requests between stages. A held event loop of
  a second or more is now a `WARN event loop blocked` line naming the tick's
  stage, and `/api/health` reports the count as `loopLag`.
- **A held job is let in within its timeout budget.** On forge 2026-12-12 agents'
  `python` jobs (run 48988873973, a 70 s job) lost three attempts to their
  30-minute `timeout-minutes`, two of them let in 200 s past a budget of 1572 s.
  Two causes, both in the hook. The cap of `FLEET_ADMIT_BUDGET_OVER_MAX` jobs
  past the limits counted every slot marked `over=budget`, including northwind's
  `web`, let in an hour before and now inside the limit: a marked slot now
  counts only while the lane or host is that far over. And fleetd stalls for
  20-40 s about once a minute, longer than the hook's 3 s call to
  `/api/job-class`: 316 of 2,147 holds since 12-05 had no answer, and a job
  without one went in the heavy lane with no budget for its whole hold. The hook
  now falls back to a cached answer up to `FLEET_ADMIT_CLASS_STALE_S` (a week)
  old, asks at most every `FLEET_ADMIT_CLASS_RETRY_S` (30 s), and a held job
  with no answer asks again at that interval; the answer sets its budget, and
  moves a job it calls light to the light lane. The budget also leaves out what
  the job used before the hook ran (its `Runner.Worker`'s age).

- **A drain no longer kills a job the runner has just accepted.** Both drain
  paths looked for `Runner.Worker` and stopped the service if there was none,
  but the listener accepts a job a second or two before it starts a worker, and
  with a backlog the next job arrives as the last one ends. GitHub then failed
  the job ten minutes later as "lost communication with the server": three
  Northwind jobs in an hour on 2026-12-12, while ultra's disk crossed its floor.
  `scripts/stop-idle-runner.sh` freezes the listener, reads its log for a job in
  hand, and stops it only if there is none.

- **A simulator a person is using has a keep mark, and nothing shuts it down.**
  On ultra 2026-12-07 the stray pass shut down an iPhone Duo that had waited
  6 h on its sign-in screen for the owner's hand sign-in: it spared devices
  only while `Simulator.app` was open, and Xcode 27's simulator window is
  DeviceHub, which stays open for days. A file named for the device's id in
  `FLEET_SIM_KEEP_DIR` (`~/.fleet/sim-keep`), touched within `FLEET_SIM_KEEP_S`
  (a day), keeps it booted through `cleanup.sh`'s stray pass and through a
  selected job's end in `hooks/simulator-control.sh`. A lapsed mark keeps
  nothing.
- **cleanup.sh bounds the kit's per-runner Duo simulators like CI's own.** A
  `duo-<runner>` device (the launch kit's Duo lane keeps one per runner) whose
  runner is registered here is now one of CI's: erased past
  `FLEET_CLEANUP_SIM_MAX_GB` while its runner is idle, deleted once untouched
  `FLEET_CLEANUP_SIM_STALE_HOURS`. Before, it counted as anyone's device and
  was erased only after 3 idle days, which a device CI uses daily never
  reaches: on ultra (2026-12-07) 15 of them held 87 GB, one 19 GB, while the
  admission floor held jobs. A `duo-` name with no runner here keeps the old
  rule.
- **Admission: a hold no longer eats a job's `timeout-minutes`, and cockpit
  calls the cancels it still causes the host's.** On forge 2026-12-07 agents'
  `kit-library` waited 25.5 min at "Set up runner" for a heavy slot, passed
  every step in 4, and was cancelled at 30 (run 47752325867); 361 jobs ended
  that way over 11-23..12-07, 91 of them on 12-07.
  - Each job's hold is bounded by its own timeout budget: `timeout-minutes`
    (now on `/api/job-class` as `timeoutS`, read from the cached workflow
    files) minus its p90 run (`p90Ms`) minus `FLEET_ADMIT_BUDGET_SLACK_S`.
    Past it the job is let in over the lane and host limits, logged as
    `timeout` with `over: "budget"`; the disk floors, the memory hold and the
    Simulator limit stay strict, and at most `FLEET_ADMIT_BUDGET_OVER_MAX` (2)
    jobs run over at once. A replay of the two weeks saves 151 of the 210 lost
    jobs whose timeout is known. `FLEET_ADMIT_BUDGET=observe|off`.
  - The admission-hold classifier never fired: `heldSeconds` read
    `admission_events.ts`, stored in milliseconds, as seconds, so every hold
    came out 0 s (forge: 0 `admission-hold` rows against 2,749 cancelled
    jobs since 11-23). It also read only runs concluding `cancelled`, so a
    held job whose `gate` then failed (run `failure`) was skipped, and the run
    read `job-failed`. Both conclusions are read now; the job's
    steps say whether its work passed (`jobs.work_passed`, `hold_s`); a run
    whose only other red jobs started after the held one ended is
    `admission-hold`, with `heldS` and `workPassed` on the glance's failures.
  - `cockpit wait` / `wait_for_checks`: a red made only of such runs carries
    `cause: admission-hold`, `notYourCode`, `heldS` and `workPassed`, and a
    hint to re-run rather than change code. A red whose held job is not
    classified yet waits up to 150 s for the fast tick.

- **Standby tiers: a full heavy lane no longer parks light work, and the lane
  counts are checked every step.** On forge 2026-12-05 the controller kept 71
  of 75 runners drained for 14 hours with the light lane at 0/12, including
  all four `agents` runners (97% light jobs), whose PRs queued behind ultra's
  heavy line; its log repeated `heavy lane 5/4 for 101s` all day.
  - A repo whose jobs are at least `FLEET_TIERS_LIGHT_REPO_PCT` (90) percent
    light is no member of the heavy lane: its idle runners stay online.
  - A primary runner with a standby twin is released for a queued run's light
    jobs while the light lane and total have room (heavy runs still go to the
    twin).
  - The overflow `reason` is the current one; `entryReason` keeps why it
    switched. Lanes report `running` and `held` (`heavy 4/4 +1 held`).
  - Self-checks: phantom Workers, counts the hook's live holders do not back,
    lane sums and future timers are corrected in the step, logged as
    `tiers: SELF-CHECK FAILED` and raised as the `tiers:self-check` alert. A
    lane needs evidence to trigger overflow or start shedding, and stops
    shedding after `FLEET_TIERS_SHED_NO_EVIDENCE_S` (1800) without any.
  - A restart puts the controller's drains down to the lanes at cap then.
### Changed

- **Fleet Cockpit goes to forge first.** The default route is now `forge`,
  `forge-ts`, then `ultra`, `ultra-ts`: the coordinator moved to forge on
  2026-11-24 and ultra's 7878 is only a tunnel to it, so every call took a
  second hop through ultra's sshd (42-connection cap). On 12-05 `cockpit why`
  timed out there. A CLI token paired through any alias in the route is used.

### Added

- **`cleanup.sh` erases idle simulators and wipes idle CI AVDs.** On ultra
  (2026-11-30) the admission floor held every job while `cleanup.sh --apply`
  found 6 GB; clearing by hand what it never looked at took df free from 31
  to 66 GB. Now, after `FLEET_CLEANUP_DEVICE_IDLE_DAYS` (3) untouched:
  - any simulator outside CI's own (Xcode's default set, per-runner
    `duo-<runner>` devices, a session's) is erased with `simctl erase`, never
    deleted, while it is shut down, holds `FLEET_CLEANUP_SIM_ERASE_MIN_MB`
    (256) or more, Load Warden and the Fleet Runner registry do not list it,
    and no runner named in it is building;
  - a runner's snapshot AVD (the kit's `emulator_snapshot`) is wiped to its
    base images: its `*.img.qcow2` overlays, `snapshots/` and
    `ci-snapshot.key` go, the AVD stays. Never with an emulator running on it
    or a `hardware-qemu.ini.lock` present. Below the admission floor, any
    idle one is wiped first, where only its snapshot went before.
  `FLEET_CLEANUP_DEVICE_KEEP` (`fleet* gf-*-own wear-shots-* dzh-* r4-*`, the
  Fleet Runner lab's devices) names what neither step touches. A wiped AVD,
  booted on ultra with the kit's flags, came up cold in 34-37 s against
  android-emulator-runner's 600 s boot timeout, saved a snapshot, and the
  next boot loaded it in 1.2-1.4 s.
- **`FLEET_CLEANUP_GRADLE_CREATED_DAYS`.** Set, `cleanup.sh` writes
  `~/.gradle/init.d/fleet-cache-retention.gradle` so Gradle's own cleanup
  drops transform outputs unused that many days instead of 7; unset, it
  removes the script. ultra's `caches/8.14.5/transforms` held 198,000 entries
  (21 GB), 79,000 of them created on one day. Checked on Gradle 8.14.5 and
  9.8.2.
- **Short jobs first in the heavy line (`FLEET_ADMIT_ORDER`).** With lanes
  enforced, the next heavy slot can go to the waiting job with the shortest
  median run from `/api/job-class` (too few runs counts as long), instead of
  the oldest. A job that has waited `FLEET_ADMIT_ORDER_AGE_S` (600 s) goes
  back to arrival order ahead of the rest, and a priority PR still goes first.
  `off` by default; `observe` keeps arrival order and logs on each heavy
  admission which job the order would have picked (`order_*` fields), so its
  effect can be read before `enforce` (CI speed plan S4).

### Changed

- **A light lane pin by name beats a heavy wildcard.** `admit_classify` now
  checks exact `repo:job` entries (no `*`, `?` or `[`) before wildcards:
  exact heavy, exact light, wildcard heavy, wildcard light, then the
  dashboard's history. Until now the heavy list (`*:test`, `*:e2e`,
  `*:release*`) won outright, so light pins such as `notice-board:test`,
  `tailspin:e2e` or `contoso:release-event` did nothing and those 30-second jobs
  queued for a heavy slot. Two exact entries for the same job still go heavy
  first (CI speed plan S1).

### Added

- **Nightly suites start at night.** `scripts/nightly-dispatch.sh`, a
  LaunchAgent every 10 minutes, starts each entry of the host's
  `nightly-dispatch.tsv` with `gh workflow run` in its slot between 00:30 and
  04:00 Eastern, at most three heavy ones at a time, after the kit's idle rule
  (skip a branch that has not moved in 26 h). GitHub had been firing this
  account's crons about eight hours late, so every "nightly" ran in the
  working day. The crons stay. fleetd opens a `nightly-dispatch` alert when an
  entry was not dispatched or its run had not started two hours later
  (`GET /api/nightly`). CI speed plan S2.

- **A weekly check that lane pins have not rotted.** fleetd reads the slot log
  once a week (last 14 days) and opens one alert row, `lane-pins`, listing
  every job admitted to the heavy lane whose 90th-percentile run is under 90 s
  over at least 20 runs (the `repo:job` to add to
  `FLEET_ADMIT_LIGHT_PATTERNS`) and every light-lane job whose median run is
  over 3 minutes (the pattern to remove, or the job to pin heavy).
  `cockpit speed` prints the same list. No GitHub call. CI speed plan S1.

- **`cockpit speed`: the CI speed plan's measures in one command.** Heavy-lane
  slot-hours, hours waited and wait p90 (slot log, duplicates removed),
  scheduled job-hours that start 08:00–20:00 Eastern, job-hours on pushes to a
  default branch and release runs from tag pushes, each beside its target, with
  the lanes split by host and trigger. Served by `GET /api/speed` (no GitHub
  call). CI speed plan S3.
- **The slot log records what started each job.** The hooks add `gh_event`
  (`GITHUB_EVENT_NAME`: pull_request, push, schedule, workflow_dispatch, ...)
  to every admission line, stored in `admission_events.gh_event`, so slot-hours
  split by trigger.

- **A runner label that names an Xcode must be true.** `xcode-<major>` and
  `xcode-<major>.<minor>` must match the Xcode a job on that runner gets: the
  runner's `DEVELOPER_DIR` if its `.env` sets one, else the host's selected
  Xcode (`xcodebuild -version`). One rule, `scripts/xcode-label.sh`:
  `register.sh` refuses a wrong label before downloading anything
  (`--force-xcode-label` registers anyway), `scripts/join-host.sh` applies it
  to `FLEET_HOST_LABELS` in place of its own check, and fleetd re-checks every
  runner and host label once a day (`FLEET_XCODE_CHECK_HOURS`) against the
  Xcode each host reports, opening `config-drift` (drift kind `xcode-label`)
  for a label Xcode has moved out from under. The labels come from fleetd's
  runner polling: no GitHub call. A runner that should build with a second,
  non-selected Xcode gets it with `FLEET_RUNNER_DEVELOPER_DIR` at
  registration. Seen 11-19: ultra and forge advertised `xcode-26` with Xcode
  27.2 selected (Apple SDK floor plan, X6).

### Fixed

- **`test_outcomes` grows again.** It had no row since 2026-10-24, the day the
  products' web apps moved into one repo each: the kit's `web-e2e` now runs
  from `app_dir: web/app`, and `job-completed.sh` looked for the Playwright
  report only in `app/` and the checkout's root. It now finds
  `test-results/results.json` and `playwright-report/results.json` up to five
  levels down (skipping `node_modules`, `.git` and build trees), skips a report
  older than the job's slot, and runs on every way out of the hook, so a host
  with admission off records its tests too. Since the coordinator moved to
  forge (11-24) a run on any other host spooled to that host's own file, which
  nothing read: the agent now ships the spool's new lines on its heartbeat, the
  way it ships admission lines, and fleetd inserts them and acknowledges by
  count (`testOutcomesAccepted`).
- **The swap-in rate test no longer flakes under load.** "held on the swap-in
  rate" expected exactly 5000/s, but its `vm_stat` stub counts by one `date`
  and the hook times by another, so on a loaded host the two samples can be
  a second apart on one clock and not the other (3333 to 6000/s seen). It now
  checks the reason's words and a rate of at least twice the limit.
- **The priority test no longer flakes.** `hooks/tests/run.sh` "...and so does
  the next one" waited for two `hold-reason` lines. When h-2's second poll came
  before h-p's priority mark it first logged, rightly, that it waited behind
  h-1, so the second line could be h-1's priority line with h-2's still to
  come. The test now waits for each waiter's newest reason.

- **A signing runner is its own role, not configuration drift.** `apple-release`
  (the build hosts' signing runners) and `release` (the Launch Kit's default
  `runs_on`) are now role labels beside `ci` and `ui-web`. From about 21:43Z on
  12-01 forge-northwind-release [apple-release,xcode-27] was grouped with
  forge-northwind [handoff,northwind] and raised a false label-mismatch for
  addisdev/northwind. Sizing, the duplicate action and the queue cause read the
  same roles, so a signing runner no longer counts as capacity for CI jobs.
  Tiers still sheds signing runners with the build lane: their jobs are heavy
  (`*:release*`), so a full lane would hold them in the hook anyway.
- `scripts/nightly-dispatch.sh` and its test are executable.
- **Wide runs are stored whole.** The collector asked GitHub for one page of a
  run's jobs at the default 30, so a run of more jobs (an agents kit change is
  about 47) was cut off and its repo undercounted. It now asks for 100 a page
  and follows every page; a run of up to 100 jobs is still one call.
- **Every job keeps its setup steps.** "Set up runner" (where the admission
  hook holds a job) and "Set up job" are stored from the job lists the
  collector already fetches, at no extra call, so a job's work and its wait can
  be told apart. Before, `steps` had them for about 3% of jobs.
- **Slot totals no longer count the 2026-11 duplicates twice.** Until 11-25 the
  slot log wrote every event twice. A view, `admission_events_dedup`, keeps the
  first of any pair with the same event, repo, job, run and runner within 5 s;
  the admission summary, the job-class samples, the day timeline and
  `cockpit speed` read it. No row is deleted.
- **The day timeline's "held today" summed every wait ever logged.** It
  compared millisecond timestamps with midnight in seconds.

- **`health.sh --repair` no longer stops runners that are running a job.**
  GitHub's runner list showed every live runner on forge and ultra offline at
  03:01Z on 2026-11-25, busy ones too, while their listeners were polling the
  broker without an error (it does this most nights near 03:00 UTC). Each
  sweep restarted all 60 forge and 80 ultra runners; a restarted listener meets
  "A session for this runner already exists" and stays offline a minute or
  two, so the next sweep restarted them again, until 03:29Z. 16 jobs lost
  contact mid-step, fabrikam PR #158 among them. Now a runner with a
  `Runner.Worker` under its directory is never stopped (checked again right
  before the stop), a runner restarted for "offline" gets
  `FLEET_HEALTH_RESTART_COOLDOWN_S` (600) to reconnect, and when
  `FLEET_HEALTH_MASS_OFFLINE` (3) or more listeners running here are listed
  offline in one sweep none is restarted. A dead or unloaded launchd job is
  still restarted.

- **A fleetd restart no longer re-downloads everything from GitHub.** The ETag
  cache lived only in memory, so every restart paid full price once: 531
  workflow files plus every repo's runs, runners and jobs, about 800 counted
  calls. Four restarts during the coordinator move (2026-11-24) ran the login's
  5,000 out on their own. fleetd now keeps the cache in
  `state/github-etags.json`, saved from the slow loop and on SIGTERM.
- **`health.sh` on an agent host reads its runners from the coordinator.** It
  read only `.runners`, which is the coordinator's own host, so after the
  coordinator moved to forge ultra asked GitHub about its 80 runners every
  minute (~250 calls an hour). It now reads `.fleetRunners` too.

- **`cleanup.sh` no longer trims a runner whose job started during the pass.**
  The busy list was read once, at the start of a pass that takes minutes, and a
  runner held by admission counts as idle there. On 2026-11-23 ultra's
  fabrikam-4 was held when the 19:51 pass began; the hold lifted at 00:51:37Z,
  `npm ci` started, and the work-tree trim moved `web/app/node_modules`
  (295 MB) out from under it: 2,136 `TAR_ENTRY_ERROR ENOENT` lines, npm still
  exited 0, `node_modules/.bin/playwright` was missing and the e2e job failed
  with 127. Every step that deletes under a runner's `_work` (work tree and
  caches, leftover self-update, Playwright browsers) now asks again just before
  it, from local state: held when the pass began, a `Runner.Worker` running
  from the runner's directory, or a live admission slot or waiter naming it.
  It asks holding the admission mutex the job-started hook needs to admit a
  job, and holds it only for the renames into the trash (sizes are measured
  afterwards), at most `FLEET_CLEANUP_LOCK_BUDGET_S` (40 s) per runner.

- **A runner listed under its repo's old and new names keeps this host's
  state.** A renamed repo answers GitHub's runner list under its old name too, so
  a runner whose `.runner` still names the old repo is listed under both. On
  2026-11-24 ultra's social runners (`.runner`: `addisdev/social`, repo now
  `addisdev/social-hub`) were parked by the night cap, but the copies listed
  under the new name came through as "elsewhere" runners with no drain state and
  a launchd state guessed from `offline`: `queue_events` has 87 runner-down rows
  for social-hub 03:01–03:50Z while the same runs read night-cap under
  `addisdev/social`. An elsewhere entry with the same GitHub runner id as a local
  runner now carries `sameAs` and the local runner's host-side state (launchd,
  drain, Worker), which `buildFleetRunners` uses in place of the guess.
- **Runner-down needs the host to agree with GitHub.** On 2026-11-24 from ~02:30Z
  GitHub's runner list called ultra-northwind-2..-5 `offline busy=false` while
  northwind-2's `_diag` logged "Successfully renew job" every minute and five
  northwind runs were building; fleetd's own `runner_events` show the same runners
  flipping busy → offline idle → online busy every few minutes. In the tick the
  night cap opened (03:00:36Z) every queued northwind run read runner-down (high),
  "will not start on its own → Run health.sh --repair", and `wait_for_checks`
  returned `pointless`. A runner GitHub calls offline whose launchd job is
  running now counts as online when the host shows it alive: its `Runner.Worker`
  is up, GitHub's jobs API has a job in progress on it with its listener up, or
  (for an idle one) its listener is up and a same-repo sibling on the same host is
  working while GitHub calls it offline too (`markGitHubDisagreement` in
  `lib/state.js`). The disagreement is carried as evidence on the queue row and the
  runner's verdict detail, and such a runner raises no `offline` drift, so no
  per-runner or `offline-host` critical alert. A dead listener, a launchd job that
  is not running, a hand drain, or a runner both sides see as down still reads
  runner-down. Parked runners already carry their `.drain` marker
  (`drain-runner.sh` writes it before it stops the service, and fleetd rereads
  markers every tick), so they read night-cap / host-saturation; `wait_for_checks`
  now asks the night cap before the "no other runner serves it" test, which used to
  give up when every runner was parked but one GitHub listed offline.
- **A job no runner ever claimed records no build time.** GitHub fills in
  `started_at` (a copy of `created_at`) and `completed_at` for a job cancelled
  while still queued, so fleetd stored the whole queue wait as `duration_ms`. On
  ultra that was 3,655 rows and 4,740 "build hours" of pure waiting; northwind's
  `stitch` showed 131 build-hours in 14 days of which 129.8 were jobs cancelled
  in the queue by a newer run. A completed job with no runner now leaves the
  queue when it completes: the wait is `queued_ms`, `duration_ms` is 0, and
  `started_at` moves to `completed_at`, so `created_at + queued_ms = started_at`
  still holds for the forecast and the simulator. Stored rows are corrected in
  place on start (`correctUnrunJobs`, idempotent, count kept in `meta`):
  nothing is lost because GitHub's `started_at` for these jobs equals
  `created_at`, and every reader (the dashboard, the Northwind lake's
  `fct_ci_job`, ad-hoc build-hour queries) gets the right number without a flag.
- **Simulator cleanup never shuts down a simulator a job is still using.** When
  the last runner matching `FLEET_SIMULATOR_RUNNERS` finished, the hook shut down
  every simulator booted since its baseline, including ones that runners outside
  the patterns were testing on. On ultra on 2026-11-12, each of four
  `adventure-ios` job ends (21:09:44, 21:14:52, 21:29:21, 21:43:29 UTC) shut
  down northwind's agent-shots simulator mid-test within a second ("Test crashed
  with signal term"), and Contoso's UI suite twice. A device a live host process
  outside it still names (`xcodebuild -destination id=…`) is now kept: the rule
  `cleanup.sh`'s stray pass already used.

- **`fleetctl.sh install` carries `FLEET_FAST_MS`, `FLEET_IDLE_MS` and
  `FLEET_GITHUB_SHARE`.** The plist template had none of them, so a cadence set in `fleet.env` never reached
  fleetd, and one set by hand in the plist was lost on the next install. On
  2026-11-12 the 15 s busy poll spent ~3,800 of the login's 5,000 calls an
  hour and the allowance ran out three times; ultra now runs 45 s. Defaults
  are unchanged (15000 / 45000 / 0.5) and never empty: `Number("")` is 0.

### Added

- **fleetd can cancel queued runs of merged or closed PRs.** GitHub leaves a
  PR's queued runs in place when the PR closes, and a later push that misses
  the workflow's `paths:` filter never supersedes them: on 2026-11-23 northwind
  had six `Public mirror (dry run)` runs queued for PRs merged hours before. The
  closed-PR sweep (`lib/pr-sweep.js`) runs on the fast loop every five minutes
  and cancels a run only if it is `queued`, from a `pull_request` event, in an
  allow-listed repo, every PR on its head branch is closed, and it was
  triggered before the PR closed. A cancel that leaves the run still `queued`
  20 s later (as seven northwind runs waiting on a self-hosted runner did) is
  followed by force-cancel, never for a run that has started. Each cancel is logged to the action log and
  `/api/timeline` (`sweeps`); `/api/sweeps/closed-prs` shows the last pass.
  Off by default (`sweepClosedPr`), a dry run once on (`sweepClosedPrDryRun`),
  and empty `sweepClosedPrRepos` touches nothing.

- **A Team use issue form** and a README line that links to it, for teams
  running this fleet to say what they would need (#135).

- **The daemon keeps to half of the login's GitHub allowance.** With CI busy,
  every active-run list changes between 15-second polls, so ETags save little:
  on 2026-11-12 fleetd alone spent 4,600 to 5,400 counted calls an hour (3,790
  in the 19:00 hour despite 11 minutes of backoff, 2,345 of them active-run
  lists) and ran the login's 5,000 out twice. Every session, agent and held hook
  on the login stalled with it, and a held release job timed out. `GitHub`
  now counts its spend in GitHub's own rate window (`x-ratelimit-reset`, shown
  as `collector.apiWindow`), and `budgetCadenceMs` slows the fast loop to 30,
  60 or 120 s as that spend outruns `FLEET_GITHUB_SHARE` (0.5) of the
  allowance, on top of the existing give-way at half the login's allowance left.

- **Stale CI simulators go after 24 hours, not 2 days.** `cleanup.sh`'s
  daily full pass (the cleanup LaunchAgent) deletes a `ci-<runner> …` or
  `agent-shots-<runner>` simulator that is shut down and untouched for
  `FLEET_CLEANUP_SIM_STALE_HOURS` (24; the newer of device.plist and
  `lastBootedAt`), its runner not building. Never a booted one, never one
  Load Warden (`warden status --json`) or the Fleet Runner registry
  (`:8789/api/devices`, which lists two `ci-` watchOS devices on ultra) names,
  and if either does not answer, nothing changes in that pass. A device of a
  runner that no longer exists now waits the 24 h too, and one whose age
  cannot be read is never deleted. `simctl delete unavailable` runs while
  jobs run too: a device without its runtime cannot be in use. The dry run
  prints each device with its size and a summary line. ultra, 2026-11-05: 63
  devices, 50 GB under `CoreSimulator/Devices`; the default set, the lab's
  `fleet-…` devices and sessions' own (`hl-lanes-ios`) stay.
- **Priority lane in admission.** A PR labelled `priority` gets the next free
  slot in its lane on the host; jobs without the label wait while one of its
  jobs waits (`hooks/common.sh`, PRIORITY LANE). `cockpit priority <repo> <pr>`
  adds the label (creating it in the repo) and `--off` removes it. The hook
  asks the daemon (`GET /api/job-priority`, the run's PR and its labels with
  the daemon's token) once a job has to wait, then every 30 s, so a label
  added while a job waits takes effect. Starvation guard: a job held 45 min
  (`FLEET_ADMIT_PRIORITY_STARVE_MIN`) behind a priority job stops yielding.
  Held jobs read `held: a priority PR is next: <repo>#<pr>` in `cockpit why`,
  the Overview and the Capacity tab; the PR's own runner reads `held
  (priority PR #N): …`. New log events `hold-reason` (a hold's reason changed)
  and `promoted` (the guard), and `priority`/`pr` columns. A runner whose
  newest line is `continued-hold` now counts as waiting too: on a strict host
  every hold past `FLEET_ADMIT_MAX_WAIT_S` dropped out of "Waiting now".
  ultra, 2026-11-05: the owner's PR sat for hours behind 40-odd queued jobs
  from parallel Claude sessions. It orders the host's slots, not GitHub's
  queue: a job still waiting at GitHub for one of its repo's runners waits for
  one first.
- **Each job gives its disk back as it ends** (`hooks/work-trim.sh`, run last
  by the job-completed hook). The checkout's ignored output (`build/`,
  `node_modules`, test output) goes every time, since the next checkout's
  `git clean -ffdx` would delete it anyway. Under the cleanup pressure line
  (admission floor + 20 GB) the warm caches beside the checkout
  (`DerivedData-*`, `venvs`, `venv-kit-*`, `duckdb-native-work`, …) go too.
  Renamed into `.work-trash/` and deleted detached, so a job's completion waits
  a second, not the deletion. On ultra (2026-11-05) a northwind runner's
  `_work/northwind` was 11 GB for a 1.4 GB checkout, and a busy night went from
  80 to 59 GB free in 40 minutes, faster than the 15-minute cleanup tick.
  `FLEET_WORK_TRIM=0` turns it off; `FLEET_WORK_TRIM_KEEP` spares named caches.
- **`cleanup.sh` trims every idle runner's work tree the same way.** Any cache
  beside the checkout counts, not only `DerivedData*`, `spm*` and
  `.build-cache*`, and the checkout's ignored output goes too.
  `agent-shots-<runner>` simulators count as CI devices (erased past the size
  limit, deleted with their runner). A CI device not booted for
  `FLEET_CLEANUP_SIM_IDLE_DAYS` (2) is deleted rather than kept. Robolectric's
  day-old native runtimes leave the temp folder, and `_diag` logs are kept
  `FLEET_CLEANUP_DIAG_DAYS` (5, was 14).
- **CI artifacts viewer: `~/ci-artifacts` at `/artifacts/`, read-only.**
  Self-hosted jobs keep their screenshots, reports and test bundles on the
  runner host (`~/ci-artifacts/<repo>/<run_id>-<run_attempt>/`) instead of
  GitHub, whose Free-plan artifact storage ran out on 2026-11-05. fleetd lists
  repos and runs (newest first, size, age, run-log link), lays images out as a
  grid, opens `.html` reports as pages, serves logs as text and the rest as
  downloads, and zips any folder in a run on the fly (`?zip=1`, for
  `.xcresult` bundles). Paths are resolved and confined to the folder, dot
  files and symlinks out of it are refused, and every file is served under
  `Content-Security-Policy: sandbox` so a report's scripts cannot reach the
  dashboard's token. `remote tailscale on <port>` serves the dashboard on a
  tailnet port of its own when 443 is taken.
- **One-day prune of `~/ci-artifacts`** (`hooks/ci-artifacts-prune.sh`): the
  job-completed hook runs it detached at most every 10 minutes, and it never
  removes a folder written in the last hour. `cleanup.sh` reports the folder's
  size and prunes it with `--apply`.
- **Billing guard: nothing runs or is kept at GitHub.** Once a day fleetd reads
  the user billing usage API and each private repo's caches and artifacts, and
  goes red, naming repo and SKU, on any GitHub-hosted minute outside
  actions-runners and fleet-runner, Actions storage over 1 GB-h a day, or a
  private repo holding GitHub artifacts or caches. On the dashboard, at
  `GET /api/v1/billing-guard` (`fleet billing`, MCP `billing_guard`), and in
  `state/checks.json` for the Homelab Map. Needs the token's `user` scope;
  without it the guard reads unavailable, not green.

- **Night cap: at most 2 busy CI runners on the host from 22:00 to 06:00.**
  The night queue's batch jobs share ultra with CI, and its own gate allows
  them only beside 2 busy runners (`CI_MAX_BUSY`, night-queue decision D4).
  `FLEET_NIGHT_CAP_MODE=enforce` makes fleetd park every idle runner beyond the
  free slots inside `FLEET_NIGHT_CAP_WINDOW` (22:00-06:00, local time, DST
  handled on the wall clock) with `drain-runner.sh --by=night-cap`, so the jobs
  wait in GitHub's queue rather than against their timeout, and bring one back
  per free slot for the oldest queued job; all come back when the window ends.
  It never stops a running job. The headroom gate refuses scale-up inside the
  window. Queued runs it holds read cause `night-cap` (not your code), and
  `wait_for_checks` / `cockpit wait` / `cockpit why` say "held by the night cap
  until 06:00". Off by default; read from `fleet.env` every tick, so `off`
  needs no restart.

- **Admission holds heavy jobs while the host thrashes.** Lanes counted jobs
  and the floors counted disk, so on ultra, 2026-11-02, heavy jobs kept starting
  through half an hour of 1–7k swap-ins/s and critical pressure, until
  WindowServer aborted and the logout stopped every runner. `job-started.sh` now
  holds a job outside the light lane while swap-ins exceed
  `FLEET_ADMIT_HEAVY_MAX_SWAPINS_PER_S` (500) or kernel pressure is at
  `FLEET_ADMIT_HEAVY_PRESSURE_LEVEL` (4, critical) or above. 0 turns either
  off. Light jobs are never held; a failed read holds nothing.
- **`cleanup.sh` shuts down stray simulators.** A session or tool that boots a
  simulator and walks away left it running for hours (ultra, 2026-10-30: a
  plain "iPhone 17" ran Contoso for 5 h with nothing attached). On every tick, a
  simulator whose `launchd_sim` is older than `FLEET_CLEANUP_SIM_STRAY_S`
  (21600) is shut down when no host process outside the device names its id
  and Simulator.app is closed. Shut down only, never erased or deleted.
- **`cleanup.sh` prunes Apple's simulator daemon crash reports.** iOS 27.0's
  daemons crash ~150 times a day in CI devices (1,332 reports on ultra). The
  daily full pass deletes `.ips` reports older than
  `FLEET_CLEANUP_SIM_CRASH_KEEP_DAYS` (3) whose coalition is a CoreSimulator
  device and whose process is Apple's; an installed app's crash, a bundle id of
  our own, and every host report are kept.

- **`cleanup.sh` keeps runners' quick-boot snapshot AVDs.** The launch kit's
  android-ci `emulator_snapshot` boots each runner's emulator from a snapshot
  saved in its own AVD, `ci-<runner>-a<api>-<target>-<profile>` (~6 GB). The
  AVD step deleted every idle runner's `ci-` AVD after 30 minutes, so the next
  job would have booted three times (initialise, save, test) instead of once.
  Now a snapshot AVD is kept while its runner exists and booted it in the last
  `FLEET_CLEANUP_AVD_KEEP_DAYS` (14); the snapshot AVDs in all are held under
  `FLEET_CLEANUP_AVD_KEEP_GB` (30) by dropping the least recently used idle
  snapshots (even on a quiet `--auto` tick), and below the admission floor every
  idle snapshot goes first, before any other step. Plain `ci-<runner>` AVDs,
  recreated every job, still go after 30 idle minutes, and an AVD of a runner
  that no longer exists still goes.
- **Orphaned CI emulators are stopped.** android-emulator-runner leaves its
  emulator detached, and a cancelled or timed-out job left it running (ultra,
  2026-10-23: two adventure emulators for 9 h); shims/ps answers the runner's
  own orphan scan, so nothing stopped them. The job-completed hook now stops an
  emulator left on its runner's AVD (`hooks/emulator-control.sh`), and every
  cleanup tick stops one whose parent is launchd and whose runner runs no job.
  Both use `adb emu kill`, then SIGTERM, SIGKILL last (dropping that AVD's
  snapshot if the boot could have been saving), so a snapshot is never cut off
  mid-save.

- **Admission lanes (`FLEET_ADMIT_LANES`).** One host-wide FIFO made a
  5-second job wait behind 12-minute Xcode builds: on ultra load rose about 8
  per concurrent job on 30 cores, and 74 % of jobs finish in under 90 s. Each
  job is now `light`, `heavy` or `simulator` (which also takes a heavy slot),
  by the Simulator runner rule, `FLEET_ADMIT_HEAVY_PATTERNS` /
  `FLEET_ADMIT_LIGHT_PATTERNS` (`repo:job` shell patterns), then the
  dashboard's history (`GET /api/job-class`: light when the job's recent
  median run is under `FLEET_ADMIT_SHORT_JOB_S`, cached by the hook), else
  heavy. Limits `FLEET_ADMIT_HEAVY_MAX_CONCURRENT` (4) and
  `FLEET_ADMIT_LIGHT_MAX_CONCURRENT` (12; `FLEET_ADMIT_SHORT_MAX_CONCURRENT`,
  set in fleet.env but read by nothing until now, is its alias) under
  `FLEET_ADMIT_TOTAL_MAX_CONCURRENT`, with the waiting line kept per lane.
  `observe` keeps the single lane deciding and logs what the lanes would have
  done (`lane_would_hold`, `lane_reason`, `lane_wait_s`); `enforce` lets them
  decide; `off` (default) is the old behaviour, byte for byte in the log.
  Admission rows carry the lane, the Capacity tab shows per-lane counts and
  the lanes' 24 h tally. See
  [Lanes](docs/admission-and-scaling.md#lanes).
- **`cockpit load` and `GET /api/load-by-busy`**: host load1 p50/p90 by number
  of busy runners from the per-minute host samples, to re-tune the heavy
  limit when the job mix changes.
- **`cleanup.sh` erases warm build caches nobody uses.** The kit is moving iOS
  builds to per-runner `_work/<repo>/DerivedData-*` and `spm-*` so they are
  incremental; cleanup now removes an idle runner's (and `.build-cache-*`)
  after `FLEET_CLEANUP_RUNNER_CACHE_DAYS` (7) without a build, and all of them
  under disk pressure. It also writes the Spotlight marker
  `_work/.metadata_never_index` for any runner missing it, and
  `scripts/ephemeral-runner.sh` writes it as `register.sh` already did.
- **`shims/ps`: a finishing job no longer pins a core for minutes.** At "Complete job" the GitHub
  runner checks every process that started during the job for its `RUNNER_TRACKING_ID`; macOS has no
  `/proc`, so it spawns `ps e -p <pid> -o command` once per process. On a busy shared host that is
  hundreds of spawns per job, quadratic in load: on ultra (2026-10-22) 81,867 spawns over 400 jobs, a
  3-minute "Complete job" after a 1-minute job, ~15 Runner.Workers at ~96 % CPU at once (load ~240 on 30
  cores), and zero orphans ever killed. The scan cannot be disabled from a workflow (`process.clean` is a
  runner variable GitHub never sends). `shims/ps` answers exactly that call with "could not read" (exit 1,
  the outcome the runner already reached) and passes every other `ps` to `/bin/ps`;
  `scripts/install-ps-shim.sh --apply` links it into the runners' first PATH directory
  (`/opt/homebrew/bin`), effective on the next spawn with no restarts. `FLEET_PS_SHIM=off` restores the
  scan. Tests: `scripts/test-ps-shim.sh` (in CI).

- **Parking: held time becomes queue time, not job time.** A held job is in
  progress as far as GitHub is concerned, so the admission hook's wait counts
  against `timeout-minutes`, and the hook cannot see that limit to budget
  against it. Self-drain only took a primary runner offline when a standby
  twin was online, so on 2026-10-16, with ultra under its disk floor, runner-host's
  runners for one repo stayed online at the lane cap and every job they took sat in
  the hook: a PR's `release-check` passed every step and was
  cancelled at 30m26s after a 26 min hold, and `words` (10 min) timed out six
  times. The tiers controller now parks a twinless primary runner at cap (primary-only repos too), so its jobs
  wait in GitHub's queue, and brings parked runners back one per free lane
  slot, oldest queued run first, so they do not all take a job and refill the
  hook. `FLEET_TIERS_PARK=0` restores the old rule. See
  [tiers](docs/design/tiers.md#parking-no-twin).
- **`admission-hold`, a failure class that is not your code.** A job that
  times out while the hook holds it concludes `cancelled`, like a superseded
  run, so the cockpit never listed it. The fast failure pass now checks
  cancelled runs the hook held, and a job whose annotation says it exceeded
  its maximum execution time after a hold of 2 min or more on its runner is
  classed `admission-hold` and listed with `notYourCode`.

- **`cleanupctl.sh`, the disk-cleanup timer as a command.** It installs
  `<prefix>.runner-cleanup`, which runs `cleanup.sh --apply --auto` every
  15 minutes, the way `healthctl.sh` installs health repair; runner-host's
  agent had been written by hand. `join-host.sh --apply` now installs it too.
  ultra got it on 2026-10-15 (floor 100 GB, so it acts under 120 GB), after a
  manual cleanup there freed 29 GB that runner workspaces and CI simulators
  refill in a day or two.

- **Versioned API (`/api/v1`).** A stable read API for scripts and agent
  tools: fleet status, a per-repository diagnosis, the queue, runners, hosts
  and the action catalogue. Lists are wrapped in `items`, errors share one
  `{ error: { code, message, hint } }` shape, unknown query parameters are
  refused, and `GET /api/v1/openapi.json` is generated from the same route
  table that validates requests. See [API Reference](docs/api.md#version-1-apiv1).
- **Orphaned jobs, detected by the daemon.** `GET /api/v1/orphans` and the
  repository diagnosis list jobs that passed every step but were left in
  progress because their runner was drained or lost during "Complete job",
  with the force-cancel and re-run commands that clear them. Until now only
  the Mac app could see these, by calling `gh` from the laptop.
- **`fleet`, a command line for `/api/v1`.** `dashboard/bin/fleet.mjs` is a
  single file with no dependencies, and it builds its commands from the
  daemon's OpenAPI document on each run, so it has nothing to keep in step
  with the daemon. `fleet status`, `fleet why owner/repo`,
  `fleet wait owner/repo --pr N`, `fleet run <action> [--yes]`, and one
  command for every other route. Each route names its command in the route
  table (`x-fleet-cli`).
- **The MCP server for chat tools, over a tunnel, with OAuth sign-in.**
  `fleetctl.sh remote funnel on` (Tailscale Funnel) or `remote cloudflare on
  <hostname>` (Cloudflare Tunnel) publishes a second, loopback-bound listener
  that serves only `/mcp` and an OAuth 2.1 authorization server in front of
  it: discovery (RFC 9728, RFC 8414), dynamic client registration, PKCE, and
  rotating refresh tokens. The sign-in page asks for a pairing code from
  `fleetctl.sh pair --scopes read,act`, whose scopes become the connector's.
  Connectors are listed by `fleetctl.sh devices` and revoked like a device.
  The dashboard itself is still never public. See
  [Chat tools](docs/remote-access.md#chat-tools-claudeai-chatgpt).
- **One agent guide for the skill and the MCP server.** The fleet-cockpit
  skill now covers all three ways in (MCP tools, `fleet`, `cockpit`): the
  order to ask in, what each verdict means for an agent, and what never to
  do. Its tables are generated from `dashboard/lib/guide.js` and the new
  `AGENT_GUIDE` in `verdict.js` by `dashboard/scripts/make-skill.mjs`,
  checked in CI, and the MCP server's `instructions` are the same text. The
  docs install it for Cursor (`~/.cursor/skills`) as well as Claude Code.
- **`cockpit why`, `wait`, `run` and `mcp` ask `/api/v1`.** The daemon
  now diagnoses the repo, decides when checks are done and finds orphaned
  jobs, so the command line prints its answer instead of rebuilding it from a
  glance stream (`WaitLoop.swift` and `OrphanedJob.swift` are gone; their
  incident cases live in `dashboard/test/checks.test.js` and
  `orphans.test.js`). `cockpit wait` still survives an unreachable dashboard,
  asking GitHub itself once a minute for a PR. `--recover` runs the
  dashboard's `run.recoverOrphan` action, recorded in its action log instead
  of `~/Library/Logs/FleetCockpit/orphan-recover.ndjson`. `cockpit run`
  previews, then confirms; any `--flag` is passed as the action's argument.
  `cockpit mcp` is a stdio bridge to the dashboard's `/mcp`, so its tools are
  the dashboard's: `why_queued` is now `diagnose_repo`, `fleet_queue` is
  `list_queue`, and `wait_for_checks` takes `wait` in seconds (up to 300)
  instead of `timeout_minutes`. It stays read-only unless `FLEET_API_TOKEN`
  holds a scoped token. `why --json` and `wait --json` print the daemon's
  answer. The diagnosis gains `checks`. Swift decodes `Fixtures/v1/`, which
  the fixture script makes with the daemon's own handler, so CI fails when
  the two disagree. Needs a dashboard with `/api/v1`.
- **MCP over HTTP at `/mcp`.** The daemon serves its v1 routes as MCP tools,
  each named by its route id and answered by the route itself, so a tool and
  its REST route can't disagree. Actions go through the same preview and
  confirmation. Stateless Streamable HTTP; checked against the MCP Inspector.
- **Scoped tokens and confirmed actions.** Tokens now carry scopes: `read`,
  `act` (checks, previews, drain and resume, re-run, cancel, orphan recovery)
  and `act:danger` (everything else). `./fleetctl.sh api-token <name>
  --scopes read,act` issues one for an agent. `POST /api/v1/actions/{id}`
  previews first and runs only with the single-use confirmation the preview
  returned, bound to the caller and the exact arguments, and the action log
  records who ran each action. The master token and existing paired devices
  keep every scope.
- **`run.recoverOrphan`.** Force-cancels a run whose job was orphaned and
  re-runs it once GitHub has completed it. It refuses a run that isn't
  orphaned or whose work had already failed.
- **Waiting on checks, in the daemon.**
  `GET /api/v1/repos/{owner}/{repo}/checks?pr=N&wait=300` answers green, red,
  pending or pointless for a PR's head commit, holding the request open until
  the checks finish. It applies the same rules as `cockpit wait`: cancelled is
  red, an older commit never answers for the PR, a failed run is checked
  again before red is believed, an orphaned job makes waiting pointless, and
  GitHub is asked directly when the fleet view is stale.

### Fixed

- **The dashboard takes its share of the API allowance into account.** The
  allowance belongs to the login, and every agent and session on it stalls when
  it runs out. The fast loop now stretches to 60 s when the share of the allowance
  left falls below half the share of the window left, and to 120 s below a quarter.
  `/api/state` reports what the daemon spent by endpoint family this hour and last
  (`collector.apiUsage`). A held job's run lookup is now a conditional request, so
  an unchanged answer costs nothing.
- **`health.sh` spent half the account's API allowance.** One `gh api` per runner
  per sweep was 2,500 of 5,000 calls an hour on a 68-runner host, and the account
  ran out before every reset. A sweep now reads GitHub's view from this host's
  dashboard (`FLEET_HEALTH_STATE_URL`), which costs nothing. Without a dashboard,
  or if it has stopped collecting, it asks GitHub through `gh`'s cache
  (`FLEET_HEALTH_GH_CACHE`, 10 minutes), which is one call per repo. Anything but
  online or busy is asked again fresh before it counts as a fault or restarts a
  runner, so only GitHub itself can convict one. Each sweep logs its direct calls.

- **An account block stops `cockpit wait` only on a repo GitHub is refusing.**
  2026-10-24: GitHub refused hosted jobs on three private repos (lucerne-android,
  lucerne-nvr, phrasebook-site; the account's included minutes were
  spent), and `cockpit wait launch-kit --pr 279` and
  `cockpit wait agent-kit --pr 21` exited 2 at once, though their
  self-hosted runs were only queued on a busy ultra. The `account-blocked`
  finding now carries `repos` (the repos with refused jobs; a storage quota
  repo is not one), and the wait is pointless only when the target is one of
  them, or when one of the target's own checks is queued for a GitHub-hosted
  runner (a public repo's hosted queue still waits). Both deciders changed: the
  daemon's (`lib/checks.js`) and the CLI/MCP's (`Waiter.decide`); with an older
  daemon the CLI reads the repos from the finding's `Repos:` evidence line.
- **`cockpit wait` and `wait_for_checks` no longer go green before a PR's
  checks have all registered.** On acme/stream-app PR #5 (2026-10-24) a
  wait that started 8 s after a push returned `1 of 1 green` at once, from the
  previous head's run: the fleet view learns a new head only from its first
  run, and the new head's run 40116718009 (nine jobs, six of them behind
  `needs:`) was still queued. GitHub's own check list had the same gap, since
  a `needs:`-gated job has no check run until its needs finish. Now GitHub
  names the head (an open PR's branch ref, which moves before the PR's
  `head.sha` does), and a green ends the wait only when GitHub has every
  workflow run for that head (`actions/runs?head_sha=`, newest per workflow)
  completed, every job of each and every other check passed, and nothing new
  for 30 s (runs for separate events and `workflow_run` runs register later).
  Until then the answer is `pending` with GitHub's reason; GitHub not
  answering is not a yes. A green carries `verified` (runs, jobs, checks
  covered), and the CLI confirms a green itself with `gh` when an older
  daemon sends none. The CLI's GitHub fallback uses the same rule.
- **The Hosts tab no longer lists the coordinator as a second, stale host.**
  `buildHostList` already dropped a heartbeat record under the coordinator's
  own id, but the `/api/hosts` handler and the `/metrics` stale-host count
  read every record, and startup restored the coordinator's own row from the
  `hosts` table. A row left over from 2026-09-30 put "1 of 3 hosts are stale"
  in a serious banner for three weeks. All three now skip it.
- **A runner offline for a minute no longer raises a critical.** The verdict
  already called an offline runner "settling" for its first 5 minutes, but the
  alert opened, and notified, on the first tick. In the week to 2026-10-20,
  234 of 238 per-runner offline alerts closed within 20 minutes, most within a
  minute, and 199 of those opened within 5 minutes of the runner coming back
  from a drain: GitHub catching up while the listener reconnects. A runner now has to stay offline for `offlineSettleMs`
  (5 min) before it gets an alert. The host-wide outage alert still opens at
  once.
- **Queue causes judge only runners that can take the job.** The
  "idle runner exists, GitHub is holding this run" test counted every runner
  of the repo, so one repo's runs waiting for its `ci` runner read
  `concurrency-block` because its `release` runner on the Mini was idle, and
  the tiers controller ignores such runs. A fitting runner that is offline now
  makes the run `runner-down`, not a label mismatch. One the tiers controller
  parked makes it `host-saturation` ("parked until a host slot frees"): the
  controller brings that runner back for it, so `runner-down` would claim the
  run never starts, which on 2026-10-20 raised a critical, recommended a
  repair, and told anyone waiting on the PR's checks that waiting was
  pointless.
- **A GitHub burst limit no longer takes the dashboard off GitHub for an
  hour.** A 429 (or a secondary-rate-limit 403) used to back off until the
  hourly reset even with 4,995 of 5,000 calls left (2026-10-14). The client
  now honours `Retry-After`, waits for the reset only when the allowance is
  really spent, and otherwise backs off for a minute, doubling per repeat up
  to 15 minutes (`rateLimitBackoffUntil` in `lib/github.js`). An ordinary 403
  is reported as an error, not a rate limit. The fast tick now reads at most
  `FLEET_REPO_FETCH_CONCURRENCY` repos at once (default 6). Unbounded, it put
  ~195 requests in flight, past GitHub's 100-concurrent limit.

- **Two hosts held each other's cleanup.** GitHub lists every runner of a
  repository, so with the same repos mirrored on runner-host and ultra each
  host's `cleanup.sh` counted the other's busy runners as its own and skipped
  its host-wide steps (old DerivedData, dead simulators, stale Playwright
  locks) whenever the other host was building. It now counts only the busy
  runners that live on this host.
- **`cleanup.sh` exited 1 after a partial run.** Its last line was the
  full-run stamp test, so every tick that skipped the host-wide steps because
  a job was building ended non-zero, and the Homelab Map read the cleanup
  LaunchAgent as failing (`launchd.exit-nonzero`). It exits 0 now.

## [v0.3.0] — 2026-10-13

More than one Mac, and one answer for the whole fleet. A second host joins in
one command, standby tiers run CI on a primary host first, and a switch takes a
host out of rotation. The fleet verdict reduces everything the dashboard knows
to one ordered answer, and Fleet Cockpit, its CLI and MCP server carry it to
the menu bar and to agent sessions. The dashboard also works away from the
desk: LAN and Tailscale access, per-device pairing, and a mobile layout. The
autofix bridge is removed.

- **Runners on a host that cannot start jobs go offline.** A runner cannot
  refuse a job GitHub has given it. Its admission hook can only hold the job
  at "Set up runner", and under the disk floor that hold lasts until GitHub
  cancels it. Each host now reports whether its hook would hold every job
  (`admission` in the agent heartbeat, `lib/admit-gate.js`). The tiers
  controller drains every runner on such a host, floor runners included. It no
  longer uses the host as an overflow target or a twin. If the host is the
  primary, the controller sends its work to the standby. It trusts the host
  again after 5 min of room (`FLEET_TIERS_ADMIT_RESUME_AFTER_S`). Seen
  2026-10-15: ultra at 97 GB under its 100 GB floor held every job it took for
  30–60 min while runner-host had room.
- **A standby host's disk hold reads as a disk hold.** The verdict compared
  every held job with the coordinator's disk, so ultra's 97 GB under its own
  100 GB floor read as "waiting for a slot (disk freed)" and the fleet as all
  clear. Each held job is now compared with its own host's disk. The
  `disk-floor` rung names the hosts it is about (`hosts`), so the tiers
  controller no longer treats a standby host's floor as the primary's.

### Added

- **Host on/off switch.** A switch beside each host's name in the Fleet and
  Hosts tabs (on a single host, above the runner grid) takes the whole host
  out of CI: every runner drains with owner `host`, busy ones after their
  current job, and switching back on resumes only those. The confirm names the
  jobs still finishing and any repo no other host serves. `host.off`/`host.on`
  actions (agents too; `cockpit run --host`), `scripts/host-drain.sh --off/--on/--status`,
  host marker first line `off`. An off host is unusable to tiers and
  placement, refuses registration, and gets nothing from agent autonomy.
  `/api/hosts` gains `off`, `drainingCount`, `activeCount` and `impact`;
  `/api/state` gains `hostImpact`. The old host drain is now the secondary
  **Pause new runners**. See
  [Taking a host out of rotation](docs/federation.md#taking-a-host-out-of-rotation).

- **Jobs orphaned by a draining runner are named, not waited on.** A job that
  passed every step but whose runner went away during "Complete runner" stays
  `in_progress` on GitHub until someone force-cancels the run (addisdev/lake-api
  PR #73, 2026-10-12/13: three jobs, 10-25 minutes each, while `cockpit why` said
  "0 of 1 done" and `cockpit wait` kept waiting). The cockpit now asks GitHub
  for the jobs of runs active past three minutes; a job whose work steps have
  all completed, stuck at a "Complete …" step for three minutes, with its runner
  draining, offline, dead or lost (or with "Complete runner" cancelled, which
  only a runner shutdown does) is reported as **orphaned by a draining runner —
  not your code**, with the `force-cancel` and `gh run rerun` commands.
  `cockpit why` lists it; `cockpit wait` and `wait_for_checks` stop with exit
  `2`; `cockpit wait --pr N --recover` force-cancels and re-runs that PR's own
  orphaned runs once each (never a run whose work failed), logs each to
  `~/Library/Logs/FleetCockpit/orphan-recover.ndjson`, and keeps waiting.
  `CockpitCore/OrphanedJob.swift`.

- **A full shared memory table is now a verdict, not a mystery red test.**
  `hooks/shm-reap.sh` logged orphan sweeps and `low` events to
  `dashboard/logs/shm.ndjson`, and nothing read it; the shmget error lives in
  step logs, which no failure class reads, so `cockpit why` called those
  failures ordinary. `fleetd.js` and `agent.js` now sample `ipcs -m -o -p` each
  tick (orphans the next hook will remove count as free) and summarise the log
  tail into the host vitals (`host.shm`, glance `shm*` vitals). A new `shm-low`
  rung, between `dead-service` and `saturated`, opens when fewer than
  `FLEET_SHM_LOW_FREE` segments are free on any reporting host or a `low` event
  is under 30 minutes old (critical when the table is full), with an alert of
  the same name. Host cards show free segments and orphans reaped in 24 h, the
  leak rate. The cockpit decodes the rung, the vitals and the history lane, and
  `cockpit why` flags it beside a repo's failures. `dashboard/lib/shm.js`.

- **Standby tiers.** Run CI on a primary host first and bring a standby
  host's runners online only when the primary is at its admission cap for 60 s,
  has a run queued over 2 min with no idle matching runner, or is unfit
  (`disk-floor`, `saturated`, a dead primary runner, critical memory pressure,
  or a stale heartbeat); drain them again after 10 min of headroom and an empty
  queue. A floor set of standby runners stays online always. While a primary
  lane is at cap its idle runners are drained too, so GitHub stops assigning
  it jobs it would only hold, but never without an online standby twin.
  `dashboard/lib/tiers.js`, wired into the fast tick, `FLEET_TIERS_*`
  (`off`/`observe`/`enforce`), shown as `tiers` on `/api/state` and the glance.
  See [Standby tiers](docs/design/tiers.md).
- `drain-runner.sh --by=<owner>` records who drained a runner, and
  `--resume --by=<owner>` only clears that owner's marker, so the controller
  never resumes an operator's drain. `drain-stop-when-idle.sh` keeps the owner.
- Agent: `tiers.drain`/`tiers.resume` batch commands, an optional
  `FLEET_AGENT_COMMANDS` allowlist (drain/resume only), and the autonomy rule:
  after `FLEET_AGENT_AUTONOMY_S` (180 s) without a heartbeat it resumes the
  runners the controller drained on its host.

- `scripts/join-host.sh` preflight also checks the Xcode license (`xcodebuild
  -version` answers without it, then `swiftc` exits 69 in the first job), an
  optional `FLEET_XCODE_VERSION` every host must match (a second host with an
  older Xcode builds the same job against a different SDK), and PyYAML for both
  `python3` interpreters a job can reach. All three were hit adding a second
  host.

- **Preflight checks plain CLI tools.** `preflight.sh` checked Xcode, Postgres,
  Java, node and gh but nothing a Makefile calls, so a repo's `make lint` met
  `make: shellcheck: No such file or directory` on a new host (2026-10-09).
  `scripts/cli-tools.txt` lists the tools (shellcheck, jq, make always; deno
  and ruby when a self-hosted workflow runs them, via `infer-checks.py`), and
  `scripts/check-tools.sh` looks them up on the runners' PATH. `join-host.sh`
  checks every listed tool and `--install-tools` brew-installs the missing
  ones. Preflight also warns when the runners' python3 is PEP 668 externally
  managed. Tests: `scripts/test-preflight-tools.sh`.

- **Admission decisions from every host.** An agent host's hooks log locally
  like the coordinator's, and nothing read that file, so holds on a second host
  never reached the dashboard or the admission-hold alert. The agent now ships
  the lines added since its last accepted heartbeat (`lib/admission-ship.js`,
  at-least-once, offset advanced only by the coordinator's count), and the
  coordinator stores them by host: `admission_events.host_id`, `waiting[].host`
  and `admission.byHost`. The headline mode and limit stay the coordinator's
  own. `host_samples.host_id` records which machine a vitals row describes, so
  moving the coordinator does not splice two machines' load into one history.
  Runbook: docs/federation.md, "Moving the coordinator to another Mac".

- **One-command second host.** `scripts/join-host.sh` joins a Mac to the fleet:
  preflight (including the toolchains jobs use), the agent, mirrored runners and
  the health timer, dry run unless `--apply`. `scripts/mirror-runners.sh` and
  `dashboard/lib/mirror.js` copy the coordinator's runners one per distinct
  label set, skipping what the host cannot run (a missing label, Simulator
  runners without Xcode, `FLEET_MIRROR_SKIP_REPOS`), with registration tokens
  optionally minted elsewhere (`--tokens-from`). Template:
  `examples/fleet.env.second-host`. The agent and installer accept the token
  from `FLEET_AGENT_TOKEN_FILE`. Runner pin 2.336.0 → 2.337.0.

- **Fleet verdict.** `lib/verdict.js` reduces drift, queue causes, failure
  classes, admission holds and alerts to one ordered ladder — cannot read
  GitHub, host down, disk floor, dead service, saturated, account blocked,
  config drift, waiting, clear — with evidence and one next move, plus a state
  for every runner. Published as `verdict` on `/api/state`. Checked against
  recorded incidents in `test/fixtures/scenarios.js`.
- **`GET /api/glance`** and **`/api/stream?view=glance`**: a versioned
  (`schema: 1`) ~10 KB payload for small screens and slow links, where the full
  state is ~130 KB.
- **`admission-hold` alert.** A job held by the admission disk floor opens a
  critical alert after 2 minutes — previously jobs sat at "Set up runner" with
  no error anywhere. A slot wait past `FLEET_ADMIT_MAX_WAIT_S` opens a warning.
- **`host-saturated` alert.** Two `runner-lost` jobs inside an hour — the
  signature of a starved host — open a warning while it is happening.
- `scripts/scrub-snapshot.mjs` turns a live snapshot into a committable fixture.
- **Fleet Cockpit** (`cockpit/`), a macOS menu bar client of `/api/glance`:
  verdict, per-host vitals with the disk floor drawn on the gauge, a pill per
  runner, the queue. Reaches a loopback-only dashboard through an SSH tunnel
  that dies with the app; reconnects on wake and network change; keeps a stale
  view greyed rather than green. Bundled incident fixtures, `--render` for
  screenshots, a `cockpit` CLI, and a snapshot file for other tools. See
  [docs/cockpit/](docs/cockpit/index.md).
- `scripts/make-glance-fixtures.mjs` keeps the cockpit's fixtures in step with
  the daemon (checked in CI).
- **Out-of-band sentinel** in the cockpit: when the dashboard does not answer it
  reads SSH reachability, GitHub's view of the host's runners, a runner on
  another machine and githubstatus.com against one table — host asleep, power
  or network out, rebooted with nobody logged in, every service dead, dashboard
  down with the fleet working, this Mac offline — and notifies on transitions.
  `cockpit sentinel` runs the same check from a terminal.
- The cockpit's **Why?** ladder, **Copy brief** (markdown incident brief, also
  `cockpit brief`), and **Failed in the last 2 hours** with a *not your code*
  mark. `/api/glance` gains `failures`.
- **Queue ETAs** (`lib/eta.js`): each queued run's start and finish as
  p50–p90 ranges from the job ahead of it and the workflow's history; none for
  causes that never clear. `/api/glance` gains `runs`, `recent` and the ETA
  fields.
- **Checks rollup and watches** in the cockpit: one row per commit with
  progress and time to green; a bell to be notified when it finishes.
- **Agent CLI**: `cockpit why <repo>`, `cockpit queue`, and `cockpit wait` (exit
  `2` the moment waiting is pointless), plus a Claude Code skill in
  `cockpit/skills/fleet-cockpit`.

- **Cockpit control.** Pair a Mac (device token in the Keychain, minted with
  `fleetctl.sh pair` over SSH); buttons from the action catalogue with its
  confirmation text; a runner panel with recent jobs, events and restart /
  drain / resume. Alert notifications on transitions with Repair, Dismiss
  everywhere and Snooze actions, a storm summary, critical-only mode, quiet
  hours and muted rules. `fleetcockpit://` URLs (pair, why, runner, reconnect,
  fixture). CLI: `cockpit pair`, `cockpit run <action>` (`--yes` for anything
  that changes the fleet).

- **Disk floor forecast** (`lib/disk-forecast.js`): 6 h and 72 h fits against
  the admission floor, backtested on the 2026-09-28 freeze (warned 6+ hours
  ahead); a `disk-floor-soon` alert under 12 hours.
- **`GET /api/posture`** (`lib/posture.js`): standing risks with the fix and who
  can apply it. **`GET /api/timeline`** (`lib/timeline.js`): incident intervals
  per ladder rung, today's queue vs build time, the week, flaky runners,
  sparkline samples.
- Cockpit: History panel, sparklines, standing-risks list, weekly digest,
  "What is using disk?", top CPU with a Spotlight detector (`cockpit top`),
  diagnostic bundle download.

- **Verdict banner** on the web dashboard's Fleet and Runs tabs.
- Cockpit: desktop widgets (app group snapshot), App Intents (Fleet Status, Why
  Is a Repo Queued, Repair Fleet) with Siri/Spotlight phrases, a Focus filter,
  a ⌃⌥⌘F floating panel, an incident replay window, and a sound on green.

- **Host sentinel** (`scripts/host-sentinel.sh`): from another machine, an ntfy
  message when the runner host stops answering and when it returns.
- **`cockpit mcp`**: an MCP server with `fleet_status`, `why_queued`,
  `fleet_queue` and `wait_for_checks`.
- **Release workflow** for signed, notarized cockpit builds, gated on secrets.

- **LAN access.** `./fleetctl.sh remote lan on|off` sets `FLEET_HOST` in
  `fleet.env` and regenerates the LaunchAgent, which is where the bind address
  actually lives. `./fleetctl.sh remote status` shows the running daemon's real
  bind, every reachable URL, the Serve config, and the firewall state.
- **Tailscale Serve integration.** `./fleetctl.sh remote tailscale on|off`
  configures Tailscale Serve for HTTPS access on your tailnet, finding the CLI
  in Homebrew or the Mac App Store app bundle. `off` removes only the
  dashboard's listener. Never Funnel — the dashboard is never exposed to the
  public internet.
- **DNS-rebinding protection.** Browser requests are validated against the
  server's own identity (hostname, Bonjour name, LAN IPs, Tailscale MagicDNS,
  coordinator URLs, `FLEET_ALLOWED_HOSTS`). Unknown `Host` headers get 421
  before any route logic runs, and the refused name is logged. Agent routes are
  exempt; they are token-authenticated.
- **Per-device pairing.** `./fleetctl.sh pair` generates a 6-digit pairing code
  (+ terminal QR if `qrencode` is installed) and a link on an address the phone
  can reach. It warns if no such address exists. Remote devices scan, tap, or
  type the code to get their own revocable bearer token; the master token never
  leaves the host. Guessing is capped per client and globally. The Control tab
  shows a QR code with a countdown, notices when pairing succeeds, and detects a
  revoked token. `./fleetctl.sh devices` and `./fleetctl.sh revoke <name>`
  manage devices from the terminal.
- **Mobile bottom nav.** Below 640 px: fixed bottom bar (Fleet, Runs, Alerts,
  Hosts, More), More sheet for secondary tabs, collapsing top bar.
- **Mobile glance card.** Busy / Idle / Queued / Alerts at the top of Fleet,
  counted the same way as the KPI row, each tappable to its tab.
- **Hash routing.** URLs like `#/runs`, `#/alerts`, `#/hosts` are bookmarkable,
  restorable on refresh, and shareable. The Back gesture closes an open drawer
  before it leaves the tab.
- **Resilient SSE.** Jittered exponential backoff on reconnect (1s → 30s cap).
  On return to a suspended tab it reconnects only if the stream has gone quiet.
  The last snapshot stays on screen through an outage. Elapsed timers pause
  while the tab is hidden.
- **PWA improvements.** `viewport-fit=cover` + safe-area padding for notches.
  `apple-touch-icon` PNG (180 px). Manifest shortcuts (Runs, Alerts). Service
  worker (`sw.js`) registered only on secure contexts (localhost / Tailscale
  HTTPS). It fetches the shell network-first, so upgrades reach phones
  immediately, and keeps the last `/api/state` for offline launch.
- **Touch-friendly controls.** Dismiss buttons always visible and 44 px targets
  under `@media (hover: none)`. `tip.js` shows `title` text on tap, which touch
  browsers otherwise never display.
- **Scrolling tables.** Every table is wrapped in a `table-scroll` container
  with edge shadows, so wide tables scroll inside their panel on a phone.
- **Connection pill states.** "Offline", "Reconnecting…" (stream down, last
  data shown), "Stale" / "Collector stalled" (health check), "Live".
- **Access banner.** Non-local viewers see their connection context (LAN /
  Tailscale user) and a link to the pairing flow.
- **Alerts tab** now polls every 30 s while open, matching Hosts.
- **`/api/access`** endpoint returns viewer context (via, tailscale user, URLs).
- **`lib/remote.js`** — host allowlist, proxy-aware origin/sameOrigin, reachable
  URL list. **`lib/devices.js`** — pairing codes, hashed device tokens, rate limiting.
- **`dashboard/public/tip.js`** — tap-to-reveal popovers for touch devices.
- **`dashboard/public/sw.js`** — service worker for offline/PWA support.
- **`dashboard/public/vendor/qrcodegen.js`** — vendored Nayuki QR Code generator
  (MIT licensed, no npm dependency, no build step).
- **New docs:** `docs/remote-access.md` covering LAN, Tailscale, pairing, and
  the security model. `mkdocs.yml` nav updated.

### Changed

- **Hosts tile replaces the federation strip.** The one-line strip above the
  summary tiles ("2 hosts · 110 runners online · 0 building · fleet headroom")
  crowded the row below it and repeated two tiles. A **Hosts** tile now leads
  the row when federation or the control plane is on: host count, stale hosts
  and fleet headroom, red when a host is stale, and a click opens the Hosts
  tab. The control-plane role and replica moved to the header line. Tiles
  narrow to a 132px minimum so all nine still fit one row at 1440px. The docs
  fixture fleet is now two hosts, so `fleet-tab.png` shows the tile.
- **Automated agents stay off the operator's Waiting Board.** `register.sh`
  writes `WB_SKIP=1` into each new runner's `.env`, so CI jobs, which load the
  same user-level Claude Code and Cursor hooks as interactive sessions, never
  file waits or inbox items. Existing runners need the line added once;
  `install-hooks.sh` preserves it.
- The `saturated` verdict no longer fires on a run the headroom gate is
  holding; on a busy host that is most of the day, and it is `waiting`.
- **Offline alerts: one per host outage, one per flap episode.** Three or more
  runners offline in the same tick (`offlineHostThreshold`) now open a single
  `offline-host` critical, "N of M runners offline — host unreachable or
  saturated", and every offline runner folds into it while it is open. One or
  two runners still alert on their own. Offline alerts stay open for
  `offlineDebounceMs` (15 min) after the runner reconnects and close dated at
  the reconnect, so a runner that flaps is one alert. Replayed over the
  recorded intervals, 2026-09-20 goes from 1,284 offline alerts (264
  notifications) to 21 (41).
- `lib/auth.js` `authorize()` now accepts a `checkDevice` parameter so it can
  validate device tokens alongside the master token.
- `isLocalRequest()` and `sameOrigin()` moved from `lib/auth.js` to
  `lib/remote.js`. They are re-imported in `fleetd.js` — no external API change.
- `isLocalRequest()` now returns `false` when a loopback request carries proxy
  headers (Tailscale Serve). Previously, Tailscale requests looked local.

### Removed

- **The autofix bridge.** `dashboard/autofix/` is gone: the `fleet-autofix`
  LaunchAgent, infra reruns, Cursor-agent escalations and fix PRs, and with them
  the project's only Cursor SDK dependency. Alerts notify and nothing acts on
  them unattended; `health.sh --repair` remains the response to `launchd-dead`,
  `launchd-missing` and `offline`. `GET /api/remediation-candidates`,
  `GET /api/autofix/status`, `FLEET_AUTOFIX_STATUS_URL` and the dashboard's
  Remediation panel went with it. To clean up a host that ran it: unload and
  delete `~/Library/LaunchAgents/<prefix>.fleet-autofix.plist`, and delete
  `~/.cursor/sdk/auth.json` or `dashboard/.cursor-api-key`.

### Fixed

- **Primary self-drain flapped.** The standby tiers controller drained every
  idle primary runner on the first tick a lane reached its cap and resumed them
  all 30 s after it dipped below. With a build cap of 2 that is the lane's
  normal operating point: from 10-10 to 10-13 runner-host saw 489 drain batches
  (up to 55 runners each, 7,495 runner drains), a median hold of 2.9 min, a
  resume followed by the next drain within 2 min half the time, and 88 drains
  that landed on a runner which had just taken a job. Self-drain now has
  hysteresis per lane: it starts after 60 s at cap
  (`FLEET_TIERS_SELF_DRAIN_AFTER_S`), ends after 5 min with room
  (`FLEET_TIERS_SELF_RESUME_AFTER_S`, was 30 s) and no sooner than 10 min after
  it started (`FLEET_TIERS_SELF_MIN_HOLD_S`), and does not start again within
  5 min of ending (`FLEET_TIERS_SELF_MIN_OPEN_S`). Resumes that keep a repo
  served are still immediate, and a lane in its hold never drains more runners
  unless it is at cap. `/api/state` lanes gain `shedding` and `shedSince`.

- Drained runners came back after a reboot or login, because their
  LaunchAgents run at load and `svc.sh stop` only unloads. fleetd and the agent
  now stop a running drained runner again within a tick, keeping its drain
  owner (`FLEET_HOLD_DRAINS`, default on).

- **Draining a busy runner orphaned its job.** `drain-stop-when-idle.sh` is
  started by the completion hook, which runs under `Runner.Worker`, and macOS
  `pgrep` leaves the caller's ancestors out of its match without `-a`. So the
  script never saw the worker it was waiting for and stopped the service at
  once, mid-hook; the listener cancelled the job before it could report and
  GitHub kept it `in_progress`. runner-host's worker logs show 40 jobs on 15+
  runners shut down inside the hook from 10-10 to 10-13, as the tiers controller
  drained runners that had just taken a job. Both drain scripts now use
  `pgrep -a`, and the stop ignores the SIGTERM that unloading the runner's
  launchd job sends its process group, which used to kill the script before it
  could mark the drain done (the marker stayed `draining`).

- **Killed Postgres clusters exhausted the host's shared memory table.** A
  cancelled or timed-out job kills its throwaway cluster without a clean
  shutdown, and the cluster's System V segment stays. macOS allows 32, so after
  about thirty such jobs every Postgres suite on the host failed with
  `could not create shared memory segment: No space left on device`
  (2026-10-13: 31 orphans removed by hand; four more within half an hour). Both
  job hooks now run `hooks/shm-reap.sh`, which removes only segments owned by
  the runner user with `NATTCH 0` and a dead creator PID, and logs to
  `dashboard/logs/shm.ndjson`. `FLEET_SHM_*`.
- **`cockpit wait` read a failed attempt under its in-progress re-run.** It
  (and the MCP `wait_for_checks`) returned red at once while a re-run of the
  failed run was in progress (jot-ios PR #181, run 38163415231,
  2026-10-11: attempt 2 failed, `gh run rerun --failed` started attempt 3, and
  the wait printed "1 failed · 1 of 1 done" twice). A re-run keeps the run id,
  and the daemon's view still held attempt 2. Before a red ends the wait, each
  failed run is now asked of GitHub for its latest attempt; one running again is
  pending, and that row is laid over cockpit's view until the view catches up.
  The daemon merges its run pages by latest attempt (it kept whichever copy
  arrived first) and publishes `runAttempt` on glance runs; the rollup keeps one
  row per run id, its latest attempt.

- **A runner that had updated itself read as idle mid-job.** Updated runners
  start `Runner.Worker` from a versioned `bin.<version>/` directory, and the
  daemon, `drain-runner.sh`, `drain-stop-when-idle.sh`, `deregister.sh` and
  `install-hooks.sh` only looked under `bin/`. On the coordinator every busy
  runner showed idle (2026-10-09), and draining one stopped its service under
  the running job instead of waiting for it. All five now match both.

- **`cockpit wait` could decide from GitHub before the first glance landed.**
  The loop treated "no glance yet" as a missing fleet view from the wait
  start and accelerated the GitHub cross-check while the SSE connection was
  still opening; on a loaded runner GitHub could answer green before cockpit's
  frozen progress line and qualified repo slug were set. Grace for the first
  glance is anchored to when the stream opens; the fast GitHub cadence applies
  only to a stalled collector or a dashboard with no open stream.

- **`cockpit wait` outlived its deadline by hours.** On 2026-10-09 three
  `cockpit wait --pr` sessions (quant-api #54, quant-web #116,
  map-web #11) ran 1 h 37 min with no timeout while all three PRs were
  merged and green. `sample` put each one in `-[NSConcreteTask waitUntilExit]`
  inside the GitHub cross-check, with the `gh` child already gone: `gh` had
  overrun its 20 s budget, the timer called `terminate()` while a worker sat
  in `waitUntilExit()`, and Foundation never marked the task finished (a
  stand-alone repro hangs within a few tries). The loop awaited that ask
  inline, so neither the deadline nor cockpit's own (live) stream could end
  the wait, and the wait's SSH tunnel stayed up with it. Now `Subprocess` runs
  every short-lived program without `waitUntilExit` and always answers by its
  deadline; the wait's deadline is a wall-clock timer of its own
  (`Deadline.race`), each GitHub ask has its own budget, and the CLI exits `3`
  thirty seconds past `--timeout` whatever else is happening. A stream silent
  for 75 s is torn down and its tunnel reopened, and a view with no runs for
  the PR asks GitHub at once instead of after two minutes (short `--fresh`
  retries had exited "no runs seen" on a green PR).

- **The Fleet tab's runner grid rendered nothing on a multi-host fleet.**
  `projectGroups()` passed a snapshot it never received to `runnerTile()`, so
  every federated render threw `s is not defined` before the host blocks
  mounted. It now takes the snapshot.
- Runners ran jobs with whatever PATH the shell that registered them had:
  `config.sh` copies the caller's `$PATH` into `.path`, and the runner gives
  jobs that, not `.env`'s. runner-host had six PATHs (17 runners with no
  Homebrew, nine with nvm's Node and SnowSQL from an interactive shell), and a
  second host's `python3` resolved to Homebrew's 3.14 where its twin's was
  Xcode's 3.9, which broke kit-ci there. `register.sh` writes
  `FLEET_RUNNER_PATH` into `.path` after `config.sh`; `scripts/runner-path.sh`
  aligns existing runners (idle ones only, dry run by default) and join-host's
  preflight reports drift.
  `runner-path.sh --apply` leaves a drained runner (`.drain`) stopped: it
  writes the new PATH but no longer starts it, which had undone every drain.

- **Lint and queue-cause false positives.** The Lint tab reported an archived
  repo CRITICAL ("no runner is registered") because the roster skipped archived
  repos without recording them, so their cached workflow files lived on; files of
  deleted repos (workflow list 404) were also kept forever. Both are now dropped,
  and the lint skips archived and unknown repos. `hosted-macos` no longer fires
  on public repos (the upsert never refreshed `private`, so a repo made public
  stayed private in the table) and is info when the job's `if:` reads the repo's
  visibility. `no-cancel-in-progress` accepts an expression that reads the event
  or the ref (any other expression is info) and counts job-level concurrency;
  cached workflow files of repos gone from the roster are dropped even when the
  old name still redirects, and the upsert refreshes `name` too. Label findings on a
  job gated by `if: vars.*` are info. The queue-cause classifier matched lint
  findings per repo, so a queued `CI` run behind a busy runner was called
  `label-mismatch` because a different workflow had a finding; it now matches
  the finding's workflow file, branch and job labels (`lintFindingForRun`).

- An agent configured with `FLEET_COORDINATOR` alone reported to nobody:
  `agentctl.sh` writes both coordinator keys into the plist, the unused one
  empty, and `agent.js` read them with `??`, which takes an empty string as set.
  Found by the first real second host.

- **`health.sh` no longer goes red when GitHub does not answer.** A failed
  runner API call was read as "this runner is unhealthy", so a rate-limit or
  network blip turned the health job red for every runner at once (red in 147
  of 2617 runs on runner-host; every recent one was such a blip). It now says GitHub did not answer and still judges
  launchd; a runner missing from a real answer is reported `not-registered`
  and stays a fault. Covered by `scripts/test-health.sh`.

- **`cockpit wait` sat on a frozen view and never returned.** On 2026-10-07
  runner-host's fast loop finished its last tick about 12:32Z under load.
  fleetd publishes only after a tick, so every client kept that glance
  (shop-ios PR #445 "0 of 1 done", shop-android PR #280
  "instrumentation · 12 min") while keepalives held the stream open, and both
  checks went green on GitHub minutes later. The wait decided, and checked its
  deadline, only when a glance arrived, so it could neither finish nor time
  out. `WaitLoop` (CLI and MCP) runs on a timer. With `--pr` it also asks
  GitHub itself (`gh pr view --json statusCheckRollup`): every 30 s while
  cockpit's view is over 4 minutes old or the dashboard is unreachable, every
  2 minutes otherwise. GitHub's finished answer ends the wait and is labelled
  as GitHub's. An unreachable dashboard no longer ends a PR wait with exit 3.
  A view whose last tick is over 4 minutes old now reads "Collector stalled" in
  the app, `status` and `why`, instead of the old verdict. `why` also shows
  the same verdict as `status` now; it had printed the daemon's verdict even
  when the app knew the host was down.
- **The disk floor held the fleet with tens of GB to spare.** `df` counts macOS's
  purgeable caches as used, and macOS purges only under real pressure, which a
  held, idle fleet never creates: on runner-host `df` said 101 GB free while
  macOS offered 163 GB (2026-10-07). The admission floor, `cleanup.sh` and the
  dashboard now measure usable space (plain free plus purgeable,
  `hooks/free-disk.sh`) with a 15 GB hard floor on plain free
  (`FLEET_ADMIT_MIN_PLAIN_FREE_GB`). The hook tests now run the hook under
  `bash -e` as the runner does. That exposed two ways a failed disk read could
  exit the hook, whose EXIT trap then admitted the job without a slot; both are
  closed.
- **runner-host kept reaching the disk floor.** The weekly cleanup reclaimed
  1–2 GB, refused to run while any job was building, and never touched the
  largest growing thing: each runner's `ci-` simulator, 48 → 62 GB across 41
  devices in three days. `cleanup.sh --auto` now runs every 15 minutes and
  acts under a pressure line (floor + 20 GB) or once a day. It erases idle CI
  simulators over 3 GB (1 GB under pressure), under pressure removes idle
  runners' Playwright browsers, and skips only the runners that are building.
- **The fast loop stopped for good when one tick never finished.** A tick
  overran at 2026-10-06 16:31Z and every tick after it was skipped as an
  "overlap" (235 on 10-06, 1,034 on 10-07), while health read ok because
  the slow loop also runs the tick. `lib/tick-guard.js` now waits a stuck
  tick out for `FLEET_FAST_ABANDON_MS` (4 min), then abandons it and starts
  the next. At most `FLEET_FAST_MAX_ABANDONED` (3) may be outstanding;
  past that health goes not-ok. Every overrun, skip and abandon names the
  stage the tick was in, and `/api/health` reports `fastLoop`.
- **A cancelled job held by admission kept its runner for minutes.** The
  worker never signals the job-started hook, and GitHub keeps the run and the
  job `in_progress` until it force-completes the job, about four minutes later
  (measured 2026-10-07, map-web run 37236945666), so the run-status poll
  could not fire sooner. The hook now reads its worker's `_diag` log every
  poll and leaves as soon as the worker logs the cancel.
- **`cockpit wait --pr` read red from a commit that was no longer the PR.** It
  picked whichever of the PR's commits had the latest update, and nothing said
  which commit was the head. On site-web PR #79 (2026-10-03) the branch
  was force-pushed back off a failing commit, and before the daemon saw the new
  run, the wait answered "red" from the old commit. A wait on the re-pushed sha
  answered "cancelled" from that sha's first run. The glance's runs now carry
  `prHead`, the PR's head as GitHub reported it on that tick (from
  `pull_requests[].head.sha`, no extra API call). A PR's checks are the head's
  checks, and a head with no run yet is still waiting. A head whose result is
  older than a run of the same workflow on another of the PR's commits was left
  and re-pushed, so that result waits for the new run. Within a commit, the
  newest run of a workflow is now chosen by run id, not `updatedAt`: a run that
  concurrency cancelled after its replacement was created used to win.
- **Held jobs never noticed their run had ended.** Runner LaunchAgents set
  `SessionCreate`, so `gh` inside a job has no keychain token; the hook's
  cancellation poll went out anonymously and never saw `completed`. No held
  job had ever logged `cancelled`, and waits for runs that ended hours earlier
  stayed in the queue. The hook now asks the daemon first
  (`GET /api/run-status`, cached 20 s, fleet repos only), then `gh`, then
  `curl`. `FLEET_ADMIT_STATUS_URL=` (empty) skips the daemon.
- **`cleanup.sh` missed superseded runner versions.** A runner self-update
  leaves the previous `bin.<version>` and `externals.<version>` in place. At
  59 runners that was 25 GB, and it held the 40 GB disk floor shut for most of
  2026-10-05. Cleanup now removes pairs older than the linked version and
  leaves a newer, unlinked pair (an update in progress) alone.
- **Admission stalled with every slot free.** Every held job polled through the
  admission mutex, and each holder spent seconds reading the whole waiter queue
  on a loaded host, so the lock was never free and the oldest waiter, the only
  one that can be admitted, almost never won it. runner-host admitted nothing
  for a day with 40 jobs held, `busy=0` and an empty reason (2026-10-03/04). A
  waiter with a live, non-Simulator waiter ahead of it now skips the mutex.
- Job rows froze at their last in-progress snapshot. The fast loop fetches
  jobs only for active runs and the backfill only for runs with no job rows, so
  a run's final jobs never got a conclusion, `completed_at` or duration once
  the run completed — about a third of the history (5,966 rows on runner-host),
  which made every build-hours figure undercount. `lib/settle.js` re-fetches
  each such job by id: on the tick its run is first seen completed, and in a
  new backfill phase for anything missed. The job upsert also now fills
  `started_at` and `runner_id` for a job first seen queued.
  `scripts/settle-stale-jobs.mjs` clears existing history in one go.

- Runs froze too. A run that finished after it dropped off GitHub's active
  lists and its repo's newest page kept its last active status (23 on
  runner-host, back to 2026-08-06), so its jobs never qualified for settling.
  The fast tick now refreshes up to four runs a tick that are active in the
  database but unseen for 10 minutes (`RunSettler`), then settles their jobs.
- `settle-stale-jobs.mjs` read its budget from `gh api rate_limit`, which kept
  answering 5000/5000 while four workers spent the per-user quota and got the
  daemon's token penalised for ~45 minutes. It now reads each response's
  rate-limit headers, defaults to one worker and a 2500 floor, and waits out a
  primary-limit error instead of exiting.

- A public repo queued for GitHub-hosted runners read as configuration drift
  ("will never be picked up") and made `cockpit wait` give up; it is ordinary
  waiting on GitHub. Private repos asking for hosted runners still count.

- The verdict counted jobs held by the admission hook as running ("8 running"
  on a host admitting 2); only busy runners count now.
- A standing-risk check that could not run (Spotlight's `mdfind`, which takes
  ~14 s over the fleet root and timed out under load) was dropped from the
  glance, which read as fixed. The probe now has a minute, and unchecked items
  are carried and shown as "unchecked".
- Workflows on hosted macOS in public repos (free) no longer count as a
  billing risk.

- **Disk-floor deadlock.** `cleanup.sh` counted runners held by the admission
  hook as busy, so during a disk-floor freeze the held jobs stopped the one
  script that frees disk (seen live 2026-09-30). Held runners are no longer
  counted, and the dry run always runs.
- A job held while disk was under the floor kept reading as disk-held after the
  disk was freed (the hold's reason is recorded once); the verdict and the
  `admission-hold` alert now count a disk reason only while disk is still under
  the floor.

- The coordinator was listed twice in `hosts` when a heartbeat under its own id
  had been recorded (an `agent.js` run on the coordinator); once that record
  aged out it read as a second host that had stopped reporting.
- `dashboard/.fleet-vapid.json`, the web-push private key, was not ignored.

## [v0.2.0] — 2026-09-22

The documentation release, and the control plane grown up. A handbook site with
concepts, design notes, a scripts reference and screenshots; optional
two-replica HA on managed PostgreSQL; host-first fleet controls; per-role
capacity planning and burst-aware autoscaling; and a dismiss button, because
writing the alerts page down made it obvious that the fleet had no way to say
"yes, I know" about a condition that is real, understood and not going to
change.

### Added

- **Two-replica control-plane HA.** Optional managed PostgreSQL state, advisory
  lock leader election, shared snapshots/commands/settings/cooldowns, standby
  dashboard serving, automatic promotion, and agent endpoint failover.
- **Host-first fleet controls.** Fleet and Runs identify the owning Mac,
  Capacity separates local and fleet headroom, Hosts shows live vitals and
  remote drain/restart/repair/removal actions, and agent credentials can be
  scoped per host.
- **Complete live queue discovery and per-role capacity planning.** The fast
  collector now paginates queued and in-progress runs, sizes `ci` and `ui-web`
  pools independently under one repo-wide cap, and distinguishes a known
  `role-unserved` condition from an unsafe arbitrary label mismatch.
- **Burst-aware autoscaling and evidence-gated pre-warming.** Burst thresholds
  remain opt-in; pre-warming remains off until its forecast precision/recall
  gate passes and every placement, cooldown and active-work guard succeeds.
- **Long-running job detection**, queue-cause history, fleet-wide placement
  visibility, autofix status, and a Prometheus `/metrics` endpoint.
- **Safe database backup/restore commands** and `healthctl.sh`, which installs a
  non-overlapping launchd repair sweep without modifying GitHub runner plists.
- **Hardened admission control.** Enforce mode no longer fails open on mutex
  contention, cancellation can fall back to GitHub's API through `curl`, and
  concurrent hook tests are isolated and deterministic.
- **Remediation safety gates.** Autofix pauses on stale collector state, honours
  minimum run age, classifies timed-out jobs, writes state atomically, and treats
  mixed infrastructure/code failures conservatively.
- **A first runner for a repo that has none**, off by default as
  `provisionUnserved`. Everything the autoscaler did until now was a *duplicate*,
  built by copying a sibling's labels, so the one queue cause the fleet could
  name and not fix was the repo with no sibling to copy — `unserved`, which the
  classifier has reported and recommended "register a runner for this repo" for
  since it was written. It exists so the fleet can be **trimmed**: the host limit
  is 32 runners and the fleet reached 42, but the runners over that line belong
  to real repos, so trimming otherwise means choosing which repos silently lose
  CI. Now a trimmed repo gets a runner back the next time it asks for one.
  It provisions only for work queued *right now* (every trimmed repo still has
  months of history, and sizing off history would undo the trim in one sweep),
  only for jobs that asked for a **self-hosted** runner (all ten unserved repos
  on this fleet build on GitHub-hosted ones, where having no runner is correct
  and permanent), and without the headroom gate, which `runner.register` already
  waives for instance 1 on the grounds that a first runner decides whether a repo
  can build at all rather than how many of its jobs may run at once. Proven end
  to end by removing an example backend's only runner, pushing a build, and
  watching the fleet register a replacement and run the job. The argument is in
  [Giving a repo its first runner](docs/design/capacity.md#giving-a-repo-its-first-runner).
- **Queue diagnosis reads one job's labels, not every job's at once.** A run's
  jobs each carry their own `runs-on:`, and the diagnosis was merging them.
  An example Android repo has a branch whose `build` runs on `ubuntu-latest` and
  whose `instrumentation` runs on `[self-hosted, macOS]`; merged, that became
  `[self-hosted, macOS, ubuntu-latest]` — a set no machine can carry, which
  slipped past the GitHub-hosted check because it contains `self-hosted` and
  then failed the label check, reporting a **critical** mismatch against a
  workflow that is correct. Autoscale read the same merged set, so the runner it
  wanted to register would have advertised `ubuntu-latest`. Diagnosis now uses a
  single queued job's labels, preferring a self-hosted one, and ignores jobs that
  have already found a runner.
- **A `github-hosted` queue cause.** A job whose `runs-on:` names a GitHub-hosted
  image was being diagnosed as a **critical** `label-mismatch` against this
  fleet's runners — "Job needs labels [ubuntu-latest] / Runners carry
  [self-hosted, macOS, ARM64]", which is accurate, and a recommendation to go and
  reconcile those labels, which would mean editing a workflow that is behaving
  correctly. It is now its own cause, decided before the repo's runners are
  considered because the answer does not depend on them, and it recommends the
  three places the answer actually is: minutes, spending limits, and GitHub's
  status page. It is also what keeps first-runner provisioning away from the ten
  repos here that build on GitHub-hosted runners and should.
- **An `×` on every alert row.** Clicking it stops that condition notifying
  until it clears. No reason to type, no duration to pick, nothing to expire —
  the condition going away *is* the expiry, which is what keeps the whole
  feature to a two-column `dismissals` table. What it deliberately does not do
  is close the alert, which would be a notification loop, since the next tick
  would find the condition still true and open it again; or hide it from
  `GET /api/alerts`, which would stop the autofix bridge repairing it and
  silently reset its retry budget. Dismissals are recorded against the alert's
  scope rather than its key, so dismissing a failing workflow is not undone by
  the next push minting a new run id. `POST /api/alerts/dismiss` and `/restore`
  take no token from the local machine — they change what the dashboard tells
  you, not the fleet, and a control whose point is being one click cannot open
  with "run this shell command and paste the output" — and a Dismissed panel
  that is always visible,
  because with no expiry that visibility is the only thing between a dismissal
  and a fault hidden for ever. The argument is in
  [Dismissing alerts](docs/design/dismissing.md).
- **First unit tests for the alert engine** (`dashboard/test/alerts.test.js`),
  covering the transition, restart and storm behaviour that had been asserted
  only in comments until something needed to layer on top of it.
- **A documentation site** at
  [addisdev.github.io/actions-runners](https://addisdev.github.io/actions-runners/),
  built with MkDocs Material and published from `main`. `mkdocs build --strict`
  and a lychee link check gate every pull request that touches `docs/`.
- **Concepts** (`docs/concepts.md`): what a runner is here, what launchd will
  and will not do for it, drift, why a job is queued, admission against
  autoscaling, inferred groups, and why alerts fire on transitions. The
  handbook had no page that introduced any of this.
- **Design notes** (`docs/design/`): `dashboard-internals.md` split into seven
  arguments, each one grounded in something that went wrong on a real fleet.
- **A scripts reference** (`docs/reference/scripts.md`): every script, every
  flag read out of the parsing code, and what each one refuses to do. Nine
  scripts had reached the tree undocumented, and several flags the README
  described did not behave as described.
- **Figures**, rendered from source in `docs/figures/` by `docs/tools/`:
  architecture, the drift matrix, the queue-cause paths, the daemon's loops,
  federation, a banner and a social card.
- **Screenshots** of every dashboard tab, captured from a fixture fleet by
  `docs/tools/shoot-dash.mjs`. The repository previously contained no image of
  any kind.
- `docs/brand.md`, recording the palette, the mark, the type pairing and how
  every asset is produced.

### Changed

- **Three alert counts now report what is speaking rather than what is true.**
  The header badge, `watch/fleet-watch.mjs`'s fault signature and the autofix
  bridge's storm threshold all counted every open alert. Left alone, four
  dismissed conditions would sit at four of the bridge's six permanently, so two
  real failures would disable all remediation — and the badge would disagree
  with the page it links to. Dismissed conditions still appear in
  `GET /api/alerts` and are still repaired.
- **One name.** The dashboard tab title, the web manifest, the package
  description and the mark's own `<title>` said "Runner Fleet"; the repository
  and the README said other things. Everything now says **Actions Runners**.
  `fleetd`, `fleetctl.sh` and `fleet.env` are unchanged — those are a daemon
  and its files, not the product.
- `docs/architecture.md` carries a rendered figure instead of two Mermaid
  blocks.
- `docs/installation.md` became `docs/getting-started.md`, ending on a job
  running rather than on a `curl`. The old URL redirects.
- `scripts/check-docs.sh` no longer exempts any file from the link check, and
  derives the list of scripts that must be documented from the reference page
  rather than from a hand-maintained array.

### Fixed

- **Every labelled scale-up was refused, and would have been the first time
  anyone turned autoscaling on.** `FLEET_HOST_LABELS` was empty, and placement
  requires a host to advertise every label a new runner needs, so a host that has
  served `ci`, `ui-web`, `postgres` and `xcode-26` continuously advertised none
  of them and matched nothing. The refusal even says so — `missing required
  label(s): ci` — while naming a label the machine plainly has. Scale-up being
  off by default is the only reason this went unnoticed. The value is now set
  from the labels the host's own runners already carry, and
  `docs/configuration.md` explains why empty means "matches nothing" rather than
  "no constraints".
- **The repo roster was lost on every restart**, and with it the daemon's only
  way to see a repo that has no runner directory. It was rebuilt solely by the
  slow loop, up to fifteen minutes away; anything reading it for display
  tolerated that, but discovery cannot, because a repo that is not polled has no
  queued runs to classify. It is now hydrated from the `repos` table at startup —
  the same loop's last answer, reused until it produces a new one.
- **Spotlight was indexing the entire fleet's build output**: 84 GB of `_work`
  across 42 runners plus 4.7 GB of artifacts, rewritten by every job and re-read
  by `mdworker`, holding `mds_stores` at 112% CPU on the 12-core host those jobs
  were queueing for. Excluded now, and `register.sh` marks `_work` at creation so
  runners made unattended by autoscale are covered without anyone remembering.
- **The federation route tests depended on the machine they ran on.** They
  authenticate with the control token, which agent routes accept only while no
  agent token is configured — and the daemon looks for one at
  `dashboard/.fleet-agent-token`, outside the temp `FLEET_ROOT` the tests
  otherwise isolate everything into. They passed for as long as that file
  happened not to exist and turned into four `403 !== 200` failures the moment
  `fleetctl.sh install` created it. The token is now passed explicitly.
- **`.is-hidden` did not hide.** It and `.kpis` are both single-class
  selectors, and `.kpis` comes later in `style.css`, so it won on source
  order — `#kpis.is-hidden` stayed a grid and the live KPI row rendered on
  every tab. On Analytics that stacked two different meanings of "runs" on one
  screen, which `app.js` has a comment saying must not happen, directly above
  the toggle that was not working.
- `docs/configuration.md` gave the autoscaler's idle TTL as `0 (off)`;
  `settings.js` defaults it to 259,200,000 ms, which is three days.
- `docs/dashboard.md` described the `telemetry-unavailable` queue cause as
  "collector last ran > 2 min ago", which
  [`lib/queue-cause.js`](dashboard/lib/queue-cause.js) does not do, and
  `host-saturation` as "runners are free but the host is out of headroom",
  which cannot happen — that branch is only reachable once the idle-runner
  branch has already returned.

## [v0.1.0] — 2026-09-04

First public release. The project was originally developed as private tooling
for a macOS runner fleet; this release generalises it for public use.

### Scope

This release supports **one Apple Silicon Mac** running many self-hosted GitHub
Actions runners — one per repo, each its own LaunchAgent — with a dashboard
for monitoring and managing them. The dashboard binds to loopback by default.

### Features

- **Runner registration and management:** `register.sh`, `status.sh`,
  `health.sh`, `cleanup.sh`, `scripts/deregister.sh`
- **Preflight check:** `preflight.sh` infers what a host needs from cached
  workflow data; always checks Apple Silicon and Node >= 22.5
- **Dashboard daemon:** `fleetd.js` with live fleet view, run history, drift
  detection, analytics, lint/concurrency advisor, alerts, and autoscaling
- **Queue cause classification:** diagnoses queued jobs by eight causes
- **Drain and resume:** graceful runner shutdown via `scripts/drain-runner.sh`
  and the `ACTIONS_RUNNER_HOOK_JOB_COMPLETED` hook
- **Admission control:** job execution throttling via `hooks/job-started.sh`
- **Historical simulation:** replay job history against hypothetical
  configurations on the Capacity tab
- **Burst forecasting:** next-hour demand estimate with shadow evaluation
- **Diagnostic bundles:** allowlist-based, redacted runner diagnostics
- **Ephemeral runners:** `scripts/ephemeral-runner.sh` for one-job clean runs
- **Federation:** `dashboard/agent.js` for coordinating multiple Macs
- **Autofix bridge:** optional AI-assisted PR fix generation (`autofix/`)

### Known limitations

- macOS on Apple Silicon only; no Intel Mac, Linux, or Windows support
- Dashboard UI requires JavaScript; no server-side rendering
- Federation token is a shared secret (per-host scoped tokens are a planned
  enhancement, not blocking this release)
- Screenshots and demo mode are not included in v0.1.0; see `docs/images/README.md`
- `autofix/escalate/` (the AI escalation subtree) has not been independently
  audited; it is disabled by default

### Security model

Read [SECURITY.md](SECURITY.md) and [docs/security-hardening.md](docs/security-hardening.md)
before deploying. Self-hosted runners on public repositories are explicitly
not supported.

### Migration from private deployment

If you are upgrading from the private version of this project:

1. Back up `dashboard/fleet.db`
2. Run `git pull` on the fleet root
3. Stop the daemon: `cd dashboard && ./fleetctl.sh stop`
4. Start the daemon: `./fleetctl.sh start` (applies schema migrations automatically)
5. Reinstall hooks if needed: `scripts/install-hooks.sh --apply --restart`
6. Verify: `./health.sh` and check the dashboard

### Upgrade path

No breaking schema changes from the last private commit. Migrations are
applied automatically on daemon startup. There is no downgrade path —
back up `fleet.db` before upgrading.

---

Releases after v0.1.0 use the format `v0.1.N` for patches and `v0.N.0` for
backwards-compatible feature releases. Tags are only applied to the public
repository (`addisdev/actions-runners`).

[Unreleased]: https://github.com/addisdev/actions-runners/compare/v0.3.0...HEAD
[v0.3.0]: https://github.com/addisdev/actions-runners/compare/v0.2.0...v0.3.0
[v0.2.0]: https://github.com/addisdev/actions-runners/compare/v0.1.0...v0.2.0
[v0.1.0]: https://github.com/addisdev/actions-runners/releases/tag/v0.1.0
