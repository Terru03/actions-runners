#!/usr/bin/env bash
# Reclaim the disk that CI quietly eats on this Mac.
#
#   ./cleanup.sh                  # dry run — prints what it WOULD delete, touches nothing
#   ./cleanup.sh --apply          # actually delete
#   ./cleanup.sh --apply --auto   # what the LaunchAgent runs every 15 minutes:
#                                 # nothing unless disk is under the pressure line
#                                 # or a day has passed since the last full run
#
# Dry run is the default on purpose. This machine is a person's laptop as well as
# the build fleet, and everything below is shared with their interactive Xcode —
# DerivedData in particular. A cleanup that runs unattended should be one you have
# already watched run once.
#
# What it does NOT do, deliberately:
#   - never `simctl shutdown all`, never kill CoreSimulatorService. Those close
#     simulators the user is working in. `delete unavailable` only removes devices
#     whose runtime is already gone, which nothing can be using.
#   - never touch a checkout's tracked files or .git in _work, and never a
#     warm build cache a job used this week: wiping them makes every job
#     re-clone and recompile from cold. One exception, for the .git alone: an
#     idle runner's checkout whose .git is over FLEET_CLEANUP_GIT_MAX_GB (2)
#     AND in more than FLEET_CLEANUP_GIT_MAX_PACKS (300) packs goes whole, and
#     the next actions/checkout clones it again. There the clone is the cheap
#     side: every fetch into a partial clone (blob:none) adds packs and
#     gc.auto=0 means nothing ever joins them, so on ultra (2026-12-21) one
#     northwind runner held 963 packs, 10.7 GB, for 0.33 GB of objects, five
#     held 24 GB, and the disk was under the admission floor. Both limits must
#     be passed: a repo that is simply big arrives in a few packs and stays.
#     Never repack or gc one instead (see "Checkouts whose .git" below).
#     A checkout's ignored output goes (the
#     next actions/checkout deletes it anyway); warm caches (everything beside
#     the checkout in _work/<repo>/: DerivedData-*, spm-*, venvs, …) go after
#     FLEET_CLEANUP_RUNNER_CACHE_DAYS without use, or all of an idle runner's
#     under disk pressure, as do its Playwright browsers
#     (hooks/work-trim.sh; the job-completed hook does the same to the job's
#     own workspace as the job ends).
#   - never delete a simulator or Android AVD that is not a runner's own
#     ci- (or shots-) device. Others are only ever shut down (one booted
#     longer than FLEET_CLEANUP_SIM_STRAY_S that no host process names, while
#     Simulator.app is closed) or erased (one shut down and untouched for
#     FLEET_CLEANUP_DEVICE_IDLE_DAYS); FLEET_CLEANUP_DEVICE_KEEP names the
#     Fleet Runner lab's, which are never touched at all.
#     A CI device is deleted only while it is shut down, untouched for
#     FLEET_CLEANUP_SIM_STALE_HOURS (24), its runner is not building, and
#     neither Load Warden nor the Fleet Runner registry lists it; if either
#     cannot be read, no device is changed.
#   - never throw away a runner's quick-boot snapshot AVD (the kit's
#     emulator_snapshot) while its runner exists and used it in the last
#     FLEET_CLEANUP_AVD_KEEP_DAYS. Its snapshot goes to stay under
#     FLEET_CLEANUP_AVD_KEEP_GB, and it is wiped back to its base images
#     after FLEET_CLEANUP_DEVICE_IDLE_DAYS idle or, below the admission
#     floor, first of all.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
[ -f "$HERE/fleet.env" ] && . "$HERE/fleet.env"
ROOT="${FLEET_ROOT:-$HERE}"

APPLY=0
AUTO=0
for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    --auto) AUTO=1 ;;
  esac
done

DERIVED="$HOME/Library/Developer/Xcode/DerivedData"
DERIVED_AGE_DAYS=7
# Per-runner warm build caches the kit keeps beside each checkout. A week
# without a build reading them means the next one rebuilds anyway.
RUNNER_CACHE_DAYS="${FLEET_CLEANUP_RUNNER_CACHE_DAYS:-7}"
case "$RUNNER_CACHE_DAYS" in '' | *[!0-9]*) RUNNER_CACHE_DAYS=7 ;; esac
# A checkout whose .git is over this many GB in more than this many packs is
# removed for a fresh clone (see the header). FLEET_CLEANUP_GIT_MAX_GB=0 turns
# that off.
GIT_MAX_GB="${FLEET_CLEANUP_GIT_MAX_GB:-2}"
case "$GIT_MAX_GB" in '' | *[!0-9]*) GIT_MAX_GB=2 ;; esac
GIT_MAX_PACKS="${FLEET_CLEANUP_GIT_MAX_PACKS:-300}"
case "$GIT_MAX_PACKS" in '' | *[!0-9]*) GIT_MAX_PACKS=300 ;; esac
# Runner _diag logs (Runner_*.log, Worker_*.log). Five days keeps a week's
# incidents readable; at 14 they were 13.6 GB across ultra's runners
# (2026-11-05).
DIAG_AGE_DAYS="${FLEET_CLEANUP_DIAG_DAYS:-5}"
case "$DIAG_AGE_DAYS" in '' | *[!0-9]*) DIAG_AGE_DAYS=5 ;; esac
# A CI simulator (ci-<runner>…, agent-shots-<runner>) shut down and untouched
# for this many hours is deleted rather than erased: its job creates it again.
# ultra, 2026-11-05: 63 devices, 50 GB under CoreSimulator/Devices. The old
# setting, FLEET_CLEANUP_SIM_IDLE_DAYS, still counts (in days) when this one
# is not set.
SIM_STALE_H="${FLEET_CLEANUP_SIM_STALE_HOURS:-}"
case "$SIM_STALE_H" in
  '' | *[!0-9]*)
    case "${FLEET_CLEANUP_SIM_IDLE_DAYS:-}" in
      '' | *[!0-9]*) SIM_STALE_H=24 ;;
      *) SIM_STALE_H=$(( 10#$FLEET_CLEANUP_SIM_IDLE_DAYS * 24 )) ;;
    esac ;;
esac
[ "$SIM_STALE_H" -lt 1 ] && SIM_STALE_H=24
# What else may be using a simulator, by UDID: Load Warden (its CLI) and the
# Fleet Runner lab's device registry. Empty skips that check.
SIM_WARDEN="${FLEET_CLEANUP_WARDEN-warden}"
SIM_LAB_URL="${FLEET_CLEANUP_LAB_DEVICES_URL-http://127.0.0.1:8789/api/devices}"
# Robolectric unpacks its native runtime (about 200 MB) into the temp folder
# for every test JVM and leaves it behind; ultra had 15 of them, 2 GB, on
# 2026-11-05. One a day old belongs to no running test.
TMP_DIR="${FLEET_CLEANUP_TMPDIR:-$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null)}"
[ -d "$TMP_DIR" ] || TMP_DIR="${TMPDIR:-/tmp}"
# Empty folders test suites left in the temp folder, by name (macOS deletes the
# files in them, never the folders; scripts/temp-leftovers.py has the rules). Empty, the default, removes nothing: which names are a test's is
# this host's to say.
TMP_NAMES="${FLEET_CLEANUP_TMP_NAMES:-}"
TMP_DAYS="${FLEET_CLEANUP_TMP_DAYS:-4}"
case "$TMP_DAYS" in '' | *[!0-9]*) TMP_DAYS=4 ;; esac
# Crash reports from Apple's own simulator daemons. iOS 27.0's trap by the
# hundred in headless CI devices (ultra, 2026-10-30: 1,332 reports, ~150 a
# day) and bury anything that matters.
SIM_CRASH_KEEP_DAYS="${FLEET_CLEANUP_SIM_CRASH_KEEP_DAYS:-3}"
case "$SIM_CRASH_KEEP_DAYS" in '' | *[!0-9]*) SIM_CRASH_KEEP_DAYS=3 ;; esac
# A booted simulator nobody is using, past this, is shut down on any tick.
SIM_STRAY_S="${FLEET_CLEANUP_SIM_STRAY_S:-21600}"
case "$SIM_STRAY_S" in '' | *[!0-9]*) SIM_STRAY_S=21600 ;; esac
# A simulator a person is using has a keep mark: a file named for its id in
# FLEET_SIM_KEEP_DIR, touched within FLEET_SIM_KEEP_S. Nothing here shuts it
# down. ultra, 2026-12-07: DeviceHub (Xcode 27's simulator window) is no
# Simulator.app, so the stray pass shut down an iPhone Duo that waited 6 h on
# its sign-in screen for the owner's hand sign-in. DeviceHub stays open for
# days, so an open DeviceHub cannot mean "a person is looking" as Simulator.app
# did; the mark names the one device instead.
SIM_KEEP_DIR="${FLEET_SIM_KEEP_DIR:-$HOME/.fleet/sim-keep}"
SIM_KEEP_S="${FLEET_SIM_KEEP_S:-86400}"
case "$SIM_KEEP_S" in '' | *[!0-9]*) SIM_KEEP_S=86400 ;; esac
# Any other simulator, and a runner's snapshot AVD, untouched this many days
# is erased (simulator) or wiped back to its base images (AVD); neither is
# deleted. On ultra (2026-11-30) eight such simulators (Xcode's default set,
# per-runner Duo devices, one 7.6 GB) and the CI AVDs' data overlays (about
# 4 GB each) held some 30 GB the steps here never looked at, and the
# admission floor held every job until they were cleared by hand.
DEVICE_IDLE_DAYS="${FLEET_CLEANUP_DEVICE_IDLE_DAYS:-3}"
case "$DEVICE_IDLE_DAYS" in '' | *[!0-9]*) DEVICE_IDLE_DAYS=3 ;; esac
[ "$DEVICE_IDLE_DAYS" -lt 1 ] && DEVICE_IDLE_DAYS=1
# A simulator smaller than this is not worth erasing (a fresh one is ~20 MB).
SIM_ERASE_MIN_MB="${FLEET_CLEANUP_SIM_ERASE_MIN_MB:-256}"
case "$SIM_ERASE_MIN_MB" in '' | *[!0-9]*) SIM_ERASE_MIN_MB=256 ;; esac
# Simulators and AVDs, by name (shell patterns), that no step here touches:
# the Fleet Runner lab's own devices, whatever the registry says at the time.
DEVICE_KEEP="${FLEET_CLEANUP_DEVICE_KEEP-fleet* gf-*-own wear-shots-* dzh-* r4-*}"
device_kept() {
  local p
  set -f
  for p in $DEVICE_KEEP; do
    # shellcheck disable=SC2254
    case "$1" in $p) set +f; return 0 ;; esac
  done
  set +f
  return 1
}
# Gradle's own cleanup removes a transform output it has not used for 7 days
# (createdResources). Set, this writes an init.d script that makes it this
# many days; unset, Gradle's default stands and that script is removed.
GRADLE_CREATED_DAYS="${FLEET_CLEANUP_GRADLE_CREATED_DAYS:-}"
case "$GRADLE_CREATED_DAYS" in *[!0-9]*) GRADLE_CREATED_DAYS="" ;; esac
[ "$GRADLE_CREATED_DAYS" = 0 ] && GRADLE_CREATED_DAYS=""
PW_LOCK_AGE_HOURS=6

# Below this much free disk the cleanup also takes what costs the next job time
# (Playwright browsers, CI simulators over a smaller size). 20 GB over the
# admission floor: the floor holds every job, and once it does the fleet has
# already stopped. On runner-host the disk swung by 20-40 GB within a day while
# the weekly run reclaimed 1-2 GB, and it reached the floor on 09-29, 10-04 and
# 10-05.
PRESSURE_GB="${FLEET_CLEANUP_PRESSURE_GB:-$(( ${FLEET_ADMIT_MIN_FREE_DISK_GB:-40} + 20 ))}"
FULL_EVERY_S="${FLEET_CLEANUP_FULL_EVERY_S:-86400}"
SIM_MAX_GB="${FLEET_CLEANUP_SIM_MAX_GB:-3}"
SIM_PRESSURE_GB="${FLEET_CLEANUP_SIM_PRESSURE_GB:-1}"
STAMP="$ROOT/.cleanup-last-full"
LOCK="$ROOT/.cleanup-lock"

say() { printf '%s\n' "$*"; }
run() {
  if [ "$APPLY" = "1" ]; then "$@"; else say "    [dry-run] $*"; fi
}
# Usable free disk, counting what macOS can purge, as the admission floor does
# (hooks/free-disk.sh): df alone read 62 GB of purgeable caches as used.
if [ -f "$HERE/hooks/free-disk.sh" ]; then
  # shellcheck source=hooks/free-disk.sh
  . "$HERE/hooks/free-disk.sh"
else
  fleet_plain_free_gb() { df -g / | awk 'NR==2{print $4}'; }
  fleet_usable_free_gb() { fleet_plain_free_gb; }
fi
free_gb() { fleet_usable_free_gb; }
# wt_checkout_trim, wt_cache_trim, wt_empty_trash: what the job-completed hook
# does to its own workspace, run here over idle runners.
if [ -f "$HERE/hooks/work-trim.sh" ]; then
  # shellcheck source=hooks/work-trim.sh
  . "$HERE/hooks/work-trim.sh"
  WT_APPLY="$APPLY"
  WT_PREFIX="    "
fi
# admit_lock / admit_unlock: the admission mutex the job-started hook holds to
# admit a job. The per-runner _work steps take it (see "Busy right now").
if [ -f "$HERE/hooks/common.sh" ]; then
  # shellcheck source=hooks/common.sh
  . "$HERE/hooks/common.sh"
fi
PLAIN_HARD_GB="${FLEET_ADMIT_MIN_PLAIN_FREE_GB:-15}"
# The admission floor itself: below it every job is held, so the snapshots go
# first (see the AVD step).
FLOOR_GB="${FLEET_ADMIT_MIN_FREE_DISK_GB:-40}"

# A runner's name as the kit spells it in AVD and simulator names.
runner_name() {
  python3 -c "import json,sys;print(json.load(open(sys.argv[1],encoding='utf-8-sig'))['agentName'])" \
    "$1/.runner" 2>/dev/null
}

AVD_HOME="${ANDROID_AVD_HOME:-$HOME/.android/avd}"
AVD_PREFIXES="${FLEET_CLEANUP_AVD_PREFIXES:-ci shots}"
AVD_KEEP_DAYS="${FLEET_CLEANUP_AVD_KEEP_DAYS:-14}"
case "$AVD_KEEP_DAYS" in '' | *[!0-9]*) AVD_KEEP_DAYS=14 ;; esac
AVD_KEEP_GB="${FLEET_CLEANUP_AVD_KEEP_GB:-30}"
case "$AVD_KEEP_GB" in '' | *[!0-9]*) AVD_KEEP_GB=30 ;; esac
EMU_ORPHAN_MIN_S="${FLEET_CLEANUP_EMU_ORPHAN_MIN_S:-300}"
case "$EMU_ORPHAN_MIN_S" in '' | *[!0-9]*) EMU_ORPHAN_MIN_S=300 ;; esac
# emu_list, emu_avd_owner, emu_stop: the job-completed hook's emulator helpers.
if [ -f "$HERE/hooks/emulator-control.sh" ]; then
  # shellcheck source=hooks/emulator-control.sh
  . "$HERE/hooks/emulator-control.sh"
fi
EMU_PREFIXES="$AVD_PREFIXES"
EMU_AVD_HOME="$AVD_HOME"

# The kit's snapshot AVDs ("<prefix>-<runner>-a<api>-<target>-<profile>"), in
# KB. A few du calls on a handful of directories: cheap enough for every tick.
avd_snapshot_kb() {
  local t=0 kb d p
  for p in $AVD_PREFIXES; do
    for d in "$AVD_HOME/$p"-*-a[0-9]*-*.avd; do
      [ -d "$d" ] || continue
      kb="$(du -sk "$d" 2>/dev/null | cut -f1)"
      case "$kb" in '' | *[!0-9]*) kb=0 ;; esac
      t=$((t + kb))
    done
  done
  printf '%s' "$t"
}

# ---------------------------------------------------------------------------
# Orphaned CI emulators, on every tick (it costs one ps when there are none).
# android-emulator-runner starts the emulator detached, so it belongs to launchd
# even while its job runs, and a job cancelled or timed out mid-step leaves it
# running: on ultra (2026-10-23) two adventure emulators ran 9 h that way,
# each holding 4 GB of RAM and its runner's AVD. One goes when its parent is
# launchd, it is older than FLEET_CLEANUP_EMU_ORPHAN_MIN_S, and its runner is
# running no job (no Runner.Worker under the runner's directory) or no longer
# exists. It is stopped the snapshot-safe way (hooks/emulator-control.sh).
# ---------------------------------------------------------------------------
reap_orphan_emulators() {
  command -v emu_list >/dev/null 2>&1 || return 0
  local procs map names workers d name pid secs avd port save owner runner where dir
  procs="$(emu_list | awk -v min="$EMU_ORPHAN_MIN_S" '$2 == 1 && $3 >= min')"
  [ -n "$procs" ] || return 0
  map=""
  for d in "$ROOT"/*/; do
    [ -f "$d/.runner" ] || continue
    name="$(runner_name "$d" | tr -c 'A-Za-z0-9._\n-' '_')"
    [ -n "$name" ] && map="$map$name ${d%/}
"
  done
  names="$(printf '%s' "$map" | awk '{print $1}' | tr '\n' ' ')"
  workers="$("${FLEET_PS:-/bin/ps}" -axo command= 2>/dev/null | grep 'Runner\.Worker')"
  say "==> orphaned CI emulators (parent launchd, runner running no job)"
  while read -r pid _ secs avd port save; do
    [ -n "$pid" ] || continue
    owner="$(emu_avd_owner "$avd" "$names")" || continue
    runner="${owner%% *}"
    where="${owner##* }"
    if [ "$where" = here ]; then
      dir="$(printf '%s' "$map" | awk -v n="$runner" '$1 == n { sub(/^[^ ]+ /, ""); print; exit }')"
      if [ -n "$dir" ] && printf '%s\n' "$workers" \
        | awk -v d="$dir/bin" 'index($0, d) == 1 { f = 1 } END { exit !f }'; then
        continue
      fi
    fi
    if [ "$APPLY" = "1" ]; then
      say "    $avd (pid $pid, port $port, up ${secs}s, runner $runner $where): $(emu_stop "$pid" "$port" "$avd" "$save")"
    else
      say "    [dry-run] stop $avd (pid $pid, port $port, up ${secs}s, runner $runner $where)"
    fi
  done <<< "$procs"
}
reap_orphan_emulators

# ---------------------------------------------------------------------------
# Processes a finished job left in an idle runner's _work, on every tick. Both
# job hooks stop them too; this is for a runner whose completed hook was killed
# and that gets no next job for days (a parked standby). What counts as a
# leftover is in hooks/proc-reap.sh.
# ---------------------------------------------------------------------------
if [ -f "$HERE/hooks/proc-reap.sh" ]; then
  if [ "$APPLY" = 1 ]; then _pr_mode=""; else _pr_mode="--dry-run"; fi
  # shellcheck disable=SC2086  # empty is no argument
  _pr_out="$(FLEET_ROOT="$ROOT" bash "$HERE/hooks/proc-reap.sh" sweep $_pr_mode 2>&1)"
  if [ -n "$_pr_out" ]; then
    say "==> processes finished jobs left running"
    say "$(printf '%s\n' "$_pr_out" | sed 's/^/    /')"
  fi
fi

# ---------------------------------------------------------------------------
# Stray simulators, on every tick (one ps when none is old enough). A session
# or a tool that boots a simulator and walks away leaves it running for hours:
# on ultra (2026-10-30) a plain "iPhone 17" ran Contoso for 5 h with nothing
# attached, holding RAM and crashing Apple's daemons all along. One is shut
# down (never erased or deleted) when its launchd_sim is older than
# FLEET_CLEANUP_SIM_STRAY_S, no host process outside the device names its id
# (xcodebuild -destination id=…, simctl, a test driver), and Simulator.app is
# closed: an open Simulator.app may be a person looking at it. A device with a
# keep mark (sim_kept) is never shut down. A CI job's own
# device is shut down by the job, and no job runs anywhere near 6 h.
# ---------------------------------------------------------------------------
# A keep mark touched within SIM_KEEP_S (see SIM_KEEP_DIR above).
sim_kept() {
  local f="$SIM_KEEP_DIR/$1" now m
  [ -f "$f" ] || return 1
  now="$(date +%s)"
  m="$(stat -f %m "$f" 2>/dev/null || stat -c %Y "$f" 2>/dev/null || echo 0)"
  [ $((now - m)) -lt "$SIM_KEEP_S" ]
}

reap_stray_simulators() {
  local procs old udid secs
  procs="$("${FLEET_PS:-/bin/ps}" -axo pid=,ppid=,etime=,command= 2>/dev/null)"
  old="$(printf '%s\n' "$procs" | awk -v min="$SIM_STRAY_S" '
    function secs(t,   d, a, p, n, i, s) {
      d = 0
      if (index(t, "-")) { split(t, a, "-"); d = a[1]; t = a[2] }
      n = split(t, p, ":"); s = 0
      for (i = 1; i <= n; i++) s = s * 60 + p[i]
      return d * 86400 + s
    }
    /launchd_sim / && match($0, /\/CoreSimulator\/Devices\/[A-Za-z0-9-]+\/data\/var\/run\/launchd_bootstrap\.plist/) {
      u = substr($0, RSTART + 23, RLENGTH - 23 - 37)
      s = secs($3)
      if (s >= min) print u, s
    }')"
  [ -n "$old" ] || return 0
  say "==> stray simulators (booted over ${SIM_STRAY_S}s, nothing attached)"
  if printf '%s\n' "$procs" | grep -q 'Simulator\.app/Contents/MacOS/Simulator'; then
    say "    (skipped: Simulator.app is open)"
    return 0
  fi
  while read -r udid secs; do
    [ -n "$udid" ] || continue
    if sim_kept "$udid"; then
      say "    $udid (up ${secs}s): keep mark, kept"
      continue
    fi
    if printf '%s\n' "$procs" | grep -F -- "$udid" \
      | grep -v -F -e "/Devices/$udid/" -e 'launchd_sim ' | grep -q .; then
      say "    $udid (up ${secs}s): in use, kept"
      continue
    fi
    if [ "$APPLY" = "1" ]; then
      if xcrun simctl shutdown "$udid" >/dev/null 2>&1; then
        say "    $udid (up ${secs}s): shut down"
      else
        say "    $udid (up ${secs}s): shutdown failed"
      fi
    else
      say "    [dry-run] xcrun simctl shutdown $udid (up ${secs}s)"
    fi
  done <<< "$old"
}
reap_stray_simulators

# --auto runs every 15 minutes, so its no-op has to cost two cheap reads and
# nothing else: the host it guards is usually saturated when the disk is short.
FREE_NOW="$(free_gb)"
PLAIN_NOW="$(fleet_plain_free_gb)"
PRESSURE=0
[ -n "$FREE_NOW" ] && [ "$FREE_NOW" -lt "$PRESSURE_GB" ] && PRESSURE=1
[ -n "$PLAIN_NOW" ] && [ "$PLAIN_NOW" -lt $((PLAIN_HARD_GB + 10)) ] && PRESSURE=1
FLOOR=0
[ -n "$FREE_NOW" ] && [ "$FREE_NOW" -lt "$FLOOR_GB" ] && FLOOR=1
[ -n "$PLAIN_NOW" ] && [ "$PLAIN_NOW" -lt "$PLAIN_HARD_GB" ] && FLOOR=1
AVD_SNAP_KB="$(avd_snapshot_kb)"
AVD_OVER=0
[ "$AVD_SNAP_KB" -gt $((AVD_KEEP_GB * 1048576)) ] && AVD_OVER=1
if [ "$AUTO" = "1" ] && [ "$PRESSURE" = "0" ] && [ "$AVD_OVER" = "0" ]; then
  last="$(cat "$STAMP" 2>/dev/null)"
  case "$last" in '' | *[!0-9]*) last=0 ;; esac
  if [ $(( $(date +%s) - last )) -lt "$FULL_EVERY_S" ]; then
    exit 0
  fi
fi
if ! mkdir "$LOCK" 2>/dev/null; then
  # A run killed mid-way leaves the lock; none takes anywhere near two hours.
  if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +120 2>/dev/null)" ]; then
    rm -rf "$LOCK"; mkdir "$LOCK" 2>/dev/null || exit 0
  else
    say "another cleanup is running"; exit 0
  fi
fi
trap 'rm -rf "$LOCK"' EXIT
say "==> $(date '+%F %T')  free ${FREE_NOW} GB (${PLAIN_NOW} GB without purgeable), pressure line ${PRESSURE_GB} GB$([ "$PRESSURE" = 1 ] && echo '  — UNDER PRESSURE')$([ "$FLOOR" = 1 ] && echo ', BELOW THE FLOOR')$([ "$AVD_OVER" = 1 ] && echo "  — snapshot AVDs over ${AVD_KEEP_GB} GB")"

# ---------------------------------------------------------------------------
# Jobs in flight. Deleting DerivedData out from under a live xcodebuild produces
# a failure that looks like a code problem and is not reproducible afterwards —
# the worst kind of CI flake to chase. So the host-wide steps wait for an idle
# fleet, and the per-runner steps (its simulator, its Playwright browsers) skip
# only the runners that are building. Refusing everything while any job ran
# meant this never ran on a busy day, which is when the disk runs out.
# ---------------------------------------------------------------------------
# The runners on THIS host. GitHub lists every runner of a repository, so with
# the same repo mirrored on two hosts (runner-host and ultra, 2026-10-09) the
# other host's busy runners came back too, and each host's host-wide steps
# waited on the other's jobs and almost never ran.
LOCAL=" "
# One line per runner whose repository can be read: repository, name, directory.
LOCAL_ROWS=""
for d in "$ROOT"/*/; do
  [ -f "$d/.runner" ] || continue
  name="$(runner_name "$d")"
  LOCAL="$LOCAL$name "
  repo=$(python3 -c "import json;print(json.load(open('$d/.runner',encoding='utf-8-sig'))['gitHubUrl'].split('github.com/')[-1])" 2>/dev/null) || continue
  LOCAL_ROWS="$LOCAL_ROWS$repo"$'\t'"$name"$'\t'"${d%/}"$'\n'
done
rm -f /tmp/.cleanup-gh-failed
# One repository's busy runners. Asked eight at a time, each for at most GH_S
# seconds: one after another, ultra's 35 repositories took over five minutes
# behind a slow router (2026-12-19, 6-9 s a call), and the disk steward's
# 300 s preview timed out before a single step ran.
GH_S="${FLEET_CLEANUP_GH_TIMEOUT_S:-30}"
case "$GH_S" in '' | 0 | *[!0-9]*) GH_S=30 ;; esac
repo_busy() {
  local out
  # On failure gh prints GitHub's error body to stdout ({"message": "Requires
  # authentication", ...} over SSH, where it has no keychain token), which used
  # to land in this list as runner names. Only a successful call counts, and
  # only lines shaped like a runner name.
  if out="$(perl -e 'alarm shift; exec @ARGV' "$GH_S" gh api "repos/$1/actions/runners" --jq '.runners[] | select(.busy) | .name' 2>/dev/null)"; then
    printf '%s\n' "$out" | grep -E '^[A-Za-z0-9._-]+$'
  else
    : > /tmp/.cleanup-gh-failed
  fi
  return 0
}
export -f repo_busy
# The dashboard already holds this answer: it lists every repository's runners on
# each tick, free while nothing changed, where `gh api` sends no ETag and always
# costs a call. One call per repository per pass was about 290 an hour from two
# hosts (2026-12-25), out of the 5,000 the whole login shares. So ask it first,
# once, and ask GitHub only for the repositories it cannot answer for.
#
# On an agent host 127.0.0.1:$FLEET_PORT is the coordinator's (a tunnel), whose
# `.runners` are its own host's only; `.fleetRunners` has every host's.
#
# It answers for a repository only when every runner this host has there is
# listed with a GitHub state fetched on that tick: a failed fetch leaves
# ghUnknown, or no entry at all. Its last tick can be a couple of minutes old, so
# for those runners a Runner.Worker running here counts as busy too: that is a
# job GitHub gave the runner since. If ps fails, the dashboard is not used.
#
# Prints "busy NAME" and "ask REPO" lines, then "ok AGE" when the answer may be
# used; "why TEXT" instead when it may not.
STATE_URL="${FLEET_CLEANUP_STATE_URL-http://127.0.0.1:${FLEET_PORT:-7878}/api/state}"
STATE_MAX_AGE_S="${FLEET_CLEANUP_STATE_MAX_AGE_S:-180}"
case "$STATE_MAX_AGE_S" in '' | *[!0-9]*) STATE_MAX_AGE_S=180 ;; esac
dashboard_busy() {
  local procs state
  [ -n "$STATE_URL" ] || { printf 'why\tFLEET_CLEANUP_STATE_URL is empty\n'; return 0; }
  state="$(curl -fsS --max-time 10 "$STATE_URL" 2>/dev/null)" && [ -n "$state" ] \
    || { printf 'why\tthe dashboard did not answer\n'; return 0; }
  # After the dashboard's answer, not before: a job that starts in between is
  # then in one of the two.
  procs="$("${FLEET_PS:-/bin/ps}" -axo command= 2>/dev/null)" \
    || { printf 'why\tps failed\n'; return 0; }
  printf '%s' "$state" \
    | ROWS="$LOCAL_ROWS" MAX_AGE_S="$STATE_MAX_AGE_S" \
      WORKERS="$(printf '%s\n' "$procs" | grep -F Runner.Worker)" python3 -c '
import json, os, sys, time
try:
    state = json.load(sys.stdin)
    age = time.time() - state["collector"]["lastFast"] / 1000
    listed = [r for k in ("runners", "fleetRunners") for r in state.get(k) or []]
    known = {(r["repo"], r["name"]) for r in listed
             if r.get("registered") is True and not r.get("ghUnknown")
             and isinstance(r.get("ghBusy"), bool)}
    busy = {(r["repo"], r["name"]) for r in listed if r.get("ghBusy")}
except Exception:
    print("why\tthe dashboard answer could not be read")
    sys.exit()
# A tick from the future is a wrong clock, so its age says nothing.
if state.get("starting") or not -30 <= age <= int(os.environ["MAX_AGE_S"]):
    print("why\tthe dashboard is stale (last tick %d s ago)" % age)
    sys.exit()
rows = [line.split("\t") for line in os.environ["ROWS"].splitlines()]
workers = os.environ["WORKERS"].splitlines()
repos = {repo for repo, _, _ in rows}
ask = {repo for repo, name, _ in rows if (repo, name) not in known}
names = {name for repo, name in busy if repo in repos}
names |= {name for repo, name, d in rows
          if repo not in ask and any(w.startswith(d + "/bin") for w in workers)}
for name in sorted(names):
    print("busy\t" + name)
for repo in sorted(ask):
    print("ask\t" + repo)
print("ok\t%d" % age)
' 2>/dev/null
}
REPOS="$(printf '%s' "$LOCAL_ROWS" | cut -f1 | sort -u)"
REPOS_N="$(printf '%s' "$REPOS" | grep -c .)"
ASK="$REPOS"
: > /tmp/.cleanup-busy
DASH="$(dashboard_busy)"
DASH_AGE="$(printf '%s\n' "$DASH" | sed -n $'s/^ok\t//p')"
if [ -n "$DASH_AGE" ]; then
  ASK="$(printf '%s\n' "$DASH" | sed -n $'s/^ask\t//p')"
  printf '%s\n' "$DASH" | sed -n $'s/^busy\t//p' | grep -E '^[A-Za-z0-9._-]+$' > /tmp/.cleanup-busy
fi
ASK_N="$(printf '%s' "$ASK" | grep -c .)"
if [ -n "$DASH_AGE" ]; then
  say "(busy runners: the dashboard answered for $((REPOS_N - ASK_N)) of ${REPOS_N} repositories, ${DASH_AGE} s old; GitHub asked ${ASK_N} times)"
else
  why="$(printf '%s\n' "$DASH" | sed -n $'s/^why\t//p')"
  say "(busy runners: ${why:-the dashboard answer could not be read}; GitHub asked ${ASK_N} times)"
fi
printf '%s\n' "$ASK" | grep . | GH_S="$GH_S" xargs -P 8 -I{} bash -c 'repo_busy "$1"' _ {} >> /tmp/.cleanup-busy 2>/dev/null
# A runner held by the admission hook is "busy" to GitHub but is running
# nothing: its job is parked before its first step, waiting for a slot or for
# disk. Counting those as busy deadlocked the fleet on 2026-09-30 — the disk
# floor held four jobs, the held jobs made this script refuse, and this script
# is what frees the disk. Waiters with a live hook PID are left out.
held=""
for w in "$ROOT"/.admission/waiters/*; do
  [ -f "$w" ] || continue
  pid="$(sed -n 's/^pid=//p' "$w" | head -1)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || continue
  held="$held $(sed -n 's/^runner=//p' "$w" | head -1)"
done
HELD_AT_START="$held "
: > /tmp/.cleanup-building
elsewhere=0
waiting=0
while read -r name; do
  [ -n "$name" ] || continue
  case "$LOCAL" in *" $name "*) ;; *) elsewhere=$((elsewhere + 1)); continue ;; esac
  case " $held " in *" $name "*) waiting=$((waiting + 1)); continue ;; esac
  echo "$name" >> /tmp/.cleanup-building
done < /tmp/.cleanup-busy
[ "$elsewhere" -gt 0 ] && say "(${elsewhere} busy runner(s) of the same repos are on other hosts — not counted)"
# An admitted job holds a slot file with a live owner. That is local and does
# not depend on `gh` working from this session, so it counts too.
for f in "$ROOT"/.admission/slots/*; do
  [ -f "$f" ] || continue
  pid="$(sed -n 's/^pid=//p' "$f" | head -1)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || continue
  sed -n 's/^runner=//p' "$f" | head -1 >> /tmp/.cleanup-building
done
sort -u -o /tmp/.cleanup-building /tmp/.cleanup-building
[ "$waiting" -gt 0 ] && [ ! -s /tmp/.cleanup-building ] \
  && say "(runners held by admission are waiting, not building — not counted)"
BUILDING=" $(tr '\n' ' ' < /tmp/.cleanup-building) "
HOST_IDLE=1
ALL_BUSY=0
# Without GitHub's answer the admission slots still know every admitted job,
# but only where the hook runs. With admission off nothing local does, so
# every runner counts as building and nothing is deleted.
if [ -f /tmp/.cleanup-gh-failed ]; then
  case "${FLEET_ADMIT_MODE:-off}" in
    enforce | observe) say "(GitHub's busy check failed; going by the admission slots)" ;;
    *)
      say "GitHub's busy check failed and admission is off: every runner counts as building"
      ALL_BUSY=1
      HOST_IDLE=0
      ;;
  esac
  rm -f /tmp/.cleanup-gh-failed
fi
if [ -n "$(tr -d '[:space:]' < /tmp/.cleanup-building)" ]; then
  HOST_IDLE=0
  say "a runner is BUSY:"
  sed 's/^/  /' /tmp/.cleanup-building
  say "(host-wide steps wait for an idle fleet; per-runner steps skip these runners)"
fi
rm -f /tmp/.cleanup-busy /tmp/.cleanup-building
building() {
  [ "$ALL_BUSY" = 1 ] && return 0
  case "$BUILDING" in *" $1 "*) return 0 ;; esac
  return 1
}
host_idle() {
  [ "$HOST_IDLE" = 1 ] && return 0
  say "    (skipped: a job is running)"
  return 1
}

# ---------------------------------------------------------------------------
# Busy right now, not when the pass began. The list above is read once and a
# pass takes minutes. On 2026-11-23 the admission hook held ultra-fabrikam-4's
# job when the 19:51 pass began, so it counted as idle (as it should for the
# host-wide steps, see above). The hold lifted at 00:51:37Z, the job ran
# `npm ci`, and the work-tree trim moved web/app/node_modules (295 MB) out from
# under npm: 2,136 ENOENT lines, npm still exited 0, node_modules/.bin/
# playwright was missing and the e2e step failed with 127. So every step that
# deletes under a runner's _work asks again, from local state, just before it:
#   - held by admission when the pass began: its job starts when the hold
#     lifts, whenever that is;
#   - a Runner.Worker running from the runner's directory: the runner starts
#     one per job before the job-started hook runs, so this sees a job that is
#     held, admitted, or running with admission off;
#   - a live admission slot or waiter naming the runner.
# It asks holding admission's own mutex (hooks/common.sh), which the
# job-started hook must hold to admit a job, so with admission enforced no job
# here starts between the answer and the moves. A hold that reaches
# FLEET_ADMIT_MAX_WAIT is admitted without the mutex, and observe/off take no
# hold at all: for those the worker check right before the renames is what is
# left. The mutex is held only for the answer and the renames into the trash
# (WT_DEFER_DU); sizes and deletes come after it is released. admit_lock
# takes a mutex older than 60 s for wreckage, so a trim stops moving things
# after FLEET_CLEANUP_LOCK_BUDGET_S (40) and finishes on the next pass.
# A dry run asks without the mutex.
# ---------------------------------------------------------------------------
LOCK_BUDGET_S="${FLEET_CLEANUP_LOCK_BUDGET_S:-40}"
case "$LOCK_BUDGET_S" in '' | *[!0-9]*) LOCK_BUDGET_S=40 ;; esac
[ "$LOCK_BUDGET_S" -gt 50 ] && LOCK_BUDGET_S=50
NOW_WHY=""
WORK_LOCKED=0
WORK_LOCK_AT=0
busy_now() {
  local dir="$1" name="$2" procs f pid
  NOW_WHY=""
  case "$HELD_AT_START" in
    *" $name "*) NOW_WHY="held by admission when this pass began"; return 0 ;;
  esac
  if ! procs="$("${FLEET_PS:-/bin/ps}" -axo command= 2>/dev/null)"; then
    NOW_WHY="ps failed, so it cannot tell"
    return 0
  fi
  if printf '%s\n' "$procs" \
    | awk -v d="$dir/bin" 'index($0, d) == 1 && /Runner\.Worker/ { f = 1 } END { exit !f }'; then
    NOW_WHY="a job started since this pass began (its Runner.Worker is running)"
    return 0
  fi
  for f in "$ROOT"/.admission/slots/* "$ROOT"/.admission/waiters/*; do
    [ -f "$f" ] || continue
    [ "$(sed -n 's/^runner=//p' "$f" | head -1)" = "$name" ] || continue
    pid="$(sed -n 's/^pid=//p' "$f" | head -1)"
    [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || continue
    case "$f" in
      */slots/*) NOW_WHY="admitted since this pass began (admission slot)" ;;
      *) NOW_WHY="held by admission now" ;;
    esac
    return 0
  done
  return 1
}
work_unlock() {
  [ "$WORK_LOCKED" = 1 ] || return 0
  admit_unlock
  WORK_LOCKED=0
}
trap 'work_unlock; rm -rf "$LOCK"' EXIT
# idle_now DIR NAME: 0 = idle now, and (applying) admission's mutex is held
# until work_unlock; 1 = leave this runner alone, NOW_WHY says why.
idle_now() {
  if [ "$APPLY" = 1 ] && command -v admit_lock >/dev/null 2>&1; then
    if ! admit_lock; then
      NOW_WHY="admission's mutex stayed busy"
      return 1
    fi
    WORK_LOCKED=1
    WORK_LOCK_AT="$(date +%s)"
  fi
  if busy_now "$1" "$2"; then
    work_unlock
    return 1
  fi
  return 0
}
# WT_GUARD while a runner's work tree is trimmed: inside the budget, and the
# mutex is still this run's.
work_lock_ok() {
  [ "$WORK_LOCKED" = 1 ] || return 0
  [ $(( $(date +%s) - WORK_LOCK_AT )) -lt "$LOCK_BUDGET_S" ] || return 1
  [ "$(cat "$ADMIT_MUTEX/pid" 2>/dev/null)" = "$$" ]
}
# One rename into the work-trim trash, so the delete runs after the mutex is
# released; the slow way when there is no trash to rename into.
set_aside() {
  local dst=""
  if [ -n "${WT_TRASH:-}" ] && mkdir -p "$WT_TRASH" 2>/dev/null; then
    dst="$(mktemp -d "$WT_TRASH/run.XXXXXX" 2>/dev/null)" || dst=""
  fi
  if [ -n "$dst" ]; then
    mv -- "$1" "$dst/0" 2>/dev/null && return 0
    rmdir "$dst" 2>/dev/null
  fi
  rm -rf -- "$1"
}
before=$(free_gb)
say "==> free before: ${before} GB"

# This host's runners, spelled as the kit spells them in device and AVD names.
known=" "
for d in "$ROOT"/*/; do
  [ -f "$d/.runner" ] || continue
  known="$known$(runner_name "$d" | tr -c 'A-Za-z0-9._\n-' '_') "
done

# ---------------------------------------------------------------------------
# Runners' own Android emulators (AVDs). First, because below the admission
# floor their snapshots are what goes before anything else.
#
# Plain "ci-<runner>" (Contoso's screenshots: "shots-<runner>"): android-emulator-
# runner creates it again at the start of every job (force-avd-creation), so
# between jobs it is 1-1.5 GB the next job overwrites anyway; on ultra
# (2026-10-22) 17 of them held 20 GB. One goes once its runner is idle and it is
# 30 minutes untouched.
#
# Snapshot "ci-<runner>-a<api>-<target>-<profile>" (the kit's android-ci with
# emulator_snapshot, launch-kit v1.38.0): the AVD and its quick-boot
# snapshot (~6 GB; the guest's 4 GB of RAM is most of it) are what the runner's
# next job boots from in seconds instead of cold. Deleting one makes that job
# boot three times (initialise, save, test) instead of once, so it is KEPT
# while its runner exists, until FLEET_CLEANUP_AVD_KEEP_DAYS without a boot.
# But what its boots wrote grows: the userdata overlay reached 2.3 GB beside a
# 3.7 GB snapshot on ultra (2026-11-30), and the 30 GB cap below never
# counted it. So an idle one is WIPED, never deleted: its qcow2 overlays and
# snapshot go and the AVD stays (avd_wipeable), so the next job boots it
# clean and saves a new snapshot (two boots, not three). Never a building
# runner's, an open one, or one written in the last 30 minutes, and only
#   - untouched FLEET_CLEANUP_DEVICE_IDLE_DAYS (3), or
#   - below the admission floor (FLEET_ADMIT_MIN_FREE_DISK_GB, usable), any
#     idle one, before any other step, since the floor holds every job.
# FLEET_CLEANUP_AVD_KEEP_GB caps the snapshot AVDs in all: past it, snapshots/
# goes, least recently used first, with the same exceptions.
# A snapshot AVD whose runner no longer exists goes like a plain one. Other
# AVDs (night QA's fleet-explore-*, a person's) are never touched, nor one
# FLEET_CLEANUP_DEVICE_KEEP names.
# ---------------------------------------------------------------------------
avd_open() {
  local dir="$1" pid
  pid="$(cat "$dir/hardware-qemu.ini.lock" 2>/dev/null | tr -dc '0-9')"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && return 0
  pgrep -f -- "-avd $2( |\$)" >/dev/null 2>&1
}
avd_last_use() {
  find "$1" -maxdepth 1 -exec stat -f %m {} + 2>/dev/null | sort -n | tail -1
}
du_kb() {
  local kb
  kb="$(du -sk "$1" 2>/dev/null | cut -f1)"
  case "$kb" in '' | *[!0-9]*) kb=0 ;; esac
  printf '%s' "$kb"
}
# A wipe takes what the AVD's boots wrote: the qcow2 overlays over its base
# images (userdata, cache, encryptionkey) and the quick-boot snapshot, which
# is only valid over those overlays. What stays (config.ini, the raw base
# images) is what the kit's android-ci looks for to call the AVD existing, so
# the next job boots it clean and saves a new snapshot, as on first use. Only
# with no lock file at all: hardware-qemu.ini.lock is there while an emulator
# has the AVD open (multiinstance.lock always is, so it says nothing).
avd_wipeable() {
  local f
  [ -e "$1/hardware-qemu.ini.lock" ] && return 1
  [ -d "$1/snapshots" ] && return 0
  for f in "$1"/*.img.qcow2; do [ -f "$f" ] && return 0; done
  return 1
}
avd_wipe_kb() {
  local t=0 f
  for f in "$1"/*.img.qcow2 "$1/snapshots"; do
    [ -e "$f" ] || continue
    t=$((t + $(du_kb "$f")))
  done
  printf '%s' "$t"
}
say "==> runners' Android emulators (snapshot AVDs: wiped after ${DEVICE_IDLE_DAYS}d unused, deleted after ${AVD_KEEP_DAYS}d, snapshots kept to ${AVD_KEEP_GB} GB in all)$([ "$FLOOR" = 1 ] && echo ' — below the floor: idle ones are wiped first')"
AVD_KEPT="$(mktemp -t cleanup-avd 2>/dev/null || echo "/tmp/.cleanup-avd-$$")"
: > "$AVD_KEPT"
snap_total="$AVD_SNAP_KB"
n=0
s=0
w=0
for dir in "$AVD_HOME"/*.avd; do
  [ -d "$dir" ] || continue
  avd="$(basename "$dir" .avd)"
  device_kept "$avd" && continue
  owner="$(emu_avd_owner "$avd" "$known" 2>/dev/null)" || continue
  runner="${owner%% *}"
  rest="${owner#* }"
  kind="${rest%% *}"
  where="${rest##* }"
  building "$runner" && continue
  avd_open "$dir" "$avd" && continue
  recent=0
  [ -n "$(find "$dir" -maxdepth 1 -mmin -30 2>/dev/null | head -1)" ] && recent=1
  if [ "$kind" = snapshot ] && [ "$where" = here ]; then
    if [ -z "$(find "$dir" -maxdepth 1 -mtime -"$AVD_KEEP_DAYS" -print -quit 2>/dev/null)" ]; then
      kb="$(du_kb "$dir")"
      say "    $(du -sh "$dir" 2>/dev/null | cut -f1)  $avd: no boot in ${AVD_KEEP_DAYS}d"
      run rm -rf "$dir" "$AVD_HOME/$avd.ini"
      snap_total=$((snap_total - kb))
      n=$((n + 1))
      continue
    fi
    [ "$recent" = 1 ] && continue
    why=""
    if [ "$FLOOR" = 1 ]; then
      why="below the floor"
    elif [ -z "$(find "$dir" -mindepth 1 -maxdepth 1 -mmin -$((DEVICE_IDLE_DAYS * 1440)) -print -quit 2>/dev/null)" ]; then
      why="untouched ${DEVICE_IDLE_DAYS}d"
    fi
    if [ -n "$why" ] && avd_wipeable "$dir"; then
      kb="$(avd_wipe_kb "$dir")"
      say "    $(awk -v k="$kb" 'BEGIN{printf "%.1fG", k/1048576}')  $avd: wiped to its base images ($why)"
      if [ "$APPLY" = 1 ]; then
        rm -f "$dir"/*.img.qcow2
        rm -rf "$dir/snapshots" "$dir/ci-snapshot.key"
      else
        say "    [dry-run] rm -rf $dir/*.img.qcow2 $dir/snapshots $dir/ci-snapshot.key"
      fi
      snap_total=$((snap_total - kb))
      w=$((w + 1))
      continue
    fi
    [ -d "$dir/snapshots" ] || continue
    if [ "$FLOOR" = 1 ]; then
      kb="$(du_kb "$dir/snapshots")"
      say "    $(du -sh "$dir/snapshots" 2>/dev/null | cut -f1)  $avd/snapshots: below the floor"
      run rm -rf "$dir/snapshots" "$dir/ci-snapshot.key"
      snap_total=$((snap_total - kb))
      s=$((s + 1))
      continue
    fi
    echo "$(avd_last_use "$dir") $(du_kb "$dir/snapshots") $dir" >> "$AVD_KEPT"
    continue
  fi
  [ "$recent" = 1 ] && continue
  why=""
  [ "$where" = gone ] && why=": no such runner here"
  [ "$kind" = snapshot ] && snap_total=$((snap_total - $(du_kb "$dir")))
  say "    $(du -sh "$dir" 2>/dev/null | cut -f1)  $avd$why"
  run rm -rf "$dir" "$AVD_HOME/$avd.ini"
  n=$((n + 1))
done
cap_kb=$((AVD_KEEP_GB * 1048576))
while read -r _ kb dir; do
  [ -n "$dir" ] || continue
  [ "$snap_total" -gt "$cap_kb" ] || break
  say "    $(du -sh "$dir/snapshots" 2>/dev/null | cut -f1)  $(basename "$dir" .avd)/snapshots: least recently used over ${AVD_KEEP_GB} GB"
  run rm -rf "$dir/snapshots" "$dir/ci-snapshot.key"
  snap_total=$((snap_total - kb))
  s=$((s + 1))
done < <(sort -n "$AVD_KEPT")
rm -f "$AVD_KEPT"
say "    ${n} AVDs deleted, ${w} wiped, ${s} snapshots; snapshot AVDs now $((snap_total / 1048576)) GB"

# ---------------------------------------------------------------------------
# DerivedData older than a week. Xcode rebuilds whatever it needs; the only cost
# of being wrong here is one slow build. Keyed on mtime, so a project being
# actively worked on is never a candidate.
# ---------------------------------------------------------------------------
say "==> DerivedData older than ${DERIVED_AGE_DAYS}d"
if [ -d "$DERIVED" ] && host_idle; then
  n=0
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    sz=$(du -sh "$dir" 2>/dev/null | cut -f1)
    say "    $sz  $(basename "$dir")"
    run rm -rf "$dir"
    n=$((n + 1))
  done < <(find "$DERIVED" -maxdepth 1 -mindepth 1 -type d -mtime +${DERIVED_AGE_DAYS} 2>/dev/null)
  say "    ${n} directories"
fi

# ---------------------------------------------------------------------------
# Simulators whose runtime is no longer installed. These accumulate silently
# across Xcode upgrades and are pure waste — nothing can boot them.
# ---------------------------------------------------------------------------
# Not gated on an idle host: a device whose runtime is gone cannot be booted,
# so no job can be using it, and on a busy CI host the gate meant it never ran.
say "==> unavailable simulators"
if [ "$APPLY" = "1" ]; then
  xcrun simctl delete unavailable 2>&1 | sed 's/^/    /'
else
  cnt=$(xcrun simctl list devices 2>/dev/null | grep -c "unavailable" || true)
  say "    [dry-run] xcrun simctl delete unavailable  (${cnt} unavailable entries listed)"
fi

# ---------------------------------------------------------------------------
# Runner diagnostic logs. The runner never rotates these itself.
# ---------------------------------------------------------------------------
say "==> runner _diag logs older than ${DIAG_AGE_DAYS}d"
n=0
while IFS= read -r f; do
  [ -n "$f" ] || continue
  run rm -f "$f"
  n=$((n + 1))
done < <(find "$ROOT"/*/_diag -type f -mtime +${DIAG_AGE_DAYS} 2>/dev/null)
say "    ${n} files"

# ---------------------------------------------------------------------------
# Crash reports from Apple's own simulator daemons, after
# FLEET_CLEANUP_SIM_CRASH_KEEP_DAYS. A report counts as one when its
# coalition is a CoreSimulator device and the process is Apple's: a com.apple.
# bundle id, or none and not an installed app. The app under test, its
# extensions and its test runner (in Containers/Bundle/Application, or a
# bundle id of their own) are kept, and so is every report from the host.
# ---------------------------------------------------------------------------
say "==> simulator daemon crash reports older than ${SIM_CRASH_KEEP_DAYS}d"
n=0
while IFS= read -r f; do
  [ -n "$f" ] || continue
  run rm -f "$f"
  n=$((n + 1))
done < <(find "$HOME/Library/Logs/DiagnosticReports" -maxdepth 1 -name '*.ips' -type f \
  -mtime +"${SIM_CRASH_KEEP_DAYS}" 2>/dev/null | python3 -c '
import json, sys
for path in sys.stdin.read().splitlines():
    try:
        head, body = open(path, errors="replace").read().split("\n", 1)
        h, b = json.loads(head), json.loads(body)
    except (OSError, ValueError):
        continue
    if "CoreSimulator.SimDevice." not in b.get("coalitionName", ""):
        continue
    bundle = h.get("bundleID") or ""
    if "/Containers/Bundle/Application/" in b.get("procPath", ""):
        continue
    if bundle and not bundle.startswith("com.apple."):
        continue
    print(path)
')
say "    ${n} files"

# ---------------------------------------------------------------------------
# Robolectric's unpacked native runtimes in the temp folder (see TMP_DIR).
# ---------------------------------------------------------------------------
say "==> leftover Robolectric runtimes in the temp folder, a day old"
n=0
while IFS= read -r f; do
  [ -n "$f" ] || continue
  say "    $(du -sh "$f" 2>/dev/null | cut -f1)  ${f##*/}"
  run rm -rf "$f"
  n=$((n + 1))
done < <(find "$TMP_DIR" -mindepth 1 -maxdepth 1 -name 'robolectric-*' -mmin +1440 2>/dev/null)
say "    ${n} directories"

# ---------------------------------------------------------------------------
# What test suites left in the temp folder. Not host_idle: an item a running job
# made is days too young, and one held open is kept.
# ---------------------------------------------------------------------------
say "==> empty test folders in the temp folder, untouched for ${TMP_DAYS} days"
if [ -z "$TMP_NAMES" ]; then
  say "    (off: FLEET_CLEANUP_TMP_NAMES is not set)"
elif [ -f "$HERE/scripts/temp-leftovers.py" ]; then
  set -- --dir "$TMP_DIR" --names "$TMP_NAMES" --days "$TMP_DAYS"
  [ "$APPLY" = "1" ] && set -- "$@" --apply
  python3 "$HERE/scripts/temp-leftovers.py" "$@"
fi

# ---------------------------------------------------------------------------
# Superseded runner versions. The runner self-updates into bin.<version> and
# externals.<version> beside the old pair and only repoints the bin/externals
# links, so every runner keeps a dead copy of the version before. At 59 runners
# that was 25 GB, and it was what held the disk floor shut on 2026-10-05. Only
# versions OLDER than the linked one go: a newer unlinked pair is an update in
# progress.
# ---------------------------------------------------------------------------
version_older() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    na = split(a, x, "."); nb = split(b, y, "."); n = na > nb ? na : nb
    for (i = 1; i <= n; i++) { if (x[i] + 0 < y[i] + 0) exit 0; if (x[i] + 0 > y[i] + 0) exit 1 }
    exit 1 }'
}
say "==> superseded runner versions"
n=0
for d in "$ROOT"/*/; do
  d="${d%/}"
  [ -f "$d/.runner" ] && [ -L "$d/bin" ] && [ -L "$d/externals" ] || continue
  current="$(basename "$(readlink "$d/bin")")"
  current="${current#bin.}"
  [ -d "$d/bin.$current" ] && [ "$(basename "$(readlink "$d/externals")")" = "externals.$current" ] \
    || continue
  for old in "$d"/bin.* "$d"/externals.*; do
    [ -d "$old" ] && [ ! -L "$old" ] || continue
    v="${old##*/}"; v="${v#*.}"
    version_older "$v" "$current" || continue
    pgrep -f "$old/" >/dev/null 2>&1 && continue
    say "    $(du -sh "$old" 2>/dev/null | cut -f1)  $(basename "$d")/$(basename "$old")"
    run rm -rf "$old"
    n=$((n + 1))
  done
done
say "    ${n} directories"

# ---------------------------------------------------------------------------
# Each runner's own CI simulator. The kit's ios-ci gives every runner one device
# named "ci-<runner> <platform> <version>" and creates it again if it is gone.
# Nothing ever reset them: each kept every build installed into it, its app
# data and its logs, and the 41 devices on runner-host grew from 48 to 62 GB in
# three days (2026-10-04 to 10-07), the largest thing on the disk this script
# could take. A device is erased only while it is shut down and its runner is
# not building; a ci- device whose runner no longer exists is deleted. Other
# devices (the person's, or a shared "iPhone 17") are never touched.
# A repo that picks its own device can name it "ci-<runner> <app> <platform>
# <version>" (Contoso's ci/sim.py: "ci-ultra-contoso-2 contoso iOS 27.0"). Matching only
# the kit's shape missed those: on ultra (2026-10-22) nine of them held 19 GB
# and none had ever been erased.
# The kit's Duo lane (duo.yml) keeps one "duo-<runner>" per runner too, and
# each job adds 0.5-1 GB to it (the posters store). Left to the 3-day rule
# below, a Duo device CI uses daily was never erased: on ultra (2026-12-07)
# 15 of them held 87 GB, one 19 GB, with the admission floor holding jobs.
# One counts here only when its runner is registered on this host.
# ---------------------------------------------------------------------------
sim_limit="$SIM_MAX_GB"; [ "$PRESSURE" = 1 ] && sim_limit="$SIM_PRESSURE_GB"
say "==> CI simulators: stale ones (shut down, untouched ${SIM_STALE_H}h) deleted, others over ${sim_limit} GB erased"
# Devices something else is using, by UDID: Load Warden's sessions (warden
# status) and the Fleet Runner lab's registry, which lists some ci- devices
# too (ultra, 2026-11-05: two watchOS ones). Either one that cannot be read
# means this pass changes nothing: when unsure, keep.
sim_tracked=" "
sim_unsure=""
if [ -n "$SIM_WARDEN" ] && command -v "$SIM_WARDEN" >/dev/null 2>&1; then
  if out="$("$SIM_WARDEN" status --json 2>/dev/null)" && [ -n "$out" ]; then
    sim_tracked="$sim_tracked$(printf '%s' "$out" | grep -oE '[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}' | tr 'a-f' 'A-F' | tr '\n' ' ')"
  else
    sim_unsure="Load Warden did not answer (warden status --json)"
  fi
fi
if [ -z "$sim_unsure" ] && [ -n "$SIM_LAB_URL" ]; then
  if out="$(curl -fsS --max-time 10 "$SIM_LAB_URL" 2>/dev/null)" && printf '%s' "$out" | grep -q '"devices"'; then
    sim_tracked="$sim_tracked$(printf '%s' "$out" | grep -oE '[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}' | tr 'a-f' 'A-F' | tr '\n' ' ')"
  else
    sim_unsure="the Fleet Runner registry did not answer ($SIM_LAB_URL; FLEET_CLEANUP_LAB_DEVICES_URL= on a host without one)"
  fi
fi
[ -n "$sim_unsure" ] && say "    (changing nothing: $sim_unsure)"
n=0
del_n=0; del_kb=0; erase_n=0; erase_kb=0
kept_booted=0; kept_recent=0; kept_tracked=0; kept_building=0
while IFS='|' read -r udid state bytes runner idle_h name; do
  [ -n "$udid" ] || continue
  [ -n "$sim_unsure" ] && continue
  if [ "$state" != "Shutdown" ]; then kept_booted=$((kept_booted + 1)); continue; fi
  case "$sim_tracked" in
    *" $(printf '%s' "$udid" | tr 'a-f' 'A-F') "*) kept_tracked=$((kept_tracked + 1)); continue ;;
  esac
  if building "$runner"; then kept_building=$((kept_building + 1)); continue; fi
  gb=$(awk -v b="$bytes" 'BEGIN{printf "%.1f", b/1073741824}')
  kb=$(( ${bytes:-0} / 1024 ))
  # idle_h is -1 when the device's age cannot be read: never stale.
  if [ "$idle_h" -ge "$SIM_STALE_H" ]; then
    case "$known" in
      *" $runner "*) why="untouched for ${idle_h}h" ;;
      *) why="untouched for ${idle_h}h, no such runner here" ;;
    esac
    say "    ${gb} GB  delete ${name} ($udid): ${why}"
    run xcrun simctl delete "$udid"
    del_n=$((del_n + 1)); del_kb=$((del_kb + kb))
  else
    case "$known" in
      *" $runner "*) ;;
      *) kept_recent=$((kept_recent + 1)); continue ;;
    esac
    if ! awk -v b="$bytes" -v l="$sim_limit" 'BEGIN{exit !(b >= l*1073741824)}'; then
      kept_recent=$((kept_recent + 1)); continue
    fi
    say "    ${gb} GB  erase ${name} ($udid)"
    run xcrun simctl erase "$udid"
    erase_n=$((erase_n + 1)); erase_kb=$((erase_kb + kb))
  fi
  n=$((n + 1))
done < <(xcrun simctl list devices -j 2>/dev/null | KNOWN="$known" python3 -c '
import json, os, re, sys, time
from datetime import datetime
try:
    devices = json.load(sys.stdin)["devices"]
except Exception:
    sys.exit(0)
known = os.environ.get("KNOWN", "").split()
for devs in devices.values():
    for d in devs:
        name = d.get("name", "")
        # Only devices CI creates, by the names it gives them: the kit and the
        # repos make one per runner, "ci-<runner> [<app>] <platform> <version>"
        # (the kit ios-ci.yml; Contoso ci/sim.py: "ci-ultra-contoso-2 contoso iOS
        # 27.0"), and northwind ios-ci.yml "agent-shots-<runner>" (4-6 GB each
        # on ultra, 2026-11-05). Anything else is somebody else'"'"'s: the
        # default set ("iPhone 17", "Apple TV"), the Fleet Runner lab
        # ("fleet-explore-ios"), a session'"'"'s own ("hl-lanes-ios").
        if name.startswith("fleet"):
            continue
        m = re.match(r"ci-(\S+) (?:\S+ )?(iOS|tvOS|watchOS|visionOS|xrOS) [0-9.]+$", name) \
            or re.match(r"agent-shots-([A-Za-z0-9.-]+?)_*$", name)
        # The kit'"'"'s Duo lane (duo.yml) keeps one "duo-<runner>" per runner;
        # ours only when that runner is registered here (a bare "duo-" name may
        # be anyone'"'"'s, and the next step erases those after days).
        duo = re.match(r"duo-(\S+)$", name)
        if not m and duo and duo.group(1) in known:
            m = duo
        if not m or "|" in name:
            continue
        # Hours since the device was last touched: the newer of device.plist
        # (rewritten at every boot and shutdown) and lastBootedAt; -1 when
        # neither can be read, which is never stale.
        touched = None
        try:
            plist = os.path.join(os.path.dirname(d["dataPath"]), "device.plist")
            touched = os.path.getmtime(plist)
        except Exception:
            pass
        try:
            booted = datetime.fromisoformat(d["lastBootedAt"].replace("Z", "+00:00")).timestamp()
            touched = booted if touched is None else max(touched, booted)
        except Exception:
            pass
        idle = -1 if touched is None else max(0, int((time.time() - touched) // 3600))
        print("|".join([d["udid"], d.get("state", ""), str(d.get("dataPathSize", 0)), m.group(1), str(idle), name]))
')
del_gb=$(awk -v k="$del_kb" 'BEGIN{printf "%.1f", k/1048576}')
erase_gb=$(awk -v k="$erase_kb" 'BEGIN{printf "%.1f", k/1048576}')
say "    ${n} devices: delete ${del_n} (${del_gb} GB), erase ${erase_n} (up to ${erase_gb} GB); kept ${kept_booted} booted, ${kept_tracked} in use by Load Warden or Fleet Runner, ${kept_building} on a building runner, ${kept_recent} recent"

# ---------------------------------------------------------------------------
# Every other simulator, idle FLEET_CLEANUP_DEVICE_IDLE_DAYS: erased, never
# deleted, so whoever made it finds it where they left it, only empty. The
# step above deletes CI's own devices and leaves the rest alone, and the rest
# is where the disk went on ultra (2026-11-30): Xcode's default devices that
# sessions and tools boot by name, per-runner Duo devices
# ("duo-<runner>", now the step above's when the runner is registered here),
# one 7.6 GB, about 20 GB in all. One is erased when it is
# shut down, neither Load Warden nor the Fleet Runner registry lists it (as
# above: if either cannot be read, none is), FLEET_CLEANUP_DEVICE_KEEP does
# not name it, no runner named in it is building, its data is
# FLEET_CLEANUP_SIM_ERASE_MIN_MB or more (du, since simctl's dataPathSize is
# stale for days), and nothing touched it for the idle window: the newest of
# device.plist (rewritten at every boot and shutdown), lastBootedAt and the
# data directory itself. One whose age cannot be read is never idle.
# ---------------------------------------------------------------------------
say "==> other simulators: erased after ${DEVICE_IDLE_DAYS}d untouched (shut down, ${SIM_ERASE_MIN_MB} MB or more)"
[ -n "$sim_unsure" ] && say "    (changing nothing: $sim_unsure)"
oe_n=0; oe_kb=0
ok_booted=0; ok_kept=0; ok_tracked=0; ok_building=0; ok_recent=0; ok_small=0
while IFS='|' read -r udid state idle_h runners data name; do
  [ -n "$udid" ] || continue
  [ -n "$sim_unsure" ] && continue
  if [ "$state" != "Shutdown" ]; then ok_booted=$((ok_booted + 1)); continue; fi
  if device_kept "$name"; then ok_kept=$((ok_kept + 1)); continue; fi
  case "$sim_tracked" in
    *" $(printf '%s' "$udid" | tr 'a-f' 'A-F') "*) ok_tracked=$((ok_tracked + 1)); continue ;;
  esac
  busy=0
  for r in $runners; do building "$r" && busy=1; done
  if [ "$busy" = 1 ]; then ok_building=$((ok_building + 1)); continue; fi
  if [ "$idle_h" -lt $((DEVICE_IDLE_DAYS * 24)) ]; then ok_recent=$((ok_recent + 1)); continue; fi
  kb="$(du_kb "$data")"
  if [ "$kb" -lt $((SIM_ERASE_MIN_MB * 1024)) ]; then ok_small=$((ok_small + 1)); continue; fi
  say "    $(awk -v k="$kb" 'BEGIN{printf "%.1f", k/1048576}') GB  erase ${name} ($udid): untouched for ${idle_h}h"
  run xcrun simctl erase "$udid"
  oe_n=$((oe_n + 1)); oe_kb=$((oe_kb + kb))
done < <(xcrun simctl list devices -j 2>/dev/null | KNOWN="$known" python3 -c '
import json, os, re, sys, time
from datetime import datetime
try:
    devices = json.load(sys.stdin)["devices"]
except Exception:
    sys.exit(0)
known = os.environ.get("KNOWN", "").split()
for devs in devices.values():
    for d in devs:
        name = d.get("name", "")
        if "|" in name or d.get("isAvailable") is False:
            continue
        # CI'"'"'s own devices are the step above'"'"'s (same patterns).
        if re.match(r"ci-(\S+) (?:\S+ )?(iOS|tvOS|watchOS|visionOS|xrOS) [0-9.]+$", name) \
                or re.match(r"agent-shots-([A-Za-z0-9.-]+?)_*$", name) \
                or (name.startswith("duo-") and name[4:] in known):
            continue
        data = d.get("dataPath") or ""
        if not data:
            continue
        touched = []
        for p in (os.path.join(os.path.dirname(data), "device.plist"), data):
            try:
                touched.append(os.path.getmtime(p))
            except OSError:
                pass
        try:
            touched.append(datetime.fromisoformat(d["lastBootedAt"].replace("Z", "+00:00")).timestamp())
        except Exception:
            pass
        idle = -1 if not touched else max(0, int((time.time() - max(touched)) // 3600))
        if idle < 0:
            continue
        # A runner named in the device ("duo-host-app-3" is host-app-3'"'"'s,
        # not host-app'"'"'s): that runner'"'"'s job may boot it.
        runners = [r for r in known
                   if re.search(r"(?<![A-Za-z0-9])" + re.escape(r) + r"(?![A-Za-z0-9-])", name)]
        print("|".join([d["udid"], d.get("state", ""), str(idle), " ".join(runners), data, name]))
')
say "    erase ${oe_n} ($(awk -v k="$oe_kb" 'BEGIN{printf "%.1f", k/1048576}') GB); kept ${ok_booted} booted, ${ok_kept} by name, ${ok_tracked} in use by Load Warden or Fleet Runner, ${ok_building} on a building runner, ${ok_recent} recent, ${ok_small} under ${SIM_ERASE_MIN_MB} MB"

# ---------------------------------------------------------------------------
# A runner's leftover self-update. The runner unpacks a new version into
# _work/_update, copies it into bin.<version>/externals.<version> and is meant
# to remove the staging copy; nine runners on ultra kept theirs (0.45 GB each,
# 2026-10-22). Only a copy older than six hours on an idle runner that no
# process is running from goes: an update in progress takes minutes.
# ---------------------------------------------------------------------------
say "==> leftover runner self-updates"
n=0
for d in "$ROOT"/*/; do
  d="${d%/}"
  up="$d/_work/_update"
  [ -f "$d/.runner" ] && [ -d "$up" ] || continue
  [ -n "$(find "$up" -maxdepth 0 -mmin +360 2>/dev/null)" ] || continue
  name="$(runner_name "$d")"
  building "$name" && continue
  pgrep -f "$up/" >/dev/null 2>&1 && continue
  sz="$(du -sh "$up" 2>/dev/null | cut -f1)"
  if ! idle_now "$d" "$name"; then
    say "    skipped $(basename "$d")/_work/_update: $NOW_WHY"
    continue
  fi
  say "    $sz  $(basename "$d")/_work/_update"
  if [ "$APPLY" = 1 ]; then set_aside "$up"; else say "    [dry-run] rm -rf $up"; fi
  work_unlock
  n=$((n + 1))
done
say "    ${n} directories"

# ---------------------------------------------------------------------------
# Checkouts whose .git has outgrown its repository (the numbers are in the
# header). The one folder _work/<repo>/<repo> goes; the warm caches beside it
# (DerivedData-*, spm-*, venvs) stay, so the next job pays for a clone and not
# for a cold build.
#
# Do not "fix" this with `git repack -a -d` or `git gc`. These are shallow
# partial clones, and on 2026-12-21 a repack dropped commits from them: two of
# five could no longer fetch full history ("error: Could not read <sha>", and
# "BUG: builtin/pack-objects.c: should_include_obj"), while `git fsck` still
# reported nothing wrong.
#
# Counting packs is one directory listing, so the size (du) is asked only of a
# checkout that has too many, and before admission's mutex is taken.
# ---------------------------------------------------------------------------
# git_outgrown CHECKOUT: 0 when both limits are passed, and GIT_WHY says by
# how much. Only a checkout with its own .git directory, never a link.
GIT_WHY=""
git_outgrown() {
  local git="$1/.git" packs kb
  GIT_WHY=""
  [ "$GIT_MAX_GB" -gt 0 ] || return 1
  [ -d "$git" ] && [ ! -L "$git" ] && [ ! -L "$1" ] || return 1
  packs="$(find "$git/objects/pack" -maxdepth 1 -name '*.pack' 2>/dev/null | wc -l | tr -d ' ')"
  [ "${packs:-0}" -gt "$GIT_MAX_PACKS" ] || return 1
  kb="$(du_kb "$git")"
  [ "$kb" -gt $((10#$GIT_MAX_GB * 1048576)) ] || return 1
  GIT_WHY=".git is $((kb / 1024)) MB in ${packs} packs; the next job clones it fresh"
  return 0
}
# What this step took, or in a dry run would: the next step leaves these out.
OUTGROWN="
"
if [ "$GIT_MAX_GB" -gt 0 ]; then
  say "==> checkouts whose .git outgrew the repo (over ${GIT_MAX_GB} GB in more than ${GIT_MAX_PACKS} packs)"
  if command -v wt_trash >/dev/null 2>&1; then
    WT_N=0
    WT_KB=0
    WT_LINES=""
    WT_DEFER_DU=1
    for d in "$ROOT"/*/; do
      d="${d%/}"
      [ -f "$d/.runner" ] && [ -d "$d/_work" ] || continue
      name="$(runner_name "$d")"
      building "$name" && continue
      for ws in "$d"/_work/*/; do
        ws="${ws%/}"
        case "${ws##*/}" in _*) continue ;; esac
        co="$ws/${ws##*/}"
        git_outgrown "$co" || continue
        if ! idle_now "$d" "$name"; then
          wt_say "skipped ${co#"$ROOT"/}: $NOW_WHY"
          continue
        fi
        WT_GUARD=work_lock_ok
        WT_HALTED=0
        wt_trash "$co" "$GIT_WHY"
        WT_GUARD=""
        work_unlock
        if [ "$WT_HALTED" = 1 ]; then
          wt_say "left ${co#"$ROOT"/}: admission's mutex was taken or held too long; the next pass tries again"
        else
          OUTGROWN="${OUTGROWN}${co}
"
        fi
      done
    done
    wt_measure_deferred
    printf '%s' "$WT_LINES"
    say "    ${WT_N} checkouts, $((WT_KB / 1024)) MB"
  else
    say "    (hooks/work-trim.sh missing)"
  fi
fi

# ---------------------------------------------------------------------------
# Each idle runner's _work/<repo>/ (hooks/work-trim.sh, which the
# job-completed hook also runs on the job's own workspace). Two things:
#   - the checkout's ignored output (build/, node_modules, test output), which
#     actions/checkout's own `git clean -ffdx` deletes at the next job's start
#     anyway. Tracked files and .git stay, so the next fetch is incremental.
#   - the warm caches beside the checkout: every entry there that is not a git
#     checkout (DerivedData-*, spm-*, .build-cache-*, venvs, venv-kit-*,
#     node-kit-*, gradle-kit-*, duckdb-native-work). One whose newest file (two
#     levels down, where builds write) is older than RUNNER_CACHE_DAYS goes;
#     under pressure, all of an idle runner's but FLEET_WORK_TRIM_KEEP.
# Never a building runner's, never under _work/_*/ (the runner's own _temp,
# _tool, _actions).
# ---------------------------------------------------------------------------
say "==> runner work trees: checkout output, and build caches unused for ${RUNNER_CACHE_DAYS}d$([ "$PRESSURE" = 1 ] && echo ' (under pressure: all of them, on idle runners)')"
if command -v wt_cache_trim >/dev/null 2>&1; then
  WT_CACHE_DAYS="$RUNNER_CACHE_DAYS"
  WT_N=0
  WT_KB=0
  WT_LINES=""
  WT_DEFER_DU=1
  for d in "$ROOT"/*/; do
    d="${d%/}"
    [ -f "$d/.runner" ] && [ -d "$d/_work" ] || continue
    name="$(runner_name "$d")"
    building "$name" && continue
    if ! idle_now "$d" "$name"; then
      wt_say "skipped ${d##*/}: $NOW_WHY"
      continue
    fi
    WT_GUARD=work_lock_ok
    WT_HALTED=0
    for ws in "$d"/_work/*/; do
      ws="${ws%/}"
      case "${ws##*/}" in _*) continue ;; esac
      case "$OUTGROWN" in
        *"
$ws/${ws##*/}
"*) ;; # the step above has it
        *) wt_checkout_trim "$ws/${ws##*/}" ;;
      esac
      wt_cache_trim "$ws" "$PRESSURE"
    done
    WT_GUARD=""
    work_unlock
    [ "$WT_HALTED" = 1 ] && wt_say "stopped ${d##*/} part way (${LOCK_BUDGET_S}s on admission's mutex, or it was taken); the rest waits for the next pass"
  done
  wt_measure_deferred
  printf '%s' "$WT_LINES"
  say "    ${WT_N} entries, $((WT_KB / 1024)) MB"
  [ "$APPLY" = "1" ] && wt_empty_trash
else
  say "    (hooks/work-trim.sh missing)"
fi

# ---------------------------------------------------------------------------
# Spotlight stays out of every runner's build tree. register.sh writes the
# marker for a new runner; this catches one created any other way (copied,
# restored, registered by hand). Cheap and idempotent: one test per runner.
# ---------------------------------------------------------------------------
n=0
for d in "$ROOT"/*/; do
  d="${d%/}"
  [ -f "$d/.runner" ] && [ -d "$d/_work" ] || continue
  [ -e "$d/_work/.metadata_never_index" ] && continue
  if [ "$APPLY" = "1" ]; then touch "$d/_work/.metadata_never_index" 2>/dev/null || continue; fi
  n=$((n + 1))
done
[ "$n" -gt 0 ] && say "==> Spotlight exclusion written for ${n} runner work tree(s)$([ "$APPLY" = 1 ] || echo ' [dry-run]')"

# ---------------------------------------------------------------------------
# Under pressure only: each idle runner's Playwright browsers. They are 0.5-1.1 GB
# per web runner (13 GB on runner-host) and the next job that needs them
# downloads them again, which is cheaper than a fleet held at the floor.
# ---------------------------------------------------------------------------
if [ "$PRESSURE" = 1 ]; then
  say "==> under pressure: idle runners' Playwright browsers"
  n=0
  for d in "$ROOT"/*/; do
    tc="${d}_work/_tool/ms-playwright"
    [ -d "$tc" ] && [ -f "$d/.runner" ] || continue
    name="$(runner_name "$d")"
    building "$name" && continue
    sz="$(du -sh "$tc" 2>/dev/null | cut -f1)"
    if ! idle_now "${d%/}" "$name"; then
      say "    skipped $tc: $NOW_WHY"
      continue
    fi
    say "    $sz  $tc"
    if [ "$APPLY" = 1 ]; then set_aside "$tc"; else say "    [dry-run] rm -rf $tc"; fi
    work_unlock
    n=$((n + 1))
  done
  say "    ${n} directories"
  [ "$APPLY" = 1 ] && command -v wt_empty_trash >/dev/null 2>&1 && wt_empty_trash
fi

# ---------------------------------------------------------------------------
# Playwright browser caches and stale install locks. Browsers are large and the
# default cache is shared unless workflows set PLAYWRIGHT_BROWSERS_PATH to each
# runner's tool cache. A crashed install leaves __dirlock behind; the next job
# hangs waiting on it. Only remove locks older than PW_LOCK_AGE_HOURS, and skip
# entirely while an install is in flight.
# ---------------------------------------------------------------------------
say "==> playwright browser caches"
_pw_paths=()
[ -d "$HOME/Library/Caches/ms-playwright" ] && _pw_paths+=("$HOME/Library/Caches/ms-playwright")
for d in "$ROOT"/*/; do
  tc="$d/_work/_tool/ms-playwright"
  [ -d "$tc" ] && _pw_paths+=("$tc")
done
if [ ${#_pw_paths[@]} -eq 0 ]; then
  say "    (none found)"
else
  for p in "${_pw_paths[@]}"; do
    say "    $(du -sh "$p" 2>/dev/null | cut -f1)  $p"
  done
fi

say "==> stale playwright __dirlock (older than ${PW_LOCK_AGE_HOURS}h)"
if ! host_idle; then
  :
elif pgrep -f '[p]laywright.*install' >/dev/null 2>&1; then
  say "    playwright install in progress — skipping lock cleanup"
else
  n=0
  while IFS= read -r lock; do
    [ -n "$lock" ] || continue
    say "    $(basename "$(dirname "$lock")")/ __dirlock"
    run rm -rf "$lock"
    n=$((n + 1))
  done < <(find "$HOME/Library/Caches/ms-playwright" "$ROOT"/*/_work/_tool/ms-playwright \
    -name __dirlock \( -type f -o -type d \) -mmin +$((PW_LOCK_AGE_HOURS * 60)) 2>/dev/null)
  say "    ${n} lock files"
fi

# ---------------------------------------------------------------------------
# ~/ci-artifacts: what self-hosted jobs keep instead of uploading to GitHub,
# one day (hooks/ci-artifacts-prune.sh, which the job-completed hook also
# runs). Reported every run so its size is in the disk picture, and pruned
# with the rest when this run applies.
# ---------------------------------------------------------------------------
if [ -f "$HERE/hooks/ci-artifacts-prune.sh" ]; then
  # shellcheck source=hooks/ci-artifacts-prune.sh
  . "$HERE/hooks/ci-artifacts-prune.sh"
  say "==> CI artifacts ($CI_ARTIFACTS) older than $((CI_ARTIFACTS_KEEP_MIN / 60))h"
  ci_artifacts_prune "$APPLY" | sed 's/^/    /'
  _ca_kb="$(ci_artifacts_kb)"
  [ -n "$_ca_kb" ] && say "    $((_ca_kb / 1024)) MB kept in $CI_ARTIFACTS"
fi

# ---------------------------------------------------------------------------
# Gradle's transform outputs (caches/<version>/transforms), which Gradle itself
# cleans: once a day, what no build has used in 7 days (createdResources).
# Every job on the host shares one Gradle user home, and a dependency bump
# rebuilds the lot while the generation it replaced waits out its week: on
# ultra (2026-11-30) 198,000 entries, 21 GB, 79,000 of them from one day.
# FLEET_CLEANUP_GRADLE_CREATED_DAYS shortens the week with the one setting
# Gradle offers (an init.d script: it reads cache retention from nowhere
# else). Cleaning that directory from here instead would race the builds
# reading it; Gradle cleans it under its own lock.
# ---------------------------------------------------------------------------
GRADLE_INIT="${GRADLE_USER_HOME:-$HOME/.gradle}/init.d/fleet-cache-retention.gradle"
if [ -n "$GRADLE_CREATED_DAYS" ]; then
  want="// Written by actions-runners cleanup.sh from FLEET_CLEANUP_GRADLE_CREATED_DAYS;
// edit that setting, not this file. Gradle reads cache retention only from
// init.d, and its caches DSL is 8.0 or newer.
import org.gradle.util.GradleVersion
if (GradleVersion.current().baseVersion >= GradleVersion.version(\"8.0\")) {
    beforeSettings { settings ->
        settings.caches {
            createdResources.removeUnusedEntriesAfterDays = ${GRADLE_CREATED_DAYS}
        }
    }
}"
  if [ "$(cat "$GRADLE_INIT" 2>/dev/null)" != "$want" ]; then
    say "==> Gradle: transform outputs unused ${GRADLE_CREATED_DAYS}d are Gradle's to remove (was 7)"
    if [ "$APPLY" = 1 ]; then
      mkdir -p "$(dirname "$GRADLE_INIT")" && printf '%s\n' "$want" > "$GRADLE_INIT.tmp.$$" \
        && mv "$GRADLE_INIT.tmp.$$" "$GRADLE_INIT"
    else
      say "    [dry-run] write $GRADLE_INIT"
    fi
  fi
elif [ -f "$GRADLE_INIT" ]; then
  say "==> Gradle: FLEET_CLEANUP_GRADLE_CREATED_DAYS unset, back to Gradle's 7 days"
  run rm -f "$GRADLE_INIT"
fi

after=$(free_gb)
say "==> free after:  ${after} GB  (reclaimed $((after - before)) GB)"
if [ "$APPLY" = "1" ]; then
  # A run that skipped the host-wide steps is not a full run: --auto tries again
  # on its next tick instead of waiting a day.
  [ "$HOST_IDLE" = 1 ] && date +%s > "$STAMP"
else
  say "==> DRY RUN — nothing was deleted. Re-run with --apply."
fi
# A partial run is a normal outcome, not a failure. Without this the stamp
# test above was the exit status, so every tick on a busy host exited 1 and
# the Homelab Map read the LaunchAgent as failing (launchd.exit-nonzero).
exit 0
