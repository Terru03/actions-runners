#!/usr/bin/env bash
# Stop a runner's service once it is no longer executing a job.
#
#   scripts/drain-stop-when-idle.sh <runner-dir> [timeout-seconds]
#
# Called DETACHED by hooks/job-completed.sh when a .drain-stop flag is present.
# Never call it in the foreground from a hook.
#
# WHY THIS IS A SEPARATE, DETACHED PROCESS
#
# The completion hook runs as a child of Runner.Worker, and the worker has not
# yet reported the job's result to GitHub when the hook runs. `svc.sh stop`
# unloads the LaunchAgent, which tears down Runner.Listener and the worker under
# it — so calling it from inside the hook kills the process that was about to say
# "this job passed". The job then shows on GitHub as a lost runner: a red build
# whose steps all succeeded, caused by the drain rather than by the code.
#
# So this waits for the worker to exit on its own, which happens seconds after
# the hook returns, and only then stops the service. Being a detached process is
# what lets the hook return immediately — the runner finishes reporting, exits,
# and this notices and stops the service cleanly.
#
# PGREP -a, BECAUSE THIS RUNS UNDER THE WORKER IT IS WAITING FOR
#
# macOS pgrep leaves the calling process and all of its ancestors out of the
# match unless it is given -a. This script is started by the completion hook,
# which is a child of Runner.Worker, so without -a the worker it waits for is
# invisible: the first poll read "no worker", and svc.sh stop ran while the hook
# was still running. The listener then cancelled the job before it could report,
# and GitHub kept the job in_progress ("Complete runner" cancelled, "Complete
# job" stuck) until someone force-cancelled the run: addisdev/lake-api PR #73,
# 2026-10-12/13, three jobs, 10-25 minutes each. runner-host's worker logs show
# 40 jobs on 15+ runners shut down inside this hook from 10-10 to 10-13.
#
# IGNORING SIGTERM AROUND THE STOP
#
# This process is still in the runner's launchd job (nohup only ignores
# SIGHUP), and unloading that job signals its whole process group. Without the
# trap the stop killed this script before it could record the drain as done,
# so the marker stayed "draining" and .drain-stop stayed behind.
#
# HOLDING THE LISTENER THROUGH THE END OF THE JOB
#
# Waiting for the worker to exit and then stopping lost the race every time
# there was work queued. The worker reports its own job's result just before
# it exits, GitHub hands the runner its next job in the same second, and the
# listener acquires it before a poll can see the worker gone: on forge
# 2026-12-13 a drained runner logged "Job <matrix job> (1/3) completed" at
# 18:07:16Z and "Running job: <matrix job> (2/3)" at 18:07:18Z, the same 1-2 s
# gap after every job since 12:03 local, and ran four more jobs over 70 minutes
# marked draining. A host-drain.sh --off never finished while any repo kept a matrix
# queued. Polling faster does not close the gap; it only narrows it.
#
# So the listener is frozen (SIGSTOP) here, while this hook's worker is still
# alive and GitHub still counts the runner busy, which is the one moment it is
# certain the listener holds no other job. Frozen, it cannot take the next one.
# The worker needs nothing from it to finish: it reports its result to GitHub
# itself on the broker flow (actions/runner JobRunner.CompleteJobAsync), and
# the listener's own report after the worker exits is skipped for those jobs
# (JobDispatcher.CompleteJobRequestAsync). Once the worker has gone the stop is
# sent with the listener still frozen, as stop-idle-runner.sh does, so it wakes
# only to exit. A job GitHub offered it in between was never acknowledged and
# goes to another runner.
#
# The hold is only taken on a runner on the broker flow (`useV2Flow` in its
# .runner, or the broker listener in its log); elsewhere the listener still
# reports the job after the worker exits, so the poll below is all there is.
# And it is bounded by FLEET_DRAIN_FREEZE_MAX_S (300): a frozen listener sends
# no lock renewals, and a job whose renewals stop for ten minutes is failed as
# a lost runner. The tail of a job, from this hook to the worker's exit, is
# mostly the runner's orphan sweep, which grows with how long the job ran on a
# busy host. Over 2026-12-10..13 it was 3 s at the median; on forge the longest
# of 4,377 was 76 s, on ultra 7 of 4,911 passed 120 s and the longest was 214 s.
# 120 s, the first bound, would have let those 7 take a next job; 300 s covers
# every one of them and stays half the lock's ten minutes. Past the bound the
# listener is let go and the poll takes over.
#
# A STOPPED LISTENER CAN TAKE ITS WHOLE SERVICE DOWN
#
# Freezing it at any moment was the first version of this hold, and it killed the
# jobs it was meant to see out. macOS hangs up (SIGHUP) a process group that is
# orphaned while one of its members is stopped, and in a service that has just
# started the first detached helper to exit does that to the runner's group
# (runner_hup_safe in stop-idle-runner.sh). The completion hook starts several.
# On ultra, 2026-12-18, launchd logged 25 runners "exited due to SIGHUP | sent by
# bash" in the second their worker's log stopped, before the job was reported, so
# GitHub called each a lost runner. 23 were the first job since the runner was
# last started, 2 the second. So the group is settled before the listener is
# frozen, and a listener whose group cannot be settled is not frozen at all: one
# more job taken is better than one killed.
#
# BOUNDED, ALWAYS. If the worker never exits — a wedged job is exactly the sort
# of thing someone is draining a runner to deal with — this gives up and leaves
# the drain marker in place rather than waiting forever. The dashboard keeps
# showing "draining", which is true: the intent is recorded and the operator can
# see it was not carried out.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
[ -f "$(dirname "$HERE")/fleet.env" ] && . "$(dirname "$HERE")/fleet.env"
# shellcheck source=scripts/stop-idle-runner.sh
. "$HERE/stop-idle-runner.sh"

DIR="${1:?usage: drain-stop-when-idle.sh <runner-dir> [timeout-seconds]}"
TIMEOUT="${2:-3600}"
FREEZE_MAX_S="${FLEET_DRAIN_FREEZE_MAX_S:-300}"

[ -d "$DIR" ] || exit 0
# No flag means the drain was cancelled between the hook firing and this
# starting. Resuming a runner should not be undone by a stop that was already
# in flight.
[ -f "$DIR/.drain-stop" ] || exit 0

runner_on_broker() {
  local log
  grep -Eqi '"usev2flow"[[:space:]]*:[[:space:]]*true' "$DIR/.runner" 2>/dev/null && return 0
  # shellcheck disable=SC2012  # runner-written names: no spaces or newlines
  log="$(ls -t "$DIR"/_diag/Runner_*.log 2>/dev/null | head -1)"
  [ -n "$log" ] && grep -q 'BrokerMessageListener' "$log" 2>/dev/null
}

# The service is stopped. The marker moves from draining to drained, which is
# what the dashboard reads to stop showing this as an operation still in
# progress. Its by= line is carried over: a drain the tiers controller started
# must still read as the controller's once it completes, or the controller
# would never resume it (it only resumes its own drains).
#
# The flag is looked at once more first, since it can go while the stop is on
# its way. Another of these may have finished first, and left the marker
# reading drained: nothing to do. Or a resume removed it and the marker with
# it, and started the service, which the stop then took down: the resume wins,
# so the service is started again and no marker is written back.
finish_drain() {
  if [ ! -f "$DIR/.drain-stop" ]; then
    [ -f "$DIR/.drain" ] || (cd "$DIR" && ./svc.sh start >/dev/null 2>&1)
    exit 0
  fi
  rm -f "$DIR/.drain-stop"
  OWNER="$(sed -n 's/^by=//p' "$DIR/.drain" 2>/dev/null | head -1 | tr -d '\r')"
  if [ -n "$OWNER" ]; then
    printf 'drained\nrequested_at=%s\nby=%s\n' "$(date -u +%s)" "$OWNER" > "$DIR/.drain"
  else
    printf 'drained\nrequested_at=%s\n' "$(date -u +%s)" > "$DIR/.drain"
  fi
  exit 0
}

# Give the hold up: the poll takes over.
let_listener_go() {
  # shellcheck disable=SC2086  # a list of PIDs
  kill -CONT $1 2>/dev/null
  trap - EXIT TERM INT HUP
  runner_freeze_unlock "$DIR"
}

# Returns only when the hold could not be taken or was given up, with the
# listener let go and the lock given back; every other way out ends the script.
hold_listener_to_job_end() {
  local listeners tries=0 held=0
  listeners="$(runner_listeners "$DIR")"
  [ -n "$listeners" ] || return 0
  # A drain-runner.sh --drain or an older poll may hold the lock for the
  # second its own check takes. Past that, leave the runner to the poll.
  until runner_freeze_lock "$DIR"; do
    tries=$((tries + 1))
    [ "$tries" -lt 10 ] || return 0
    sleep 0.5
  done
  # shellcheck disable=SC2064,SC2086  # expanded now; a list of PIDs
  trap "kill -CONT $listeners 2>/dev/null; runner_freeze_unlock '$DIR'" EXIT
  trap 'exit 0' TERM INT HUP

  # Under the lock, so nobody else has the listener stopped while it settles.
  if ! runner_settle_group "$DIR"; then
    let_listener_go "$listeners"
    return 0
  fi
  # shellcheck disable=SC2086
  kill -STOP $listeners 2>/dev/null
  # Settling takes a moment. If the worker went in it, the listener may have
  # accepted the next job already, and only the poll checks for that.
  if ! runner_has_worker "$DIR"; then
    let_listener_go "$listeners"
    return 0
  fi

  while runner_has_worker "$DIR"; do
    # A resume lets the listener go at once: the runner is back in service and
    # its next job is welcome.
    [ -f "$DIR/.drain-stop" ] || exit 0
    if [ "$held" -ge "$FREEZE_MAX_S" ] || ! runner_hup_safe "$DIR"; then
      let_listener_go "$listeners"
      return 0
    fi
    sleep 1
    held=$((held + 1))
  done
  [ -f "$DIR/.drain-stop" ] || exit 0

  trap '' TERM INT HUP
  stop_frozen_runner "$DIR" "$listeners"
  # The lock is kept until the marker is written, so an older poll cannot take
  # this drain's finish for a resume.
  # shellcheck disable=SC2064
  trap "runner_freeze_unlock '$DIR'" EXIT
  finish_drain
}

# Started by the completion hook, the worker is still running it. That is the
# moment to take the hold; started any other way (by hand, or after the worker
# has gone) there is nothing left to hold through and the poll does the work.
if runner_has_worker "$DIR" && runner_on_broker; then
  hold_listener_to_job_end
fi

# Poll rather than wait: the worker is not this process's child, so there is
# nothing to wait(2) on. Two seconds is well below the time the runner takes to
# report a result, so this adds no meaningful delay.
WAITED=0
while [ "$WAITED" -lt "$TIMEOUT" ]; do
  if ! runner_has_worker "$DIR"; then
    # Re-checked after the wait for the same reason it was checked before it:
    # a resume during the wait must win.
    [ -f "$DIR/.drain-stop" ] || exit 0

    trap '' TERM INT HUP
    # No worker, but with jobs queued the listener may already hold the next
    # one. Then this runner is busy again: keep waiting for that job. (Its own
    # completion hook starts another of these, which takes the hold.)
    if ! stop_idle_runner "$DIR"; then
      trap - TERM INT HUP
      sleep 2
      WAITED=$((WAITED + 2))
      continue
    fi
    finish_drain
  fi
  sleep 2
  WAITED=$((WAITED + 2))
done

# Timed out. The flag is left in place deliberately: the next completed job on
# this runner will try again, which is the correct behaviour for a drain that
# has been requested and not yet achieved.
exit 0
