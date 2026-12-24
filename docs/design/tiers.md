# Standby tiers

A fleet with two hosts usually wants one of them to carry the baseline and the
other to take bursts: a workstation that is idle at night first, a shared
build box only when the workstation is full. GitHub has no setting for that. A
queued job goes to the first online, idle runner whose labels match, and a
personal account has no runner groups, so nothing can say "prefer this host".
The one lever the fleet has is **which runners are online**. The standby tiers
controller (`dashboard/lib/tiers.js`) pulls it on every fast tick.

## Three tiers

| Tier | Runners | Default | Online when |
|---|---|---|---|
| Primary | the primary host's runners | online | always, up to the primary's admission cap (see self-drain) |
| Overflow | the standby host's runners not in the floor | drained | the primary is busy, has stuck work, or is unfit (below) |
| Floor | the standby host's runners for `FLEET_TIERS_FLOOR_REPOS` | online | always; the controller never drains them |
| Sole | a standby runner no runner outside the overflow tier can stand in for | online | always, like the floor |

The floor exists for work the primary can barely take: on a host whose
admission hook lets one Simulator job run at a time, an iOS repo's second job
would otherwise wait out a resume every time.

A standby runner is **sole** when no runner outside the overflow tier (a
primary runner, a floor runner, or a runner on a host with no agent, such as
the Mini's release runners) has the same repo, every one of its labels, and no
operator drain. Draining it would not send its jobs to the primary; it would
strand them. Pairing is by label set, not by repo: on 2026-10-19/20
`ultra-lamp-agent` (`ci`) was lamp-agent's only `ci` runner, its "twin" on the
Mini a `release` runner, and every lamp-agent PR queued behind the overflow
drain until someone resumed it by hand. A sole runner is drained only on a host
that cannot admit, like the floor. When GitHub does not report a runner's
labels the controller keeps its last reading rather than guess.

## When the overflow tier comes online

Any one of these resumes it at once:

- a primary lane (build, or Simulator when `FLEET_TIERS_SIMULATOR_CAP` > 0) has
  had busy ≥ cap for `FLEET_TIERS_RESUME_AFTER_S` (60 s). Busy counts jobs with a
  `Runner.Worker` on the primary, which includes jobs the admission hook is
  holding;
- a queued run has waited `FLEET_TIERS_QUEUE_AGE_S` (120 s) with no idle,
  matching primary runner, and some overflow runner could take it;
- the primary is unfit: the verdict shows `disk-floor`, `saturated` or a dead
  primary runner (`dead-service`; a runner GitHub lists that has no directory
  on the coordinator and no agent is on no host and never counts: on 12-06 two
  such registrations, stamped as forge's, woke the overflow tier 18 times),
  its memory pressure is critical, or (for a
  primary that is an agent) its heartbeat is older than
  `FLEET_TIERS_PRIMARY_STALE_S`.

A queued run that no runner outside the overflow tier can take soon (online
and not drained, or drained by the controller, which brings it back) wakes one
overflow runner that fits it at once, without waking the tier and without the
queue-age wait, and keeps it online while the run is queued.

It never comes online on a standby host whose memory pressure is critical, and
a standby host that reaches critical has its overflow drained early.

## When it is drained again

After `FLEET_TIERS_DRAIN_AFTER_S` (10 min) in which every primary lane was below
cap, nothing a primary or overflow runner could serve was queued and no trigger
above was present. A run only a sole or floor runner fits is theirs, and does
not hold the overflow tier online. Resume is
immediate and drain is slow on purpose: a resumed runner is online in seconds,
while a tier that flaps stops and starts dozens of listeners each time.

A queued run nothing in the fleet can serve (a label no runner carries) does
not hold the tier online; that is config drift, and the Lint tab reports it.
Neither does a run the queue classifier says is waiting on GitHub rather than
on a runner (`concurrency-block`, `github-hosted`, `label-mismatch`,
`telemetry-unavailable`): more runners online would not start it.

Drains are graceful. `drain-runner.sh --drain` stops an idle runner and marks a
busy one `draining`, and the completion hook stops it after its job.

## Primary self-drain

The primary's runners all look idle to GitHub while its admission hook lets two
jobs run, so GitHub keeps assigning it work that then waits at "Set up runner",
where it cannot move to another host. While a primary lane is at its cap, the
controller drains the primary's **idle** runners in that lane, so new jobs go to
the standby host instead, and resumes them once the lane has had room again.

### Hysteresis

The cap is where a busy primary lives: with a build cap of 2, the lane crosses
it every time a job starts or ends. The first version drained on the first tick
at cap and resumed after 30 s with room, and on runner-host (10-10 to 10-13)
that meant 489 drain batches of up to 55 runners, a median hold of 2.9 minutes,
and 88 drains that reached a runner after it had taken a job. Each lane now
carries a shedding state with four timers:

| | Default | |
|---|---|---|
| `FLEET_TIERS_SELF_DRAIN_AFTER_S` | 60 s | at cap this long before shedding starts |
| `FLEET_TIERS_SELF_RESUME_AFTER_S` | 5 min | room this long, without a tick back at cap, before it ends |
| `FLEET_TIERS_SELF_MIN_HOLD_S` | 10 min | shedding never ends sooner than this after it started |
| `FLEET_TIERS_SELF_MIN_OPEN_S` | 5 min | shedding never starts sooner than this after it ended |

While a lane is shedding its drained runners stay drained, and idle runners
are drained only while the lane is also at cap at that moment: a hold delays
resumes, it does not drain more of a lane with room. A fleetd restart that
finds the controller's drains in a lane treats it as shedding from the
restart, so the hold starts again rather than resuming everything at once.
The safety resumes below never wait for a hold.

A primary runner drains onto a **twin**: a standby runner for the same repo,
carrying every one of its labels, online and not being drained. The overflow
twin a self-drained primary runner leans on is not drained until the primary
runner is back. `FLEET_TIERS_PRIMARY_ONLY_REPOS` pins a repo to the primary:
it never drains onto a twin.

A job already held on the primary still finishes there. Self-drain limits how
many such jobs exist; it does not move them.

### Parking (no twin)

A runner with no twin used to stay online at the cap ("never strand a repo").
GitHub then gave it jobs the hook could only hold, and **a held job is in
progress as far as GitHub is concerned: the hold counts against its
`timeout-minutes`.** On 2026-10-16 ultra was under its disk floor, so no
northwind runner had a twin. runner-host's lane sat at its cap of 2, and every
job its northwind runners took waited in the hook. `release-check` (30 min)
timed out after a 26 min hold for a 4 min job, with every step green, and
`words` (10 min) timed out six times. Of the 94 holds on runner-host that day
that ended cancelled, 54 had waited 28 min or more.

So a runner with no twin (the standby host is drained, cannot admit, or does
not serve the repo, primary-only repos included) is now **parked** instead:
drained the same way, by the same hysteresis, with the reason
`parked, no standby twin`. Its jobs wait in GitHub's queue, where waiting does
not count against `timeout-minutes` (GitHub keeps a job queued for up to 24 h
while a runner that fits is registered, even if offline).

Bringing every parked runner back when a slot frees would only move the hold
back into the hook, because each one takes a queued job at once. While the
lane sheds, parked runners come back **one per free slot**:

- a lane's free slots are its cap minus the Workers on the primary (jobs held
  in the hook included), minus runners GitHub has handed a job whose Worker
  has not started; a runner in the Simulator lane needs a slot in both lanes;
- the slots go to the oldest queued runs a twinless primary runner fits,
  first to a runner already online and idle for it, else to a parked one
  (preferring one whose resume is already in flight);
- a run GitHub itself is holding (`concurrency-block`) gets no slot;
- a primary that cannot admit has no slots, so its parked runners wait until
  it can.

When shedding ends (room for `FLEET_TIERS_SELF_RESUME_AFTER_S` after the
minimum hold), every parked runner comes back as before. The decision's
`release` block shows the slots left and which runner each slot is for.
`FLEET_TIERS_PARK=0` restores the old rule.

### A run that waits too long reserves its lane

Free slots are a fair order only among runs that wait for one. A runner that is
awake and busy never does: when its job ends it takes its repo's next queued job
within seconds, between two controller steps, so it is never seen idle and never
drained. While enough runners chain like that, the lane stays over its cap, no
slot is ever free, and a parked repo's run waits however old it is.

On 2026-12-23 forge's heavy lane read 4/4 with up to 15 more jobs held for hours.
A `postgres 17` job of a primary-only repo, queued at 19:40Z, was still queued at
02:40Z the next day with its three runners parked. Of the 155 heavy jobs that
started from 19:40Z to 02:00Z, 117 were taken within a minute of the same
runner's last job, 30 by a runner just released for a slot (112 of the 119
releases came while the heavy lane was full, so for a light run, and GitHub can
hand such a runner a heavy job), and 8 by one that was online and idle.

So a queued run **reserves** its lane when all of these hold:

- it has waited `FLEET_TIERS_STARVE_AFTER_S` (30 min);
- a parked primary runner with no standby twin fits it, and no runner that is
  awake does, busy or idle, on either host (an awake one takes it next);
- its lane has no free slot, and GitHub is not the one holding it;
- one of its queued jobs is known;
- it has not had a slot within the same wait.

The last two keep a reservation from lasting forever. The first deploy, on
2026-12-24, was rolled back after two minutes: GitHub still listed five runs from
12-07 as queued with no job at all, and the lane was reserved for the oldest. No
runner can start such a run, so the reservation would never have ended. A run
with no known job now also stands behind every run that has one when slots are
given out. A run GitHub holds for a concurrency group reads as waiting for the
host while its runners are parked; it gets a slot, does not start, and may
reserve again only after another full wait.

While a lane is reserved, its **busy** runners are drained too, with the reason
`heavy lane reserved for run ...`. Each finishes the job it has, held or
running, and stops instead of taking another. The lane falls below its cap, and
the slot goes to the oldest run by the rules above. The reservation ends when the
run is released; the runners it stopped are parked like any other and come back
one per free slot.

It changes the order, not the amount. The run is still released only into a free
slot, so the cap holds and it spends none of its `timeout-minutes` in the hook.
Jobs already held in the hook go first, because their timeouts are running: the
wait ends after those, not at once. A light repo's runners are no members of the
heavy lane and are left alone, as is an operator's drain.

The cost is throughput while a lane is reserved: with no held job ready to take
over, a freed slot stands empty for up to a step plus a runner start (about a
minute). `decision.release.starving` lists the runs a lane is reserved for, and
the log line adds `heavy reserved for <repo> run <id> (queued <n>m)`.
`FLEET_TIERS_STARVE_AFTER_S=0` turns it off.

#### When the reservation does not help, and what was tried

"The wait ends after those" assumes the hook's line gets shorter. On forge on
2026-12-24 it did not. The heavy lane was reserved on every step for 1.7 hours,
and no overdue run got a slot: 23.8 jobs an hour joined the hook's heavy line
and about 16 an hour started. Of the 23.8, 20.8 came by a runner released
minutes before for a light job and then handed a heavy one.

So a guard was built: while a heavy run is overdue, do not release a runner for
a light job if a queued heavy job fits it too, unless the light run is overdue
itself. It passed its tests and was left out, because of what it did to a
simulation of forge over its recorded jobs (GitHub's hand-out, the hook's lanes,
a step every 55 s). From 12-23 12:00Z to 12-24 17:20Z, 892 heavy and 2,264 light
jobs:

| Rule | Heavy: mean wait | over 4 h | longest | Light: mean wait | over 1 h |
|---|---|---|---|---|---|
| As it is | 159 min | 146 | 27.2 h | 40 min | 413 |
| The guard | 172 min | 209 | 23.6 h | 50 min | 542 |
| The oldest overdue run joins the hook's line, one each 30 min | 191 min | 304 | 9.7 h | 71 min | 503 |
| Overdue runs join it, two in line at a time | 197 min | 295 | 10.8 h | 81 min | 590 |

Two other windows (12-18 to 12-20, 12-22 to 12-23) say the same; in a quiet one
(12-20 to 12-22) the guard changes nothing. Each rule shortens the longest wait and lengthens the usual
one, for heavy and light jobs both: a held heavy job occupies a runner its
repo's light jobs need, and a line kept empty leaves slots standing between jobs.

The lane is short of capacity, not badly ordered. In the same simulation a fifth
heavy slot takes the heavy mean from 159 to 56 minutes and the light mean from 40
to 10, but the simulation gives every job its recorded run time, and forge has no
CPU for a fifth: with four heavy jobs running it was 0 to 1 % idle, most of it
headless Chrome in web tests. What shortens these waits is less heavy work or
another host, not another rule here. The simulation leaves out the standby host
and jobs canceled while queued, so read it for the difference between rules, not
for the waits themselves.

### Two lanes, when the hook enforces them

With `FLEET_ADMIT_LANES=enforce` the hook meters `heavy` and `light` jobs on
their own caps (`FLEET_ADMIT_HEAVY_MAX_CONCURRENT`,
`FLEET_ADMIT_LIGHT_MAX_CONCURRENT`) under `FLEET_ADMIT_TOTAL_MAX_CONCURRENT`, and
the controller meters the same lanes instead of one build lane at
`FLEET_ADMIT_MAX_CONCURRENT`. It reads them from `fleet.env` on every step, as
the hook does.

- Each Worker on the primary counts in its job's lane: the lane the hook
  logged for that run, else GitHub's job on that runner put through the hook's
  order (`lib/job-class.js` `admitLaneOf`: exact heavy pin, exact light pin,
  heavy wildcard, light wildcard, history), else heavy. A Simulator runner's
  job is heavy. The total counts each lane's Workers up to its cap, since a
  held job has no slot in the hook.
- A queued run is released into the lane of its queued jobs, only while that
  lane and the total have a free slot. Light runs keep moving while the heavy
  lane is full.
- A run whose queued jobs ask for different labels stands in the queue once per
  label set (`queueEntries`), each entry with its own jobs' lanes and its own
  queue cause. Slots, wake-ups, the night rule and reservations work per entry
  (see "One run, several label sets" below).
- An idle runner sheds while either lane is at cap, because GitHub may hand it
  a job of either kind; a runner kept online for a queued light run is not
  parked. Two exceptions since 12-05: a runner of a **light repo** is no member
  of the heavy lane, and a primary runner **with a standby twin** is released
  for a queued run's light jobs too (below).
- A light repo is one whose jobs the primary's hook admitted were at least
  `FLEET_TIERS_LIGHT_REPO_PCT` (90) percent light, over at least
  `FLEET_TIERS_LIGHT_REPO_MIN_JOBS` (20) jobs in 14 days (`admission.repoLanes`).
  A full heavy lane leaves its idle runners online for the light lane. The few
  heavy jobs such a runner takes wait in the hook for a heavy slot, as they
  would on the twin. On 12-05 forge's four `agents` runners (2,217 light jobs,
  63 heavy) sat drained for 14 hours while the light lane read 0/12, and
  `agents` PRs queued behind ultra's heavy line instead.
- Released runners: twinless ones first, as before; then twinned ones, into the
  light lane only. A heavy run still goes to the twin. Before 12-05 only
  twinless runners were released, so with overflow active every repo with a
  standby twin sent its light work to the standby host while the primary's
  light lane sat empty.
- At a restart, the controller's own drains are put down to the lanes at their
  cap at that moment (all lanes, if none is): a drain the heavy lane made no
  longer holds the light lane shut for `FLEET_TIERS_SELF_MIN_HOLD_S`.
- `busy` counts held jobs, so heavy can read 5/4 while the total reads 4: the
  decision reports `running` and `held` per lane, and the log writes
  `heavy 4/4 +1 held`.
- GitHub still hands a released runner any job its labels fit, so a runner
  released for a light run can take a heavy one. It is then counted heavy from
  the next step, no further heavy run is released, and that one job waits in
  the hook as it would have before. Each release is one runner for one run, so
  this costs at most one held job per release.

- A Simulator runner's job is never light, whatever the job does: the hook puts
  it in the Simulator lane by the runner's name (`FLEET_SIMULATOR_RUNNERS`), so
  it needs a heavy slot and a Simulator slot, and the controller releases it
  only into those. A repo whose runners are all Simulator runners has no light
  jobs, and free light slots do nothing for it.

On 12-02 the single lane read forge 10/8 (six heavy jobs held), released
nothing, and kept 65 of 75 runners parked while the light lane sat empty and
48 runs queued. `FLEET_TIERS_BUILD_CAP`, when set, still overrides: the
controller then meters one build lane at that cap.

What parking cannot close: a job GitHub hands a runner in the seconds before
its drain lands, or during the `FLEET_TIERS_SELF_DRAIN_AFTER_S` wait before a
lane starts shedding, is still held in the hook. When such a hold ends in a
timeout, the daemon classes the job `admission-hold`, and the cockpit lists it
as **not your code** (`lib/failures.js`): the job concludes `cancelled`, the
same as a superseded run, and only its "exceeded the maximum execution time"
annotation plus a hold of 2 min or more on its runner tells them apart.

Two costs. A parked repo's next job starts a tick plus a runner start later
(about 15–30 s) than a held one would have been admitted. And if fleetd stops,
parked runners stay parked until it is back, where twin drains at least left
the twin serving.

### One run, several label sets

Until 2026-12-24 a queued run stood in the queue once, with the labels of its
first queued job and the lanes of all of them. A contoso run whose first queued job
asked for `ultra` therefore fitted no runner on forge, and its light `ci` jobs
got no slot there while forge's `ci` runners sat parked and the light lane had
room. The reverse could happen too: a runner released into the light lane for a
light job only another runner can take.

Of 11,665 light jobs of mixed repos from 12-10 to 12-24, 2,590 waited over ten
minutes in GitHub's queue, all with light slots free on forge. What their
runners on forge were doing:

| | Jobs |
|---|---|
| Every fitting runner busy, running or held in the hook (northwind 1,331) | 1,668 |
| No runner on forge carries the job's labels | 798 |
| A fitting runner parked for over ten minutes | 124 |

Of the 124, 53 were contoso's and hidden this way; most of the others were waiting
out a drain of the whole host on 12-13. Replayed over the same two weeks (a
sample every four minutes), the samples in which a queued light contoso job had a
fitting runner on forge that was given to nothing fall from 147 to 13, and in
the 13 the total was at its cap. Heavy releases are the same, 106 and 106. No
other repo changes by more than two samples.

A runner released for a light job can still be handed a heavy one. Over the same
two weeks, of the releases made while the heavy lane was full, that happened to 3
of 687 when the repo had no heavy job queued and to 335 of 678 when it had one.
Refusing the release while the repo already has a job held in the hook would
have spared 98 of those holds and kept 112 light jobs waiting, so there is no
such rule: the job counts heavy from the next step, no heavy run is released on
top of it, and the hook's timeout budget covers its hold.

### Evidence and self-checks

On 12-05 forge's log repeated `overflow active — heavy lane 5/4 for 101s` from
00:17 to 14:00 UTC. Nothing had leaked: replaying the hook's log against every
tiers line that day, 143 of 156 agreed exactly (4 heavy running, 1 held), the
rest off by one for the seconds between a Worker starting and its hook line.
The sentence was the reason written when the tier switched, and never again.
Now `reason` is what keeps the tier where it is at this step and
`entryReason` is why it switched.

The lane counts are still Worker counts, and nothing checked them against
anything. Each step now checks them, and every check that fails is corrected
for in the same step, logged once per change as `tiers: SELF-CHECK FAILED` in
`fleetd.log`, written to the event log, and kept open as the
`tiers:self-check` alert (warning) for 30 minutes:

| Check | Fails when | Correction |
|---|---|---|
| `phantom-worker` | a Worker sits on a runner GitHub reports online and idle for `FLEET_TIERS_PHANTOM_GRACE_S` (180) | left out of every lane count |
| `hook-disagrees` | the Worker count puts a lane at its cap but the hook's live holders (runners whose newest hook line admitted or holds a job, with a Worker now) leave it room, for `FLEET_TIERS_HOOK_GRACE_S` (180) | the lane is counted as the hook counts it: the hook's slots are reaped by PID, so they are what runs |
| `lane-sum` | the total is not heavy running plus light running | reported (a code fault) |
| `lane-over-workers` | a lane counts more jobs than the primary has Workers | reported (a code fault) |
| `clock` | a stored timer stands in the future | reset to now |

**Evidence.** A lane counts as full for the `primary-at-cap` trigger and for
starting to shed only with evidence: the hook agrees it is at its cap (or,
with no hook view, GitHub reports at least that many of the primary's Workers
busy) within the hook grace. A lane that has shed for
`FLEET_TIERS_SHED_NO_EVIDENCE_S` (1800) past its last evidence stops shedding
at once, past the hold, and its runners resume in the same step
(`decision.healed`); this is the cap on how long a lane can stay drained on a
count nothing backs.

## A host that cannot admit

The admission hook runs only after a runner has taken a job, so it cannot hand
the job back. A full lane clears in minutes. The disk floor does not: while a
host's usable disk is under its `FLEET_ADMIT_MIN_FREE_DISK_GB` (or plain free
under `FLEET_ADMIT_MIN_PLAIN_FREE_GB`), every job one of its runners takes sits
at "Set up runner" until disk is freed or GitHub cancels it. On 2026-10-15 ultra
sat at 97 GB under its 100 GB floor for hours. The controller kept its runners
online, and even self-drained the primary's runners onto them as twins, so its
jobs were held 30–60 min and cancelled while runner-host had room.

Each host now reports whether it can admit. The agent's heartbeat carries an
`admission` block, and the coordinator computes the same for itself. Both read
the host's own `fleet.env` and the disk figure the hook uses
(`lib/admit-gate.js`). While a host cannot admit:

- every runner on it is drained, floor runners and busy ones included (a busy
  one stops when its job ends);
- it is no overflow target and no twin, so the primary's runners that leaned
  on it are parked (or, with `FLEET_TIERS_PARK=0`, resumed);
- a primary that cannot admit wakes the overflow tier (`primary-cannot-admit`)
  and drains its own runners onto online twins, busy ones included.

It counts as able to admit again only after reporting no blocker for
`FLEET_TIERS_ADMIT_RESUME_AFTER_S` (5 min). Every checkout and cleanup crosses
the floor, and without the wait each crossing would drain or resume the whole
host. An agent too old to send the block counts as able to admit. Mode `off`
drains nothing and releases what it drained.

## The night rule on standby hosts

The standby host can run its own night work. On ultra the night queue
(`studio/harness/night.py`) waits while more than 2 `Runner.Worker`s run (more
than 0 for jobs that unload models), and the owner's policy (WB-992, WB-995)
is at most 2 busy CI runners there from 22:00 to 06:00 ET. The
[night cap](../admission-and-scaling.md#night-cap) used to hold that line, but it
caps only the coordinator's own runners; after the coordinator moved to forge
(2026-11-24) it was switched off, and overflow woke all of ultra's runners at
any hour: 715, 487 and 1,436 CI jobs were admitted on ultra between 22:00 and
06:00 on the nights of 12-01, 12-02 and 12-04, and nine night jobs were skipped
on 12-04.

So the controller carries the limit for its standby hosts
(`FLEET_TIERS_NIGHT_MODE`). It reads the night cap's window, zone and maximum
(`FLEET_NIGHT_CAP_WINDOW`, `FLEET_NIGHT_CAP_TZ`, `FLEET_NIGHT_CAP_MAX_BUSY`)
from `fleet.env` on every step. Inside the window, on each standby host:

- every runner there counts toward the maximum, floor and sole runners too,
  because the night queue counts every `Runner.Worker`;
- each free slot (maximum minus busy) keeps or brings back one runner for one
  queued run: first runs only that host can take (no runner elsewhere can take
  them soon), then the oldest of the rest, and those only while the overflow
  tier is active, as they would be by day;
- every other idle runner there is drained (`--by=tiers`). Its jobs wait in
  GitHub's queue: for the primary, which parks and releases its own runners per
  free lane slot as usual (a primary runner whose twin the rule drained is
  twinless and parked, so its jobs queue for the primary), for a night slot, or
  for the window to end;
- a running job is never stopped. Over the maximum (the window opened on a busy
  host) a busy runner is drained so it stops after its current job;
- `0` is a valid maximum: nothing runs on the standby host at night.

A job only the standby host can run (a sole or floor runner's labels) is not
stranded: it takes the first night slot that frees, ahead of older work the
primary could take, and with a maximum of `0`, or no slot all night, it starts
when the window ends and its runner comes back. GitHub keeps a queued job for
24 hours, longer than any window.

The overflow tier's own state machine is unchanged: it still goes active and
standby on its triggers, and outside the window, or with the rule off,
nothing here changes. When the window ends, the runners the rule drained come
back by the day's rules: floor and sole runners at once, overflow runners if
the tier is active.

`observe` changes nothing and logs what it would do. Every step inside the
window logs one line, and outside it one line per change:

```
standby night[enforce]: ultra: at most 2 busy CI runners until 06:00: 2 busy, 0 slot(s), 7 run(s) waiting (1 only ultra can run); drain ultra-contoso-2, drain ultra-fabrikam
standby night[observe]: ...; would drain ultra-contoso-2
```

The decision is `tiers.night` on `/api/state` (`hosts`, `slotted`, `actions`),
and each drain or resume it makes is a `tiers` row in `runner_events` whose
reason starts with `night rule:`. The standby agent needs nothing new: it
already carries out `tiers.drain` and `tiers.resume`.

## Whose drain is it

Every drain the controller makes goes through `drain-runner.sh --by=tiers`,
which writes `by=tiers` into the runner's `.drain` marker, and the controller
only ever resumes runners whose marker says so. An operator's drain (no `by=`
line) is never touched by the controller on either host, and
`drain-runner.sh --resume --by=tiers` refuses it even if asked. An operator
draining a runner the controller drained takes it over. The completion hook
keeps the owner when a `draining` runner becomes `drained`.

## Where it runs, and what happens when that host is gone

The controller lives in the coordinator's daemon, so it is down exactly when
the coordinator's host is. The standby host's agent therefore has its own rule
(`dashboard/lib/agent-autonomy.js`): after `FLEET_AGENT_AUTONOMY_S` (180 s)
without a successful heartbeat it resumes every runner the controller drained
on that host, and when heartbeats succeed again it goes back to following the
controller. Without that rule a dead coordinator would leave the standby host
in whatever state it was last told.

## Modes

`observe` computes and logs every decision (`tiers[observe]: ...` in
`fleetd.log`) and shows it on `/api/state` and `/api/glance`, and changes
nothing. `enforce` acts. `off` stops deciding and resumes any runner the
controller had drained; it is the off switch. A fleetd restart keeps no timers:
the tier starts from what the runners report, and an active tier waits a full
quiet period before draining.

## What it reads, and what it does not change

Every input already exists: admission caps (`FLEET_ADMIT_*`, passed to the
daemon by `fleetctl.sh install`), local `Runner.Worker` processes, agent
heartbeats, the queue classifier's queued runs and labels, and the verdict. It
never changes admission caps; those protect the host, and the tiers use the
primary up to them, never beyond.

Each action is a `runner_events` row of kind `tiers` (and one per tier change,
named `(tiers)`), so held minutes, queue time and job split per host can be
compared before and after.
