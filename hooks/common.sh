# shellcheck shell=bash
# Shared by job-started.sh and job-completed.sh. Sourced, never executed.
#
# WHY A SLOT DIRECTORY AND NOT `pgrep Runner.Worker`. Counting worker processes
# is the obvious way to ask "how many jobs are running", and it is what
# lib/local.js does for the dashboard. It cannot be used here. The job-started
# hook is a CHILD of the Runner.Worker that is about to run the job, so a job
# waiting inside this hook already has a worker process. Five held jobs would
# each count the other four plus themselves, all see the host as full, and all
# wait out the timeout together. The count has to come from something only an
# ADMITTED job holds, which is what a slot file is.
#
# Slots are keyed by runner name because a runner runs exactly one job at a
# time, so the name is a natural unique key that both hooks can compute without
# passing state between two separate processes.
#
# Every slot records the PID of the process that owns it, which is what makes
# this self-healing. A job killed with SIGKILL never runs its completed hook and
# leaves its slot behind; the next admission reaps it because the PID is gone.
# That matters more than it sounds: a leaked slot is permanent lost concurrency,
# and the failure mode of a stuck admission controller is a fleet that has
# quietly stopped running CI.

ADMIT_STATE="$ROOT/.admission"
ADMIT_SLOTS="$ADMIT_STATE/slots"
ADMIT_WAITERS="$ADMIT_STATE/waiters"
ADMIT_MUTEX="$ADMIT_STATE/mutex"
ADMIT_LOG="${FLEET_ADMISSION_LOG:-$ROOT/dashboard/logs/admission.ndjson}"

# fleet.env is sourced the same way the other scripts source it, so a value set
# there applies to the hooks too. The hooks run inside a job's environment,
# which has none of these variables, so this file is the only configuration
# path that actually reaches them.
[ -f "$ROOT/fleet.env" ] && . "$ROOT/fleet.env"

# A typo in fleet.env must not become a spin loop or an unbounded hold, so every
# numeric setting is coerced to a whole number and falls back to its default.
# This runs inside somebody's build; it does not get to be fragile.
admit_int() {
  case "$1" in
    '' | *[!0-9]*) printf '%s' "$2" ;;
    *) printf '%s' "$1" ;;
  esac
}

# off      — do nothing at all. The default, so installing the hooks changes no
#            behaviour until somebody opts in.
# observe  — never delay a job, but take a slot and record what enforcing would
#            have done. This is how you find out whether the limit is right
#            before it can cost you a build.
# enforce  — hold a job until there is room, bounded by FLEET_ADMIT_MAX_WAIT_S.
#
# Anything unrecognised means off. A misspelled mode reading as "enforce" would
# be the most expensive possible interpretation of a typo.
case "${FLEET_ADMIT_MODE:-off}" in
  observe) ADMIT_MODE=observe ;;
  enforce) ADMIT_MODE=enforce ;;
  *) ADMIT_MODE=off ;;
esac

# 3 matches lib/capacity.js's ceiling, and for the same measured reason: on this
# 12-core host the median load1 is 60 at two concurrent jobs and 91 at three.
ADMIT_MAX="$(admit_int "${FLEET_ADMIT_MAX_CONCURRENT:-}" 3)"
[ "$ADMIT_MAX" -lt 1 ] && ADMIT_MAX=1

# A host-wide count is too blunt for Apple builds: two ordinary jobs can share
# this host, while two Simulator jobs can starve CoreSimulator's launch
# watchdogs and surface crash dialogs on the interactive desktop. When enabled,
# this second limit applies only to runner names selected by
# FLEET_SIMULATOR_RUNNERS. Zero keeps the extra limit disabled.
ADMIT_SIMULATOR_MAX="$(admit_int "${FLEET_ADMIT_SIMULATOR_MAX_CONCURRENT:-}" 0)"

# A held job is burning its own timeout-minutes while it waits, so an unbounded
# hold converts a queue into a failed build. After this long the job is admitted
# regardless and the wait is logged — the fleet is better off with a slow build
# than a red one.
# shellcheck disable=SC2034  # used by the files that source this
ADMIT_MAX_WAIT="$(admit_int "${FLEET_ADMIT_MAX_WAIT_S:-}" 600)"

# admit preserves the historical fail-open behaviour. hold keeps the host limit
# strict after max-wait and relies on cancellation polling to release a job when
# GitHub ends it. Anything unrecognised stays fail-open for compatibility.
# shellcheck disable=SC2034  # used by job-started.sh after this file is sourced
case "${FLEET_ADMIT_TIMEOUT_ACTION:-admit}" in
  hold) ADMIT_TIMEOUT_ACTION=hold ;;
  *) ADMIT_TIMEOUT_ACTION=admit ;;
esac

# THE TIMEOUT BUDGET. FLEET_ADMIT_MAX_WAIT_S is one bound for every job, and
# with FLEET_ADMIT_TIMEOUT_ACTION=hold not a bound at all: GitHub's
# timeout-minutes ends the hold, and the job with it. On forge 2026-12-07
# agents' kit-library waited 25.5 min for a heavy slot, its steps passed in 4,
# and GitHub cancelled it at 30 (run 47752325867); over 11-23..12-07, 361 jobs
# ended that way after a hold. So each job gets its own bound: its
# timeout-minutes (from the dashboard's workflow cache, via /api/job-class)
# minus the 90th percentile of its recent runs minus FLEET_ADMIT_BUDGET_SLACK_S.
# Past it the job is let in over the lane and host limits, because held any
# longer it is lost whatever happens next. The disk floors, the memory hold and
# the Simulator limit stay strict, and at most FLEET_ADMIT_BUDGET_OVER_MAX jobs
# run over the limits this way at once (2: a replay of those two weeks saved
# 151 of the 210 lost jobs whose timeout is known, never more than 2 over at
# once; 1 saved 99). A job whose timeout is unknown, or too short for its own
# runs, has no budget and is held as before.
#   enforce (default) - admit at the budget; observe - log `budget-would-admit`
#   and keep holding; off - no budget.
case "${FLEET_ADMIT_BUDGET:-enforce}" in
  off) ADMIT_BUDGET=off ;;
  observe) ADMIT_BUDGET=observe ;;
  *) ADMIT_BUDGET=enforce ;;
esac
# Checkout, post steps and "Complete job" after the run, and the poll.
ADMIT_BUDGET_SLACK="$(admit_int "${FLEET_ADMIT_BUDGET_SLACK_S:-}" 120)"
# shellcheck disable=SC2034  # used by job-started.sh after this file is sourced
ADMIT_BUDGET_OVER_MAX="$(admit_int "${FLEET_ADMIT_BUDGET_OVER_MAX:-}" 2)"
# A budget shorter than this is no budget: the job's runs fill its timeout.
ADMIT_BUDGET_MIN="$(admit_int "${FLEET_ADMIT_BUDGET_MIN_S:-}" 60)"

# A waiting hook does not reliably receive GitHub's cancellation signal. Poll
# the run periodically so a cancelled run returns from "Set up runner" instead
# of occupying its runner until the admission timeout.
ADMIT_CANCEL_POLL="$(admit_int "${FLEET_ADMIT_CANCEL_POLL_S:-}" 30)"
[ "$ADMIT_CANCEL_POLL" -lt 5 ] && ADMIT_CANCEL_POLL=5

# Matches minFreeDiskGb in lib/capacity.js. Unlike the concurrency limit this
# one cannot be satisfied by waiting unless cleanup runs, so it relies on the
# bounded wait above rather than blocking indefinitely.
#
# The floor is on USABLE space, counting what macOS can purge (see
# free-disk.sh); a lower hard floor on plain df free covers the time a purge
# takes.
# shellcheck disable=SC2034  # used by the files that source this
ADMIT_MIN_DISK_GB="$(admit_int "${FLEET_ADMIT_MIN_FREE_DISK_GB:-}" 40)"
# shellcheck disable=SC2034  # used by the files that source this
ADMIT_MIN_PLAIN_DISK_GB="$(admit_int "${FLEET_ADMIT_MIN_PLAIN_FREE_GB:-}" 15)"

# MEMORY. Nothing above looks at memory: lanes count jobs and the floors count
# disk, so a host that is already thrashing keeps taking heavy jobs as long as
# a heavy slot is free. On ultra 2026-11-02 22:25-22:57 that ran to critical
# pressure, 48-62 GB of swap and 1-7k swap-ins/s, and WindowServer aborted on a
# failed kernel VM copy at 22:58, logging the session out and stopping every
# runner until someone came to the console. lib/capacity.js already refuses to
# ADD a runner on these signals; it cannot stop a job on one that exists.
#
# So a job that is not in the light lane (heavy, simulator, or any job while
# lanes are off) waits while either holds, the way it waits on the disk floor:
#   swap-ins per second, pages read back from swap, above this (0 = off). The
#   rate, not swap used: used only ever climbs (see lib/local.js). Ordinary
#   minutes on ultra read 0-100/s with single samples up to ~900; thrashing
#   read 1,000-7,000/s for half an hour.
#   the kernel's memory pressure level at or above this (0 = off). 4 is
#   critical. 2 (warning) is routine on ultra with the model shelf loaded, so
#   holding there would hold most of the day.
# Light jobs are never held on memory: they finish in seconds, and the light
# lane is what keeps the queue moving while heavy work waits.
# shellcheck disable=SC2034  # used by the files that source this
ADMIT_HEAVY_MAX_SWAPINS="$(admit_int "${FLEET_ADMIT_HEAVY_MAX_SWAPINS_PER_S:-}" 500)"
# shellcheck disable=SC2034  # used by the files that source this
ADMIT_HEAVY_PRESSURE_LEVEL="$(admit_int "${FLEET_ADMIT_HEAVY_PRESSURE_LEVEL:-}" 4)"

# Never zero: a zero poll with a non-zero wait is a busy loop on a machine that
# is by definition already under load.
ADMIT_POLL="$(admit_int "${FLEET_ADMIT_POLL_S:-}" 5)"
[ "$ADMIT_POLL" -lt 1 ] && ADMIT_POLL=1

# Short mutex spin per wait-loop iteration. The enforce loop retries every
# ADMIT_POLL seconds, so a long single lock attempt would stall timeout and
# cancellation checks — five concurrent hooks each spinning 10 s once made the
# bounded wait lie about elapsed time and occasionally fail open.
ADMIT_MUTEX_TRIES="$(admit_int "${FLEET_ADMIT_MUTEX_TRIES:-}" 50)"
[ "$ADMIT_MUTEX_TRIES" -lt 1 ] && ADMIT_MUTEX_TRIES=1

# Six hours, which was GitHub's own default job ceiling. A slot older than this
# belongs to a job that cannot still be running, even if a PID happens to be
# live after a reboot recycled the number.
ADMIT_SLOT_TTL="$(admit_int "${FLEET_ADMIT_SLOT_TTL_S:-}" 21600)"

# LANES. One host-wide limit treats a 5-second grep like a 12-minute Xcode
# build: on ultra (30 cores) load rises about 8 per concurrent job, 74 % of jobs
# finish in under 90 s, and with one FIFO the short ones queued behind the long
# ones. Lanes classify each job as `light`, `heavy` or `simulator` (a heavy job
# on a runner FLEET_SIMULATOR_RUNNERS selects) and limit each lane on its own,
# under FLEET_ADMIT_MAX_CONCURRENT as the total cap, with the waiting line kept
# per lane: the oldest light job is never behind an older heavy one.
#
# off      — no lane logic at all (the default): today's single lane.
# observe  — the single lane still decides; every decision also records what
#            the lanes would have decided, so the limits can be checked first.
# enforce  — the lanes decide.
case "${FLEET_ADMIT_LANES:-off}" in
  observe) ADMIT_LANES=observe ;;
  enforce) ADMIT_LANES=enforce ;;
  *) ADMIT_LANES=off ;;
esac
# The total cap the lanes apply, FLEET_ADMIT_MAX_CONCURRENT unless set. Its own
# setting so that in observe the lanes can be judged at the total they will
# enforce, while the single lane keeps deciding at its own limit; switching to
# enforce is then FLEET_ADMIT_LANES alone.
ADMIT_TOTAL_MAX="$(admit_int "${FLEET_ADMIT_TOTAL_MAX_CONCURRENT:-}" "$ADMIT_MAX")"
[ "$ADMIT_TOTAL_MAX" -lt 1 ] && ADMIT_TOTAL_MAX=1
# A simulator job counts against the heavy limit too.
ADMIT_HEAVY_MAX="$(admit_int "${FLEET_ADMIT_HEAVY_MAX_CONCURRENT:-}" 4)"
[ "$ADMIT_HEAVY_MAX" -lt 1 ] && ADMIT_HEAVY_MAX=1
# FLEET_ADMIT_SHORT_MAX_CONCURRENT is the name this setting had in fleet.env
# before anything read it; still honoured.
ADMIT_LIGHT_MAX="$(admit_int "${FLEET_ADMIT_LIGHT_MAX_CONCURRENT:-${FLEET_ADMIT_SHORT_MAX_CONCURRENT:-}}" 12)"
[ "$ADMIT_LIGHT_MAX" -lt 1 ] && ADMIT_LIGHT_MAX=1
# A job whose recent median run is under this many seconds is light.
ADMIT_SHORT_JOB_S="$(admit_int "${FLEET_ADMIT_SHORT_JOB_S:-}" 90)"
# How long the dashboard's answer for one repo:job is reused. A burst of a
# dozen jobs from one push then costs the daemon one request per job name.
ADMIT_CLASS_TTL="$(admit_int "${FLEET_ADMIT_CLASS_CACHE_S:-}" 300)"
ADMIT_CLASSES="$ADMIT_STATE/job-class"
# When the daemon does not answer, a cached answer up to this old stands in
# for it. fleetd on forge stalls for 20-40 s about once a minute (measured
# 2026-12-12), longer than the 3 s the hook gives it, and 316 of 2,147 holds
# over 12-05..12 got no answer. Without one a job is put in the heavy lane
# (fallback) and has no timeout budget: on 12-12 agents' `python`, a light
# 70 s job, was held that way until timeout-minutes ended it. A job's class
# and timeout change slowly, so last week's answer beats none.
ADMIT_CLASS_STALE="$(admit_int "${FLEET_ADMIT_CLASS_STALE_S:-}" 604800)"
# How often a held job asks again while it has no answer at all.
ADMIT_CLASS_RETRY="$(admit_int "${FLEET_ADMIT_CLASS_RETRY_S:-}" 30)"
[ "$ADMIT_CLASS_RETRY" -lt 1 ] && ADMIT_CLASS_RETRY=1
# Every job's answer in one file that fleetd writes every 5 minutes
# (dashboard/lib/job-table.js), read before asking: starting a job then does
# not wait on fleetd's event loop at all. Trusted as fresh for this long; past
# it, and up to FLEET_ADMIT_CLASS_STALE_S, it stands in when fleetd is silent.
ADMIT_CLASS_TABLE="$ADMIT_STATE/job-class.tsv"
ADMIT_CLASS_TABLE_TTL="$(admit_int "${FLEET_ADMIT_CLASS_TABLE_MAX_AGE_S:-}" 900)"
# The budget leaves out what the job used before the hook ran, its
# Runner.Worker's age (admit_job_age). A worker older than this is not taken
# for the job's own: 0 turns it off.
# shellcheck disable=SC2034  # used by job-started.sh after this file is sourced
ADMIT_JOB_AGE_MAX="$(admit_int "${FLEET_ADMIT_JOB_AGE_MAX_S:-}" 600)"
# Where the job's class is asked, next to /api/run-status by default: an empty
# FLEET_ADMIT_STATUS_URL (a host whose daemon is elsewhere) skips this too.
if [ -n "${FLEET_ADMIT_CLASS_URL+x}" ]; then
  ADMIT_CLASS_URL="$FLEET_ADMIT_CLASS_URL"
elif [ -n "${FLEET_ADMIT_STATUS_URL+x}" ]; then
  case "$FLEET_ADMIT_STATUS_URL" in
    '') ADMIT_CLASS_URL="" ;;
    */api/run-status) ADMIT_CLASS_URL="${FLEET_ADMIT_STATUS_URL%/api/run-status}/api/job-class" ;;
    *) ADMIT_CLASS_URL="http://127.0.0.1:${FLEET_PORT:-7878}/api/job-class" ;;
  esac
else
  ADMIT_CLASS_URL="http://127.0.0.1:${FLEET_PORT:-7878}/api/job-class"
fi

# The limit a log line reports: the total cap that is actually deciding.
if [ "$ADMIT_LANES" = enforce ]; then ADMIT_LOG_LIMIT="$ADMIT_TOTAL_MAX"; else ADMIT_LOG_LIMIT="$ADMIT_MAX"; fi

# SHORT JOBS FIRST (FLEET_ADMIT_ORDER). The heavy line is FIFO, so a job that
# runs 2 minutes waits behind every 25-minute job that arrived before it:
# 11-17..30, heavy jobs with a 90th-percentile run of 1.5-5 min waited 331 h
# on forge and ultra (CI speed plan S4). With this on, the next heavy slot goes
# to the waiting job with the shortest expected run, its median from
# /api/job-class (`p50Ms`, the same history the lanes use); a job with too
# few runs to say (or no answer) counts as long. Aging keeps long jobs moving:
# a job that has waited FLEET_ADMIT_ORDER_AGE_S (600) goes back to arrival
# order, ahead of every job that has not, so short jobs can only pass it
# during its first ten minutes. The priority label still comes first, and
# the light line stays FIFO.
#
# off      — arrival order, nothing asked or logged (the default).
# observe  — arrival order still decides; each heavy admission logs which
#            waiting job the policy would have picked (order_* fields).
# enforce  — the policy picks.
# Only the heavy line of enforced lanes has an order to change, so anything
# else turns it off.
case "${FLEET_ADMIT_ORDER:-off}" in
  observe) ADMIT_ORDER=observe ;;
  enforce) ADMIT_ORDER=enforce ;;
  *) ADMIT_ORDER=off ;;
esac
[ "$ADMIT_LANES" = enforce ] || ADMIT_ORDER=off
ADMIT_ORDER_AGE_S="$(admit_int "${FLEET_ADMIT_ORDER_AGE_S:-}" 600)"
# What "unknown" sorts as: longer than any job's median.
ADMIT_ORDER_UNKNOWN_S=9999999
# This job's expected run in whole seconds, empty when unknown; set by
# admit_classify when the order is on and the job waits in the heavy line.
ADMIT_EXPECTED_S=""
ADMIT_ORDER_CLASSIFIED=0
# Set by admit_order_pick: the waiter file name the policy picks (empty: no
# heavy waiter), whether it was picked for its age, and how many heavy
# waiters it chose among.
ADMIT_ORDER_PICK=""
ADMIT_ORDER_PICK_AGED=0
ADMIT_ORDER_WAITING=0
# Set by admit_order_view at an admission: the pick's log fields.
ADMIT_ORDER_VIEW=""

# PRIORITY LANE. ultra, 2026-11-05: 40-odd jobs queued, most of them PRs that
# parallel Claude sessions opened under the owner's account, and the owner's
# own PR waited behind them for hours. A job whose run belongs to a PR carrying
# FLEET_ADMIT_PRIORITY_LABEL (`priority`; `cockpit priority <repo> <pr>` adds
# it) goes to the head of its line: the next free slot in its lane is its, and
# every job without the label waits while it does. The limits themselves do
# not move: a priority job still waits for a free slot, it only waits first.
#
# Starvation guard: a job that has waited FLEET_ADMIT_PRIORITY_STARVE_MIN
# minutes (45; 0 = never) while a priority job was ahead of it stops yielding,
# by joining the priority line in its arrival order: being older than the
# priority job, it takes the next slot. It still waits for a free slot.
#
# The hook learns the label from the daemon (GET /api/job-priority, next to
# /api/run-status), which reads the run's PR and its labels with its own
# token; a job does not ask unless it has to wait, and asks again every
# FLEET_ADMIT_PRIORITY_CHECK_S while it does, so a label added to a PR whose
# job is already waiting takes effect within that. No daemon, no priority.
case "${FLEET_ADMIT_PRIORITY:-on}" in
  off | 0 | no | false) ADMIT_PRIORITY_ON=0 ;;
  *) ADMIT_PRIORITY_ON=1 ;;
esac
ADMIT_PRIORITY_LABEL="${FLEET_ADMIT_PRIORITY_LABEL:-priority}"
ADMIT_PRIORITY_STARVE_S=$(( 10#$(admit_int "${FLEET_ADMIT_PRIORITY_STARVE_MIN:-}" 45) * 60 ))
# In seconds, for the tests: a guard measured in minutes cannot be waited out.
ADMIT_PRIORITY_STARVE_S="$(admit_int "${FLEET_ADMIT_PRIORITY_STARVE_S:-}" "$ADMIT_PRIORITY_STARVE_S")"
ADMIT_PRIORITY_CHECK_S="$(admit_int "${FLEET_ADMIT_PRIORITY_CHECK_S:-}" 30)"
[ "$ADMIT_PRIORITY_CHECK_S" -lt 5 ] && ADMIT_PRIORITY_CHECK_S=5
ADMIT_PRIORITIES="$ADMIT_STATE/priority"
if [ -n "${FLEET_ADMIT_PRIORITY_URL+x}" ]; then
  ADMIT_PRIORITY_URL="$FLEET_ADMIT_PRIORITY_URL"
elif [ -n "${FLEET_ADMIT_STATUS_URL+x}" ]; then
  case "$FLEET_ADMIT_STATUS_URL" in
    '') ADMIT_PRIORITY_URL="" ;;
    */api/run-status) ADMIT_PRIORITY_URL="${FLEET_ADMIT_STATUS_URL%/api/run-status}/api/job-priority" ;;
    *) ADMIT_PRIORITY_URL="http://127.0.0.1:${FLEET_PORT:-7878}/api/job-priority" ;;
  esac
else
  ADMIT_PRIORITY_URL="http://127.0.0.1:${FLEET_PORT:-7878}/api/job-priority"
fi
# This job: "" (no priority), label (its PR carries the label) or starved
# (the guard above promoted it). ADMIT_PRIORITY_PR is the PR number.
ADMIT_PRIORITY=""
ADMIT_PRIORITY_PR=""
# Set by admit_priority_head: the waiter at the head of the priority line.
ADMIT_PRIORITY_HEAD=""
ADMIT_PRIORITY_HEAD_KIND=""
ADMIT_PRIORITY_HEAD_REPO=""
ADMIT_PRIORITY_HEAD_PR=""
ADMIT_PRIORITY_HEAD_SIM=0

# Set by admit_classify (job-started.sh) or read back from the slot
# (job-completed.sh). Empty while lanes are off.
ADMIT_LANE=""
ADMIT_LANE_SOURCE=""
# The lane policy's view of the current decision, for the log. VIEWED is 0 when
# it was not worked out (lanes off, or a poll that could not take the mutex).
ADMIT_HEAVY_BUSY=0
ADMIT_LIGHT_BUSY=0
ADMIT_LANE_BLOCKER=""
ADMIT_LANE_VIEWED=0
# observe: seconds into a hold at which the lanes would first have admitted.
ADMIT_LANE_WAIT=""

# Resolved by admit_resolve_owner when a slot is claimed. Declared here so the
# log line is well-formed for decisions taken before any claim, such as a hold.
ADMIT_OWNER_PID=""
ADMIT_OWNER_KIND=""

# Slot files are named after the runner, which comes from the job environment.
# Anything that is not a plain identifier is replaced rather than trusted — a
# name containing a slash would otherwise write outside the slots directory.
admit_key() {
  local raw="${RUNNER_NAME:-}"
  [ -n "$raw" ] || raw="${GITHUB_RUN_ID:-unknown}-${GITHUB_JOB:-job}"
  printf '%s' "$raw" | tr -c 'A-Za-z0-9._-' '_'
}

admit_now() { date +%s; }

admit_runner_matches() {
  local runner="$1" selected pattern
  local -a patterns
  selected="${FLEET_SIMULATOR_RUNNERS:-}"
  selected="${selected//,/ }"
  read -r -a patterns <<< "$selected"
  for pattern in "${patterns[@]}"; do
    # Entries are shell patterns, matching simulator-control.sh.
    # shellcheck disable=SC2254
    case "$runner" in
      $pattern) return 0 ;;
    esac
  done
  return 1
}

admit_is_simulator_job() {
  [ "$ADMIT_SIMULATOR_MAX" -gt 0 ] \
    && admit_runner_matches "${RUNNER_NAME:-}"
}

admit_simulator_blocked() {
  admit_is_simulator_job \
    && [ "${1:-0}" -ge "$ADMIT_SIMULATOR_MAX" ]
}

# Minimal JSON string escaping: backslash, double quote, and control characters,
# which is the whole set that can appear in a workflow or job name and break a
# line of NDJSON.
admit_json_str() {
  printf '%s' "${1:-}" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/[[:cntrl:]]//g'
}

# One NDJSON line per decision. A log file rather than a direct SQLite write:
# fleetd owns that database and holds it open in WAL mode, and a second writer
# appearing from inside a CI job is a race nobody wants to debug at 2am. fleetd
# ingests this file on its slow tick.
#
# Appends of a single short line are atomic with O_APPEND, which is what makes
# concurrent hooks safe here without a lock.
admit_log() {
  local event="$1" reason="${2:-}" waited="${3:-0}" busy="${4:-0}" ran="${5:-0}"
  mkdir -p "$(dirname "$ADMIT_LOG")" 2>/dev/null || return 0
  # owner_kind is 'worker' or 'fallback' and owner_pid is the process the slot is
  # keyed on. Both are named for what they hold: this once emitted the kind under
  # a key called "owner", which read as a PID everywhere downstream.
  # waited_s is time this job spent waiting for a slot; ran_s is how long a
  # released slot was occupied. Separate fields because they are separate
  # quantities — the release used to report its occupancy as a wait.
  printf '{"ts":%s%s,"event":"%s","mode":"%s","runner":"%s","repo":"%s","run":"%s","job":"%s","waited_s":%s,"ran_s":%s,"busy":%s,"limit":%s,"owner_kind":"%s","owner_pid":"%s","reason":"%s"%s%s}\n' \
    "$(admit_now)" "$(admit_trigger_json)" \
    "$(admit_json_str "$event")" \
    "$(admit_json_str "$ADMIT_MODE")" \
    "$(admit_json_str "${RUNNER_NAME:-}")" \
    "$(admit_json_str "${GITHUB_REPOSITORY:-}")" \
    "$(admit_json_str "${GITHUB_RUN_ID:-}")" \
    "$(admit_json_str "${GITHUB_JOB:-}")" \
    "${waited:-0}" "${ran:-0}" "${busy:-0}" "$ADMIT_LOG_LIMIT" \
    "$(admit_json_str "$ADMIT_OWNER_KIND")" \
    "$(admit_json_str "$ADMIT_OWNER_PID")" \
    "$(admit_json_str "$reason")" \
    "$(admit_priority_json)" \
    "$(admit_lane_json)$(admit_order_json)$(admit_budget_json)" \
    >> "$ADMIT_LOG" 2>/dev/null || true
}

# What started the job's workflow (pull_request, push, schedule,
# workflow_dispatch, ...), with its leading comma, or nothing outside a job.
# Lets slot-hours be split by trigger (CI speed plan S3).
admit_trigger_json() {
  [ -n "${GITHUB_EVENT_NAME:-}" ] || return 0
  printf ',"gh_event":"%s"' "$(admit_json_str "$GITHUB_EVENT_NAME")"
}

# The priority fields of a log line, with their leading comma, or nothing for
# a job without priority: the line is then exactly the one it always was.
# priority is label or starved, pr the PR number when the daemon named one.
admit_priority_json() {
  [ -n "$ADMIT_PRIORITY" ] || return 0
  printf ',"priority":"%s","pr":"%s"' \
    "$(admit_json_str "$ADMIT_PRIORITY")" "$(admit_json_str "$ADMIT_PRIORITY_PR")"
}

# The lane fields of a log line, with their leading comma, or nothing while
# lanes are off: an off host writes exactly the line it always has.
# lane_reason is the lane policy's own reason text. In enforce it is the hold's
# reason; in observe it is what the lanes would have said (empty: admit now).
admit_lane_json() {
  [ "$ADMIT_LANES" = off ] && return 0
  local would=null wait=null
  if [ "$ADMIT_LANE_VIEWED" = 1 ]; then
    if [ -n "$ADMIT_LANE_BLOCKER" ]; then would=true; else would=false; fi
  fi
  case "$ADMIT_LANE_WAIT" in '' | *[!0-9]*) ;; *) wait="$ADMIT_LANE_WAIT" ;; esac
  printf ',"lanes":"%s","lane":"%s","lane_source":"%s","heavy_busy":%s,"light_busy":%s,"heavy_limit":%s,"light_limit":%s,"total_limit":%s,"lane_would_hold":%s,"lane_wait_s":%s,"lane_reason":"%s"' \
    "$ADMIT_LANES" \
    "$(admit_json_str "$ADMIT_LANE")" \
    "$(admit_json_str "$ADMIT_LANE_SOURCE")" \
    "${ADMIT_HEAVY_BUSY:-0}" "${ADMIT_LIGHT_BUSY:-0}" \
    "$ADMIT_HEAVY_MAX" "$ADMIT_LIGHT_MAX" "$ADMIT_TOTAL_MAX" \
    "$would" "$wait" \
    "$(admit_json_str "$ADMIT_LANE_BLOCKER")"
}

# mkdir is the portable atomic test-and-set. macOS ships no flock(1), and this
# needs no dependency beyond coreutils behaviour that has been stable for
# decades.
#
# Returns non-zero when the mutex cannot be taken within ADMIT_MUTEX_TRIES.
# Enforce mode retries on the next poll tick instead of bypassing the limit;
# observe mode may still claim a slot without the lock so dry-run counts stay
# useful under burst contention.
admit_lock() {
  local tries=0 holder
  mkdir -p "$ADMIT_STATE" 2>/dev/null || return 1
  while ! mkdir "$ADMIT_MUTEX" 2>/dev/null; do
    holder="$(cat "$ADMIT_MUTEX/pid" 2>/dev/null)"
    if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
      rm -rf "$ADMIT_MUTEX" 2>/dev/null
      continue
    fi
    # A mutex with no readable pid file, or one held far longer than any
    # critical section here takes, is wreckage from a killed process.
    if [ -d "$ADMIT_MUTEX" ]; then
      local age
      age="$(admit_dir_age "$ADMIT_MUTEX")"
      if [ -n "$age" ] && [ "$age" -gt 60 ]; then
        rm -rf "$ADMIT_MUTEX" 2>/dev/null
        continue
      fi
    fi
    tries=$((tries + 1))
    [ "$tries" -ge "$ADMIT_MUTEX_TRIES" ] && return 1
    sleep 0.05
  done
  printf '%s' "$$" > "$ADMIT_MUTEX/pid" 2>/dev/null || true
  return 0
}

admit_unlock() { rm -rf "$ADMIT_MUTEX" 2>/dev/null || true; }

# Seconds since a path was last modified. stat's format flag differs between
# BSD and GNU; this host is macOS, so BSD form first with a GNU fallback so the
# scripts stay readable if they are ever run elsewhere.
admit_dir_age() {
  local mtime now
  mtime="$(stat -f %m "$1" 2>/dev/null || stat -c %Y "$1" 2>/dev/null)"
  [ -n "$mtime" ] || return 1
  now="$(admit_now)"
  printf '%s' "$((now - mtime))"
}

# Drops slots whose owning process is gone or whose age is implausible, then
# prints how many remain. Callers must hold the mutex.
admit_live_slots() {
  local n=0 f pid ts now
  mkdir -p "$ADMIT_SLOTS" 2>/dev/null || { printf '0'; return 0; }
  now="$(admit_now)"
  for f in "$ADMIT_SLOTS"/*; do
    [ -f "$f" ] || continue
    pid="$(sed -n 's/^pid=//p' "$f" 2>/dev/null | head -1)"
    ts="$(sed -n 's/^ts=//p' "$f" 2>/dev/null | head -1)"
    if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$f" 2>/dev/null
      continue
    fi
    if [ -n "$ts" ] && [ "$((now - ts))" -gt "$ADMIT_SLOT_TTL" ]; then
      rm -f "$f" 2>/dev/null
      continue
    fi
    n=$((n + 1))
  done
  printf '%s' "$n"
}

admit_live_simulator_slots() {
  local n=0 f runner
  [ "$ADMIT_SIMULATOR_MAX" -gt 0 ] || { printf '0'; return 0; }
  for f in "$ADMIT_SLOTS"/*; do
    [ -f "$f" ] || continue
    runner="$(sed -n 's/^runner=//p' "$f" 2>/dev/null | head -1)"
    [ -n "$runner" ] || runner="$(basename "$f")"
    admit_runner_matches "$runner" && n=$((n + 1))
  done
  printf '%s' "$n"
}

# A slot must be owned by a process that lives exactly as long as the job, so
# that PID liveness is a truthful answer to "is this job still running". The
# hook itself is the wrong choice — it exits the moment the job is admitted, and
# every slot would look stale to the next caller.
#
# Runner.Worker is the right owner: the runner spawns one per job and it lives
# until the job ends. It is found by walking up from this process rather than
# assuming it is the immediate parent, because assuming that fails SILENTLY and
# expensively. If the runner ever invokes hooks through an intermediate shell,
# the parent becomes a process that exits immediately, every slot is reaped as
# soon as it is written, the count is permanently zero, and admission control
# stops holding anything while still appearing to work.
#
# ADMIT_OWNER_KIND records which branch was taken so that degradation is
# visible in the log instead of being inferred from an absence of holds.
admit_resolve_owner() {
  local pid="$PPID" depth=0 cmd next
  while [ "$pid" -gt 1 ] && [ "$depth" -lt 12 ]; do
    cmd="$(ps -o command= -p "$pid" 2>/dev/null)"
    [ -n "$cmd" ] || break
    case "$cmd" in
      *Runner.Worker*)
        ADMIT_OWNER_PID="$pid"
        ADMIT_OWNER_KIND=worker
        return 0
        ;;
    esac
    next="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')"
    case "$next" in
      '' | *[!0-9]*) break ;;
    esac
    pid="$next"
    depth=$((depth + 1))
  done
  ADMIT_OWNER_PID="$PPID"
  ADMIT_OWNER_KIND=fallback
  return 0
}

# $2 = budget for a job the timeout budget let in over the limits: its slot
# says so (over=budget), which is how admit_budget_over_count finds it.
admit_claim_slot() {
  local key="$1" over="${2:-}"
  mkdir -p "$ADMIT_SLOTS" 2>/dev/null || return 1
  admit_resolve_owner
  printf 'pid=%s\nowner=%s\nts=%s\nrunner=%s\nrepo=%s\nrun=%s\njob=%s\nlane=%s\n%s' \
    "$ADMIT_OWNER_PID" "$ADMIT_OWNER_KIND" "$(admit_now)" \
    "${RUNNER_NAME:-}" \
    "${GITHUB_REPOSITORY:-}" "${GITHUB_RUN_ID:-}" "${GITHUB_JOB:-}" "$ADMIT_LANE" \
    "${over:+over=$over
}" \
    > "$ADMIT_SLOTS/$key" 2>/dev/null || return 1
  return 0
}

admit_free_slot() {
  rm -f "$ADMIT_SLOTS/$1" 2>/dev/null || true
}

# Waiting jobs use a separate FIFO from admitted slots. The timestamp and PID
# prefix gives every waiter a stable order even when several arrive in the same
# second; the hook PID makes abandoned entries safely reapable.
ADMIT_WAITER=""

admit_join_waiters() {
  local key="$1" stamp
  [ -n "$ADMIT_WAITER" ] && [ -f "$ADMIT_WAITER" ] && return 0
  mkdir -p "$ADMIT_WAITERS" 2>/dev/null || return 1
  stamp="$(printf '%020d-%010d' "$(admit_now)" "$$")"
  # With lanes on, the lane's line is in the name (after the fixed-width
  # stamp), so the lockless check can find the head of its own line from one
  # directory listing. The stamp still comes first: sorting by name is still
  # arrival order across every line.
  # With the order on, a heavy waiter's expected run follows its line, as
  # p<7 digits> (p9999999 = unknown), for the same reason: the policy picks
  # from one listing without opening a file per waiter.
  if [ "$ADMIT_LANES" = off ]; then
    ADMIT_WAITER="$ADMIT_WAITERS/$stamp-$key"
  elif [ "$ADMIT_ORDER_CLASSIFIED" = 1 ]; then
    ADMIT_WAITER="$ADMIT_WAITERS/$stamp-heavy-$(printf 'p%07d' "${ADMIT_EXPECTED_S:-$ADMIT_ORDER_UNKNOWN_S}")-$key"
  else
    ADMIT_WAITER="$ADMIT_WAITERS/$stamp-$(admit_lane_line "$ADMIT_LANE")-$key"
  fi
  printf 'pid=%s\nts=%s\nrunner=%s\nrepo=%s\nrun=%s\njob=%s\nlane=%s\nexpected=%s\n' \
    "$$" "$(admit_now)" "${RUNNER_NAME:-}" "${GITHUB_REPOSITORY:-}" \
    "${GITHUB_RUN_ID:-}" "${GITHUB_JOB:-}" "$ADMIT_LANE" "$ADMIT_EXPECTED_S" \
    > "$ADMIT_WAITER" 2>/dev/null || { ADMIT_WAITER=""; return 1; }
}

admit_leave_waiters() {
  if [ -n "$ADMIT_WAITER" ]; then
    rm -f "$ADMIT_PRIORITIES/${ADMIT_WAITER##*/}" 2>/dev/null
    rm -f "$ADMIT_WAITER" 2>/dev/null
  fi
  ADMIT_WAITER=""
}

admit_reap_waiters() {
  local f pid
  mkdir -p "$ADMIT_WAITERS" 2>/dev/null || return 0
  for f in "$ADMIT_WAITERS"/*; do
    [ -f "$f" ] || continue
    pid="$(sed -n 's/^pid=//p' "$f" 2>/dev/null | head -1)"
    if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$f" 2>/dev/null
    fi
  done
  # A priority mark outlives its waiter only when the hook was killed.
  [ -d "$ADMIT_PRIORITIES" ] || return 0
  for f in "$ADMIT_PRIORITIES"/*; do
    [ -f "$f" ] || continue
    [ -f "$ADMIT_WAITERS/${f##*/}" ] || rm -f "$f" 2>/dev/null
  done
  return 0
}

# ---------------------------------------------------------------------------
# Priority lane (see PRIORITY LANE above). A priority waiter keeps its waiter
# file, and so its place by arrival, and adds a mark of the same name under
# $ADMIT_PRIORITIES. The head of a line is the oldest live marked waiter in
# it when there is one, else the oldest waiter, as before. Like the lane
# functions these return 0 unless they are tests (bash -e, see Lanes below).
# ---------------------------------------------------------------------------

# Asks the daemon about this job's run. Prints the PR number (possibly empty)
# and returns 0 when the run's PR carries the label; 1 when it does not; 2
# when there is no answer (no URL, no curl, the daemon down or too old to know
# the route), which leaves the job's priority as it was.
admit_priority_from_daemon() {
  local repo="${GITHUB_REPOSITORY:-}" run="${GITHUB_RUN_ID:-}" body pr
  [ -n "$repo" ] && [ -n "$run" ] || return 2
  [ -n "$ADMIT_PRIORITY_URL" ] && command -v curl >/dev/null 2>&1 || return 2
  body="$(curl -fsS --max-time 3 -G "$ADMIT_PRIORITY_URL" \
    --data-urlencode "repo=$repo" --data-urlencode "run=$run" \
    --data-urlencode "label=$ADMIT_PRIORITY_LABEL" 2>/dev/null)" || return 2
  case "$body" in
    *'"priority":true'*) ;;
    *'"priority":false'*) return 1 ;;
    *) return 2 ;;
  esac
  pr="$(printf '%s' "$body" | sed -n 's/.*"pr":\([0-9][0-9]*\).*/\1/p' | head -1)"
  printf '%s' "$pr"
  return 0
}

# Writes ($1 = label or starved) or removes (no $1) this waiter's mark.
# Written aside and renamed (a dotfile, which no glob below lists), so a
# reader never sees half of one.
admit_priority_mark() {
  local kind="${1:-}" f tmp
  [ -n "$ADMIT_WAITER" ] || return 0
  f="$ADMIT_PRIORITIES/${ADMIT_WAITER##*/}"
  if [ -z "$kind" ]; then
    rm -f "$f" 2>/dev/null
    return 0
  fi
  mkdir -p "$ADMIT_PRIORITIES" 2>/dev/null || return 0
  tmp="$ADMIT_PRIORITIES/.mark-$$"
  if printf 'pid=%s\nkind=%s\nrepo=%s\npr=%s\nrunner=%s\n' \
    "$$" "$kind" "${GITHUB_REPOSITORY:-}" "$ADMIT_PRIORITY_PR" "${RUNNER_NAME:-}" \
    > "$tmp" 2>/dev/null; then
    mv -f "$tmp" "$f" 2>/dev/null || rm -f "$tmp" 2>/dev/null
  fi
  return 0
}

# Asks again whether this job is a priority job, and marks or unmarks it. A
# job the guard promoted stays promoted; one whose label was removed goes back
# to its place; no answer changes nothing.
admit_priority_refresh() {
  local pr="" rc=0
  [ "$ADMIT_PRIORITY_ON" = 1 ] && [ -n "$ADMIT_WAITER" ] || return 0
  pr="$(admit_priority_from_daemon)" || rc=$?
  if [ "$rc" -eq 0 ]; then
    ADMIT_PRIORITY=label
    ADMIT_PRIORITY_PR="$pr"
    admit_priority_mark label
  elif [ "$rc" -eq 1 ] && [ "$ADMIT_PRIORITY" = label ]; then
    ADMIT_PRIORITY=""
    ADMIT_PRIORITY_PR=""
    admit_priority_mark
  fi
  return 0
}

# Sets ADMIT_PRIORITY_HEAD (the waiter file at the head of the priority line,
# empty when no live waiter is marked) and its kind, repo, PR, and whether it
# is a Simulator job (ADMIT_PRIORITY_HEAD_SIM). $1 = heavy or light (that line
# only) or any; $2 = Simulator jobs running, to skip a Simulator job the
# Simulator limit holds, as the plain line does; empty skips nothing.
admit_priority_head() {
  local want="${1:-any}" simulator_busy="${2:-}" f name pid runner best="" mark
  ADMIT_PRIORITY_HEAD=""
  ADMIT_PRIORITY_HEAD_KIND=""
  ADMIT_PRIORITY_HEAD_REPO=""
  ADMIT_PRIORITY_HEAD_PR=""
  ADMIT_PRIORITY_HEAD_SIM=0
  [ "$ADMIT_PRIORITY_ON" = 1 ] && [ -d "$ADMIT_PRIORITIES" ] || return 0
  for f in "$ADMIT_PRIORITIES"/*; do
    [ -f "$f" ] || continue
    name="${f##*/}"
    [ -f "$ADMIT_WAITERS/$name" ] || continue
    if [ "$want" != any ]; then
      admit_waiter_line_of "$name"
      [ "$ADMIT_WAITER_LINE" = "$want" ] || continue
    fi
    pid="$(sed -n 's/^pid=//p' "$f" 2>/dev/null | head -1)"
    [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || continue
    if [ -n "$simulator_busy" ] && [ "$ADMIT_SIMULATOR_MAX" -gt 0 ] \
      && [ "$simulator_busy" -ge "$ADMIT_SIMULATOR_MAX" ]; then
      runner="$(sed -n 's/^runner=//p' "$f" 2>/dev/null | head -1)"
      admit_runner_matches "$runner" && continue
    fi
    if [ -z "$best" ] || [ "$name" \< "$best" ]; then best="$name"; fi
  done
  [ -n "$best" ] || return 0
  ADMIT_PRIORITY_HEAD="$ADMIT_WAITERS/$best"
  mark="$ADMIT_PRIORITIES/$best"
  ADMIT_PRIORITY_HEAD_KIND="$(sed -n 's/^kind=//p' "$mark" 2>/dev/null | head -1)"
  ADMIT_PRIORITY_HEAD_REPO="$(sed -n 's/^repo=//p' "$mark" 2>/dev/null | head -1)"
  ADMIT_PRIORITY_HEAD_PR="$(sed -n 's/^pr=//p' "$mark" 2>/dev/null | head -1)"
  if [ "$ADMIT_SIMULATOR_MAX" -gt 0 ]; then
    runner="$(sed -n 's/^runner=//p' "$mark" 2>/dev/null | head -1)"
    admit_runner_matches "$runner" && ADMIT_PRIORITY_HEAD_SIM=1
  fi
  return 0
}

# True when the last admit_priority_head found a labelled job ahead of this
# one: the one case where this job is held for priority rather than order. A
# promoted (starved) head is just an older job, and reads as one.
admit_yielding_to_priority() {
  [ -n "$ADMIT_PRIORITY_HEAD" ] \
    && [ "$ADMIT_PRIORITY_HEAD" != "$ADMIT_WAITER" ] \
    && [ "$ADMIT_PRIORITY_HEAD_KIND" = label ]
}

# The hold reason while yielding: "a priority PR is next: app#12". The dashboard
# shows it as "held: a priority PR is next: app#12".
admit_priority_reason() {
  local repo="${ADMIT_PRIORITY_HEAD_REPO##*/}"
  if [ -n "$ADMIT_PRIORITY_HEAD_PR" ]; then
    printf 'a priority PR is next: %s#%s' "${repo:-?}" "$ADMIT_PRIORITY_HEAD_PR"
  else
    printf 'a priority PR is next: %s' "${repo:-?}"
  fi
}

# True when the Runner.Worker this hook belongs to has exited. GitHub cancels a
# job whose timeout runs out at "Set up runner"; the worker goes, the hook is
# reparented to launchd, and admit_run_completed keeps answering "no" because
# the RUN is still in progress (other jobs, or a re-run). Such a hook used to
# wait forever, holding a place in the line for a job that no longer exists.
# Only a worker owner counts: a fallback owner is just the parent shell, and
# reading its exit as "the job is gone" would let a live job run unthrottled.
#
# The owner is resolved once, before the wait, into its own variables: the
# ADMIT_OWNER_* pair is what a log line reports as the owner of a claimed slot,
# and a hold claims nothing.
ADMIT_WAIT_OWNER_PID=""
ADMIT_WAIT_OWNER_KIND=""
admit_resolve_wait_owner() {
  admit_resolve_owner
  ADMIT_WAIT_OWNER_PID="$ADMIT_OWNER_PID"
  ADMIT_WAIT_OWNER_KIND="$ADMIT_OWNER_KIND"
  ADMIT_OWNER_PID=""
  ADMIT_OWNER_KIND=""
}

# The worker's own diagnostic log, the only place a cancel shows while this
# hook holds the job. Measured on runner-host 2026-10-07 (map-web run
# 37236945666): the worker logged "Cancellation/Shutdown message received"
# within a second of the cancel, but it runs this hook with "Force kill process
# on cancellation: False" and never signals it, and GitHub kept the run AND the
# job `in_progress` until it force-completed the job about four minutes later.
# So neither the daemon's run status nor `gh` can see a cancel sooner than
# that, and the held job kept its runner and its place in line all along.
# Resolved once from the worker's command line (<runner>/bin[.<version>]/
# Runner.Worker): one worker serves one job and writes one Worker_*.log, the
# newest in its runner's _diag by the time it starts this hook. When no log can
# be found the run-status poll below still applies.
#
# Only what the worker writes AFTER the hook starts counts, and only as the
# worker's own log line. Before running anything the worker dumps the whole job
# message into this log, commit messages included: a push whose message quoted
# the cancel line released every hook at once (this repo's CI, 2026-10-07).
ADMIT_WORKER_LOG=""
ADMIT_WORKER_LOG_FROM=0
admit_resolve_worker_log() {
  local cmd path
  ADMIT_WORKER_LOG=""
  ADMIT_WORKER_LOG_FROM=0
  [ "$ADMIT_WAIT_OWNER_KIND" = "worker" ] && [ -n "$ADMIT_WAIT_OWNER_PID" ] || return 1
  cmd="$(ps -o command= -p "$ADMIT_WAIT_OWNER_PID" 2>/dev/null)"
  case "$cmd" in */Runner.Worker*) ;; *) return 1 ;; esac
  # The last absolute path before /Runner.Worker: production starts the binary
  # directly, but an interpreter may come first ("/bin/bash /x/Runner.Worker").
  path="${cmd%%/Runner.Worker*}"
  case "$path" in *" /"*) path="/${path##* /}" ;; esac
  ADMIT_WORKER_LOG="$(ls -1t "$(dirname "$path")/_diag"/Worker_*.log 2>/dev/null | head -1)"
  [ -n "$ADMIT_WORKER_LOG" ] || return 1
  ADMIT_WORKER_LOG_FROM="$(wc -c < "$ADMIT_WORKER_LOG" 2>/dev/null | tr -d ' ')"
  case "$ADMIT_WORKER_LOG_FROM" in '' | *[!0-9]*) ADMIT_WORKER_LOG="" ; return 1 ;; esac
}

admit_worker_cancelled() {
  [ -n "$ADMIT_WORKER_LOG" ] || return 1
  tail -c +"$((ADMIT_WORKER_LOG_FROM + 1))" "$ADMIT_WORKER_LOG" 2>/dev/null \
    | grep -q '^\[[^]]* INFO Worker] Cancellation/Shutdown message received'
}

admit_owner_gone() {
  [ "$ADMIT_WAIT_OWNER_KIND" = "worker" ] || return 1
  [ -n "$ADMIT_WAIT_OWNER_PID" ] || return 1
  ! kill -0 "$ADMIT_WAIT_OWNER_PID" 2>/dev/null
}

admit_waiter_is_first_eligible() {
  local simulator_busy="$1" f first="" runner
  [ -n "$ADMIT_WAITER" ] || return 1
  admit_reap_waiters
  admit_priority_head any "$simulator_busy"
  if [ -n "$ADMIT_PRIORITY_HEAD" ]; then
    [ "$ADMIT_PRIORITY_HEAD" = "$ADMIT_WAITER" ]
    return
  fi
  for f in "$ADMIT_WAITERS"/*; do
    [ -f "$f" ] || continue
    runner="$(sed -n 's/^runner=//p' "$f" 2>/dev/null | head -1)"
    if [ "$ADMIT_SIMULATOR_MAX" -gt 0 ] \
      && admit_runner_matches "$runner" \
      && [ "$simulator_busy" -ge "$ADMIT_SIMULATOR_MAX" ]; then
      # Do not let a Simulator job waiting on the Simulator-specific limit
      # block an unrelated job from using otherwise-free host capacity.
      continue
    fi
    if [ -z "$first" ] || [ "$(basename "$f")" \< "$(basename "$first")" ]; then
      first="$f"
    fi
  done
  [ "$first" = "$ADMIT_WAITER" ]
}

# True when this job already has its place in the queue and a live waiter that
# could take the next slot stands ahead of it. Checked WITHOUT the mutex, and
# that is the point: only the oldest waiter can be admitted, so a later one has
# nothing to decide under the lock. When every waiter polled through the mutex,
# each critical section cost a sed, a kill and a ps per waiter, the lock was
# never free, and the oldest waiter won it about once in N tries — on a loaded
# host with 40 waiters, nothing was admitted for a day while every slot sat
# empty (2026-10-03/04, logged as `held` with an empty reason). A stale read
# here costs one poll: anything it cannot vouch for (no queue place, a dead
# head, a Simulator job at the head, which the locked check may skip past)
# falls through to the locked path, which reaps and decides as before.
admit_waiting_behind_older() {
  local first pid runner
  [ -n "$ADMIT_WAITER" ] && [ -f "$ADMIT_WAITER" ] || return 1
  # A marked waiter ahead of this one; a Simulator job at the head goes to
  # the locked check, which may skip past it.
  admit_priority_head any
  if [ -n "$ADMIT_PRIORITY_HEAD" ]; then
    [ "$ADMIT_PRIORITY_HEAD" = "$ADMIT_WAITER" ] && return 1
    [ "$ADMIT_PRIORITY_HEAD_SIM" = 1 ] && return 1
    return 0
  fi
  first="$(LC_ALL=C ls -1 "$ADMIT_WAITERS" 2>/dev/null | head -1)"
  [ -n "$first" ] || return 1
  [ "$ADMIT_WAITERS/$first" = "$ADMIT_WAITER" ] && return 1
  pid="$(sed -n 's/^pid=//p' "$ADMIT_WAITERS/$first" 2>/dev/null | head -1)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || return 1
  if [ "$ADMIT_SIMULATOR_MAX" -gt 0 ]; then
    runner="$(sed -n 's/^runner=//p' "$ADMIT_WAITERS/$first" 2>/dev/null | head -1)"
    admit_runner_matches "$runner" && return 1
  fi
  return 0
}

# ---------------------------------------------------------------------------
# Lanes (FLEET_ADMIT_LANES). Every function here returns 0 unless it is a test
# used in a condition: the runner runs this hook under `bash -e`, and a failed
# command substitution there would exit the hook, whose EXIT trap then admits
# the job without a slot.
# ---------------------------------------------------------------------------

# The waiting line a lane belongs to. A simulator job waits in the heavy line,
# because it takes a heavy slot as well as a Simulator one.
admit_lane_line() {
  case "${1:-}" in
    light) printf 'light' ;;
    *) printf 'heavy' ;;
  esac
}

# Sets ADMIT_WAITER_LINE from a waiter file's name: <20-digit ts>-<10-digit
# pid>-<line>-<runner>. A name from before lanes (no line) reads as heavy, the
# safe side, and so does anything else unexpected.
ADMIT_WAITER_LINE=""
admit_waiter_line_of() {
  local rest="${1:32}"
  case "${rest%%-*}" in
    light) ADMIT_WAITER_LINE=light ;;
    *) ADMIT_WAITER_LINE=heavy ;;
  esac
  return 0
}

# True when this job matches one of a space- (or comma-) separated list of
# `repo:job` shell patterns. The job is GITHUB_JOB, the id (YAML key) of the
# job that runs, which inside a reusable workflow is that workflow's own key
# (`test`, not `ios / test`). The repo may be written with or without its
# owner: `acme/app:test`, `app:test`, `*:e2e` and `site:*` all work.
# $2 picks which of the list's patterns count: exact (no glob character
# anywhere, so it names one repo's one job), wild (the rest), or all (default).
admit_job_matches() {
  local list="${1:-}" which="${2:-all}" pattern full short
  local -a patterns
  [ -n "$list" ] || return 1
  full="${GITHUB_REPOSITORY:-}:${GITHUB_JOB:-}"
  short="${GITHUB_REPOSITORY##*/}:${GITHUB_JOB:-}"
  list="${list//,/ }"
  read -r -a patterns <<< "$list"
  for pattern in "${patterns[@]}"; do
    case "$which:$pattern" in
      exact:*[*?[]*) continue ;;
      wild:*[*?[]*) ;;
      wild:*) continue ;;
    esac
    # shellcheck disable=SC2254
    case "$full" in $pattern) return 0 ;; esac
    # shellcheck disable=SC2254
    case "$short" in $pattern) return 0 ;; esac
  done
  return 1
}

# The dashboard's class for this repo:job (light, heavy or unknown), from its
# own history of how long the job runs, and that history's median run in whole
# seconds (empty when there is none); cached for ADMIT_CLASS_TTL seconds in
# the state directory. Sets ADMIT_DAEMON_CLASS and ADMIT_DAEMON_P50_S, both
# empty with a non-zero return when there is no answer: no URL, no curl, or
# the daemon is down or too old to know the route.
ADMIT_DAEMON_CLASS=""
ADMIT_DAEMON_P50_S=""
# The job's timeout-minutes in seconds and its runs' 90th percentile in whole
# seconds, for the timeout budget; empty when the daemon does not know them.
ADMIT_DAEMON_TIMEOUT_S=""
ADMIT_DAEMON_P90_S=""
# 1 when the answer is a cached one past ADMIT_CLASS_TTL, read because the
# daemon did not answer (ADMIT_CLASS_STALE).
ADMIT_DAEMON_STALE=0
# When this hook last asked the daemon and got nothing: until
# ADMIT_CLASS_RETRY has passed it does not ask again, so a stalled daemon
# costs a job's start one 3 s timeout rather than one per caller.
ADMIT_DAEMON_FAILED_AT=""

# Reads the cached answer in $1 into ADMIT_DAEMON_*, when it is younger than
# $2 seconds and was written with the median and the timeout (an answer from
# before those were kept is asked again, so a known job is never read as
# unknown for a whole TTL). Non-zero otherwise.
admit_daemon_cache_read() {
  local file="$1" max_age="$2" ts cls p50 p90 timeout
  [ -f "$file" ] && grep -q '^p50=' "$file" 2>/dev/null && grep -q '^timeout=' "$file" 2>/dev/null || return 1
  ts="$(sed -n 's/^ts=//p' "$file" 2>/dev/null | head -1)"
  cls="$(sed -n 's/^class=//p' "$file" 2>/dev/null | head -1)"
  case "$ts" in '' | *[!0-9]*) return 1 ;; esac
  case "$cls" in light | heavy | unknown) ;; *) return 1 ;; esac
  [ $(($(admit_now) - ts)) -lt "$max_age" ] || return 1
  p50="$(sed -n 's/^p50=//p' "$file" 2>/dev/null | head -1)"
  p90="$(sed -n 's/^p90=//p' "$file" 2>/dev/null | head -1)"
  timeout="$(sed -n 's/^timeout=//p' "$file" 2>/dev/null | head -1)"
  ADMIT_DAEMON_CLASS="$cls"
  case "$p50" in '' | *[!0-9]*) ;; *) ADMIT_DAEMON_P50_S="$p50" ;; esac
  case "$p90" in '' | *[!0-9]*) ;; *) ADMIT_DAEMON_P90_S="$p90" ;; esac
  case "$timeout" in '' | *[!0-9]*) ;; *) ADMIT_DAEMON_TIMEOUT_S="$timeout" ;; esac
  return 0
}

# Reads this job's row from fleetd's job table into ADMIT_DAEMON_*, when the
# table is younger than $1 seconds and was drawn at this host's light/heavy
# line. The row for the job's workflow file, else the row without one (as the
# route answers). Keys are the cache key ($2) and the key without a workflow
# file ($3), lowercased. Non-zero otherwise.
admit_daemon_table_read() {
  local max_age="$1" key nowf head ts short row cls p50 p90 timeout
  key="$(printf '%s' "$2" | tr 'A-Z' 'a-z')"
  nowf="$(printf '%s' "$3" | tr 'A-Z' 'a-z')"
  [ -f "$ADMIT_CLASS_TABLE" ] || return 1
  IFS= read -r head < "$ADMIT_CLASS_TABLE" 2>/dev/null || return 1
  ts="$(printf '%s' "$head" | sed -n 's/^# ts=\([0-9][0-9]*\).*/\1/p')"
  case "$ts" in '' | *[!0-9]*) return 1 ;; esac
  [ $(($(admit_now) - ts)) -lt "$max_age" ] || return 1
  short="$(printf '%s' "$head" | sed -n 's/.* short=\([0-9][0-9]*\).*/\1/p')"
  [ -z "$short" ] || [ "$short" = "$ADMIT_SHORT_JOB_S" ] || return 1
  # `|` between fields: `read` with a tab IFS would merge empty fields.
  row="$(awk -F '\t' -v k="$key" -v k0="$nowf" '
    $1 == k { printf "%s|%s|%s|%s\n", $2, $3, $4, $5; found = 1; exit }
    $1 == k0 && alt == "" { alt = $2 "|" $3 "|" $4 "|" $5 }
    END { if (!found && alt != "") print alt }' "$ADMIT_CLASS_TABLE" 2>/dev/null)"
  [ -n "$row" ] || return 1
  IFS='|' read -r cls p50 p90 timeout <<< "$row"
  case "$cls" in light | heavy | unknown) ;; *) return 1 ;; esac
  ADMIT_DAEMON_CLASS="$cls"
  case "$p50" in '' | *[!0-9]*) ;; *) ADMIT_DAEMON_P50_S="$p50" ;; esac
  case "$p90" in '' | *[!0-9]*) ;; *) ADMIT_DAEMON_P90_S="$p90" ;; esac
  case "$timeout" in '' | *[!0-9]*) ;; *) ADMIT_DAEMON_TIMEOUT_S="$timeout" ;; esac
  return 0
}

admit_daemon_class() {
  local repo="${GITHUB_REPOSITORY:-}" job="${GITHUB_JOB:-}" key nowf file now cls p50 p90 timeout body tmp wf
  ADMIT_DAEMON_CLASS=""
  ADMIT_DAEMON_P50_S=""
  ADMIT_DAEMON_TIMEOUT_S=""
  ADMIT_DAEMON_P90_S=""
  ADMIT_DAEMON_STALE=0
  [ -n "$repo" ] && [ -n "$job" ] || return 1
  # The workflow the job runs under, so the daemon can tell two workflows'
  # jobs of one id apart for the timeout (part of the cache key for that).
  wf="${GITHUB_WORKFLOW_REF:-}"
  wf="${wf%%@*}"
  key="$(printf '%s__%s__%s' "$repo" "$job" "${wf##*/}" | tr -c 'A-Za-z0-9._-' '_')"
  nowf="$(printf '%s__%s__' "$repo" "$job" | tr -c 'A-Za-z0-9._-' '_')"
  file="$ADMIT_CLASSES/$key"
  now="$(admit_now)"
  admit_daemon_cache_read "$file" "$ADMIT_CLASS_TTL" && return 0
  admit_daemon_table_read "$ADMIT_CLASS_TABLE_TTL" "$key" "$nowf" && return 0
  if [ -z "$ADMIT_CLASS_URL" ] || ! command -v curl >/dev/null 2>&1; then
    if admit_daemon_table_read "$ADMIT_CLASS_STALE" "$key" "$nowf"; then
      ADMIT_DAEMON_STALE=1
      return 0
    fi
    return 1
  fi
  # No answer: an older cached one, or nothing.
  body=""
  if [ -z "$ADMIT_DAEMON_FAILED_AT" ] || [ $((now - ADMIT_DAEMON_FAILED_AT)) -ge "$ADMIT_CLASS_RETRY" ]; then
    ADMIT_DAEMON_FAILED_AT="$now"
    body="$(curl -fsS --max-time 3 -G "$ADMIT_CLASS_URL" \
      --data-urlencode "repo=$repo" --data-urlencode "job=$job" \
      --data-urlencode "short_s=$ADMIT_SHORT_JOB_S" \
      --data-urlencode "workflow=${GITHUB_WORKFLOW_REF:-}" 2>/dev/null)" || body=""
  fi
  cls="$(printf '%s' "$body" | sed -n 's/.*"class":"\([a-z]*\)".*/\1/p' | head -1)"
  case "$cls" in
    light | heavy | unknown) ADMIT_DAEMON_FAILED_AT="" ;;
    *)
      # The table first: fleetd rewrites it every 5 minutes, so it is
      # usually newer than this job's own cached answer.
      if admit_daemon_table_read "$ADMIT_CLASS_STALE" "$key" "$nowf" \
        || admit_daemon_cache_read "$file" "$ADMIT_CLASS_STALE"; then
        ADMIT_DAEMON_STALE=1
        return 0
      fi
      return 1
      ;;
  esac
  # p50Ms rounded up to whole seconds; null (no runs) stays empty.
  p50="$(printf '%s' "$body" | sed -n 's/.*"p50Ms":\([0-9][0-9]*\).*/\1/p' | head -1)"
  case "$p50" in
    '' | *[!0-9]*) p50="" ;;
    *) [ "${#p50}" -le 12 ] && p50=$(((10#$p50 + 999) / 1000)) || p50="" ;;
  esac
  p90="$(printf '%s' "$body" | sed -n 's/.*"p90Ms":\([0-9][0-9]*\).*/\1/p' | head -1)"
  case "$p90" in
    '' | *[!0-9]*) p90="" ;;
    *) [ "${#p90}" -le 12 ] && p90=$(((10#$p90 + 999) / 1000)) || p90="" ;;
  esac
  # timeoutS: whole seconds already; null (or a daemon without it) stays empty.
  timeout="$(printf '%s' "$body" | sed -n 's/.*"timeoutS":\([0-9][0-9]*\).*/\1/p' | head -1)"
  case "$timeout" in
    '' | *[!0-9]*) timeout="" ;;
    *) [ "${#timeout}" -le 9 ] && timeout=$((10#$timeout)) || timeout="" ;;
  esac
  # Written aside and renamed, so a concurrent reader never sees half a file.
  mkdir -p "$ADMIT_CLASSES" 2>/dev/null || true
  tmp="$file.$$"
  if printf 'class=%s\nts=%s\np50=%s\np90=%s\ntimeout=%s\n' "$cls" "$now" "$p50" "$p90" "$timeout" > "$tmp" 2>/dev/null; then
    mv -f "$tmp" "$file" 2>/dev/null || rm -f "$tmp" 2>/dev/null
  fi
  ADMIT_DAEMON_CLASS="$cls"
  ADMIT_DAEMON_P50_S="$p50"
  ADMIT_DAEMON_P90_S="$p90"
  ADMIT_DAEMON_TIMEOUT_S="$timeout"
  return 0
}

# ---------------------------------------------------------------------------
# The timeout budget (THE TIMEOUT BUDGET above). Like the lane functions these
# return 0 unless they are tests.
# ---------------------------------------------------------------------------

# Sets ADMIT_BUDGET_S, how long this job may be held (empty: no budget), and
# ADMIT_JOB_TIMEOUT_S and ADMIT_BUDGET_RUN_S, what it was worked out from.
# Network (the daemon, cached), so called once, outside the mutex, when the
# job first has to wait. The run planned for is the job's p90; with too few
# runs to have one, its median and a half; with no history at all, half the
# timeout.
ADMIT_BUDGET_S=""
ADMIT_JOB_TIMEOUT_S=""
ADMIT_BUDGET_RUN_S=""
# shellcheck disable=SC2034  # job-started.sh logs budget-spent once with it
ADMIT_BUDGET_LOGGED=0
admit_budget_init() {
  local t run b
  ADMIT_BUDGET_S=""
  ADMIT_JOB_TIMEOUT_S=""
  ADMIT_BUDGET_RUN_S=""
  [ "$ADMIT_BUDGET" = off ] && return 0
  [ -n "$ADMIT_DAEMON_CLASS" ] || admit_daemon_class || return 0
  t="$ADMIT_DAEMON_TIMEOUT_S"
  case "$t" in '' | *[!0-9]*) return 0 ;; esac
  run="$ADMIT_DAEMON_P90_S"
  case "$run" in '' | *[!0-9]*) run="" ;; esac
  if [ -z "$run" ]; then
    case "$ADMIT_DAEMON_P50_S" in
      '' | *[!0-9]*) run=$((t / 2)) ;;
      *) run=$((ADMIT_DAEMON_P50_S * 3 / 2)) ;;
    esac
  fi
  ADMIT_JOB_TIMEOUT_S="$t"
  ADMIT_BUDGET_RUN_S="$run"
  # Less what the job had used before the hold began (ADMIT_JOB_AGE_S, set by
  # job-started.sh), so the budget is the wait it can still afford.
  b=$((t - run - ADMIT_BUDGET_SLACK - ${ADMIT_JOB_AGE_S:-0}))
  [ "$b" -ge "$ADMIT_BUDGET_MIN" ] && ADMIT_BUDGET_S="$b"
  return 0
}

# Jobs running past the limits on their timeout budget now, as this job's
# limits see it: the slots marked over=budget, but never more than the job's
# lane (or the host) is over its limit at this moment. $1 = the live slot
# count; callers hold the mutex, after admit_decide has counted the lanes.
# A slot keeps its mark for the whole run, and once the jobs it went in beside
# have finished it is inside the limit. Counting the marks alone held agents'
# two `python` jobs on forge 2026-12-12 (run 48988873973) 200 s past their
# budget: northwind's web, let in on its budget at 17:20, was still counted at
# 18:27 with the heavy lane one job over its limit, not two, and
# timeout-minutes ended both jobs seconds after they went in.
admit_budget_over_count() {
  local busy="${1:-0}" n excess over
  n="$(grep -l '^over=budget$' "$ADMIT_SLOTS"/* 2>/dev/null | wc -l | tr -d ' ')"
  case "$n" in '' | *[!0-9]*) n=0 ;; esac
  case "$busy" in '' | *[!0-9]*) busy=0 ;; esac
  if [ "$ADMIT_LANES" = enforce ]; then
    if [ "$ADMIT_LANE" = light ]; then
      excess=$((${ADMIT_LIGHT_BUSY:-0} - ADMIT_LIGHT_MAX))
    else
      excess=$((${ADMIT_HEAVY_BUSY:-0} - ADMIT_HEAVY_MAX))
    fi
    over=$((busy - ADMIT_TOTAL_MAX))
    [ "$over" -gt "$excess" ] && excess="$over"
  else
    excess=$((busy - ADMIT_MAX))
  fi
  [ "$excess" -lt 0 ] && excess=0
  [ "$n" -gt "$excess" ] && n="$excess"
  printf '%s' "$n"
}

# While a held job has no answer from the daemon at all (its lane is the
# fallback, or the budget has no timeout to start from), it asks again every
# ADMIT_CLASS_RETRY seconds; $1 = how long it has waited. With an answer it
# sets the budget, and a job the fallback put in the heavy lane that the
# answer says is light moves to the light lane: returns 0 then, and the
# caller leaves its line so it joins the light one.
ADMIT_DAEMON_RETRY_AT=""
admit_daemon_retry() {
  local waited="${1:-0}"
  if [ "$ADMIT_LANE_SOURCE" != fallback ]; then
    [ "$ADMIT_BUDGET" != off ] && [ -z "$ADMIT_JOB_TIMEOUT_S" ] && [ -z "$ADMIT_DAEMON_CLASS" ] || return 1
  fi
  if [ -n "$ADMIT_DAEMON_RETRY_AT" ] && [ $((waited - ADMIT_DAEMON_RETRY_AT)) -lt "$ADMIT_CLASS_RETRY" ]; then
    return 1
  fi
  ADMIT_DAEMON_RETRY_AT="$waited"
  [ -n "$ADMIT_DAEMON_CLASS" ] || admit_daemon_class || return 1
  [ -n "$ADMIT_JOB_TIMEOUT_S" ] || admit_budget_init
  [ "$ADMIT_LANE_SOURCE" = fallback ] || return 1
  admit_lane_from_daemon
  [ "$ADMIT_LANE" = light ] || return 1
  # Out of the heavy line: no expected run in its name, no order fields.
  ADMIT_ORDER_CLASSIFIED=0
  ADMIT_EXPECTED_S=""
  return 0
}

# How long the job had already run when this hook started, in seconds: the
# age of its Runner.Worker ($1, the pid), whose job's timeout-minutes started
# with it. 0 when there is no worker to ask. "Set up job" and the hooks before
# this one count against the timeout as the hold does.
admit_job_age() {
  local pid="${1:-}" et d=0 h=0 m=0 sec=0 rest
  case "$pid" in '' | *[!0-9]*) printf '0'; return 0 ;; esac
  et="$(ps -o etime= -p "$pid" 2>/dev/null | tr -d ' ')"
  # [[dd-]hh:]mm:ss
  case "$et" in
    *-*) d="${et%%-*}"; rest="${et#*-}" ;;
    *) rest="$et" ;;
  esac
  case "$rest" in
    *:*:*) h="${rest%%:*}"; rest="${rest#*:}" ;;
  esac
  case "$rest" in
    *:*) m="${rest%%:*}"; sec="${rest#*:}" ;;
    *) printf '0'; return 0 ;;
  esac
  case "$d$h$m$sec" in '' | *[!0-9]*) printf '0'; return 0 ;; esac
  printf '%s' $((10#$d * 86400 + 10#$h * 3600 + 10#$m * 60 + 10#$sec))
}

# What would still hold a job whose budget is spent: the disk floors and the
# memory hold, which the budget never overrides. Empty: let it in.
admit_budget_host_blocker() {
  local r
  r="$(admit_disk_blocker)"
  [ -n "$r" ] || r="$(admit_memory_blocker)"
  printf '%s' "$r"
}

# The budget fields of a log line, with their leading comma, or nothing for a
# job whose timeout is unknown: the line is then exactly the one it was.
ADMIT_BUDGET_OVER=0
admit_budget_json() {
  [ -n "$ADMIT_JOB_TIMEOUT_S" ] || return 0
  printf ',"job_timeout_s":%s,"budget_s":%s,"budget_run_s":%s' \
    "$ADMIT_JOB_TIMEOUT_S" "${ADMIT_BUDGET_S:-null}" "${ADMIT_BUDGET_RUN_S:-null}"
  [ "$ADMIT_BUDGET_OVER" = 1 ] && printf ',"over":"budget"'
  return 0
}

# The class alone, printed; non-zero with no answer.
admit_class_from_daemon() {
  admit_daemon_class || return 1
  printf '%s' "$ADMIT_DAEMON_CLASS"
}

# Sets ADMIT_LANE and ADMIT_LANE_SOURCE. In order, first match wins:
#   1. the Simulator runner rule;
#   2. an exact FLEET_ADMIT_HEAVY_PATTERNS entry (no glob character: one
#      repo's one job), then an exact FLEET_ADMIT_LIGHT_PATTERNS entry;
#   3. the wildcard FLEET_ADMIT_HEAVY_PATTERNS entries, then the wildcard
#      FLEET_ADMIT_LIGHT_PATTERNS entries;
#   4. the dashboard's history.
# Step 2 exists because the heavy list is wildcards by job id (`*:test`) and
# the light list pins measured-short jobs by name (`notice-board:test`, a
# 30-second suite): with heavy first, a pin on any job a wildcard also matched
# did nothing (CI speed plan S1, 2026-12-01). Two exact entries for the same
# job keep the old order, heavy first. Anything it cannot place is heavy,
# because a heavy job let into the light lane is what overloads the host, and
# a light job in the heavy lane only waits a little longer.
admit_classify() {
  ADMIT_DAEMON_CLASS=""
  ADMIT_DAEMON_P50_S=""
  admit_classify_lane
  admit_classify_expected
  return 0
}

admit_classify_lane() {
  local cls=""
  ADMIT_LANE=""
  ADMIT_LANE_SOURCE=""
  [ "$ADMIT_LANES" = off ] && return 0
  if admit_is_simulator_job; then
    ADMIT_LANE=simulator
    ADMIT_LANE_SOURCE=runner
    return 0
  fi
  if admit_job_matches "${FLEET_ADMIT_HEAVY_PATTERNS:-}" exact; then
    ADMIT_LANE=heavy
    ADMIT_LANE_SOURCE=pattern
    return 0
  fi
  if admit_job_matches "${FLEET_ADMIT_LIGHT_PATTERNS:-}" exact; then
    ADMIT_LANE=light
    ADMIT_LANE_SOURCE=pattern
    return 0
  fi
  if admit_job_matches "${FLEET_ADMIT_HEAVY_PATTERNS:-}" wild; then
    ADMIT_LANE=heavy
    ADMIT_LANE_SOURCE=pattern
    return 0
  fi
  if admit_job_matches "${FLEET_ADMIT_LIGHT_PATTERNS:-}" wild; then
    ADMIT_LANE=light
    ADMIT_LANE_SOURCE=pattern
    return 0
  fi
  admit_daemon_class || true
  admit_lane_from_daemon
  return 0
}

# The lane the daemon's answer (ADMIT_DAEMON_CLASS) gives: `history`, or
# `stale` for a cached answer read because the daemon did not answer (the lane
# is the same; the source says the daemon was not there), `unknown` for a job
# with too few runs, `fallback` for no answer at all. Anything it cannot place
# is heavy (see admit_classify).
admit_lane_from_daemon() {
  local src=history
  [ "$ADMIT_DAEMON_STALE" = 1 ] && src=stale
  case "$ADMIT_DAEMON_CLASS" in
    light) ADMIT_LANE=light ; ADMIT_LANE_SOURCE="$src" ;;
    heavy) ADMIT_LANE=heavy ; ADMIT_LANE_SOURCE="$src" ;;
    unknown) ADMIT_LANE=heavy ; ADMIT_LANE_SOURCE=unknown ;;
    *) ADMIT_LANE=heavy ; ADMIT_LANE_SOURCE=fallback ;;
  esac
  return 0
}

# Sets ADMIT_EXPECTED_S, this job's median run in whole seconds, when the
# order is on and the job waits in the heavy line (heavy or simulator). A job
# a pattern placed has not asked the daemon yet, so it asks now (cached like
# the class). Empty, which sorts as long, while the daemon knows too few runs
# (class unknown) or does not answer.
admit_classify_expected() {
  ADMIT_EXPECTED_S=""
  ADMIT_ORDER_CLASSIFIED=0
  [ "$ADMIT_ORDER" != off ] || return 0
  case "$ADMIT_LANE" in heavy | simulator) ;; *) return 0 ;; esac
  ADMIT_ORDER_CLASSIFIED=1
  [ -n "$ADMIT_DAEMON_CLASS" ] || admit_daemon_class || return 0
  case "$ADMIT_DAEMON_CLASS" in light | heavy) ;; *) return 0 ;; esac
  case "$ADMIT_DAEMON_P50_S" in '' | *[!0-9]*) return 0 ;; esac
  ADMIT_EXPECTED_S="$ADMIT_DAEMON_P50_S"
  [ "$ADMIT_EXPECTED_S" -lt "$ADMIT_ORDER_UNKNOWN_S" ] || ADMIT_EXPECTED_S=""
  return 0
}

# ---------------------------------------------------------------------------
# Short jobs first (FLEET_ADMIT_ORDER, see SHORT JOBS FIRST above). Like the
# lane functions these return 0 unless they are tests.
# ---------------------------------------------------------------------------

# Sets ADMIT_WAITER_EXPECTED from a heavy waiter file's name,
# <ts>-<pid>-heavy-p<7 digits>-<runner>: the job's expected run in seconds, or
# ADMIT_ORDER_UNKNOWN_S for p9999999 and for a name without the field (written
# while the order was off, or by an older hook).
ADMIT_WAITER_EXPECTED=0
admit_waiter_expected_of() {
  local rest="${1:32}" token
  token="${rest#heavy-}"
  case "$token" in
    p[0-9][0-9][0-9][0-9][0-9][0-9][0-9]-*) ADMIT_WAITER_EXPECTED=$((10#${token:1:7})) ;;
    *) ADMIT_WAITER_EXPECTED="$ADMIT_ORDER_UNKNOWN_S" ;;
  esac
  return 0
}

# The policy's pick among the heavy line's waiters, from one directory
# listing (names only, sorted, so oldest first). Sets ADMIT_ORDER_PICK (a
# waiter file name, empty when no heavy job waits), ADMIT_ORDER_PICK_AGED and
# ADMIT_ORDER_WAITING:
#   - the oldest waiter that has waited ADMIT_ORDER_AGE_S or more, if any;
#   - else the one with the shortest expected run, the older on a tie.
# $1 = Simulator jobs running, to skip a Simulator job the Simulator limit
# holds, as the FIFO does (this reads that waiter's file); empty skips nothing
# and reads no file, for the lockless check. Liveness is the caller's: under
# the mutex the waiters were just reaped, and the lockless check tests the
# pick's pid before trusting it.
admit_order_pick() {
  local simulator_busy="${1:-}" now name stamp best="" best_exp=0 aged="" runner
  ADMIT_ORDER_PICK=""
  ADMIT_ORDER_PICK_AGED=0
  ADMIT_ORDER_WAITING=0
  now="$(admit_now)"
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    admit_waiter_line_of "$name"
    [ "$ADMIT_WAITER_LINE" = heavy ] || continue
    if [ -n "$simulator_busy" ] && [ "$ADMIT_SIMULATOR_MAX" -gt 0 ] \
      && [ "$simulator_busy" -ge "$ADMIT_SIMULATOR_MAX" ]; then
      runner="$(sed -n 's/^runner=//p' "$ADMIT_WAITERS/$name" 2>/dev/null | head -1)"
      admit_runner_matches "$runner" && continue
    fi
    ADMIT_ORDER_WAITING=$((ADMIT_ORDER_WAITING + 1))
    stamp="${name:0:20}"
    case "$stamp" in
      *[!0-9]*) ;;
      *)
        if [ $((now - 10#$stamp)) -ge "$ADMIT_ORDER_AGE_S" ]; then
          [ -n "$aged" ] || aged="$name"
          continue
        fi
        ;;
    esac
    admit_waiter_expected_of "$name"
    if [ -z "$best" ] || [ "$ADMIT_WAITER_EXPECTED" -lt "$best_exp" ]; then
      best="$name"
      best_exp="$ADMIT_WAITER_EXPECTED"
    fi
  done < <(LC_ALL=C ls -1 "$ADMIT_WAITERS" 2>/dev/null)
  if [ -n "$aged" ]; then
    ADMIT_ORDER_PICK="$aged"
    ADMIT_ORDER_PICK_AGED=1
  else
    ADMIT_ORDER_PICK="$best"
  fi
  return 0
}

# At an admission from the heavy line, under the mutex: what the policy would
# pick now, for the log (ADMIT_ORDER_VIEW, see admit_order_json). In observe
# this is the week of evidence the plan asks for before enforce; in enforce
# the pick is this job unless a priority job went first.
admit_order_view() {
  local simulator_busy="${1:-0}" f="" pick_exp waited stamp self_name
  ADMIT_ORDER_VIEW=""
  [ "$ADMIT_ORDER_CLASSIFIED" = 1 ] && [ -n "$ADMIT_WAITER" ] || return 0
  admit_order_pick "$simulator_busy"
  [ -n "$ADMIT_ORDER_PICK" ] || return 0
  f="$ADMIT_WAITERS/$ADMIT_ORDER_PICK"
  self_name="${ADMIT_WAITER##*/}"
  admit_waiter_expected_of "$ADMIT_ORDER_PICK"
  pick_exp="$ADMIT_WAITER_EXPECTED"
  [ "$pick_exp" -lt "$ADMIT_ORDER_UNKNOWN_S" ] || pick_exp=null
  stamp="${ADMIT_ORDER_PICK:0:20}"
  case "$stamp" in *[!0-9]*) waited=null ;; *) waited=$(($(admit_now) - 10#$stamp)) ;; esac
  ADMIT_ORDER_VIEW="$(printf ',"order_waiting":%s,"order_pick":"%s","order_pick_job":"%s:%s","order_pick_expected_s":%s,"order_pick_waited_s":%s,"order_pick_aged":%s,"order_agree":%s' \
    "$ADMIT_ORDER_WAITING" \
    "$(admit_json_str "$(sed -n 's/^runner=//p' "$f" 2>/dev/null | head -1)")" \
    "$(admit_json_str "$(sed -n 's/^repo=//p' "$f" 2>/dev/null | head -1)")" \
    "$(admit_json_str "$(sed -n 's/^job=//p' "$f" 2>/dev/null | head -1)")" \
    "$pick_exp" "$waited" \
    "$([ "$ADMIT_ORDER_PICK_AGED" = 1 ] && echo true || echo false)" \
    "$([ "$ADMIT_ORDER_PICK" = "$self_name" ] && echo true || echo false)")"
  return 0
}

# The order fields of a log line, with their leading comma, or nothing for a
# job the order does not cover: an off host writes the line it always has.
# order and expected_s on every line of a heavy-line job; the pick's fields
# only on the admission that worked them out.
admit_order_json() {
  [ "$ADMIT_ORDER_CLASSIFIED" = 1 ] || return 0
  printf ',"order":"%s","expected_s":%s%s' \
    "$ADMIT_ORDER" "${ADMIT_EXPECTED_S:-null}" "$ADMIT_ORDER_VIEW"
}

# Sets ADMIT_HEAVY_BUSY and ADMIT_LIGHT_BUSY from the slot files, given the
# total ($1, from admit_live_slots, which has just reaped the dead ones). A slot
# written without a lane (lanes off, or a hook from before lanes) is heavy.
admit_lane_counts() {
  local total="${1:-0}" light
  light="$(grep -l '^lane=light$' "$ADMIT_SLOTS"/* 2>/dev/null | wc -l | tr -d ' ')"
  case "$light" in '' | *[!0-9]*) light=0 ;; esac
  case "$total" in '' | *[!0-9]*) total=0 ;; esac
  ADMIT_LIGHT_BUSY="$light"
  ADMIT_HEAVY_BUSY=$((total - light))
  [ "$ADMIT_HEAVY_BUSY" -lt 0 ] && ADMIT_HEAVY_BUSY=0
  return 0
}

# Why the lanes would hold this job on capacity alone, or empty. The total cap
# and the Simulator limit keep the reasons they have always had, word for word:
# the lake classifies holds by this text.
admit_lane_capacity_blocker() {
  local busy="${1:-0}" simulator_busy="${2:-0}"
  if [ "$busy" -ge "$ADMIT_TOTAL_MAX" ]; then
    printf '%s job(s) already running, at the limit of %s' "$busy" "$ADMIT_TOTAL_MAX"
    return 0
  fi
  if [ "$ADMIT_LANE" = simulator ] && admit_simulator_blocked "$simulator_busy"; then
    printf '%s Simulator job(s) already running, at the limit of %s' \
      "$simulator_busy" "$ADMIT_SIMULATOR_MAX"
    return 0
  fi
  if [ "$ADMIT_LANE" = light ]; then
    if [ "$ADMIT_LIGHT_BUSY" -ge "$ADMIT_LIGHT_MAX" ]; then
      printf '%s light job(s) already running, at the light limit of %s' \
        "$ADMIT_LIGHT_BUSY" "$ADMIT_LIGHT_MAX"
    fi
    return 0
  fi
  if [ "$ADMIT_HEAVY_BUSY" -ge "$ADMIT_HEAVY_MAX" ]; then
    printf '%s heavy job(s) already running, at the heavy limit of %s' \
      "$ADMIT_HEAVY_BUSY" "$ADMIT_HEAVY_MAX"
  fi
  return 0
}

# The hold reason for a job behind an older one in its own line. Starts like
# the single-lane reason so the lake files both as queue order.
admit_lane_queue_reason() {
  # With the order enforced, the job ahead may be a younger, shorter one.
  if [ "$ADMIT_ORDER" = enforce ] && [ -n "$ADMIT_ORDER_PICK" ] \
    && [ "$(admit_lane_line "$ADMIT_LANE")" = heavy ] \
    && [ -n "$ADMIT_WAITER" ] && [ "$ADMIT_ORDER_PICK" \> "${ADMIT_WAITER##*/}" ]; then
    printf 'a shorter job is next for the heavy slot'
    return 0
  fi
  printf 'an older job is waiting for the next %s slot' "$(admit_lane_line "$ADMIT_LANE")"
}

# The per-lane FIFO, under the mutex: true when this waiter is the oldest one
# in its own line that could take a slot. As in the single line, a Simulator
# job held by the Simulator limit is skipped rather than allowed to block the
# heavy jobs behind it. $2=noreap skips the reaping a caller has just done.
admit_waiter_is_first_in_lane() {
  local simulator_busy="${1:-0}" f name first="" mine runner
  [ -n "$ADMIT_WAITER" ] || return 1
  [ "${2:-}" = noreap ] || admit_reap_waiters
  ADMIT_ORDER_PICK=""
  mine="$(admit_lane_line "$ADMIT_LANE")"
  admit_priority_head "$mine" "$simulator_busy"
  if [ -n "$ADMIT_PRIORITY_HEAD" ]; then
    [ "$ADMIT_PRIORITY_HEAD" = "$ADMIT_WAITER" ]
    return
  fi
  if [ "$ADMIT_ORDER" = enforce ] && [ "$mine" = heavy ]; then
    admit_order_pick "$simulator_busy"
    [ "$ADMIT_WAITERS/$ADMIT_ORDER_PICK" = "$ADMIT_WAITER" ]
    return
  fi
  for f in "$ADMIT_WAITERS"/*; do
    [ -f "$f" ] || continue
    name="${f##*/}"
    admit_waiter_line_of "$name"
    [ "$ADMIT_WAITER_LINE" = "$mine" ] || continue
    if [ "$ADMIT_SIMULATOR_MAX" -gt 0 ] && [ "$simulator_busy" -ge "$ADMIT_SIMULATOR_MAX" ]; then
      runner="$(sed -n 's/^runner=//p' "$f" 2>/dev/null | head -1)"
      admit_runner_matches "$runner" && continue
    fi
    if [ -z "$first" ] || [ "$name" \< "${first##*/}" ]; then
      first="$f"
    fi
  done
  [ "$first" = "$ADMIT_WAITER" ]
}

# The lockless check of admit_waiting_behind_older, per line: true when a live
# waiter ahead of this one is in this job's own line. Anything it cannot vouch
# for falls through to the locked check, as there.
admit_waiting_behind_older_in_lane() {
  local name first="" mine pid runner
  [ -n "$ADMIT_WAITER" ] && [ -f "$ADMIT_WAITER" ] || return 1
  ADMIT_ORDER_PICK=""
  mine="$(admit_lane_line "$ADMIT_LANE")"
  admit_priority_head "$mine"
  if [ -n "$ADMIT_PRIORITY_HEAD" ]; then
    [ "$ADMIT_PRIORITY_HEAD" = "$ADMIT_WAITER" ] && return 1
    [ "$ADMIT_PRIORITY_HEAD_SIM" = 1 ] && return 1
    return 0
  fi
  if [ "$ADMIT_ORDER" = enforce ] && [ "$mine" = heavy ]; then
    admit_order_pick
    first="$ADMIT_ORDER_PICK"
  else
    while IFS= read -r name; do
      [ -n "$name" ] || continue
      admit_waiter_line_of "$name"
      if [ "$ADMIT_WAITER_LINE" = "$mine" ]; then
        first="$name"
        break
      fi
    done < <(LC_ALL=C ls -1 "$ADMIT_WAITERS" 2>/dev/null)
  fi
  [ -n "$first" ] || return 1
  [ "$ADMIT_WAITERS/$first" = "$ADMIT_WAITER" ] && return 1
  pid="$(sed -n 's/^pid=//p' "$ADMIT_WAITERS/$first" 2>/dev/null | head -1)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || return 1
  if [ "$ADMIT_SIMULATOR_MAX" -gt 0 ]; then
    runner="$(sed -n 's/^runner=//p' "$ADMIT_WAITERS/$first" 2>/dev/null | head -1)"
    admit_runner_matches "$runner" && return 1
  fi
  return 0
}

# Returns the GitHub Actions run status string, or empty when unknown.
#
# The dashboard daemon is asked first. Runner LaunchAgents set SessionCreate,
# so a job runs without the login keychain and `gh` here has no token: it goes
# out anonymously, cannot see a private repo, and hits the anonymous rate limit.
# Until 2026-10-05 that meant no held job ever noticed its run had ended, and
# waits for runs cancelled hours earlier held places in the queue. The daemon
# holds a token resolved outside that session. FLEET_ADMIT_STATUS_URL= (empty)
# skips it, e.g. on a host whose daemon is elsewhere. gh, then curl with
# GITHUB_TOKEN/GH_TOKEN, remain for hosts where those do work.
ADMIT_STATUS_URL="${FLEET_ADMIT_STATUS_URL-http://127.0.0.1:${FLEET_PORT:-7878}/api/run-status}"
admit_run_status() {
  local status repo="${GITHUB_REPOSITORY:-}" run_id="${GITHUB_RUN_ID:-}"
  [ -n "$repo" ] && [ -n "$run_id" ] || return 1
  if [ -n "$ADMIT_STATUS_URL" ] && command -v curl >/dev/null 2>&1; then
    status="$(curl -fsS --max-time 5 -G "$ADMIT_STATUS_URL" \
      --data-urlencode "repo=$repo" --data-urlencode "run=$run_id" 2>/dev/null \
      | sed -n 's/.*"status":"\([a-z_]*\)".*/\1/p' | head -1)"
    if [ -n "$status" ]; then
      printf '%s' "$status"
      return 0
    fi
  fi
  if command -v gh >/dev/null 2>&1; then
    status="$(gh api "repos/${repo}/actions/runs/${run_id}" --jq .status 2>/dev/null)"
    if [ -n "$status" ]; then
      printf '%s' "$status"
      return 0
    fi
  fi
  local token="${GITHUB_TOKEN:-${GH_TOKEN:-}}"
  command -v curl >/dev/null 2>&1 && [ -n "$token" ] || return 1
  status="$(curl -fsSL \
    -H "Authorization: Bearer ${token}" \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "https://api.github.com/repos/${repo}/actions/runs/${run_id}" 2>/dev/null \
    | python3 -c 'import json,sys
try:
  print(json.load(sys.stdin).get("status","") or "")
except Exception:
  pass' 2>/dev/null)"
  [ -n "$status" ] && printf '%s' "$status"
  return 0
}

admit_run_completed() {
  [ "$(admit_run_status)" = "completed" ]
}

# ---------------------------------------------------------------------------
# Memory (see MEMORY above). Like the lane functions, these return 0 unless
# they are tests, and print nothing when they cannot read the host: a hold on
# memory must never come from a read that failed.
# ---------------------------------------------------------------------------

# The kernel's memory pressure level: 1 normal, 2 warning, 4 critical. sysctl
# lives in /usr/sbin, which a runner's PATH does not always carry.
admit_pressure_level() {
  local cmd=sysctl level
  command -v sysctl >/dev/null 2>&1 || cmd=/usr/sbin/sysctl
  level="$("$cmd" -n kern.memorystatus_vm_pressure_level 2>/dev/null)" || return 1
  case "$level" in '' | *[!0-9]*) return 1 ;; esac
  printf '%s' "$level"
}

# Pages read back from swap since boot, from vm_stat.
admit_swapins_total() {
  local n
  n="$(vm_stat 2>/dev/null | sed -n 's/^Swapins:[[:space:]]*\([0-9][0-9]*\)\..*/\1/p' | head -1)"
  [ -n "$n" ] || return 1
  printf '%s' "$n"
}

# One sample shared by every hook on the host: the counter, when it was read,
# and the rate over the window before it. A sample older than
# ADMIT_SWAP_BASELINE_S is no baseline, because a rate across it would average
# a burst away.
ADMIT_SWAP_SAMPLE="$ADMIT_STATE/swap-sample"
ADMIT_SWAP_BASELINE_S=120

# Prints swap-ins per second (whole), and records the counter as the next
# window's start. The window is the time since ANY hook last looked, a few
# seconds while jobs wait. Under 2 s it reuses the last rate rather than divide
# by one tick of a whole-second clock. Prints nothing with no fair window: no
# sample, a stale one, a clock that went back, or a counter that did (reboot).
admit_swapin_rate() {
  local now count at="" prev="" rate="" dt=-1 tmp
  count="$(admit_swapins_total)" || return 0
  now="$(admit_now)"
  if [ -f "$ADMIT_SWAP_SAMPLE" ]; then
    at="$(sed -n 's/^at=//p' "$ADMIT_SWAP_SAMPLE" 2>/dev/null | head -1)"
    prev="$(sed -n 's/^count=//p' "$ADMIT_SWAP_SAMPLE" 2>/dev/null | head -1)"
    rate="$(sed -n 's/^rate=//p' "$ADMIT_SWAP_SAMPLE" 2>/dev/null | head -1)"
  fi
  case "$at" in '' | *[!0-9]*) at="" ;; esac
  case "$prev" in '' | *[!0-9]*) at="" ;; esac
  case "$rate" in *[!0-9]*) rate="" ;; esac
  [ -n "$at" ] && dt=$((now - at))
  if [ "$dt" -ge 0 ] && [ "$dt" -lt 2 ]; then
    printf '%s' "$rate"
    return 0
  fi
  rate=""
  if [ "$dt" -ge 2 ] && [ "$dt" -le "$ADMIT_SWAP_BASELINE_S" ] && [ "$count" -ge "$prev" ]; then
    rate=$(((count - prev) / dt))
  fi
  # Written aside and renamed, so a concurrent reader never sees half a file.
  mkdir -p "$ADMIT_STATE" 2>/dev/null || true
  tmp="$ADMIT_SWAP_SAMPLE.$$"
  if printf 'at=%s\ncount=%s\nrate=%s\n' "$now" "$count" "$rate" > "$tmp" 2>/dev/null; then
    mv -f "$tmp" "$ADMIT_SWAP_SAMPLE" 2>/dev/null || rm -f "$tmp" 2>/dev/null
  fi
  printf '%s' "$rate"
  return 0
}

# A rate needs two samples. After a quiet spell no hook has taken one, so take
# it now and wait out a fair window: outside the mutex, rather than sleep while
# holding it, and before deciding, rather than admit on pressure alone. Costs
# nothing while other hooks keep the sample fresh.
admit_swap_prime() {
  local at now
  [ "$ADMIT_HEAVY_MAX_SWAPINS" -gt 0 ] || return 0
  at="$(sed -n 's/^at=//p' "$ADMIT_SWAP_SAMPLE" 2>/dev/null | head -1)"
  now="$(admit_now)"
  case "$at" in
    '' | *[!0-9]*) ;;
    *)
      if [ $((now - at)) -ge 0 ] && [ $((now - at)) -lt "$ADMIT_SWAP_BASELINE_S" ]; then
        return 0
      fi
      ;;
  esac
  admit_swapin_rate >/dev/null
  sleep 2
  return 0
}

# Why a job outside the light lane would wait on memory right now, or empty.
# Both signals are read every time, so the shared sample stays fresh.
admit_memory_blocker() {
  local level="" rate=""
  [ "$ADMIT_LANE" = light ] && return 0
  [ "$ADMIT_HEAVY_MAX_SWAPINS" -gt 0 ] && { rate="$(admit_swapin_rate)" || rate=""; }
  [ "$ADMIT_HEAVY_PRESSURE_LEVEL" -gt 0 ] && { level="$(admit_pressure_level)" || level=""; }
  if [ -n "$level" ] && [ "$level" -ge "$ADMIT_HEAVY_PRESSURE_LEVEL" ]; then
    printf 'memory pressure at kernel level %s, at or above the heavy-job limit of %s' \
      "$level" "$ADMIT_HEAVY_PRESSURE_LEVEL"
    return 0
  fi
  if [ -n "$rate" ] && [ "$rate" -gt "$ADMIT_HEAVY_MAX_SWAPINS" ]; then
    printf '%s swap-ins/s, above the heavy-job limit of %s' "$rate" "$ADMIT_HEAVY_MAX_SWAPINS"
  fi
  return 0
}

# A host updated without free-disk.sh keeps df's number rather than failing:
# job-started runs under -e, and a failed source there admits without a slot.
# Checked before sourcing: under bash 3.2 with -e a missing file is fatal even
# inside an `if`.
ADMIT_FREE_DISK_LIB="$(dirname "${BASH_SOURCE[0]}")/free-disk.sh"
if [ -f "$ADMIT_FREE_DISK_LIB" ]; then
  # shellcheck source=hooks/free-disk.sh
  . "$ADMIT_FREE_DISK_LIB"
else
  fleet_plain_free_gb() {
    local kb
    kb="$(df -k / 2>/dev/null | tail -1 | awk '{print $4}')"
    case "$kb" in '' | *[!0-9]*) return 1 ;; esac
    printf '%s' "$((kb / 1048576))"
  }
  fleet_usable_free_gb() { fleet_plain_free_gb; }
fi

admit_free_disk_gb() { fleet_usable_free_gb; }
admit_plain_free_disk_gb() { fleet_plain_free_gb; }
