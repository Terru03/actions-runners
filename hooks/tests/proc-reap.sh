#!/usr/bin/env bash
# Exercises proc-reap.sh with real processes in a throwaway fleet root: a small
# C program stands in for a dev server, so its environment can be read back (an
# Apple binary's cannot) and it can ignore SIGTERM. Each one exits by itself
# after two minutes, whatever happens here.
set -uo pipefail

HOOKS="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(cd "$(mktemp -d "${TMPDIR:-/tmp}/proc-reap-test.XXXXXX")" && pwd -P)"
ROOT="$T/root"
LOG="$ROOT/dashboard/logs/proc-reap.ndjson"
PASS=0
FAIL=0
STARTED=""

cleanup() {
  local p
  for p in $STARTED; do kill -KILL "$p" 2>/dev/null; done
  rm -rf "$T"
}
trap cleanup EXIT

ok() {
  if [ "$2" = "$3" ]; then
    echo "  PASS  $1 ($2)"
    PASS=$((PASS + 1))
  else
    echo "  FAIL  $1 — expected '$3', got '$2'"
    FAIL=$((FAIL + 1))
  fi
}

# srv <pidfile> [deaf] [child] …   a server; deaf ignores SIGTERM, child forks one more
# Runner.Worker run <command>      runs the command as its child, like the runner
cat > "$T/srv.c" <<'EOC'
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc > 2 && !strcmp(argv[1], "run")) return system(argv[2]) ? 1 : 0;
  for (int i = 2; i < argc; i++) {
    if (!strcmp(argv[i], "deaf")) signal(SIGTERM, SIG_IGN);
    if (!strcmp(argv[i], "child")) fork();
  }
  alarm(120);
  FILE *f = fopen(argv[1], "a");
  if (f) { fprintf(f, "%d\n", getpid()); fclose(f); }
  for (;;) pause();
}
EOC
cc -o "$T/srv" "$T/srv.c" || { echo "FAIL: no C compiler"; exit 1; }

mkdir -p "$ROOT/hooks"
: > "$ROOT/fleet.env"
for r in web web-2; do
  mkdir -p "$ROOT/$r/_work/app/app" "$ROOT/$r/bin"
  echo '{}' > "$ROOT/$r/.runner"
  cp "$T/srv" "$ROOT/$r/bin/Runner.Worker"
done
WEB="$ROOT/web/_work/app/app"
N=0

# launch <how many pids> <cwd> <exe> [args…]: detached, so launchd is its
# parent. TRACK is its RUNNER_TRACKING_ID ("-" for none). Sets PIDS.
launch() {
  local want="$1" dir="$2" exe="$3" i=0
  shift 3
  N=$((N + 1))
  (
    cd "$dir" || exit 1
    if [ "${TRACK:-github_test}" = - ]; then unset RUNNER_TRACKING_ID; else export RUNNER_TRACKING_ID="${TRACK-github_test}"; fi
    "$exe" "$T/pid.$N" "$@" </dev/null >/dev/null 2>&1 &
  )
  while [ "$(cat "$T/pid.$N" 2>/dev/null | wc -l | tr -d ' ')" != "$want" ] && [ "$i" -lt 100 ]; do
    sleep 0.1
    i=$((i + 1))
  done
  PIDS="$(tr '\n' ' ' < "$T/pid.$N" 2>/dev/null)"
  STARTED="$STARTED $PIDS"
}

alive() {
  local p n=0
  for p in $1; do kill -0 "$p" 2>/dev/null && n=$((n + 1)); done
  echo "$n"
}

reap() {
  FLEET_ROOT="$ROOT" RUNNER_WORKSPACE="${WS:-$ROOT/web/_work/app}" FLEET_PROC_REAP_TERM_WAIT_S=1 \
    GITHUB_REPOSITORY=acme/app GITHUB_RUN_ID=7 bash "$HOOKS/proc-reap.sh" "$@" 2>&1
}
field() { tail -1 "$LOG" 2>/dev/null | sed -n -e "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p" -e t -e "s/.*\"$1\":\([0-9-]*\).*/\1/p"; }
stop() { local p; for p in $1; do kill -KILL "$p" 2>/dev/null; done; }

echo "== a cancelled job's detached server goes, with its children =="
launch 2 "$WEB" "$T/srv" child --var KEY:not-for-the-log
# Either may write its pid first: one is launchd's, the other its child.
ok "two processes, one of them launchd's" \
  "$(for p in $PIDS; do ps -o ppid= -p "$p" | tr -d ' '; done | grep -cx 1) $(alive "$PIDS")" "1 2"
OUT="$(reap completed)"
ok "exit status" "$?" "0"
ok "both stopped" "$(alive "$PIDS")" "0"
ok "the job log says so" "$(printf '%s' "$OUT" | grep -c 'stopped 2 process(es) a finished job left in web/_work')" "1"
ok "logged the runner, repo and phase" "$(field runner) $(field repo) $(field phase)" "web acme/app completed"
ok "SIGTERM was enough" "$(field killed)" "0"
ok "no credentials from the arguments" "$(printf '%s' "$OUT$(cat "$LOG")" | grep -c not-for-the-log)" "0"

echo "== one that ignores SIGTERM gets SIGKILL =="
launch 1 "$WEB" "$T/srv" deaf
reap completed >/dev/null
ok "stopped" "$(alive "$PIDS")" "0"
ok "logged as killed" "$(field killed)" "1"

echo "== an executable inside _work counts, wherever it runs =="
mkdir -p "$ROOT/web/_work/_tool"
cp "$T/srv" "$ROOT/web/_work/_tool/workerd"
launch 1 / "$ROOT/web/_work/_tool/workerd"
reap completed >/dev/null
ok "stopped" "$(alive "$PIDS")" "0"

echo "== an unreadable environment goes by its place (Apple's own binaries) =="
( cd "$WEB" && exec /bin/sleep 120 ) </dev/null >/dev/null 2>&1 &
CHILD=$!   # this test's own child first: a live job's process
STARTED="$STARTED $CHILD"
( cd "$WEB" && { /bin/sleep 121 >/dev/null 2>&1 & echo $! > "$T/sleep"; } )
PIDS="$(cat "$T/sleep")"
STARTED="$STARTED $PIDS"
reap completed >/dev/null
ok "launchd's child stopped" "$(alive "$PIDS")" "0"
ok "a process whose parent lives is kept" "$(alive "$CHILD")" "1"
stop "$CHILD"
wait "$CHILD" 2>/dev/null

echo "== what is not this runner's leftover is kept =="
rm -f "$LOG"
KEEP=""
launch 1 "$ROOT/web-2/_work/app/app" "$T/srv"; KEEP="$KEEP $PIDS"; OTHER="$PIDS"
launch 1 "$ROOT" "$T/srv" "$WEB/server.log"; KEEP="$KEEP $PIDS"; ARGS="$PIDS"
TRACK='' launch 1 "$WEB" "$T/srv"; KEEP="$KEEP $PIDS"; HELPER="$PIDS"
TRACK=- launch 1 "$WEB" "$T/srv"; KEEP="$KEEP $PIDS"; PERSON="$PIDS"
cp "$T/srv" "$T/adb"
launch 1 "$WEB" "$T/adb"; KEEP="$KEEP $PIDS"; ADB="$PIDS"
launch 1 "$WEB" "$T/srv" org.gradle.launcher.daemon.bootstrap.GradleDaemon; KEEP="$KEEP $PIDS"; GRADLE="$PIDS"
mkdir -p "$WEB/hooks"
launch 1 "$WEB" "$T/srv" "$ROOT/hooks/audio-control.sh"; KEEP="$KEEP $PIDS"; HOOK="$PIDS"
TTY_PID="$T/pid.tty"
( cd "$WEB" && RUNNER_TRACKING_ID=github_test script -q /dev/null "$T/srv" "$TTY_PID" </dev/null >/dev/null 2>&1 & )
for _ in $(seq 50); do [ -s "$TTY_PID" ] && break; sleep 0.1; done
TERMINAL="$(cat "$TTY_PID" 2>/dev/null)"
STARTED="$STARTED $TERMINAL"
ok "the terminal case really has one" "$([ "$(ps -o tty= -p "$TERMINAL" | tr -d ' ')" != '??' ] && echo yes)" "yes"
reap completed >/dev/null
ok "another runner's" "$(alive "$OTHER")" "1"
ok "one that only names _work in its arguments" "$(alive "$ARGS")" "1"
ok "one with an empty RUNNER_TRACKING_ID" "$(alive "$HELPER")" "1"
ok "one a person started (no tracking id)" "$(alive "$PERSON")" "1"
ok "the shared adb server" "$(alive "$ADB")" "1"
ok "a Gradle daemon" "$(alive "$GRADLE")" "1"
ok "a fleet helper" "$(alive "$HOOK")" "1"
ok "one with a terminal" "$(alive "$TERMINAL")" "1"
ok "nothing logged" "$([ -f "$LOG" ] && echo log || echo none)" "none"
stop "$KEEP $TERMINAL"

echo "== started: an earlier job's goes, this job's stays =="
launch 1 "$WEB" "$T/srv"
OLD="$PIDS"
sleep 1.1   # ps shows whole seconds
cat > "$T/job.sh" <<EOS
cd "$WEB" && { RUNNER_TRACKING_ID=github_now "$T/srv" "$T/pid.now" </dev/null >/dev/null 2>&1 & }
while [ ! -s "$T/pid.now" ]; do sleep 0.1; done
cd /
( FLEET_ROOT="$ROOT" RUNNER_WORKSPACE="$ROOT/web/_work/app" bash "$HOOKS/proc-reap.sh" started )
EOS
# The server is orphaned by a subshell of its own, under the live worker.
sed -i '' -e 's/^cd "\(.*\)" && { \(.*\) }$/( cd "\1" \&\& { \2 } )/' "$T/job.sh"
"$ROOT/web/bin/Runner.Worker" run "bash $T/job.sh" >/dev/null
NEW="$(cat "$T/pid.now")"
STARTED="$STARTED $NEW"
ok "the new one is launchd's too" "$(ps -o ppid= -p "$NEW" | tr -d ' ')" "1"
ok "the earlier job's stopped" "$(alive "$OLD")" "0"
ok "this job's kept" "$(alive "$NEW")" "1"
ok "logged the phase" "$(field phase)" "started"
stop "$NEW"

echo "== sweep: idle runners only, and a dry run touches nothing =="
launch 1 "$WEB" "$T/srv"; A="$PIDS"
launch 1 "$ROOT/web-2/_work/app/app" "$T/srv"; B="$PIDS"
"$ROOT/web-2/bin/Runner.Worker" "$T/pid.worker" &
WORKER=$!
STARTED="$STARTED $WORKER"
while [ ! -s "$T/pid.worker" ]; do sleep 0.1; done
OUT="$(reap sweep --dry-run)"
ok "dry run names it" "$(printf '%s' "$OUT" | grep -c '\[dry-run\] would stop 1 process(es) left in web/_work')" "1"
ok "and the busy runner" "$(printf '%s' "$OUT" | grep -c 'web-2/_work: a job is running')" "1"
ok "dry run stopped nothing" "$(alive "$A $B")" "2"
reap sweep >/dev/null
ok "the idle runner's stopped" "$(alive "$A")" "0"
ok "the busy runner's kept" "$(alive "$B")" "1"
kill -KILL "$WORKER"; wait "$WORKER" 2>/dev/null
reap sweep "$T" "$ROOT/web" >/dev/null
ok "a sweep of other directories leaves it" "$(alive "$B")" "1"
reap sweep >/dev/null
ok "stopped once its job is over" "$(alive "$B")" "0"

echo "== a slow lsof, a foreign workspace and FLEET_PROC_REAP=0 stop nothing =="
launch 1 "$WEB" "$T/srv"
printf '#!/bin/sh\nexec sleep 30\n' > "$T/lsof"; chmod +x "$T/lsof"
T0="$(date +%s)"
OUT="$(FLEET_LSOF="$T/lsof" FLEET_PROC_REAP_LSOF_WAIT_S=1 reap completed)"
ok "gave up, exit status" "$?" "0"
ok "within a few seconds" "$([ $(($(date +%s) - T0)) -lt 10 ] && echo yes)" "yes"
ok "and said so" "$(printf '%s' "$OUT" | grep -c 'not checked')" "1"
WS="$T/elsewhere/_work/app" reap completed >/dev/null
WS="" RUNNER_WORKSPACE="" FLEET_ROOT="$ROOT" bash "$HOOKS/proc-reap.sh" completed
echo "FLEET_PROC_REAP=0" > "$ROOT/fleet.env"
reap completed >/dev/null
ok "still running" "$(alive "$PIDS")" "1"
stop "$PIDS"

echo "== the hooks and the cleanup timer call it =="
ok "job-started.sh" "$(grep -c 'bash "$HERE/proc-reap.sh" started' "$HOOKS/job-started.sh")" "1"
ok "job-completed.sh" "$(grep -c 'bash "$HERE/proc-reap.sh" completed' "$HOOKS/job-completed.sh")" "1"
ok "cleanup.sh" "$(grep -c 'hooks/proc-reap.sh" sweep' "$HOOKS/../cleanup.sh")" "1"

echo
echo "passed $PASS, failed $FAIL"
[ "$FAIL" -eq 0 ]
