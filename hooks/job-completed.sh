#!/usr/bin/env bash
# Runs after a job's last step, via ACTIONS_RUNNER_HOOK_JOB_COMPLETED in each
# runner's .env. Its whole job is to give back the slot that job-started.sh
# took, so the next queued job can start.
#
# The PID check in common.sh means a leaked slot is eventually reclaimed even if
# this never runs — a job killed with SIGKILL skips its completed hook. This is
# the fast path, not the only path: without it a slot would sit occupied until
# the next admission noticed the worker had exited, which on an idle host could
# be the next push.
#
# Same rule as the started hook: never fail. A non-zero exit here marks the job
# failed after its steps have already succeeded, which is the most confusing
# possible outcome — a green build reported red by its own cleanup.

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${FLEET_ROOT:-$(cd "$HERE/.." && pwd)}"

# ---- Playwright per-test results ingest ------------------------------------
# Parse each Playwright JSON report this job wrote and append normalized outcome
# records to an NDJSON spool, $ROOT/.playwright-outcomes.ndjson. The dashboard
# daemon reads the spool on the coordinator; on any other host the agent ships
# its new lines on the heartbeat (dashboard/lib/admission-ship.js). This hook
# only appends and never fails.
#
# The report is wherever the suite's playwright.config.ts put it, relative to
# the kit's app_dir: `app/` in the one-app repos, `web/app/` since the products
# moved to one repo each (2026-10-24), the root elsewhere. A fixed list of
# `app/` and the root missed every run after that move, so the checkout is
# searched a few levels down instead, skipping dependency and build trees.
# A report older than this job's slot (a leftover the checkout did not clean)
# is not this job's and is skipped.
playwright_reports() {
  local work="$1"
  [ -d "$work" ] || return 0
  find "$work" -maxdepth 5 \
    \( -name node_modules -o -name .git -o -name build -o -name .build \
       -o -name DerivedData -o -name Pods -o -name .gradle -o -name dist \) -prune \
    -o -type f -name results.json \
       \( -path '*/test-results/results.json' -o -path '*/playwright-report/results.json' \) \
       -print 2>/dev/null | head -8
}

ingest_playwright_results() {
  [ -n "${RUNNER_WORKSPACE:-}" ] || return 0
  command -v python3 >/dev/null 2>&1 || return 0
  # RUNNER_WORKSPACE is _work/<repo>; the checkout is _work/<repo>/<repo>.
  local work reports
  work="${RUNNER_WORKSPACE}/$(basename "${RUNNER_WORKSPACE}")"
  reports="$(playwright_reports "$work")"
  [ -n "$reports" ] || return 0
  # The script comes in on stdin, so the report paths go in as one argument.
  python3 - "$ROOT/.playwright-outcomes.ndjson" \
    "${GITHUB_REPOSITORY:-}" "${GITHUB_SHA:-}" "${GITHUB_RUN_ID:-}" "${GITHUB_JOB:-}" \
    "${JOB_SLOT_TS:-0}" "$reports" <<'PYEOF' 2>/dev/null || true
import json, os, sys, time

spool_path, repo, sha, run_id, job_id, slot_ts, paths = sys.argv[1:8]
try:
    since = int(slot_ts)
except ValueError:
    since = 0

def walk(suite, records, file_path=None):
    # Playwright JSON has nested suites: file > describe > test
    fp = suite.get('file') or file_path or suite.get('title', '')
    for spec in suite.get('specs', []):
        title = spec.get('title', '')
        for test in spec.get('tests', []):
            results = test.get('results', [])
            attempts = len(results)
            last = results[-1] if results else {}
            status = last.get('status', 'unknown')
            # A test is flaky if it failed earlier and passed on a retry.
            flaky = attempts > 1 and status == 'passed'
            project = test.get('projectName') or test.get('projectId') or ''
            browser = next((b for b in ('chromium', 'firefox', 'webkit') if b in project.lower()), '')
            records.append({
                'ts': int(time.time() * 1000),
                'repo': repo,
                'head_sha': sha,
                'run_id': run_id,
                'job_id': job_id,
                'browser': browser or None,
                'project': project or None,
                'file': fp,
                'title': title,
                'attempts': attempts,
                'status': status,
                'flaky': flaky,
                'duration_ms': last.get('duration'),
            })
    for child in suite.get('suites', []):
        walk(child, records, fp)

records = []
for path in paths.splitlines():
    try:
        # A few seconds of slack: the slot's ts and a file's mtime are read
        # from different clocks' roundings.
        if since and os.stat(path).st_mtime < since - 5:
            continue
        with open(path) as f:
            report = json.load(f)
    except Exception:
        continue
    for suite in report.get('suites', []):
        walk(suite, records)

if records:
    # One write on an O_APPEND descriptor, so two jobs ending together on one
    # host cannot interleave their lines.
    data = ''.join(json.dumps(r, separators=(',', ':')) + '\n' for r in records).encode()
    try:
        fd = os.open(spool_path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
        try:
            os.write(fd, data)
        finally:
            os.close(fd)
    except Exception:
        pass  # never fail the hook
PYEOF
}

# Last of all, on every way out (the admission-off and no-common.sh exits
# below included): read this job's Playwright reports, then give back the disk
# this job's workspace grew, the checkout's ignored output and, under disk
# pressure, the warm caches beside it (hooks/work-trim.sh). The ingest goes
# first because work-trim takes the checkout's test-results/ with the rest, and
# it is here rather than after the admission check so a host with admission
# off still records its tests. work-trim renames into a trash folder and a
# detached process deletes, so it costs the job a second or two.
JOB_SLOT_TS=0
work_trim_at_exit() {
  ingest_playwright_results
  [ -f "$HERE/work-trim.sh" ] && FLEET_ROOT="$ROOT" bash "$HERE/work-trim.sh" job
  exit 0
}
trap 'work_trim_at_exit' EXIT

# Restore host audio for selected runners before any unrelated early exit below.
# The lease count keeps output muted if another selected job is still active.
[ -f "$HERE/audio-control.sh" ] && FLEET_ROOT="$ROOT" bash "$HERE/audio-control.sh" complete

# Release this simulator job's lease. The final overlapping job shuts down only
# the devices CI introduced; a guardian does the same if cancellation skips
# this completion hook.
[ -f "$HERE/simulator-control.sh" ] && FLEET_ROOT="$ROOT" bash "$HERE/simulator-control.sh" complete

# Stop an Android emulator this job left running (a cancelled or timed-out
# emulator step), with the console's `emu kill` before any signal, so the kit's
# per-runner quick-boot snapshot is never cut off mid-save and the AVD's lock is
# free for this runner's next job. FLEET_EMULATOR_CLEANUP=0 turns it off.
[ -f "$HERE/emulator-control.sh" ] && FLEET_ROOT="$ROOT" bash "$HERE/emulator-control.sh" complete

# Stop the detached processes this job left in its _work. GitHub's own orphan
# scan is answered "not this job's" by shims/ps, so this is what does it.
# FLEET_PROC_REAP=0 turns it off.
[ -f "$HERE/proc-reap.sh" ] && FLEET_ROOT="$ROOT" bash "$HERE/proc-reap.sh" completed

# Same sweep as the started hook. Running it here too means a host that goes
# quiet after a cancelled Postgres job is not left near the 32-segment cap until
# the next job happens to start.
[ -f "$HERE/shm-reap.sh" ] && FLEET_ROOT="$ROOT" bash "$HERE/shm-reap.sh" completed

# ~/ci-artifacts keeps one day (what self-hosted jobs write instead of GitHub
# artifacts, served at the dashboard's /artifacts/). The jobs prune their own
# repo's folder; this catches the rest. Detached, at most every 10 minutes
# host-wide, and it never touches a folder written in the last hour.
# FLEET_CI_ARTIFACTS_PRUNE=0 turns it off. An empty RUNNER_TRACKING_ID keeps
# the runner's end-of-job process sweep from killing it mid-prune.
if [ "${FLEET_CI_ARTIFACTS_PRUNE:-1}" != "0" ] && [ -f "$HERE/ci-artifacts-prune.sh" ]; then
  RUNNER_TRACKING_ID="" nohup bash "$HERE/ci-artifacts-prune.sh" --apply --if-due >/dev/null 2>&1 &
fi

# On a host that is not the coordinator, copy this run's ~/ci-artifacts folder
# to the coordinator, whose /artifacts/ viewer and gallery links serve only its
# own disk (hooks/ci-artifacts-push.sh). Off unless FLEET_CI_ARTIFACTS_PUSH_TO
# is set; detached, so a slow copy never holds the job open.
if [ -f "$HERE/ci-artifacts-push.sh" ]; then
  RUNNER_TRACKING_ID="" FLEET_ROOT="$ROOT" nohup bash "$HERE/ci-artifacts-push.sh" >/dev/null 2>&1 &
fi

# Drain, handled BEFORE the admission-mode check below, because a drain has
# nothing to do with admission and must work on a fleet that never turned
# admission on.
#
# RUNNER_WORKSPACE points into _work inside the runner's own directory, which is
# how the runner's directory is identified from inside a job. Falling back to
# GITHUB_WORKSPACE covers older runner versions.
#
# Launched detached, with output discarded, and this hook returns immediately.
# Doing the stop here instead would unload the LaunchAgent while the worker is
# still reporting this job's result, turning a passing job into a lost runner —
# see scripts/drain-stop-when-idle.sh. It is started now, while the worker is
# still alive, because that is when it can freeze the listener before GitHub
# offers it the next job.
#
# An empty RUNNER_TRACKING_ID, as for the other detached helpers: the runner's
# end-of-job orphan sweep SIGKILLs what still carries the job's id, and this
# process outlives the job by design. Killed outright while it holds the
# listener frozen, it would leave the runner wedged, online and taking nothing.
DRAIN_WS="${RUNNER_WORKSPACE:-${GITHUB_WORKSPACE:-}}"
if [ -n "$DRAIN_WS" ]; then
  # .../<runner-dir>/_work/<repo>/<repo> — walk up to the directory holding _work.
  DRAIN_DIR="${DRAIN_WS%%/_work/*}"
  if [ -f "$DRAIN_DIR/.drain-stop" ] && [ -x "$ROOT/scripts/drain-stop-when-idle.sh" ]; then
    RUNNER_TRACKING_ID="" nohup "$ROOT/scripts/drain-stop-when-idle.sh" "$DRAIN_DIR" >/dev/null 2>&1 &
  fi
fi

# shellcheck source=hooks/common.sh
. "$HERE/common.sh" 2>/dev/null || exit 0

[ "$ADMIT_MODE" = "off" ] && exit 0

KEY="$(admit_key)"

# How long the slot was held, read from the slot file before it is removed. This
# is the job's execution time as the host saw it, which is the number that
# matters for concurrency accounting — GitHub's own duration includes the queue.
HELD=0
SLOT="$ADMIT_SLOTS/$KEY"
if [ -f "$SLOT" ]; then
  TS="$(sed -n 's/^ts=//p' "$SLOT" 2>/dev/null | head -1)"
  case "$TS" in
    '' | *[!0-9]*) ;;
    *) HELD=$(($(admit_now) - TS)); JOB_SLOT_TS="$TS" ;;
  esac
  # The lane this job ran in, for the release line: the dashboard's job-class
  # history and the per-lane running counts are read from these.
  if [ "$ADMIT_LANES" != off ]; then
    ADMIT_LANE="$(sed -n 's/^lane=//p' "$SLOT" 2>/dev/null | head -1)" || ADMIT_LANE=""
  fi
fi

admit_free_slot "$KEY"

BUSY=0
if admit_lock; then
  BUSY="$(admit_live_slots)"
  [ "$ADMIT_LANES" = off ] || admit_lane_counts "$BUSY"
  admit_unlock
fi

# HELD is reported as ran_s, not as a wait: this job did not wait, it occupied a
# slot for that long.
admit_log released '' 0 "$BUSY" "$HELD"
