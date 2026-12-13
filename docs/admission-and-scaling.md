# Admission Control and Autoscaling

## Why two separate mechanisms

The fleet has two separate capacity controls that solve different problems:

**Autoscaling** (the Capacity tab) manages the *number of runners*. It adds
runners when the queue grows beyond what the current fleet can absorb, and
removes idle duplicates. It acts between jobs.

**Admission control** (the hooks) manages *concurrent execution*. It holds a
job at the `job-started` hook until a slot is free. It acts inside a job.

Both are off by default. You can use either, both, or neither.

## Autoscaling

### How it works

Every fast-loop tick (15 s), the queue classifier checks each queued job:

1. Does the repo have a runner for it? If not → `unserved` (can't add more).
2. Does the runner have the right labels? If not → `label-mismatch` (can't add more).
3. Are runners down/draining? → `runner-down` (can't add more).
4. Is the host saturated? → `host-saturation` (can't add more).
5. More jobs than runners? → `repo-capacity` — **autoscale eligible**.
6. GitHub not dispatching a ready runner? → `github-delay` (wait).

A `repo-capacity` verdict with high confidence triggers `planScaleUp`, which
calls `register.sh` to add a runner — subject to the capacity gates:

- `FLEET_CEILING`: do not add while this many jobs are running
- `FLEET_MAX_TOTAL_RUNNERS`: hard cap on total runners per host
- `FLEET_LOAD_PER_CORE`: do not add above this load average ratio
- `FLEET_MIN_FREE_DISK_GB`: do not add below this free disk level

### Autoscale configuration

Toggle and configure from the **Capacity tab** in the dashboard. No restart
required.

| Setting | Default | Effect |
|---|---|---|
| Autoscale enabled | off | Whether to act on recommendations |
| Dry run | off | Log decisions without executing them |
| Per-repo runner cap | 4 | Max runners per repo |
| Idle TTL | 0 (off) | Deregister idle duplicates after N hours |

The autoscaler never removes the instance-1 (first) runner for any repo —
removing the last runner would leave the repo with no runner at all, which is
never the right outcome.

### Scale-down

`--idle-ttl` removes duplicate runners (instance-2 and above) that have been
idle for the configured number of hours. Set it to `2` if you want runners to
shrink back after a burst.

### Scenario replay

Before enabling autoscaling, use the **Scenario** panel on the Capacity tab
to model what would have happened with different runner counts against your
actual historical job data. The simulator shows:

- Queue wait percentiles (p50, p95)
- Peak simultaneous queue depth
- SLO compliance (fraction of jobs starting within 60 s)

Run both the current and proposed configuration; the comparison shows the
delta in runner-hours and queue improvement.

## Admission control

Admission control gates job *execution* from inside the runner's started hook.
This is the only mechanism that can stop two simultaneously triggered jobs from
both starting at once.

### How it works

When a job starts on any runner, `hooks/job-started.sh` runs first. In
`enforce` mode:

1. It joins a host-wide FIFO waiter queue under an atomic directory mutex
   (one queue per [lane](#lanes) when lanes are enforced).
2. It reaps waiter files whose hook process has exited and slot files whose
   owning `Runner.Worker` has exited.
3. The oldest waiter checks live admitted slots and free disk. Later waiters
   do not take the mutex at all while a live waiter is ahead of them: only the
   oldest can be admitted, and when every waiter polled through the lock, a
   long queue on a loaded host kept it busy so the oldest almost never won it.
4. If there is room, it claims a slot owned by its `Runner.Worker`, leaves the
   waiter queue, and starts the workflow.
5. While blocked, it watches for cancellation. Every poll it reads its own
   `Runner.Worker`'s log in `<runner>/_diag` for the cancel message: the worker
   never signals the hook, and GitHub keeps a cancelled run `in_progress` for
   minutes while its job is held, so the log is the only prompt sign. Every
   `FLEET_ADMIT_CANCEL_POLL_S` it also asks whether the run has ended, from the
   dashboard daemon (`/api/run-status`) first: runner LaunchAgents set
   `SessionCreate`, so `gh` inside a job cannot read the keychain token. `gh`,
   then `curl` with a job token, are the fallbacks.
6. At `FLEET_ADMIT_MAX_WAIT_S`, `FLEET_ADMIT_TIMEOUT_ACTION` either admits the
   job (`admit`, the compatibility default) or keeps the limit strict (`hold`).
7. At its own [timeout budget](#timeout-budget), a job is admitted past the
   lane and host limits whichever action is set, unless the disk, memory or
   Simulator limit holds it.

A held job is **in progress as far as GitHub is concerned** — the wait counts
against `timeout-minutes`. In fail-open mode, keep `FLEET_ADMIT_MAX_WAIT_S`
well under the tightest timeout in the fleet. In strict mode, cancellation
polling releases the runner when that timeout ends the run.

GitHub enforces `timeout-minutes` on its side and leaves it out of the job
message the runner receives, so the fleet works on both sides of the hook:

- **Keep jobs out of it.** With [tiers](design/tiers.md#parking-no-twin) on, a
  primary lane at its cap takes its idle runners offline (onto a standby twin,
  or parked when there is none), and the jobs wait in GitHub's queue, where the
  wait is not charged to the job. This leaks by design: a repo whose jobs are
  nearly all light keeps its runners online while the heavy lane is full, and
  GitHub can hand any online runner a heavy job.
- **Bound what reaches it by each job's own timeout.** See the next section.

A hold that still ends in a timeout is classed `admission-hold` and shown as
not your code.

### Timeout budget

On forge on 2026-12-07 agents' `kit-library` (`timeout-minutes: 30`) waited
25.5 min at "Set up runner" for a heavy slot, its steps passed in 4, and GitHub
cancelled it at 30 (run 47752325867); its `gate` went red. From 11-23 to 12-07,
361 jobs on forge and ultra were cancelled at a timeout-shaped duration after a
hold of 2 min or more, 91 of them on 12-07, 193 of them after their steps had
started. The agents runners were online because agents is a light repo (above).

So the hook gives each job its own bound, `FLEET_ADMIT_BUDGET` (`enforce` by
default):

    budget = timeout-minutes − p90 of the job's recent runs − FLEET_ADMIT_BUDGET_SLACK_S
             − what the job had used before the hook ran

The last term is its `Runner.Worker`'s age when the hook starts ("Set up job"
and the hooks before admission), which counts against `timeout-minutes` as the
hold does.

The daemon reads the job's `timeout-minutes` from its cached workflow files
(`lib/job-timeout.js`: by `GITHUB_JOB` in the workflow `GITHUB_WORKFLOW_REF`
names, following its `uses:` into reusable workflows, `${{ inputs.x }}`
resolved from the caller's `with:` or the input's default; without the ref, the
shortest of the repo's jobs of that id) and sends it with the
job's class from [`/api/job-class`](api.md), beside the p90 of its runs. With
fewer than 5 runs the hook plans for 1.5 × the median, with none for half the
timeout.

When a held job's budget is spent it decides under the mutex at once, whatever
its place in line, and goes in **past the lane and host limits**: held any
longer it is lost whatever happens next. It is logged as `timeout`, the bounded
wait's own event, with `over: "budget"`, and its slot carries `over=budget`.
Every log line of a job with a known timeout carries `job_timeout_s`,
`budget_s` and `budget_run_s`.

What the budget never overrides:

- the disk floors, the memory hold and the Simulator limit;
- `FLEET_ADMIT_BUDGET_OVER_MAX` (2): at most that many jobs run past the
  limits this way at once. A slot marked `over=budget` counts only while the
  job's lane (or the host) is that far over its limit: once the jobs it went in
  beside have finished it runs inside the limit and is no longer over. Counting
  the marks alone held two agents jobs on forge 2026-12-12 200 s past their
  budget behind a job let in an hour before, and `timeout-minutes` ended both.

**When the daemon does not answer.** The class and the timeout come from one
`/api/job-class` call with a 3 s limit, and fleetd can stall longer (20-40 s,
about once a minute on forge 2026-12-12; 316 of 2,147 holds over 12-05..12 had
no answer). A job with no answer used to go in the heavy lane (`fallback`) with
no budget for its whole hold: agents' `python`, a light 70 s job, lost three
attempts to `timeout-minutes` that way. Now the hook uses the last cached
answer up to `FLEET_ADMIT_CLASS_STALE_S` (a week) old (`lane_source: "stale"`),
asks the daemon at most once per `FLEET_ADMIT_CLASS_RETRY_S` (30 s), and a held
job with no answer at all asks again at that interval: the answer sets its
budget, and a `fallback` job the answer calls light moves to the light lane.

**The job table: no call at all.** fleetd also writes every job's answer to
`$FLEET_ROOT/.admission/job-class.tsv` every 5 minutes (`FLEET_ADMIT_CLASS_TABLE_S`),
built on its read worker (`dashboard/lib/job-table.js`): one row per job id per
workflow file, plus one without a workflow file, for every job in a cached
default-branch workflow and every job the admission log released in 30 days.
The hook reads its row before it asks: the row for its `GITHUB_WORKFLOW_REF`
file, else the row without one, as the route answers. A table younger than
`FLEET_ADMIT_CLASS_TABLE_MAX_AGE_S` (15 min) answers outright; an older one,
up to `FLEET_ADMIT_CLASS_STALE_S`, stands in when fleetd is silent (`stale`). A
table drawn at another `FLEET_ADMIT_SHORT_JOB_S` is not used. One file rather
than a file per job, because the host's file watcher grows with file churn.
Ultra's hooks reach forge's fleetd over a tunnel and have no table: they ask.
`FLEET_ADMIT_CLASS_TABLE=off` stops the writer.

A job one of those still holds logs `budget-spent` once, with the reason, and
waits as before. So does nothing for a job whose timeout is unknown, or whose
budget comes out under `FLEET_ADMIT_BUDGET_MIN_S` (60): its own runs fill its
timeout, and no hold is affordable (`budget_s: null`). `observe` logs
`budget-spent` with `observe: would admit past: …` instead of admitting.

**Replay.** Those two weeks' admission logs from both hosts, joined to forge's
job rows, with each lost job's timeout from the workflow cache (210 of the 361)
and its p90 from its own releases, slack 120 s:

| `FLEET_ADMIT_BUDGET_OVER_MAX` | saved | lost (limit full) | most over at once |
|---|---|---|---|
| 1 | 99 | 76 | 1 |
| 2 | 151 | 24 | 2 |
| 3 | 170 | 5 | 3 |
| unlimited | 175 | 0 | 4 |

27 had no affordable budget and 7 too few runs to plan with. The 27 are
homelake's Android `agent-shots`: `timeout-minutes: 30` for runs of 22 to 27
min, so any hold over about 3 min loses it; only a longer timeout or a slot of
its own saves it. (Its iOS twin, also `agent-shots`, has 60.) 2 is the default: three quarters
of the saving for at most two jobs over the limit, with the memory hold still
in front of them (forge's heavy-6 gate failed on swap, 2026-11-25). The replay
assumes the rest of each day unchanged; a job let in early frees its waiter a
little sooner, which only helps the jobs behind it.

### Lanes

One host-wide limit treats a 5-second grep like a 12-minute Xcode build. On
ultra (30 cores, October 2026) load1 rose about 8 per concurrent job, 74 % of
jobs finished in under 90 s, and with one FIFO line the short ones waited
behind the long ones. `FLEET_ADMIT_LANES` gives each kind of job its own limit
and its own line:

| Lane | Which jobs | Limit |
|---|---|---|
| `simulator` | runners `FLEET_SIMULATOR_RUNNERS` selects (with `FLEET_ADMIT_SIMULATOR_MAX_CONCURRENT` > 0) | `FLEET_ADMIT_SIMULATOR_MAX_CONCURRENT`, strict as before, **and** a heavy slot |
| `heavy` | `FLEET_ADMIT_HEAVY_PATTERNS`, jobs whose recent median run is `FLEET_ADMIT_SHORT_JOB_S` or more, and anything not known | `FLEET_ADMIT_HEAVY_MAX_CONCURRENT` (4) |
| `light` | `FLEET_ADMIT_LIGHT_PATTERNS`, and jobs whose recent median run is under `FLEET_ADMIT_SHORT_JOB_S` (90 s) | `FLEET_ADMIT_LIGHT_MAX_CONCURRENT` (12) |

All under `FLEET_ADMIT_TOTAL_MAX_CONCURRENT` (default
`FLEET_ADMIT_MAX_CONCURRENT`), and the disk floors, as before.

**Classification**, once per job before it waits, first match wins:

1. The Simulator runner rule.
2. `FLEET_ADMIT_HEAVY_PATTERNS` and `FLEET_ADMIT_LIGHT_PATTERNS`:
   space-separated `repo:job` shell patterns, quoted in `fleet.env`. `job` is
   `GITHUB_JOB`, the YAML id of the job that runs (inside a reusable workflow,
   its own key: `test`, not `ios / test`); the repo may be written with or
   without its owner. `"*:e2e acme/app:test site:*"`. Exact entries (no `*`,
   `?` or `[`: one repo's one job) are checked first, heavy then light; the
   wildcard entries after them, heavy then light. So a light pin by name,
   `docs-site:test`, beats a heavy wildcard such as `*:test`, while a light
   wildcard never beats a heavy one.
3. The dashboard's history, `GET /api/job-class` (see the [API](api.md)): the
   median of the job's last 30 runs in 14 days, from the admission log's own
   release lines (`ran_s`, the time it held a slot). Light under
   `FLEET_ADMIT_SHORT_JOB_S` with at least 5 runs, heavy at or over it,
   `unknown` with fewer. The answer is cached in `.admission/job-class/` for
   `FLEET_ADMIT_CLASS_CACHE_S` (300 s), so a push that starts twenty jobs asks
   once per job name.
4. Otherwise heavy: `unknown`, a daemon that does not answer in 3 s, or no
   daemon URL. A heavy job let into the light lane is what overloads the host;
   a light job in the heavy lane only waits a little longer.

A job's duration says nothing about its CPU: a 70-second Gradle build is short
and heavy. Name such jobs in `FLEET_ADMIT_HEAVY_PATTERNS`.

**Per-lane FIFO.** Each line is FIFO on its own: the oldest light job is never
behind an older heavy one, and a later job in a line still leaves the mutex to
the oldest one in it. A waiter file is named
`<ts>-<pid>-<light|heavy>-<runner>` so the lockless check reads its line from
the directory listing; a name from before lanes reads as heavy. Simulator jobs
wait in the heavy line, and one held by the Simulator limit is skipped, as in
the single line. Mutex, reaping, cancel polling, the disk floors and the
timeout action are unchanged; the heavy and light limits are relaxed by
`FLEET_ADMIT_TIMEOUT_ACTION=admit` like the host limit, and the Simulator limit
stays strict.

### Short jobs first

The heavy line is FIFO, so a 2-minute job waits behind every 25-minute job
that arrived before it. From 11-17 to 11-30, heavy jobs with a 90th-percentile
run of 1.5 to 5 minutes waited 331 hours on forge and ultra that way.
`FLEET_ADMIT_ORDER` (lanes `enforce` only) changes who is next in the heavy
line; the limits, the light line and everything else stay as they are:

1. A job whose PR carries the priority label, as before.
2. The oldest heavy waiter that has waited `FLEET_ADMIT_ORDER_AGE_S` (600 s)
   or more. Aging puts it back in arrival order ahead of every job that has
   not waited that long, so a shorter job can only pass it in its first ten
   minutes: it waits at most about that, plus one slot turnover, longer than
   arrival order would have made it.
3. Else the heavy waiter with the shortest expected run, the older on a tie.

A job's expected run is the median `/api/job-class` returns (`p50Ms`, the
history the lanes classify by, rounded up to whole seconds and cached with the
class). A job with too few runs (`unknown`) or no answer sorts as long. A
heavy job named by a pattern asks for its median too, once the order is on.
The waiter file carries it in its name,
`<ts>-<pid>-heavy-p<7 digits>-<runner>` (`p9999999` is unknown), so every
hook picks from one directory listing, as the FIFO does.

| `FLEET_ADMIT_ORDER` | Who is admitted | Logged |
|---|---|---|
| `off` (default) | arrival order | nothing new; no daemon call for pattern-placed jobs |
| `observe` | arrival order | `order` and `expected_s` on every heavy-line line; on each heavy admission, what the order would have picked |
| `enforce` | the order | the same; a job a younger, shorter job is passing says `a shorter job is next for the heavy slot` |

**Reading observe.** Each heavy `admitted` line carries `order_waiting` (heavy
waiters at that moment, this job included), `order_pick` and `order_pick_job`
(the runner and `owner/repo:job` the order would have admitted),
`order_pick_expected_s`, `order_pick_waited_s`, `order_pick_aged` and
`order_agree` (false: enforce would have admitted another job). The fields are
in each host's `dashboard/logs/admission.ndjson`, not in `fleet.db`:

```bash
# How often the order would have chosen differently, per host
jq -s '[.[] | select(.event=="admitted" and .order_agree != null)]
  | {admissions: length,
     contested: map(select(.order_waiting > 1)) | length,
     differ: map(select(.order_agree == false)) | length,
     aged_picks: map(select(.order_pick_aged == true)) | length}' \
  dashboard/logs/admission.ndjson
# The admissions it would have changed: who went, who would have
jq -c 'select(.event=="admitted" and .order_agree == false)
  | {t: (.ts | todate), went: "\(.repo):\(.job)", went_s: .expected_s,
     waited_s, instead: .order_pick_job, instead_s: .order_pick_expected_s,
     instead_waited_s: .order_pick_waited_s}' dashboard/logs/admission.ndjson
```

Before `enforce`: the order should disagree mostly when short jobs wait
(`order_pick_expected_s` well under `expected_s`); `aged_picks` should be a
small share (a large one means the line is so long that aging decides anyway);
`expected_s` should be null rarely (each null sorts last); and the lake's hold
classifier should file the new reason with queue order.

**Reasons.** The total cap, the Simulator limit and the disk floors keep their
words. The lanes add `4 heavy job(s) already running, at the heavy limit of 4`,
`12 light job(s) already running, at the light limit of 12` and `an older job
is waiting for the next heavy slot` (or `light slot`), which the lake files with
the old ones as `concurrency limit` and `queue order`.

**Modes.**

- `off` (default): no lane logic at all; the log line is the one it always was.
- `observe`: the single lane decides, exactly as with lanes off. Every line also
  carries `lanes`, `lane`, `lane_source` (`runner`, `pattern`, `history`,
  `unknown`, `fallback`), `heavy_busy`, `light_busy`, the three limits, and the
  lanes' own answer: `lane_would_hold` (true/false, null when it could not be
  worked out that poll), `lane_reason`, and for a wait `lane_wait_s`, how far
  into the wait the lanes would first have admitted the job. Set
  `FLEET_ADMIT_TOTAL_MAX_CONCURRENT` to the total you mean to enforce, so the
  lanes are judged at it while the single lane keeps its own limit.
- `enforce`: the lanes decide. The log's `limit` is then the total cap.

**Rolling out.** Observe for a day, then read the Capacity tab's lane rows (held
by the single lane where the lanes would admit, admitted where they would hold,
summed waits under each) and `cockpit load` (host load1 p50/p90 by busy
runners): the heavy limit is right when load at that many heavy jobs stays near
the core count. Then set `FLEET_ADMIT_LANES=enforce`. Going back is
`FLEET_ADMIT_LANES=off`; nothing restarts, because the hooks read `fleet.env`
for every job.

### Installing the hooks

```bash
scripts/install-hooks.sh              # dry run
scripts/install-hooks.sh --apply      # write .env files
scripts/install-hooks.sh --apply --restart  # also restart idle runners
```

`--restart` only touches idle runners. A runner mid-job reads its `.env` at
process start, so it picks up the hook on its next start.

New runners registered by `register.sh` get the hooks automatically if they
are already installed in any runner directory.

### Admission modes

| Mode | Effect |
|---|---|
| `off` (default) | Hook exits immediately. Nothing changes. |
| `observe` | Records what enforcing would have done. Never delays a job. |
| `enforce` | Queues the job FIFO until a slot frees; timeout behavior is configurable. |

Run `observe` for a week first. The Capacity tab shows every decision with
timestamps and hold durations. That is the only honest way to calibrate the
limit — setting it too low builds a queue, not a safeguard.

### Playwright rollout

Playwright jobs are disk-heavy: each runner may download several gigabytes of
browsers on first run. **Nothing in this repository enables admission or deploys
alert thresholds for you** — both stay off until an operator opts in on a live
fleet. That is deliberate:

- **`observe` first.** Hooks record what `enforce` would have done without
  delaying jobs. Playwright install steps can run 10–15 minutes; a concurrency
  limit set from guesswork will queue real work while the Capacity tab still
  shows green.
- **`enforce` only after review.** Compare held-job counts against E2E queue
  times in the Analytics tab's Playwright section and against `./cleanup.sh`
  dry-run output. Raise `FLEET_ADMIT_MIN_FREE_DISK_GB` if installs are refused
  with "disk low" while Xcode builds still start.
- **Alerts stay local.** Disk warnings mention Playwright caches in their text,
  but firing thresholds live in your daemon config — not in a commit that assumes
  your disk budget.

If admission refuses jobs with "disk low" while Xcode builds still start, raise
`FLEET_ADMIT_MIN_FREE_DISK_GB` or run `./cleanup.sh --apply` during idle windows
— see [Operations](operations.md#disk-cleanup).

**The disk floor counts purgeable space.** `df` reports macOS's purgeable caches
as used, and macOS frees them only when space actually runs short. A floor read
from `df` held every job while the system still had the room: on runner-host
`df` said 101 GB free while macOS offered 163 GB, and a held, idle fleet never
creates the pressure that would make macOS purge, so it stayed held until
someone deleted something by hand. The hook now compares
`FLEET_ADMIT_MIN_FREE_DISK_GB` against usable space (plain free plus purgeable,
as macOS reports it for important use) and keeps a lower hard floor on plain
free, `FLEET_ADMIT_MIN_PLAIN_FREE_GB` (15 GB), for the time a purge takes. The
dashboard's disk figures, verdict and forecast use the same measure.

**Heavy jobs wait while the host thrashes.** Lanes count jobs and the floors
count disk; neither looks at memory, so a thrashing host kept admitting heavy
jobs while a heavy slot was free. On ultra, 2026-11-02 22:25–22:57, that ran to
critical pressure, 48–62 GB of swap and 1–7k swap-ins/s, and at 22:58
WindowServer aborted on a failed kernel VM copy. That logged the session out
and stopped every runner until someone came to the console. The Capacity
tab's headroom gate already refused to *add* runners on these signals, but it
cannot stop a job on a runner that exists. So once a job has a slot, the hook
also holds any job outside the light lane while swap-ins exceed
`FLEET_ADMIT_HEAVY_MAX_SWAPINS_PER_S` (500) or the kernel pressure level is at
or above `FLEET_ADMIT_HEAVY_PRESSURE_LEVEL` (4, critical). The reasons read
`1234 swap-ins/s, above the heavy-job limit of 500` and `memory pressure at
kernel level 4, at or above the heavy-job limit of 4`.

- **The rate, not swap used.** Used only ever climbs. The rate comes from one
  sample in `.admission/swap-sample` that every hook updates, so its window is
  the time since any hook last looked. After two quiet minutes the first job
  waits 2 s outside the mutex for a baseline. On ultra, ordinary minutes read
  0–100/s, with single samples up to about 900.
- **Warning is not a hold by default.** Warning is routine with the model shelf
  loaded.
- **Who it never holds.** Light jobs are never held on memory, so the queue keeps
  moving.
- **Fails open.** A read that fails (no `sysctl`, unexpected `vm_stat` output,
  a counter that went back at a reboot) holds nothing.
- **Same rules as the disk floor.** The hold follows the timeout action like
  the disk floor does. It is per job and clears by itself, so unlike the disk
  floor it does not take the host's runners offline (`lib/admit-gate.js`).

### Admission configuration

Set in `fleet.env`. These variables cannot live in the dashboard because the
hooks run inside CI jobs and cannot reach the daemon's database.

```bash
FLEET_ADMIT_MODE=observe
FLEET_ADMIT_MAX_CONCURRENT=3
FLEET_ADMIT_MAX_WAIT_S=600
FLEET_ADMIT_TIMEOUT_ACTION=admit
FLEET_ADMIT_CANCEL_POLL_S=30
FLEET_ADMIT_MIN_FREE_DISK_GB=40
FLEET_ADMIT_HEAVY_MAX_SWAPINS_PER_S=500
FLEET_ADMIT_HEAVY_PRESSURE_LEVEL=4
# Lanes (see above)
FLEET_ADMIT_LANES=observe
FLEET_ADMIT_TOTAL_MAX_CONCURRENT=16
FLEET_ADMIT_HEAVY_MAX_CONCURRENT=4
FLEET_ADMIT_LIGHT_MAX_CONCURRENT=12
FLEET_ADMIT_SHORT_JOB_S=90
```

See [Configuration](configuration.md) for all admission variables.

### Browser matrix burn-in: observe → enforce

The browser matrix (Playwright `web-e2e` with `matrix_cells`) runs multiple
concurrent jobs per repo — one per browser/shard cell. On a fleet with `ui-web`
runners dedicated to E2E, each cell lands on its own runner. On a shared host,
all cells from the same repo land on the same pool.

**Recommended burn-in sequence:**

1. Keep `FLEET_ADMIT_MODE=observe` for the first two weeks of matrix runs.
2. Watch the Capacity tab's E2E queue p95 and host pressure charts. Matrix runs
   for Greenfolio (6 cells) and Dozehound (4 cells) are the stress drivers.
3. Compare `.playwright-outcomes.ndjson` growth to the `test_outcomes` DB table
   (ingested each tick by the daemon).
4. When host pressure stays below "warning" on three consecutive matrix days,
   consider moving to `enforce` with `FLEET_ADMIT_MAX_CONCURRENT` set to one
   below the observed peak concurrent E2E jobs.
5. Promote advisory Firefox/WebKit legs to blocking only after each engine has
   a 14-day, 30-run history at ≥ 98% success rate with no runner-specific
   failures.

**Example matrix cell counts:**

A small suite (1–30 tests) typically runs 1 Chromium shard + 1 advisory Firefox
+ 1 advisory WebKit = 3 cells. A larger suite benefits from 2–4 Chromium shards
to keep wall time under 10 minutes; Firefox and WebKit stay at 1 cell each until
their reliability justifies sharding.

**Canary checklist** (run once after deploying the matrix workflow):

- [ ] Trigger `web-e2e` on each product repo and verify all cells start.
- [ ] Confirm `blob-*` artifacts appear for each cell; `merge-reports` produces
      a single merged HTML; `gate` passes when only advisory cells fail.
- [ ] Force a test failure in one Chromium cell and verify `gate` blocks the PR.
- [ ] Force a failure in Firefox only and verify `gate` stays green.
- [ ] Introduce a deliberate retry-pass (one failing attempt, one passing) and
      verify the test appears as flaky in the Analytics tab.
- [ ] Run `./preflight.sh` and check Playwright cache sizes are per-runner.
- [ ] Run `./cleanup.sh` (dry run) and confirm stale `__dirlock` removal is
      mentioned without errors.

## Priority lane

A PR carrying the label `priority` gets the next free slot in its
[lane](#lanes) on the host, ahead of jobs without it: while one of its jobs
waits in the hook, every job without the label in the same line waits too.
ultra, 2026-11-05: 40-odd jobs were queued, most of them PRs parallel Claude
sessions had opened under the owner's account, and the owner's own PR waited
behind them for hours. It is on by default and does nothing until a PR has the
label. Settings: [Priority lane variables](configuration.md#priority-lane-variables).

**Using it.** `cockpit priority <repo> <pr>` adds the label (creating it in the
repo the first time) and `cockpit priority <repo> <pr> --off` takes it off.
`gh pr edit <pr> -R <owner/repo> --add-label priority` does the same. Nothing
needs re-running: a job already waiting asks again every 30 s.

**How it orders.** Lines stay as they are (one per lane, or one for the host
with lanes off), and so do the limits: a priority job still waits for a free
slot in its lane, it only waits first. A waiting priority job adds a mark of
its waiter's name under `.admission/priority/`. The head of a line is the
oldest live marked waiter in it when there is one, else the oldest waiter, as
before; the lockless check and the locked one both read it, and a Simulator
job the Simulator limit holds is skipped as in the plain line. A heavy
priority job never holds a light job.

**How a job knows.** Only a job that has to wait asks, then every
`FLEET_ADMIT_PRIORITY_CHECK_S` (30) while it waits: `GET /api/job-priority`
on the daemon ([API](api.md)), which reads the run's PR and that PR's labels
with its own token, as `/api/run-status` does, cached 30 s per PR. A removed
label sends the job back to its place by arrival. No daemon, no priority: the
job waits in arrival order.

**Starvation guard.** A job without the label that has waited
`FLEET_ADMIT_PRIORITY_STARVE_MIN` minutes (45) while a priority job was ahead
of it stops yielding: it joins the priority line in its arrival order, so,
being older, it takes the next slot. It logs `promoted`. It is still held to
the limits; "admitted anyway" means it no longer waits for priority jobs, not
that it skips the heavy limit.

**What it shows.** A job yielding to a priority job is held with the reason
`a priority PR is next: <repo>#<pr>`: the runner reads `held: a priority PR
is next: homelake#512` in `cockpit why` and on the Overview, and the Capacity
tab's "Waiting now" table says the same. The priority job's own runner reads
`held (priority PR #512): <reason>`. A hold whose reason changes kind after it
began logs `hold-reason`, so the dashboard shows why a job waits now, and
every line of a priority job carries `priority` (`label` or `starved`) and
`pr`.

**What it cannot do.** It orders the host's admission slots, not GitHub's
queue. A job still queued at GitHub for a runner of its repository (every
runner of that repo busy) is handed the next free runner in GitHub's order,
and only then reaches the hook and goes first. When the owner's PR is in a
repo whose runners are all taken, it still waits for one of them to finish.

## Night cap

From 22:00 to 06:00 local time, at most 2 CI runners on the coordinator's host
may be busy, so the night queue's batch jobs get the machine (Model Ladder's
`CI_MAX_BUSY`, decision D4 of its night-queue plan, 2026-11-04). It is a
setting: `FLEET_NIGHT_CAP_MODE=off` in `fleet.env` ends it within a tick.
Settings: [Night cap variables](configuration.md#night-cap-variables).

**It caps the coordinator's own host only.** Since CI moved to forge
(2026-11-24) the night queue's host, ultra, is a standby agent, so this cap is
off on both and ultra's limit is the standby tiers'
[night rule](design/tiers.md#the-night-rule-on-standby-hosts)
(`FLEET_TIERS_NIGHT_MODE`), which uses this section's window, zone and maximum.
The rest of this section describes the coordinator-host cap.

**Jobs wait in GitHub's queue, not in the hook.** A hold in `job-started.sh`
is charged to the job's `timeout-minutes`, and the held job's `Runner.Worker`
still counts as busy. So the cap works the way [tiers](design/tiers.md#parking-no-twin)
parking does. On every fast tick inside the window:

1. `busy` is this host's runners with a `Runner.Worker` or that GitHub reports
   busy. The free slots are the limit minus `busy`.
2. The free slots go to the oldest queued jobs (a queued run, or a queued job
   of a run already in progress), one runner each: one already online and
   idle, else one the cap parked, which it resumes. A job GitHub holds for a
   concurrency group, or one whose labels no runner here has, takes no slot.
3. Every other idle, online runner is parked: `drain-runner.sh --drain
   --by=night-cap`. Its jobs wait in GitHub's queue, where the wait costs
   nothing.
4. Busy runners are left alone while `busy` is at or under the limit. Over it
   (the window opened on a busy host) each is drained the same way, which for a
   busy runner means *draining*: it finishes its job, and the job-completed
   hook stops it. Nothing is ever cancelled or stopped mid-job.

When the window ends, or the mode is set to `off`, every runner the cap parked
is resumed. It never touches a runner an operator, `host-drain.sh` or the tiers
controller drained, and sends nothing while the host is switched off. Inside
the window the headroom gate refuses to add runners (a new one would only be
parked), with the reason `the night cap allows at most 2 busy CI runners until
06:00`.

**Not your code.** A queued run it holds has the cause `night-cap`, confidence
high, an ETA from the next job to finish on the host to the end of the window,
and `notYourCode: true`. The runner reads `parked by the night cap until
06:00`. `wait_for_checks` and `cockpit wait` answer `pending` with `heldBy:
night-cap` and the reason `held by the night cap until 06:00: ultra runs at
most 2 CI jobs from 22:00 to 06:00 and 2 are running. It starts when a slot
frees or the window ends. Not your code: keep waiting.` `cockpit why` and
`cockpit status` print a `night cap:` line.

**Local time.** The window is read on the zone's wall clock through `Intl`
(`FLEET_NIGHT_CAP_TZ`, else the host's own zone). It opens when the clock first
reads the start time and closes when it first reads the end time: the default
night is 9 hours when DST ends and 7 when it starts. A boundary inside the hour
the clock skips opens when the clock jumps past it; one inside the repeated
hour counts its first showing only.

**Known costs.** A slot goes to a runner a tick (15 s) after it frees, plus the
runner's start-up. Between a busy runner finishing and the next tick, GitHub
may hand it another job of its own repo: that keeps `busy` where it was, so the
cap is not exceeded, but that repo goes ahead of an older job elsewhere. A
runner GitHub hands a job in the second before it is parked takes the job and
is drained after it. If the daemon is down at 06:00, parked runners stay
parked until it is back.

## Failure behaviour

Every failure path in admission exits 0. A hook that cannot read its config,
cannot take the lock, or hits an unexpected error admits the job and logs why.
Losing a build to a bug in the throttle would cost more than the throttle
saves.
