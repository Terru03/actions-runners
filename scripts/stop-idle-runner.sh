#!/usr/bin/env bash
# Stop a runner's service only if it holds no job, without racing GitHub.
# Sourced by drain-runner.sh and drain-stop-when-idle.sh; not run by itself.
#
#   . scripts/stop-idle-runner.sh
#   stop_idle_runner <runner-dir>    # 0 stopped, 1 it holds a job: left running
#
# WHY "NO Runner.Worker" IS NOT "IDLE"
#
# Runner.Listener accepts a job a second or two before it starts Runner.Worker,
# and with work queued GitHub hands a runner its next job in the same second the
# last one ends. A drain that looked for a worker, found none and stopped the
# service then killed a job the listener had just accepted. GitHub has no way to
# take that job back: it waits ten minutes and fails it with "lost communication
# with the server", which reads as a starved host. On 2026-12-12 ultra's disk
# crossed its floor every few minutes, each crossing drained the host, and three
# Northwind jobs went red this way inside an hour (northwind-3 acknowledged a job
# at 15:45:53Z and was told to stop at 15:45:54Z).
#
# So the listener is frozen (SIGSTOP) before the question is asked. Frozen, it
# can accept nothing new, and its own log says whether it already had. If it
# holds a job it is let go and the caller treats the runner as busy. If not, the
# stop is sent while it is still frozen and only then is it let go, so the first
# thing it does on waking is exit. A job GitHub offers in between was never
# acknowledged, and goes to another runner.
#
# ONE FREEZER AT A TIME
#
# drain-stop-when-idle.sh holds a draining runner's listener frozen through the
# end of its last job (see there). Anything else that freezes the listener lets
# it go when it is done, and a thaw from here in the middle of that hold would
# hand the listener back the next job the hold exists to keep from it. So every
# freeze takes a lock first (runner_freeze_lock), and a runner whose lock is
# held counts as busy: whoever holds it is already stopping the runner.

# The seconds an accepted job may take to show a worker. Past this the log line
# is about a job that died or was never acquired, not one about to start.
ACCEPTED_JOB_S=120

runner_has_worker() {
  # -a: macOS pgrep skips its own ancestors otherwise (drain-stop-when-idle.sh).
  pgrep -a -f "$1/bin(\.[^/]+)?/Runner\.Worker" >/dev/null 2>&1
}

# The newest listener log's last word on jobs: accepted and not finished, and
# recent enough that its worker may still be on the way.
runner_accepted_job() {
  local log last at now
  # shellcheck disable=SC2012  # runner-written names: no spaces or newlines
  log="$(ls -t "$1"/_diag/Runner_*.log 2>/dev/null | head -1)"
  [ -n "$log" ] || return 1
  last="$(grep -E 'BrokerMessageListener\] Acknowledging runner request|JobDispatcher\] Job request [0-9]+ for plan .* received|JobDispatcher\] finish job request for job|Runner\] Caught exception from acquiring job' "$log" 2>/dev/null | tail -1)"
  case "$last" in
    *'Acknowledging runner request'*|*' received.'*) ;;
    *) return 1 ;;
  esac
  at="$(printf '%s\n' "$last" | sed -nE 's/^\[([0-9-]+ [0-9:]+)Z .*/\1/p')"
  at="$(date -j -u -f '%Y-%m-%d %H:%M:%S' "$at" +%s 2>/dev/null)" || return 1
  now="$(date -u +%s)"
  [ $((now - at)) -lt "$ACCEPTED_JOB_S" ]
}

runner_listeners() {
  pgrep -a -f "$1/bin(\.[^/]+)?/Runner\.Listener" 2>/dev/null | tr '\n' ' '
}

# 0: this process now holds the runner's freeze lock. 1: a live process does.
#
# A lock whose holder is gone may have died with the listener frozen (a
# SIGKILL runs no trap), so taking it over thaws the listener first. A lock
# with no pid yet is one being taken this instant, not a stale one, unless it
# has stayed that way for longer than taking it could take.
runner_freeze_lock() {
  local lock="$1/.drain-freeze.lock" holder age
  if mkdir "$lock" 2>/dev/null; then
    echo "$$" > "$lock/pid"
    return 0
  fi
  holder="$(cat "$lock/pid" 2>/dev/null)"
  if [ -n "$holder" ]; then
    kill -0 "$holder" 2>/dev/null && return 1
  else
    age=$(( $(date +%s) - $(stat -f %m "$lock" 2>/dev/null || date +%s) ))
    [ "$age" -lt 10 ] && return 1
  fi
  # shellcheck disable=SC2046  # a list of PIDs
  kill -CONT $(runner_listeners "$1") 2>/dev/null
  rm -rf "$lock"
  mkdir "$lock" 2>/dev/null || return 1
  echo "$$" > "$lock/pid"
  return 0
}

runner_freeze_unlock() {
  local lock="$1/.drain-freeze.lock"
  [ "$(cat "$lock/pid" 2>/dev/null)" = "$$" ] && rm -rf "$lock"
  return 0
}

# Whether a listener can be frozen without the kernel hanging up its service.
#
# A process group that becomes orphaned while one of its members is stopped gets
# SIGHUP, every member of it (POSIX; xnu's orphanpg). A runner's service is one
# group: runsvc.sh, node, the listener, the worker and the job's hooks. xnu
# counts the members whose parent is outside the group but in its session, and
# calls the group orphaned when that count drops to zero. launchd is in that
# session, so runsvc.sh makes the count 1. The count also drops, with no rise to
# match, each time a detached process that launchd has adopted exits. So in a
# service just started, the first detached helper to exit takes it from 1 to 0.
# If the listener is frozen at that moment the hangup kills the whole service,
# the worker with it, before it has reported a job whose steps all passed.
#
# At zero or below it can no longer drop TO zero, and a stop is safe.
# `ps -o jobc` prints the count.
runner_hup_safe() {
  local pids jobs
  pids="$(runner_listeners "$1" | tr -s ' ' ',')"
  pids="${pids%,}"
  [ -n "$pids" ] || return 1
  jobs="$(/bin/ps -o jobc= -p "$pids" 2>/dev/null | sort -n | tail -1 | tr -d ' ')"
  case "$jobs" in
    0|-[0-9]*) return 0 ;;
    *) return 1 ;;
  esac
}

# Bring that count to zero now, while nothing in the group is stopped and the
# hangup has nobody to reach: let detached helpers of our own exit until it is.
# Works only from inside the runner's process group, where its hooks run. 1: the
# count would not come down, so the listener must not be frozen.
runner_settle_group() {
  local tries=0
  until runner_hup_safe "$1"; do
    [ "$tries" -lt 10 ] || return 1
    tries=$((tries + 1))
    # The subshell exits at once, so launchd has adopted the sleep by the time
    # the sleep ends.
    ( sleep 0.1 >/dev/null 2>&1 & )
    sleep 0.2
  done
  return 0
}

# Send the stop while the listener is frozen, then let it go. svc.sh waits for
# the service to exit, which a frozen listener cannot do, so it runs beside the
# thaw. A second is ample for launchd to pass the signal down to the listener,
# where it waits, so the first thing the listener does on waking is exit.
stop_frozen_runner() {
  local dir="$1" listeners="$2" stopper
  (cd "$dir" && ./svc.sh stop >/dev/null 2>&1) &
  stopper=$!
  sleep 1
  # shellcheck disable=SC2086
  kill -CONT $listeners 2>/dev/null
  wait "$stopper" 2>/dev/null
}

stop_idle_runner() {
  local dir="$1" listeners
  runner_has_worker "$dir" && return 1

  listeners="$(runner_listeners "$dir")"
  if [ -z "$listeners" ]; then
    (cd "$dir" && ./svc.sh stop >/dev/null 2>&1)
    return 0
  fi

  runner_freeze_lock "$dir" || return 1
  # Never leave a listener frozen or the lock held, however this script ends.
  # shellcheck disable=SC2064,SC2086  # expanded now; a list of PIDs
  trap "kill -CONT $listeners 2>/dev/null; runner_freeze_unlock '$dir'" EXIT
  # shellcheck disable=SC2086
  kill -STOP $listeners 2>/dev/null

  if runner_has_worker "$dir" || runner_accepted_job "$dir"; then
    # shellcheck disable=SC2086
    kill -CONT $listeners 2>/dev/null
    trap - EXIT
    runner_freeze_unlock "$dir"
    return 1
  fi

  stop_frozen_runner "$dir" "$listeners"
  trap - EXIT
  runner_freeze_unlock "$dir"
  return 0
}
