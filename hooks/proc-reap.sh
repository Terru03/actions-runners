#!/usr/bin/env bash
# Stops the processes a finished job left running in its runner's _work.
#
#   proc-reap.sh completed              # job-completed.sh: what this job left
#   proc-reap.sh started                # job-started.sh: what an earlier job left
#   proc-reap.sh sweep [--dry-run] [runner-dir...]
#                                       # cleanup.sh, every tick: idle runners
#
# THE LEAK. Playwright starts each `webServer` detached, in a process group of
# its own, and stops it in its teardown. A cancelled step gets SIGINT, then
# SIGTERM 7.5 s later, then SIGKILL for its process tree 2.5 s after that. If
# the test runner dies before its teardown is done, the servers are re-parented
# to launchd and nothing is left that knows them. The GitHub runner's own answer
# is to kill whatever still carries the job's RUNNER_TRACKING_ID at "Complete
# job", but on these hosts shims/ps answers that scan "could not read" (it cost
# minutes of CPU per job). On ultra a web e2e job cancelled on 2026-12-17 left
# two `wrangler dev` trees that way; three days later one workerd held 5 GB.
#
# WHAT IS STOPPED: a whole process tree, and only when all of this holds.
#   - Its top process belongs to launchd (parent 1), is ours, and has its
#     working directory or its executable inside <runner>/_work. A running job
#     is a child of its Runner.Listener, and a person's shell of sshd or a
#     terminal, so neither is ever the top of such a tree. The path is read from
#     the kernel (lsof), never from the arguments: `tail -f …/_work/x` is not
#     in _work.
#   - Nothing in it has a terminal.
#   - It is not one of the fleet's detached helpers, or any process that asked
#     to outlive its job the documented way, with an empty RUNNER_TRACKING_ID.
#   - If any of its environments can be read, one of them carries a tracking
#     id: a server a person started by hand in a checkout does not. (macOS hides
#     the environment of Apple's own binaries and of a process that rewrote its
#     title, such as `npm exec`, so an unreadable tree goes by its place alone.)
#   - `started`: it began before this job's Runner.Worker did.
#     `sweep`: its runner has no Runner.Worker at all.
# Daemons the host shares (adb, Gradle, Kotlin, emulators, simulators) are left
# out even inside such a tree; they have their own cleanups.
#
# SIGTERM first, SIGKILL after FLEET_PROC_REAP_TERM_WAIT_S. A pid is signaled
# only while its start time is still the one that was judged.
#
# Never fails its caller, and gives up on a slow lsof rather than hold a job.

set -u
trap 'exit 0' EXIT

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${FLEET_ROOT:-$(cd "$HERE/.." && pwd)}"
# shellcheck source=/dev/null
[ -f "$ROOT/fleet.env" ] && . "$ROOT/fleet.env"
[ "${FLEET_PROC_REAP:-1}" = "0" ] && exit 0

PHASE="${1:-}"
[ $# -gt 0 ] && shift
# /bin/ps by path: shims/ps is first on a job's PATH.
PS="${FLEET_PS:-/bin/ps}"
LSOF="${FLEET_LSOF:-/usr/sbin/lsof}"
LOG="${FLEET_PROC_REAP_LOG:-$ROOT/dashboard/logs/proc-reap.ndjson}"
TERM_WAIT="${FLEET_PROC_REAP_TERM_WAIT_S:-5}"
case "$TERM_WAIT" in '' | *[!0-9]*) TERM_WAIT=5 ;; esac
LSOF_WAIT="${FLEET_PROC_REAP_LSOF_WAIT_S:-10}"
case "$LSOF_WAIT" in '' | *[!0-9]*) LSOF_WAIT=10 ;; esac
export LC_ALL=C

ROOT_P="$(cd "$ROOT" 2>/dev/null && pwd -P)" || exit 0
ME="$(id -u)"
DRY=0
TMP="$(mktemp -d "${TMPDIR:-/tmp}/proc-reap.XXXXXX")" || exit 0
trap 'rm -rf "$TMP"; exit 0' EXIT

# pid ppid uid tty start(5 words, joined by _) rss_kb command…
snapshot() {
  "$PS" -axww -o pid=,ppid=,uid=,tty=,lstart=,rss=,command= 2>/dev/null \
    | awk '{ s = $5 "_" $6 "_" $7 "_" $8 "_" $9
             printf "%s %s %s %s %s %s", $1, $2, $3, $4, s, $10
             for (i = 11; i <= NF; i++) printf " %s", $i
             print "" }'
}

epoch() { date -j -f '%a_%b_%d_%T_%Y' "$1" +%s 2>/dev/null; }

# The runner directory, canonical, if it is one of this fleet's.
runner_dir() {
  local d
  d="$(cd "$1" 2>/dev/null && pwd -P)" || return 1
  [ "${d%/*}" = "$ROOT_P" ] && [ -f "$d/.runner" ] && [ -d "$d/_work" ] || return 1
  printf '%s' "$d"
}

# Daemons every job and person on the host shares, by what their command runs.
SHARED='(^|/)(adb|emulator|qemu-system-[^ ]*|launchd_sim|Simulator|sccache|tmux|screen|SCREEN)( |$)|GradleDaemon|KotlinCompileDaemon|/CoreSimulator/'

# "<pid> <path>" for the working directory and the executable of each launchd
# child that could be a leftover. macOS's own and installed apps are dropped
# before lsof, which is what keeps it quick. /usr/bin is not: a release job
# leaves `log stream` behind.
orphan_paths() {
  local pids lp i=0
  pids="$(awk -v me="$ME" '$2 == 1 && $3 == me && $4 == "??" \
    && $7 !~ /^\/(System|Library|Applications|usr\/libexec)\// { print $1 }' "$TMP/procs" | paste -sd, -)"
  [ -n "$pids" ] || return 0
  "$LSOF" -nP -w -a -d cwd,txt -p "$pids" -Fpfn > "$TMP/lsof" 2>/dev/null &
  lp=$!
  while kill -0 "$lp" 2>/dev/null; do
    if [ "$i" -ge $((LSOF_WAIT * 10)) ]; then
      kill -KILL "$lp" 2>/dev/null
      wait "$lp" 2>/dev/null
      echo "fleet: lsof took over ${LSOF_WAIT}s; leftover processes not checked" >&2
      return 1
    fi
    sleep 0.1
    i=$((i + 1))
  done
  # The first txt entry is the executable; the rest are its libraries.
  awk '/^p/ { p = substr($0, 2); t = 0 }
       /^f/ { f = substr($0, 2) }
       /^n/ { if (f == "cwd" || (f == "txt" && !t)) print p, substr($0, 2)
              if (f == "txt") t = 1 }' "$TMP/lsof"
}

# The pids of the tree under $1 in $TMP/procs, top first, leaving out shared
# daemons and all below them.
tree() {
  awk -v top="$1" -v shared="$SHARED" '
    { pid[NR] = $1; par[NR] = $2; c = $0
      sub(/^([^ ]+ ){6}/, "", c); bad[$1] = (c ~ shared) }
    END {
      if (bad[top]) exit
      q[1] = top; n = 1
      for (h = 1; h <= n; h++) {
        print q[h]
        for (i = 1; i <= NR; i++)
          if (par[i] == q[h] && pid[i] != q[h] && !bad[pid[i]]) q[++n] = pid[i]
      }
    }' "$TMP/procs"
}

field() { awk -v p="$1" -v f="$2" '$1 == p { print $f; exit }' "$TMP/procs"; }

# Why this tree stays, or nothing when it may go.
kept_because() {
  local top="$1" pids="$2" p plain full readable=0 tracked=0 cmd
  cmd="$(awk -v p="$top" '$1 == p { sub(/^([^ ]+ ){6}/, ""); print; exit }' "$TMP/procs")"
  case "$cmd" in
    *"$ROOT/hooks/"* | *"$ROOT/scripts/"* | *"$ROOT_P/hooks/"* | *"$ROOT_P/scripts/"*)
      echo "a fleet helper"; return ;;
  esac
  for p in $pids; do
    [ "$(field "$p" 4)" = "??" ] || { echo "has a terminal"; return; }
    [ "$(field "$p" 3)" = "$ME" ] || { echo "another user's"; return; }
    plain="$("$PS" -ww -o command= -p "$p" 2>/dev/null)"
    full="$("$PS" -E -ww -o command= -p "$p" 2>/dev/null)"
    [ "${#full}" -gt "${#plain}" ] || continue
    full=" ${full#"$plain"} "
    readable=1
    case "$full" in
      *" RUNNER_TRACKING_ID= "*)
        [ "$p" = "$top" ] && { echo "asked to outlive its job"; return; } ;;
      *" RUNNER_TRACKING_ID="*) tracked=1 ;;
    esac
  done
  [ "$readable" = 1 ] && [ "$tracked" = 0 ] && echo "not started by a job"
}

# Still the process that was judged: same pid, same start time.
same() {
  local now
  now="$("$PS" -o lstart= -p "$1" 2>/dev/null | awk '{ print $1 "_" $2 "_" $3 "_" $4 "_" $5 }')"
  [ -n "$now" ] && [ "$now" = "$2" ]
}

json_str() { printf '%s' "${1:-}" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/[[:cntrl:]]//g'; }

# stop_tree <runner dir> <top pid> <pids>
stop_tree() {
  local dir="$1" top="$2" pids="$3" p start list="" kb=0 killed=0 n=0 i=0 left what began
  for p in $pids; do
    list="$list$p $(field "$p" 5)
"
    kb=$((kb + $(field "$p" 6)))
    n=$((n + 1))
  done
  # Three words, not the whole command: arguments can hold credentials.
  what="$(awk -v p="$top" '$1 == p { print $7, $8, $9; exit }' "$TMP/procs" | cut -c1-200)"
  began="$(field "$top" 5 | tr _ ' ')"
  if [ "$DRY" = 1 ]; then
    echo "fleet: [dry-run] would stop $n process(es) left in ${dir##*/}/_work: pid $top ($what), since $began, $((kb / 1024)) MB"
    return 0
  fi
  while read -r p start; do
    [ -n "$p" ] && same "$p" "$start" && kill -TERM "$p" 2>/dev/null
  done <<< "$list"
  while :; do
    left=""
    while read -r p start; do
      [ -n "$p" ] && same "$p" "$start" && left="$left$p $start
"
    done <<< "$list"
    [ -n "$left" ] && [ "$i" -lt $((TERM_WAIT * 5)) ] || break
    sleep 0.2
    i=$((i + 1))
  done
  while read -r p start; do
    [ -n "$p" ] && same "$p" "$start" && kill -KILL "$p" 2>/dev/null && killed=$((killed + 1))
  done <<< "$left"
  echo "fleet: stopped $n process(es) a finished job left in ${dir##*/}/_work: pid $top ($what), since $began, $((kb / 1024)) MB, $killed needed SIGKILL"
  mkdir -p "$(dirname "$LOG")" 2>/dev/null || return 0
  printf '{"ts":%s,"event":"reaped","phase":"%s","runner":"%s","repo":"%s","run":"%s","pid":%s,"pids":"%s","began":"%s","rss_kb":%s,"killed":%s,"what":"%s"}\n' \
    "$(date +%s)" "$(json_str "$PHASE")" "$(json_str "${dir##*/}")" \
    "$(json_str "${GITHUB_REPOSITORY:-}")" "$(json_str "${GITHUB_RUN_ID:-}")" \
    "$top" "$(printf '%s' "$pids" | tr '\n' ' ')" "$(json_str "$began")" "$kb" "$killed" "$(json_str "$what")" \
    >> "$LOG" 2>/dev/null
}

# The Runner.Worker above this hook, else the hook itself: what began before it
# is an earlier job's.
job_began() {
  local pid
  pid="$(awk -v me="$$" '{ par[$1] = $2; if ($7 ~ /\/Runner\.Worker$/) w[$1] = 1 }
    END { for (p = me; p > 1 && p in par; p = par[p]) if (w[p]) { print p; exit }
          print me }' "$TMP/procs")"
  epoch "$(field "$pid" 5)"
}

worker_running() {
  "$PS" -axww -o command= 2>/dev/null \
    | awk -v d="$1/bin" 'index($0, d) == 1 && /\/Runner\.Worker( |$)/ { f = 1 } END { exit !f }'
}

DIRS=""
case "$PHASE" in
  started | completed)
    WS="${RUNNER_WORKSPACE:-}"
    RD="${WS%/_work/*}"
    [ -n "$WS" ] && [ "$RD" != "$WS" ] || exit 0
    DIRS="$(runner_dir "$RD")" || exit 0
    ;;
  sweep)
    [ "${1:-}" = "--dry-run" ] && { DRY=1; shift; }
    [ $# -gt 0 ] || set -- "$ROOT_P"/*/
    for d in "$@"; do
      d="$(runner_dir "$d")" && DIRS="$DIRS$d
"
    done
    ;;
  *) exit 0 ;;
esac

snapshot > "$TMP/procs"
orphan_paths > "$TMP/paths" || exit 0
# Only tops found in some _work are looked at again, in a fresh table: lsof can
# take seconds, and a pid may have gone or been reused since.
cp "$TMP/procs" "$TMP/before"
grep -q '/_work\(/\|$\)' "$TMP/paths" || exit 0
snapshot > "$TMP/procs"
CUTOFF=""
[ "$PHASE" = started ] && { CUTOFF="$(job_began)"; [ -n "$CUTOFF" ] || exit 0; }

while read -r dir; do
  [ -n "$dir" ] || continue
  WORK_P="$(cd "$dir/_work" 2>/dev/null && pwd -P)" || continue
  tops="$(awk -v w="$WORK_P" '{ p = $1; sub(/^[^ ]+ /, "")
    if (($0 == w || index($0, w "/") == 1) && !seen[p]++) print p }' "$TMP/paths")"
  for top in $tops; do
    start="$(field "$top" 5)"
    [ -n "$start" ] && [ "$(field "$top" 2)" = 1 ] || continue
    [ "$start" = "$(awk -v p="$top" '$1 == p { print $5; exit }' "$TMP/before")" ] || continue
    if [ "$PHASE" = started ]; then
      at="$(epoch "$start")"
      [ -n "$at" ] && [ "$at" -lt "$CUTOFF" ] || continue
    fi
    pids="$(tree "$top")"
    [ -n "$pids" ] || continue
    why="$(kept_because "$top" "$pids")"
    if [ -n "$why" ]; then
      [ "$DRY" = 1 ] && echo "fleet: [dry-run] keep pid $top in ${dir##*/}/_work: $why"
      continue
    fi
    # Asked last, so a job that began during the checks keeps its runner's tree.
    if [ "$PHASE" = sweep ] && worker_running "$dir"; then
      [ "$DRY" = 1 ] && echo "fleet: [dry-run] keep pid $top in ${dir##*/}/_work: a job is running"
      continue
    fi
    stop_tree "$dir" "$top" "$pids"
  done
done <<< "$DIRS"
exit 0
