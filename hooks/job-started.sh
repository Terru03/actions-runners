#!/usr/bin/env bash
# Runs before a job's first step, via ACTIONS_RUNNER_HOOK_JOB_STARTED in each
# runner's .env. This is the only place in the fleet where code runs BEFORE a
# job is allowed to begin, which is what makes admission control possible at
# all.
#
# THE PROBLEM THIS EXISTS FOR, quoted from lib/capacity.js because it says it
# best: nothing in this fleet throttles EXECUTION. There is no scheduler. Every
# registered runner listens independently, and if 27 of them are offered work in
# the same second, 27 jobs start — which is how this host recorded a load
# average of 760. `ceiling` only refuses to ADD a runner; it cannot stop a burst
# across runners that already exist. This hook can.
#
# THIS HOOK CAN NEVER FAIL A JOB. A non-zero exit from a job-started hook fails
# the job before its first step, so an admission controller that errors would
# turn every build on the host red at once — strictly worse than the thrashing
# it was added to prevent. Hence the EXIT trap below and the absence of `set -e`:
# every unexpected condition here means "let the job run".
#
# TWO COSTS WORTH KNOWING BEFORE ENABLING enforce MODE:
#
#   A held job is IN PROGRESS as far as GitHub is concerned, so the hold counts
#   against that job's own `timeout-minutes`. The wait is bounded for exactly
#   this reason, and the job is admitted anyway when the bound is reached. With
#   FLEET_ADMIT_TIMEOUT_ACTION=hold the bound is each job's own timeout budget
#   (THE TIMEOUT BUDGET in common.sh).
#
#   The hold also counts toward the job's measured duration, which means it
#   lands in the duration percentiles on the Analytics tab. waited_s is recorded
#   on every decision so that time can be attributed rather than silently
#   inflating the numbers the capacity work depends on.

# Belt and braces on top of the error tolerance below: whatever happens in this
# script, the job runs.
trap 'exit 0' EXIT

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${FLEET_ROOT:-$(cd "$HERE/.." && pwd)}"

# Apple simulators have no supported per-device mute. For runners selected in
# fleet.env, mute the host for the job and let a detached guardian restore it
# even if cancellation prevents the completed hook from running.
[ -f "$HERE/audio-control.sh" ] && FLEET_ROOT="$ROOT" bash "$HERE/audio-control.sh" start

# Selected simulator jobs take a cancellation-safe lease before their first
# step. The final overlapping job to finish shuts down only devices that were
# not already booted before CI began.
[ -f "$HERE/simulator-control.sh" ] && FLEET_ROOT="$ROOT" bash "$HERE/simulator-control.sh" start

# Stop what an earlier job on this runner left running in _work (a cancelled
# Playwright run's web servers), when its completed hook never ran. Before the
# shared memory sweep, which can then take a stopped cluster's segment.
[ -f "$HERE/proc-reap.sh" ] && FLEET_ROOT="$ROOT" bash "$HERE/proc-reap.sh" started

# Remove SysV shared memory left by Postgres clusters a cancelled job killed, so
# this job's own cluster can get one. Independent of admission: a full table
# fails Postgres suites whether or not anything here throttles them.
[ -f "$HERE/shm-reap.sh" ] && FLEET_ROOT="$ROOT" bash "$HERE/shm-reap.sh" started

# shellcheck source=hooks/common.sh
. "$HERE/common.sh" 2>/dev/null || exit 0

[ "$ADMIT_MODE" = "off" ] && exit 0

KEY="$(admit_key)"

# Why the single lane would hold the job on capacity, or empty. Callers must
# hold the mutex, because the count it reads is only meaningful under it.
admit_capacity_blocker() {
  local busy="$1" simulator_busy="$2"
  if [ "$busy" -ge "$ADMIT_MAX" ]; then
    printf '%s job(s) already running, at the limit of %s' "$busy" "$ADMIT_MAX"
    return 0
  fi
  if admit_simulator_blocked "$simulator_busy"; then
    printf '%s Simulator job(s) already running, at the limit of %s' \
      "$simulator_busy" "$ADMIT_SIMULATOR_MAX"
    return 0
  fi
  return 0
}

# The disk floors, shared by both policies.
admit_disk_blocker() {
  local disk
  # `|| disk=""`: production runs this under bash -e, where a failed read
  # would exit the hook, and its EXIT trap admits the job without a slot.
  disk="$(admit_free_disk_gb)" || disk=""
  if [ -n "$disk" ] && [ "$disk" -lt "$ADMIT_MIN_DISK_GB" ]; then
    printf '%s GB disk free, below the %s GB floor' "$disk" "$ADMIT_MIN_DISK_GB"
    return 0
  fi
  disk="$(admit_plain_free_disk_gb)" || disk=""
  if [ -n "$disk" ] && [ "$disk" -lt "$ADMIT_MIN_PLAIN_DISK_GB" ]; then
    printf '%s GB plain disk free, below the %s GB hard floor' "$disk" "$ADMIT_MIN_PLAIN_DISK_GB"
    return 0
  fi
  return 0
}

# Works out both policies' answer for this moment, under the mutex. Sets
# ADMIT_GATE_BLOCKER (what decides: the lanes in lanes-enforce, the single lane
# otherwise; empty = room) and, with lanes on, ADMIT_LANE_BLOCKER (the lanes'
# answer, logged beside the decision). The per-lane and single-lane queue
# order are the caller's, because only a waiter has a place in a line.
ADMIT_GATE_BLOCKER=""
admit_decide() {
  local busy="$1" simulator_busy="$2" legacy="" lane="" disk=""
  [ "$ADMIT_LANES" = enforce ] || legacy="$(admit_capacity_blocker "$busy" "$simulator_busy")"
  if [ "$ADMIT_LANES" != off ]; then
    admit_lane_counts "$busy"
    lane="$(admit_lane_capacity_blocker "$busy" "$simulator_busy")"
  fi
  # The host's own state, disk then memory, once there is a slot for the job.
  if { [ "$ADMIT_LANES" != enforce ] && [ -z "$legacy" ]; } \
    || { [ "$ADMIT_LANES" != off ] && [ -z "$lane" ]; }; then
    disk="$(admit_disk_blocker)"
    [ -n "$disk" ] || disk="$(admit_memory_blocker)"
  fi
  [ -n "$legacy" ] || legacy="$disk"
  [ -n "$lane" ] || lane="$disk"
  if [ "$ADMIT_LANES" = enforce ]; then
    ADMIT_GATE_BLOCKER="$lane"
  else
    ADMIT_GATE_BLOCKER="$legacy"
  fi
  if [ "$ADMIT_LANES" != off ]; then
    ADMIT_LANE_BLOCKER="$lane"
    ADMIT_LANE_VIEWED=1
  fi
  return 0
}

# observe-lanes only: the lanes' answer for a waiter the single line keeps
# behind an older job, read without the mutex (slots are counted, not reaped,
# and the disk is re-read at most every 30 s). It is a log field, not a
# decision, and it stops being worked out once the lanes would have admitted.
ADMIT_DISK_AT=-1000
ADMIT_DISK_REASON=""
admit_lane_view_lockless() {
  local total simulator_busy now
  total="$(ls -1 "$ADMIT_SLOTS" 2>/dev/null | wc -l | tr -d ' ')"
  simulator_busy="$(admit_live_simulator_slots)"
  admit_lane_counts "$total"
  ADMIT_LANE_BLOCKER="$(admit_lane_capacity_blocker "$total" "$simulator_busy")"
  if [ -z "$ADMIT_LANE_BLOCKER" ]; then
    now="$(admit_now)"
    if [ $((now - ADMIT_DISK_AT)) -ge 30 ]; then
      ADMIT_DISK_REASON="$(admit_disk_blocker)"
      [ -n "$ADMIT_DISK_REASON" ] || ADMIT_DISK_REASON="$(admit_memory_blocker)"
      ADMIT_DISK_AT="$now"
    fi
    ADMIT_LANE_BLOCKER="$ADMIT_DISK_REASON"
  fi
  if [ -z "$ADMIT_LANE_BLOCKER" ] && admit_waiting_behind_older_in_lane; then
    ADMIT_LANE_BLOCKER="$(admit_lane_queue_reason)"
  fi
  ADMIT_LANE_VIEWED=1
  return 0
}

# Network, so outside the mutex and once per job: the lane cannot change while
# the job waits.
admit_classify

# observe: take the slot so the count stays honest, never delay anything, and
# record whether enforcing would have held this job. Mirrors autoscaleDryRun —
# the log has to look right before the mechanism is allowed to cost a build.
if [ "$ADMIT_MODE" = "observe" ]; then
  BUSY=0
  SIMULATOR_BUSY=0
  BLOCKER=""
  if admit_lock; then
    BUSY="$(admit_live_slots)"
    SIMULATOR_BUSY="$(admit_live_simulator_slots)"
    admit_decide "$BUSY" "$SIMULATOR_BUSY"
    BLOCKER="$ADMIT_GATE_BLOCKER"
    admit_claim_slot "$KEY"
    admit_unlock
  else
    admit_claim_slot "$KEY"
  fi
  if [ -n "$BLOCKER" ]; then
    admit_log would-hold "$BLOCKER" 0 "$BUSY"
  else
    admit_log observed '' 0 "$BUSY"
  fi
  exit 0
fi

# enforce
# The memory hold's swap-in rate, ready before the first decision.
[ "$ADMIT_LANE" = light ] || admit_swap_prime
WAITED=0
ADMIT_WAIT_START="$(admit_now)"
ANNOUNCED=0
TIMEOUT_ANNOUNCED=0
LAST_CANCEL_CHECK=-1
LAST_PRIORITY_CHECK=-1
# What the last log line said about this hold, digits aside: a hold whose
# reason changes kind (a priority PR arrives ahead of it, or leaves) or whose
# priority changes logs `hold-reason`, so the dashboard shows why it waits now
# rather than why it first waited.
LOGGED_HOLD=""
admit_resolve_wait_owner
admit_resolve_worker_log || true
# What the job had used of its timeout-minutes before this hook ran ("Set up
# job", the hooks above), which the budget leaves out. A worker older than
# FLEET_ADMIT_JOB_AGE_MAX_S is not taken for this job's.
ADMIT_JOB_AGE_S=0
if [ "$ADMIT_WAIT_OWNER_KIND" = worker ] && [ "$ADMIT_JOB_AGE_MAX" -gt 0 ]; then
  ADMIT_JOB_AGE_S="$(admit_job_age "$ADMIT_WAIT_OWNER_PID")"
  [ "$ADMIT_JOB_AGE_S" -le "$ADMIT_JOB_AGE_MAX" ] 2>/dev/null || ADMIT_JOB_AGE_S=0
fi
while :; do
  WAITED=$(($(admit_now) - ADMIT_WAIT_START))
  # Held without the daemon's answer: ask again now and then (a stalled
  # daemon must not leave a light job in the heavy lane, or any job without
  # its budget, for the whole hold).
  if [ "$ANNOUNCED" -eq 1 ]; then
    HAD_BUDGET="$ADMIT_BUDGET_S"
    if admit_daemon_retry "$WAITED"; then
      admit_leave_waiters
      echo "fleet: the dashboard has answered: a light job — moving it to the light lane"
    fi
    if [ -z "$HAD_BUDGET" ] && [ -n "$ADMIT_BUDGET_S" ]; then
      echo "fleet: its timeout-minutes allow ${ADMIT_BUDGET_S}s of waiting; then it starts past the limit"
    fi
  fi
  BUSY=0
  SIMULATOR_BUSY=0
  STRICT_LIMIT=0
  BLOCKER=""
  # The timeout budget is spent: held any longer, GitHub's timeout-minutes
  # ends the job. It decides under the mutex from here on, whatever its place
  # in line (THE TIMEOUT BUDGET in common.sh).
  BUDGET_DUE=0
  if [ -n "$ADMIT_BUDGET_S" ] && [ "$WAITED" -ge "$ADMIT_BUDGET_S" ]; then
    BUDGET_DUE=1
  fi
  if admit_owner_gone; then
    admit_leave_waiters
    admit_log orphaned 'its Runner.Worker exited while it waited' "$WAITED" "$BUSY"
    exit 0
  fi
  # Every poll, not every cancel poll: it is a local grep, and GitHub shows
  # nothing for minutes after a cancel (see admit_resolve_worker_log).
  if admit_worker_cancelled; then
    admit_leave_waiters
    admit_log cancelled 'the runner was told to cancel this job' "$WAITED" "$BUSY"
    echo "fleet: job cancelled while waiting — releasing this runner"
    exit 0
  fi
  # Only the oldest waiter in a line can be admitted, so a later one decides
  # nothing under the mutex (see admit_waiting_behind_older). With lanes
  # enforced the line is the job's own lane, not the host.
  BEHIND=0
  ADMIT_PRIORITY_HEAD=""
  if [ "$BUDGET_DUE" -eq 1 ]; then
    :
  elif [ "$ADMIT_LANES" = enforce ]; then
    if admit_waiting_behind_older_in_lane; then
      BEHIND=1
      BLOCKER="$(admit_lane_queue_reason)"
      admit_yielding_to_priority && BLOCKER="$(admit_priority_reason)"
      ADMIT_LANE_BLOCKER="$BLOCKER"
      ADMIT_LANE_VIEWED=1
    fi
  elif admit_waiting_behind_older; then
    BEHIND=1
    BLOCKER="an older job is waiting for the next host slot"
    admit_yielding_to_priority && BLOCKER="$(admit_priority_reason)"
    if [ "$ADMIT_LANES" = observe ] && [ -z "$ADMIT_LANE_WAIT" ]; then
      admit_lane_view_lockless
      [ -n "$ADMIT_LANE_BLOCKER" ] || ADMIT_LANE_WAIT="$WAITED"
    fi
  fi
  if [ "$BEHIND" -eq 1 ]; then
    :
  elif admit_lock; then
    admit_join_waiters "$KEY" || true
    BUSY="$(admit_live_slots)"
    SIMULATOR_BUSY="$(admit_live_simulator_slots)"
    admit_simulator_blocked "$SIMULATOR_BUSY" && STRICT_LIMIT=1
    admit_decide "$BUSY" "$SIMULATOR_BUSY"
    BLOCKER="$ADMIT_GATE_BLOCKER"
    if [ "$ADMIT_LANES" = enforce ]; then
      if [ -z "$BLOCKER" ] \
        && ! admit_waiter_is_first_in_lane "$SIMULATOR_BUSY"; then
        BLOCKER="$(admit_lane_queue_reason)"
        admit_yielding_to_priority && BLOCKER="$(admit_priority_reason)"
        ADMIT_LANE_BLOCKER="$BLOCKER"
      fi
    elif [ -z "$BLOCKER" ] \
      && ! admit_waiter_is_first_eligible "$SIMULATOR_BUSY"; then
      BLOCKER="an older job is waiting for the next host slot"
      admit_yielding_to_priority && BLOCKER="$(admit_priority_reason)"
    fi
    # observe-lanes: would the job's own line have let it go? And from when.
    if [ "$ADMIT_LANES" = observe ]; then
      # noreap: the single line's own check has just reaped, or had no need
      # to (the host was full, which holds the lanes too).
      if [ -z "$ADMIT_LANE_BLOCKER" ] \
        && ! admit_waiter_is_first_in_lane "$SIMULATOR_BUSY" noreap; then
        ADMIT_LANE_BLOCKER="$(admit_lane_queue_reason)"
      fi
      [ -n "$ADMIT_LANE_BLOCKER" ] || [ -n "$ADMIT_LANE_WAIT" ] || ADMIT_LANE_WAIT="$WAITED"
    fi
    if [ -z "$BLOCKER" ]; then
      # Short jobs first: what the order picks at this admission, for the log.
      admit_order_view "$SIMULATOR_BUSY"
      admit_claim_slot "$KEY"
      admit_leave_waiters
      admit_unlock
      admit_log admitted '' "$WAITED" "$BUSY"
      exit 0
    fi
    # Its budget spent, the job goes in over the lane and host limits, unless
    # the disk, memory or Simulator limit holds it, or enough jobs already run
    # over the limits this way. Logged as `timeout`, the bounded wait's own
    # event, with over=budget; a job still held logs `budget-spent` once.
    if [ "$BUDGET_DUE" -eq 1 ]; then
      BUDGET_WHY=""
      if [ "$STRICT_LIMIT" -eq 1 ]; then
        BUDGET_WHY="$BLOCKER"
      else
        BUDGET_WHY="$(admit_budget_host_blocker)"
      fi
      if [ -z "$BUDGET_WHY" ]; then
        BUDGET_OVER="$(admit_budget_over_count "$BUSY")"
        if [ "$BUDGET_OVER" -ge "$ADMIT_BUDGET_OVER_MAX" ]; then
          BUDGET_WHY="$BUDGET_OVER job(s) already past the limits on their timeout budget, at the limit of $ADMIT_BUDGET_OVER_MAX"
        elif [ "$ADMIT_BUDGET" = observe ]; then
          BUDGET_WHY="observe: would admit past: $BLOCKER"
        else
          admit_claim_slot "$KEY" budget
          admit_leave_waiters
          admit_unlock
          ADMIT_BUDGET_OVER=1
          admit_log timeout "$BLOCKER" "$WAITED" "$BUSY"
          echo "fleet: admitted past the limit after ${WAITED}s — its timeout-minutes leaves no more time to wait ($BLOCKER)"
          exit 0
        fi
      fi
      if [ "$ADMIT_BUDGET_LOGGED" -eq 0 ]; then
        ADMIT_BUDGET_LOGGED=1
        admit_log budget-spent "$BUDGET_WHY" "$WAITED" "$BUSY"
      fi
    fi
    admit_unlock
  else
    # Mutex contended — retry on the next poll tick. Enforce mode keeps the
    # host limit strict; skipping the count here was the source of bursts past
    # FLEET_ADMIT_MAX_CONCURRENT under simultaneous job starts.
    :
  fi

  # Runner.Worker never interrupts this hook when its run is cancelled. The
  # worker's log above usually answers first; this catches a run that ended
  # some other way, and a host where the log cannot be found.
  if [ "$LAST_CANCEL_CHECK" -lt 0 ] \
    || [ $((WAITED - LAST_CANCEL_CHECK)) -ge "$ADMIT_CANCEL_POLL" ]; then
    LAST_CANCEL_CHECK="$WAITED"
    if admit_run_completed; then
      admit_leave_waiters
      admit_log cancelled 'GitHub run completed while waiting' "$WAITED" "$BUSY"
      echo "fleet: run ended while waiting — releasing this runner"
      exit 0
    fi
  fi

  # Priority: asked only once the job has to wait, then every
  # ADMIT_PRIORITY_CHECK_S, so a label added while it waits takes effect.
  if [ "$ADMIT_PRIORITY_ON" = 1 ] && [ -n "$ADMIT_WAITER" ] \
    && { [ "$LAST_PRIORITY_CHECK" -lt 0 ] \
      || [ $((WAITED - LAST_PRIORITY_CHECK)) -ge "$ADMIT_PRIORITY_CHECK_S" ]; }; then
    LAST_PRIORITY_CHECK="$WAITED"
    admit_priority_refresh
  fi
  # Starvation guard: long enough behind a priority PR, stop yielding.
  if [ "$ADMIT_PRIORITY_ON" = 1 ] && [ -z "$ADMIT_PRIORITY" ] \
    && [ "$ADMIT_PRIORITY_STARVE_S" -gt 0 ] && [ "$WAITED" -ge "$ADMIT_PRIORITY_STARVE_S" ] \
    && admit_yielding_to_priority; then
    ADMIT_PRIORITY=starved
    admit_priority_mark starved
    admit_log promoted "waited $((WAITED / 60)) min, past the $((ADMIT_PRIORITY_STARVE_S / 60)) min guard, behind a priority PR: no longer yields to one" "$WAITED" "$BUSY"
    echo "fleet: waited $((WAITED / 60)) min behind priority PRs — next in line by arrival now"
  fi

  if [ "$WAITED" -ge "$ADMIT_MAX_WAIT" ] \
    && [ "$ADMIT_TIMEOUT_ACTION" = "admit" ] \
    && [ "$STRICT_LIMIT" -eq 0 ]; then
    # Compatibility mode: bounded wait reached, so admit despite the host or
    # disk limit. The Simulator limit stays strict because exceeding it is what
    # causes watchdog crashes and interactive crash dialogs.
    admit_leave_waiters
    admit_claim_slot "$KEY"
    admit_log timeout "$BLOCKER" "$WAITED" "$BUSY"
    exit 0
  fi

  if [ "$WAITED" -ge "$ADMIT_MAX_WAIT" ] \
    && { [ "$ADMIT_TIMEOUT_ACTION" = "hold" ] || [ "$STRICT_LIMIT" -eq 1 ]; } \
    && [ "$TIMEOUT_ANNOUNCED" -eq 0 ]; then
    admit_log continued-hold "$BLOCKER" "$WAITED" "$BUSY"
    echo "fleet: admission wait reached ${ADMIT_MAX_WAIT}s; keeping the active resource limit strict"
    TIMEOUT_ANNOUNCED=1
  fi

  # Logged once per hold rather than once per poll, so a ten-minute wait is one
  # line and a `held`/`admitted` pair carries the total in waited_s.
  HOLD_NOW="${BLOCKER//[0-9]/}|$ADMIT_PRIORITY"
  if [ "$ANNOUNCED" -eq 1 ] && [ -n "$BLOCKER" ] && [ "$HOLD_NOW" != "$LOGGED_HOLD" ]; then
    admit_log hold-reason "$BLOCKER" "$WAITED" "$BUSY"
    LOGGED_HOLD="$HOLD_NOW"
    if admit_yielding_to_priority; then echo "fleet: holding this job — $BLOCKER"; fi
  fi
  if [ "$ANNOUNCED" -eq 0 ]; then
    # Once, when the job first has to wait: how long it may (network, cached,
    # outside the mutex).
    admit_budget_init
    admit_log held "$BLOCKER" 0 "$BUSY"
    LOGGED_HOLD="$HOLD_NOW"
    ANNOUNCED=1
    if [ "$ADMIT_TIMEOUT_ACTION" = "hold" ] || [ "$STRICT_LIMIT" -eq 1 ]; then
      echo "fleet: holding this job — $BLOCKER (strict resource limit)"
    else
      echo "fleet: holding this job — $BLOCKER (waiting up to ${ADMIT_MAX_WAIT}s)"
    fi
    if [ -n "$ADMIT_BUDGET_S" ]; then
      echo "fleet: its timeout-minutes allow ${ADMIT_BUDGET_S}s of waiting; then it starts past the limit"
    fi
  fi

  sleep "$ADMIT_POLL"
done
