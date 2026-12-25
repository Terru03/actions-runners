#!/usr/bin/env bash
# Exercises cleanup.sh against a throwaway fleet root with df, xcrun and gh
# stubbed, so no real simulator, disk or GitHub call is involved.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE="${TMPDIR:-/tmp}/cleanup-test"
PASS=0
FAIL=0

ok() {
  if [ "$2" = "$3" ]; then
    echo "  PASS  $1 ($2)"
    PASS=$((PASS + 1))
  else
    echo "  FAIL  $1 — expected '$3', got '$2'"
    FAIL=$((FAIL + 1))
  fi
}

# A fleet root with three runners, a copy of cleanup.sh, stub tools, and a
# simulator list: web's device is big, android's is small, ios's is booted,
# gone's runner does not exist, and "iPhone 17" belongs to nobody in CI.
setup() {
  T="$BASE/case-$1"
  rm -rf "$T"
  mkdir -p "$T/bin" "$T/home/Library/Developer/Xcode/DerivedData"
  mkdir -p "$T/hooks"
  cp "$HERE/cleanup.sh" "$T/"
  cp "$HERE/hooks/free-disk.sh" "$HERE/hooks/emulator-control.sh" "$HERE/hooks/work-trim.sh" \
    "$HERE/hooks/common.sh" "$T/hooks/"
  mkdir -p "$T/tmp" "$T/scripts"
  cp "$HERE/scripts/temp-leftovers.py" "$T/scripts/"
  for r in web android ios; do
    mkdir -p "$T/$r/_work/_tool/ms-playwright/chromium" "$T/$r/_diag"
    printf '{"agentName":"RL-%s","gitHubUrl":"https://github.com/acme/%s"}' "$r" "$r" > "$T/$r/.runner"
  done
  echo 60 > "$T/free"
  # Usable space (purgeable counted) follows the same file unless a case sets
  # $T/usable: osascript is what macOS answers, df is plain free.
  cat > "$T/bin/osascript" <<EOF
#!/usr/bin/env bash
if [ -f "$T/usable" ]; then cat "$T/usable"; else cat "$T/free"; fi
EOF
  : > "$T/busy"
  : > "$T/calls"
  # U-GONE was last touched in January: stale. The others have no readable
  # age, which is never stale.
  mkdir -p "$T/sim/GONE/data"
  touch -t 202601010000 "$T/sim/GONE/device.plist"
  cat > "$T/sims.json" <<EOF
{"devices": {
  "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
    {"name": "ci-RL-web iOS 27.0", "udid": "U-WEB", "state": "Shutdown", "dataPathSize": 5368709120},
    {"name": "ci-RL-android iOS 27.0", "udid": "U-ANDROID", "state": "Shutdown", "dataPathSize": 1610612736},
    {"name": "ci-RL-ios iOS 27.0", "udid": "U-IOS", "state": "Booted", "dataPathSize": 6442450944},
    {"name": "ci-RL-gone iOS 27.0", "udid": "U-GONE", "state": "Shutdown", "dataPathSize": 1048576, "dataPath": "$T/sim/GONE/data"},
    {"name": "iPhone 17", "udid": "U-PERSON", "state": "Shutdown", "dataPathSize": 12884901888}
  ]}}
EOF
  # Honours -k (KB) and -g (GB) like the real df: free-disk.sh asks in KB.
  cat > "$T/bin/df" <<EOF
#!/usr/bin/env bash
f=\$(cat "$T/free")
case "\$*" in *-k*) f=\$((f * 1048576)) ;; esac
echo "Filesystem blocks Used Available Capacity Mounted"
echo "/dev/disk3s1s1 926 12 \$f 16% /"
EOF
  cat > "$T/bin/xcrun" <<EOF
#!/usr/bin/env bash
case "\$*" in
  "simctl list devices -j") cat "$T/sims.json" ;;
  simctl\ list*) echo "" ;;
  *) echo "xcrun \$*" >> "$T/calls" ;;
esac
EOF
  cat > "$T/bin/gh" <<EOF
#!/usr/bin/env bash
cat "$T/busy"
EOF
  # Only this case's processes (stand-in emulators and workers), never a real
  # emulator on the machine running the tests.
  cat > "$T/bin/fakeps" <<EOF
#!/usr/bin/env bash
/bin/ps "\$@" | grep -F "$T/"
exit 0
EOF
  # adb's \`emu kill\` stops the stand-in on that port, when it listens.
  cat > "$T/bin/adb" <<EOF
#!/usr/bin/env bash
echo "adb \$*" >> "$T/calls"
port="\${2#emulator-}"
pkill -TERM -f -- "-port \$port -avd" 2>/dev/null
exit 0
EOF
  chmod +x "$T/bin/"*
}

# No Load Warden, no Fleet Runner registry and no dashboard unless a case stubs
# them: the machine running the tests may well have all three.
clean() {
  HOME="$T/home" FLEET_ROOT="$T" PATH="$T/bin:$PATH" ANDROID_AVD_HOME="" FLEET_CLEANUP_TMPDIR="$T/tmp" GRADLE_USER_HOME="" \
    FLEET_PS="$T/bin/fakeps" FLEET_ADB="$T/bin/adb" \
    FLEET_CLEANUP_WARDEN="${TEST_WARDEN:-}" FLEET_CLEANUP_LAB_DEVICES_URL="${TEST_LAB_URL:-}" \
    FLEET_CLEANUP_STATE_URL="${TEST_STATE_URL:-}" \
    bash "$T/cleanup.sh" "$@" 2>&1
}
calls() { grep -c "$1" "$T/calls" 2>/dev/null; }
gone() { [ -e "$1" ] && echo kept || echo removed; }

echo "== --auto does nothing with room to spare and a recent full run =="
setup 1
echo 120 > "$T/free"
date +%s > "$T/.cleanup-last-full"
OUT="$(clean --apply --auto)"
ok "printed nothing" "$OUT" ""
ok "touched no simulator" "$(calls simctl)" "0"

echo "== --auto runs the full pass once a day =="
setup 2
echo 120 > "$T/free"
echo 1 > "$T/.cleanup-last-full"
clean --apply --auto > "$T/out"
ok "erased the idle CI device over 3 GB" "$(calls 'simctl erase U-WEB')" "1"
ok "left a CI device under 3 GB" "$(calls 'simctl erase U-ANDROID')" "0"
ok "left a booted device" "$(calls 'U-IOS')" "0"
ok "deleted the device of a runner that no longer exists" "$(calls 'simctl delete U-GONE')" "1"
ok "never touched a device outside CI" "$(calls 'U-PERSON')" "0"
ok "kept Playwright browsers with room to spare" "$(gone "$T/web/_work/_tool/ms-playwright")" "kept"
ok "recorded the full run" "$([ "$(cat "$T/.cleanup-last-full")" -gt 1 ] && echo yes || echo no)" "yes"

echo "== under pressure it takes more, but never from a building runner =="
setup 3
echo 45 > "$T/free"
date +%s > "$T/.cleanup-last-full"
echo "RL-web" > "$T/busy"
# android's job holds an admission slot; gh does not know it is busy.
mkdir -p "$T/.admission/slots"
sleep 300 >/dev/null 2>&1 &
SLOT=$!
printf 'pid=%s\nrunner=RL-android\n' "$SLOT" > "$T/.admission/slots/RL-android"
old="$T/home/Library/Developer/Xcode/DerivedData/Old-abc"
mkdir -p "$old"; touch -t 202601010000 "$old"
clean --apply --auto > "$T/out"
ok "a partial run exits 0, not as a failure" "$?" "0"
ok "ran although the last full run was recent" "$(grep -c 'UNDER PRESSURE' "$T/out")" "1"
ok "left the device of a runner GitHub says is busy" "$(calls 'U-WEB')" "0"
ok "left the device of a runner holding a slot" "$(calls 'U-ANDROID')" "0"
ok "removed an idle runner's Playwright browsers" "$(gone "$T/ios/_work/_tool/ms-playwright")" "removed"
ok "kept a busy runner's Playwright browsers" "$(gone "$T/web/_work/_tool/ms-playwright")" "kept"
ok "kept a slot-holding runner's Playwright browsers" "$(gone "$T/android/_work/_tool/ms-playwright")" "kept"
ok "host-wide steps waited for an idle fleet" "$(gone "$old")" "kept"
ok "a partial run is not recorded as full" \
  "$([ "$(cat "$T/.cleanup-last-full")" -gt 1 ] && [ -n "$(find "$T/.cleanup-last-full" -newer "$T/out" 2>/dev/null)" ] && echo recorded || echo not)" "not"
{ kill "$SLOT"; wait "$SLOT"; } 2>/dev/null

echo "== another host's busy runners do not hold this host =="
setup 11
echo 45 > "$T/free"
# The same repos are mirrored on a second host: GitHub lists its runners too.
printf 'OTHER-web\nOTHER-ios\n' > "$T/busy"
old="$T/home/Library/Developer/Xcode/DerivedData/Old-abc"
mkdir -p "$old"; touch -t 202601010000 "$old"
clean --apply > "$T/out"
ok "said they are elsewhere" "$(grep -c 'on other hosts' "$T/out")" "1"
ok "did not list them as busy here" "$(grep -c 'a runner is BUSY' "$T/out")" "0"
ok "host-wide steps ran" "$(gone "$old")" "removed"
ok "this host's idle device was erased" "$(calls 'simctl erase U-WEB')" "1"
echo "OTHER-web" > "$T/busy"; echo "RL-android" >> "$T/busy"
mkdir -p "$old"; touch -t 202601010000 "$old"
: > "$T/calls"
clean --apply > "$T/out"
ok "a local busy runner still holds the host-wide steps" "$(gone "$old")" "kept"
ok "and keeps its own device" "$(calls 'U-ANDROID')" "0"

echo "== under pressure on an idle fleet, small CI devices go too =="
setup 4
echo 45 > "$T/free"
clean --apply > "$T/out"
ok "erased a CI device over 1 GB" "$(calls 'simctl erase U-ANDROID')" "1"
ok "removed old DerivedData" "$(old="$T/home/Library/Developer/Xcode/DerivedData"; mkdir -p "$old/x"; touch -t 202601010000 "$old/x"; clean --apply >/dev/null; gone "$old/x")" "removed"

echo "== a dry run deletes nothing =="
setup 5
echo 45 > "$T/free"
clean > "$T/out"
ok "no simulator call" "$(calls simctl)" "0"
ok "Playwright browsers kept" "$(gone "$T/ios/_work/_tool/ms-playwright")" "kept"
ok "said so" "$(grep -c 'DRY RUN' "$T/out")" "1"

echo "== two runs never overlap =="
setup 6
echo 45 > "$T/free"
mkdir "$T/.cleanup-lock"
OUT="$(clean --apply)"
ok "second run stepped aside" "$OUT" "another cleanup is running"
ok "and touched nothing" "$(calls simctl)" "0"
touch -t 202601010000 "$T/.cleanup-lock"
clean --apply > "$T/out"
ok "a lock left by a killed run is taken over" "$(calls 'simctl erase U-WEB')" "1"
ok "the lock is released afterwards" "$(gone "$T/.cleanup-lock")" "removed"

echo "== a failed GitHub check is not read as runner names =="
setup 7
echo 45 > "$T/free"
# What gh does over SSH with no token: the error body on stdout, exit 1.
printf '#!/usr/bin/env bash\nprintf %s\nexit 1\n' "'{\n  \"message\": \"Requires authentication\",\n  \"status\": \"401\"\n}\n'" > "$T/bin/gh"
chmod +x "$T/bin/gh"
echo "FLEET_ADMIT_MODE=enforce" > "$T/fleet.env"
mkdir -p "$T/.admission/slots"
sleep 300 >/dev/null 2>&1 &
SLOT=$!
printf 'pid=%s\nrunner=RL-android\n' "$SLOT" > "$T/.admission/slots/RL-android"
clean --apply > "$T/out"
ok "the stub really prints an error body" "$("$T/bin/gh" | grep -c 'Requires authentication')" "1"
ok "no error text listed as a busy runner" "$(grep -c -E '"status"|"message"|^ *[{}]' "$T/out")" "0"
ok "said it went by the slots" "$(grep -c 'going by the admission slots' "$T/out")" "1"
ok "the slot-holding runner kept its device" "$(calls 'U-ANDROID')" "0"
ok "an idle runner's device was still erased" "$(calls 'simctl erase U-WEB')" "1"
{ kill "$SLOT"; wait "$SLOT"; } 2>/dev/null

echo "== with admission off, a failed GitHub check deletes nothing =="
setup 8
echo 45 > "$T/free"
printf '#!/usr/bin/env bash\nexit 1\n' > "$T/bin/gh"
chmod +x "$T/bin/gh"
clean --apply > "$T/out"
ok "said every runner counts as building" "$(grep -c 'every runner counts as building' "$T/out")" "1"
ok "erased no device" "$(calls 'simctl erase')" "0"
ok "kept every runner's browsers" "$(gone "$T/ios/_work/_tool/ms-playwright")" "kept"

echo "== purgeable space keeps --auto quiet, a low plain free does not =="
setup 9
echo 50 > "$T/free"
echo 160 > "$T/usable"
date +%s > "$T/.cleanup-last-full"
OUT="$(clean --apply --auto)"
ok "50 GB plain but 160 usable: nothing to do" "$OUT" ""
echo 20 > "$T/free"
clean --apply --auto > "$T/out"
ok "plain free near the hard floor is pressure" "$(grep -c 'UNDER PRESSURE' "$T/out")" "1"
ok "the log shows both numbers" "$(grep -c 'free 160 GB (20 GB without purgeable)' "$T/out")" "1"

echo "== without free-disk.sh it still reads df =="
setup 10
rm "$T/hooks/free-disk.sh"
echo 45 > "$T/free"
echo 160 > "$T/usable"
clean --apply > "$T/out"
ok "no missing-file noise" "$(grep -c -E 'No such file|command not found' "$T/out")" "0"
ok "went by df, so under pressure" "$(grep -c 'UNDER PRESSURE' "$T/out")" "1"

echo "== a repo's own ci-<runner> <app> devices count as CI devices =="
setup 12
echo 120 > "$T/free"
echo 1 > "$T/.cleanup-last-full"
echo "RL-web" > "$T/busy"
cat > "$T/sims.json" <<'EOF'
{"devices": {
  "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
    {"name": "ci-RL-ios contoso iOS 27.0", "udid": "U-CONTOSO", "state": "Shutdown", "dataPathSize": 5368709120},
    {"name": "ci-RL-web contoso iOS 27.0", "udid": "U-JWEB", "state": "Shutdown", "dataPathSize": 5368709120},
    {"name": "iPhone 17 Pro", "udid": "U-PERSON", "state": "Shutdown", "dataPathSize": 12884901888}
  ],
  "com.apple.CoreSimulator.SimRuntime.watchOS-27-0": [
    {"name": "ci-RL-gone contoso watchOS 27.0", "udid": "U-JGONE", "state": "Shutdown", "dataPathSize": 1048576, "dataPath": "$T/sim/GONE/data"}
  ]}}
EOF
sed -i '' "s#\$T#$T#g" "$T/sims.json" 2>/dev/null || sed -i "s#\$T#$T#g" "$T/sims.json"
clean --apply > "$T/out"
ok "erased an idle runner's app device over 3 GB" "$(calls 'simctl erase U-CONTOSO')" "1"
ok "left a busy runner's app device" "$(calls 'U-JWEB')" "0"
ok "deleted a stale app device whose runner is gone" "$(calls 'simctl delete U-JGONE')" "1"
ok "never touched a device outside CI" "$(calls 'U-PERSON')" "0"

echo "== idle runners' AVDs and leftover self-updates go, nothing else =="
setup 13
echo 120 > "$T/free"
echo 1 > "$T/.cleanup-last-full"
echo "RL-web" > "$T/busy"
A="$T/home/.android/avd"
mkdir -p "$A"
avd() {
  mkdir -p "$A/$1.avd"; : > "$A/$1.avd/userdata-qemu.img.qcow2"; echo "path=$A/$1.avd" > "$A/$1.ini"
  [ "${2:-old}" = old ] && touch -t 202601010000 "$A/$1.avd/userdata-qemu.img.qcow2" "$A/$1.avd"
}
avd ci-RL-ios; avd shots-RL-android; avd ci-RL-web; avd ci-RL-gone; avd fleet-explore-1
avd ci-RL-android new
avd shots-RL-ios
sleep 300 >/dev/null 2>&1 &
EMU=$!
echo "$EMU" > "$A/shots-RL-ios.avd/hardware-qemu.ini.lock"
touch -t 202601010000 "$A/shots-RL-ios.avd/hardware-qemu.ini.lock" "$A/shots-RL-ios.avd"
for r in ios web android; do mkdir -p "$T/$r/_work/_update/bin"; done
touch -t 202601010000 "$T/ios/_work/_update" "$T/web/_work/_update"
clean > "$T/out"
ok "a dry run keeps every AVD" "$(gone "$A/ci-RL-ios.avd")" "kept"
ok "a dry run keeps the leftover update" "$(gone "$T/ios/_work/_update")" "kept"
clean --apply > "$T/out"
ok "removed an idle runner's AVD" "$(gone "$A/ci-RL-ios.avd")" "removed"
ok "and its .ini" "$(gone "$A/ci-RL-ios.ini")" "removed"
ok "removed an idle runner's screenshot AVD" "$(gone "$A/shots-RL-android.avd")" "removed"
ok "removed the AVD of a runner that no longer exists" "$(gone "$A/ci-RL-gone.avd")" "removed"
ok "kept a busy runner's AVD" "$(gone "$A/ci-RL-web.avd")" "kept"
ok "kept an AVD written in the last 30 minutes" "$(gone "$A/ci-RL-android.avd")" "kept"
ok "kept an AVD an emulator has open" "$(gone "$A/shots-RL-ios.avd")" "kept"
ok "never touched an AVD outside CI" "$(gone "$A/fleet-explore-1.avd")" "kept"
ok "removed an idle runner's old self-update" "$(gone "$T/ios/_work/_update")" "removed"
ok "kept a busy runner's self-update" "$(gone "$T/web/_work/_update")" "kept"
ok "kept a self-update under six hours old" "$(gone "$T/android/_work/_update")" "kept"
{ kill "$EMU"; wait "$EMU"; } 2>/dev/null

echo "== warm build caches: a week unused goes, all of an idle runner's under pressure =="
setup 30
echo 120 > "$T/free"
echo "RL-web" > "$T/busy"
for r in ios web android; do
  mkdir -p "$T/$r/_work/$r/DerivedData-App/Build" "$T/$r/_work/$r/spm-App" \
    "$T/$r/_work/$r/.build-cache-x" "$T/$r/_work/$r/$r/.git"
done
# ios: everything stale. android: DerivedData used yesterday. web: building.
for c in "$T"/*/_work/*/DerivedData-App "$T"/*/_work/*/spm-App "$T"/*/_work/*/.build-cache-x; do
  touch -t 202601010000 "$c/state"
  touch -t 202601010000 "$c"
done
touch -t 202601010000 "$T"/*/_work/*/DerivedData-App/Build
touch "$T/android/_work/android/DerivedData-App/Build"
# A checkout named like a cache, and a cache under the runner's own _temp.
mkdir -p "$T/ios/_work/spm-tools/spm-tools/.git" "$T/ios/_work/_temp/DerivedData"
touch -t 202601010000 "$T/ios/_work/spm-tools/spm-tools" "$T/ios/_work/_temp/DerivedData"
rm -f "$T/web/_work/.metadata_never_index"
clean > "$T/out"
ok "a dry run keeps the caches" "$(gone "$T/ios/_work/ios/DerivedData-App")" "kept"
ok "a dry run writes no Spotlight marker" "$(gone "$T/web/_work/.metadata_never_index")" "removed"
clean --apply > "$T/out"
ok "removed a week-old DerivedData" "$(gone "$T/ios/_work/ios/DerivedData-App")" "removed"
ok "removed a week-old SwiftPM cache" "$(gone "$T/ios/_work/ios/spm-App")" "removed"
ok "removed a week-old build cache" "$(gone "$T/ios/_work/ios/.build-cache-x")" "removed"
ok "kept a DerivedData built in this week" "$(gone "$T/android/_work/android/DerivedData-App")" "kept"
ok "but removed that runner's stale SwiftPM cache" "$(gone "$T/android/_work/android/spm-App")" "removed"
ok "kept a building runner's caches" "$(gone "$T/web/_work/web/DerivedData-App")" "kept"
ok "never touched a checkout" "$(gone "$T/ios/_work/ios/ios")" "kept"
ok "never touched a git checkout named like a cache" "$(gone "$T/ios/_work/spm-tools/spm-tools")" "kept"
ok "never touched the runner's own _temp" "$(gone "$T/ios/_work/_temp/DerivedData")" "kept"
ok "wrote the missing Spotlight marker" "$(gone "$T/web/_work/.metadata_never_index")" "kept"
echo 45 > "$T/free"
clean --apply > "$T/out"
ok "under pressure, an idle runner's recent cache goes too" "$(gone "$T/android/_work/android/DerivedData-App")" "removed"
ok "...but never a building runner's" "$(gone "$T/web/_work/web/DerivedData-App")" "kept"

echo "== snapshot AVDs: kept for a runner here, gone when stale or orphaned =="
setup 40
echo 120 > "$T/free"
echo 1 > "$T/.cleanup-last-full"
echo "RL-web" > "$T/busy"
A="$T/home/.android/avd"
mkdir -p "$A"
# snap <name> <age: old|days N|new> [with-snapshot]
snap() {
  mkdir -p "$A/$1.avd"; : > "$A/$1.avd/userdata-qemu.img.qcow2"; echo "path=$A/$1.avd" > "$A/$1.ini"
  [ "${4:-}" = with-snapshot ] && { mkdir -p "$A/$1.avd/snapshots/default_boot"; : > "$A/$1.avd/snapshots/default_boot/ram.bin"; echo key > "$A/$1.avd/ci-snapshot.key"; }
  case "$2" in
    old) stamp=202601010000 ;;
    days) stamp="$(date -v-"$3"d +%Y%m%d%H%M)" ;;
    *) return 0 ;;
  esac
  find "$A/$1.avd" -exec touch -t "$stamp" {} +
}
snap ci-RL-ios-a34-google_apis-pixel_6 days 2 with-snapshot
snap ci-RL-ios-a34-android-tv-tv_1080p days 2 with-snapshot
snap ci-RL-android-a34-google_apis-pixel_6 days 20 with-snapshot
snap ci-RL-web-a34-google_apis-pixel_6 old with-snapshot
snap ci-RL-gone-a34-android-tv-tv_1080p days 2 with-snapshot
snap ci-RL-ios-2-a34-google_apis-pixel_6 days 2 with-snapshot
snap ci-RL-android x x
touch -t 202601010000 "$A/ci-RL-android.avd/userdata-qemu.img.qcow2" "$A/ci-RL-android.avd"
clean --apply > "$T/out"
ok "kept an idle runner's snapshot AVD used this week" "$(gone "$A/ci-RL-ios-a34-google_apis-pixel_6.avd/snapshots/default_boot")" "kept"
ok "kept the same runner's TV snapshot AVD" "$(gone "$A/ci-RL-ios-a34-android-tv-tv_1080p.avd/snapshots")" "kept"
ok "removed a snapshot AVD with no boot in 14 days" "$(gone "$A/ci-RL-android-a34-google_apis-pixel_6.avd")" "removed"
ok "and its .ini" "$(gone "$A/ci-RL-android-a34-google_apis-pixel_6.ini")" "removed"
ok "kept a building runner's snapshot AVD, however old" "$(gone "$A/ci-RL-web-a34-google_apis-pixel_6.avd")" "kept"
ok "removed the snapshot AVD of a runner that no longer exists" "$(gone "$A/ci-RL-gone-a34-android-tv-tv_1080p.avd")" "removed"
ok "RL-ios-2's AVD is not RL-ios's (no such runner: removed)" "$(gone "$A/ci-RL-ios-2-a34-google_apis-pixel_6.avd")" "removed"
ok "still removed an idle runner's plain AVD" "$(gone "$A/ci-RL-android.avd")" "removed"

echo "== below the admission floor, idle runners' snapshots go first =="
setup 41
echo 30 > "$T/free"
date +%s > "$T/.cleanup-last-full"
echo "RL-web" > "$T/busy"
A="$T/home/.android/avd"
mkdir -p "$A"
snap ci-RL-ios-a34-google_apis-pixel_6 days 2 with-snapshot
snap ci-RL-web-a34-google_apis-pixel_6 days 2 with-snapshot
snap ci-RL-android-a34-google_apis-pixel_6 new x with-snapshot
clean --apply --auto > "$T/out"
ok "said it is below the floor" "$(grep -c 'BELOW THE FLOOR' "$T/out")" "1"
ok "dropped an idle runner's snapshot" "$(gone "$A/ci-RL-ios-a34-google_apis-pixel_6.avd/snapshots")" "removed"
ok "and its snapshot key" "$(gone "$A/ci-RL-ios-a34-google_apis-pixel_6.avd/ci-snapshot.key")" "removed"
ok "and wiped its data overlay with it" "$(gone "$A/ci-RL-ios-a34-google_apis-pixel_6.avd/userdata-qemu.img.qcow2")" "removed"
ok "but kept the AVD itself" "$(gone "$A/ci-RL-ios-a34-google_apis-pixel_6.avd")" "kept"
ok "kept a building runner's snapshot" "$(gone "$A/ci-RL-web-a34-google_apis-pixel_6.avd/snapshots")" "kept"
ok "kept a snapshot written in the last 30 minutes" "$(gone "$A/ci-RL-android-a34-google_apis-pixel_6.avd/snapshots")" "kept"
ok "the snapshots went before any other step" \
  "$(awk '/Android emulators/ {a = NR} /DerivedData older/ {d = NR} END {print (a && d && a < d) ? "first" : "not first"}' "$T/out")" "first"

echo "== over FLEET_CLEANUP_AVD_KEEP_GB, the least recently used snapshots go, even on a quiet --auto tick =="
setup 42
echo 120 > "$T/free"
date +%s > "$T/.cleanup-last-full"
A="$T/home/.android/avd"
mkdir -p "$A"
snap ci-RL-ios-a34-google_apis-pixel_6 x x with-snapshot
snap ci-RL-android-a34-google_apis-pixel_6 x x with-snapshot
dd if=/dev/zero of="$A/ci-RL-ios-a34-google_apis-pixel_6.avd/snapshots/default_boot/ram.bin" bs=1048576 count=700 2>/dev/null
dd if=/dev/zero of="$A/ci-RL-android-a34-google_apis-pixel_6.avd/snapshots/default_boot/ram.bin" bs=1048576 count=700 2>/dev/null
find "$A/ci-RL-ios-a34-google_apis-pixel_6.avd" -exec touch -t "$(date -v-3d +%Y%m%d%H%M)" {} +
find "$A/ci-RL-android-a34-google_apis-pixel_6.avd" -exec touch -t "$(date -v-1d +%Y%m%d%H%M)" {} +
OUT="$(FLEET_CLEANUP_AVD_KEEP_GB=2 clean --apply --auto)"
ok "under the limit, a quiet tick stays quiet" "$OUT" ""
FLEET_CLEANUP_AVD_KEEP_GB=1 clean --apply --auto > "$T/out"
ok "over the limit, a quiet tick runs" "$(grep -c 'snapshot AVDs over 1 GB' "$T/out")" "1"
ok "dropped the least recently used snapshot" "$(gone "$A/ci-RL-ios-a34-google_apis-pixel_6.avd/snapshots")" "removed"
ok "kept its AVD" "$(gone "$A/ci-RL-ios-a34-google_apis-pixel_6.avd")" "kept"
ok "and stopped once under the limit" "$(gone "$A/ci-RL-android-a34-google_apis-pixel_6.avd/snapshots/default_boot/ram.bin")" "kept"
rm -rf "$A"

echo "== orphaned CI emulators are stopped the snapshot-safe way =="
setup 43
echo 120 > "$T/free"
date +%s > "$T/.cleanup-last-full"
A="$T/home/.android/avd"
mkdir -p "$A" "$T/emu" "$T/web/bin"
snap ci-RL-ios-a34-google_apis-pixel_6 days 1 with-snapshot
cat > "$T/emu/qemu-system-aarch64-headless" <<'EOF'
#!/usr/bin/env bash
case " $* " in *" -stubborn "*) trap '' TERM ;; *) trap 'exit 0' TERM ;; esac
while :; do sleep 1; done
EOF
chmod +x "$T/emu/qemu-system-aarch64-headless"
# Detached, so launchd is the parent, as android-emulator-runner leaves it.
emu() { ( "$T/emu/qemu-system-aarch64-headless" "$@" >/dev/null 2>&1 & ); }
emu -port 5554 -avd ci-RL-android-a34-google_apis-pixel_6 -no-snapshot-save
emu -port 5556 -avd ci-RL-web-a34-google_apis-pixel_6 -no-snapshot-save
emu -port 5558 -avd ci-RL-ios-a34-google_apis-pixel_6 -stubborn
emu -port 5560 -avd fleet-explore-1
emu -port 5562 -avd ci-RL-gone -no-snapshot
# RL-web is running a job: a Runner.Worker under its directory.
ln -s /bin/sleep "$T/web/bin/Runner.Worker"
( "$T/web/bin/Runner.Worker" 300 >/dev/null 2>&1 & )
sleep 1
alive() { pgrep -f -- "-avd $1" >/dev/null 2>&1 && echo running || echo stopped; }
FLEET_CLEANUP_EMU_ORPHAN_MIN_S=0 clean --auto > "$T/out"
ok "a dry run stops nothing" "$(alive ci-RL-android-a34)" "running"
ok "a dry run says what it would stop" "$(grep -c '\[dry-run\] stop ci-RL-android-a34' "$T/out")" "1"
FLEET_CLEANUP_EMU_ORPHAN_MIN_S=3600 clean --apply --auto > "$T/out"
ok "a young emulator is not an orphan yet" "$(alive ci-RL-android-a34)" "running"
FLEET_CLEANUP_EMU_ORPHAN_MIN_S=0 FLEET_EMU_KILL_WAIT_S=2 FLEET_EMU_TERM_WAIT_S=1 clean --apply --auto > "$T/out"
ok "stopped an idle runner's emulator" "$(alive ci-RL-android-a34)" "stopped"
ok "with the console's emu kill" "$(grep -c 'adb -s emulator-5554 emu kill' "$T/calls")" "1"
ok "and said so" "$(grep -c 'ci-RL-android-a34.*stopped (emu kill)' "$T/out")" "1"
ok "left the emulator of a runner running a job" "$(alive ci-RL-web-a34)" "running"
ok "never touched night QA's emulator" "$(alive fleet-explore-1)" "running"
ok "stopped the emulator of a runner that no longer exists" "$(alive 'ci-RL-gone ')" "stopped"
ok "SIGKILLed one that ignored emu kill and SIGTERM" "$(alive ci-RL-ios-a34)" "stopped"
ok "and, since it could have been saving, dropped its snapshot" "$(gone "$A/ci-RL-ios-a34-google_apis-pixel_6.avd/snapshots/default_boot")" "removed"
ok "but kept the AVD" "$(gone "$A/ci-RL-ios-a34-google_apis-pixel_6.avd")" "kept"
pkill -f -- "$T/" 2>/dev/null

echo "== stray simulators are shut down, never one in use =="
setup 44
echo 120 > "$T/free"
date +%s > "$T/.cleanup-last-full"
D="$T/home/Library/Developer/CoreSimulator/Devices"
mkdir -p "$T/sim"
# Stand-ins named as the real processes are, each carrying the path or id a
# real one does in its command line.
for exe in launchd_sim xcodebuild Contoso; do
  printf '#!/usr/bin/env bash\nwhile :; do sleep 1; done\n' > "$T/sim/$exe"
  chmod +x "$T/sim/$exe"
done
bg() { ( "$@" >/dev/null 2>&1 & ); }
for u in U-STRAY U-USED U-APP U-KEEP U-OLDKEEP; do
  bg "$T/sim/launchd_sim" "$D/$u/data/var/run/launchd_bootstrap.plist"
done
# A person signing in by hand marks the device; a mark two days old has lapsed.
mkdir -p "$T/home/.fleet/sim-keep"
touch "$T/home/.fleet/sim-keep/U-KEEP"
touch -t "$(date -v-2d +%Y%m%d%H%M 2>/dev/null || date -d "-2 days" +%Y%m%d%H%M)" "$T/home/.fleet/sim-keep/U-OLDKEEP"
bg "$T/sim/xcodebuild" test -destination "id=U-USED"
bg "$T/sim/Contoso" "$D/U-APP/data/Containers/Bundle/Application/A/Contoso.app"
sleep 1
FLEET_CLEANUP_SIM_STRAY_S=3600 clean --apply --auto > "$T/out"
ok "a young simulator is not a stray" "$(calls 'simctl shutdown')" "0"
FLEET_CLEANUP_SIM_STRAY_S=0 clean --auto > "$T/out"
ok "a dry run shuts nothing down" "$(calls 'simctl shutdown')" "0"
ok "a dry run says what it would shut down" "$(grep -c '\[dry-run\] xcrun simctl shutdown U-STRAY' "$T/out")" "1"
mkdir -p "$T/Simulator.app/Contents/MacOS"
printf '#!/usr/bin/env bash\nwhile :; do sleep 1; done\n' > "$T/Simulator.app/Contents/MacOS/Simulator"
chmod +x "$T/Simulator.app/Contents/MacOS/Simulator"
bg "$T/Simulator.app/Contents/MacOS/Simulator"
sleep 1
FLEET_CLEANUP_SIM_STRAY_S=0 clean --apply --auto > "$T/out"
ok "with Simulator.app open, nothing is shut down" "$(calls 'simctl shutdown')" "0"
ok "and it says why" "$(grep -c 'Simulator.app is open' "$T/out")" "1"
pkill -f -- "$T/Simulator.app" 2>/dev/null
sleep 1
FLEET_CLEANUP_SIM_STRAY_S=0 clean --apply --auto > "$T/out"
ok "shut down the simulator nothing uses" "$(calls 'simctl shutdown U-STRAY')" "1"
ok "an app inside a device does not keep it" "$(calls 'simctl shutdown U-APP')" "1"
ok "kept the one xcodebuild is testing on" "$(calls 'U-USED')" "0"
ok "and said so" "$(grep -c 'U-USED .*in use, kept' "$T/out")" "1"
ok "kept the one with a keep mark" "$(calls 'simctl shutdown U-KEEP')" "0"
ok "and said why" "$(grep -c 'U-KEEP .*keep mark, kept' "$T/out")" "1"
ok "a lapsed keep mark keeps nothing" "$(calls 'simctl shutdown U-OLDKEEP')" "1"
ok "never erased or deleted one" "$(grep -cE 'simctl (erase|delete) U-(STRAY|APP)' "$T/calls")" "0"
pkill -f -- "$T/" 2>/dev/null

echo "== Apple's simulator daemon crash reports go after 3 days, nothing else =="
setup 45
echo 120 > "$T/free"
echo 1 > "$T/.cleanup-last-full"
R="$T/home/Library/Logs/DiagnosticReports"
mkdir -p "$R"
# report FILE COALITION BUNDLE PROCPATH AGE(old|new)
report() {
  printf '{"app_name":"x","bundleID":"%s","bug_type":"309"}\n{"coalitionName":"%s","procPath":"%s"}\n' \
    "$3" "$2" "$4" > "$R/$1"
  [ "$5" = old ] && touch -t 202610010000 "$R/$1"
}
SIMC="com.apple.CoreSimulator.SimDevice.U-WEB"
report daemon-old.ips "$SIMC" "" "/Volumes/VOLUME/*/intelligencetasksd" old
report poster-old.ips "$SIMC" "com.apple.PosterBoard" "/Volumes/VOLUME/*/PosterBoard.app/PosterBoard" old
report daemon-new.ips "$SIMC" "" "/Volumes/VOLUME/*/intelligencetasksd" new
report app-old.ips "$SIMC" "" "/x/Devices/U-WEB/data/Containers/Bundle/Application/A/Contoso.app/Contoso" old
report ours-old.ips "$SIMC" "com.example.contoso" "/Volumes/VOLUME/*/Contoso" old
report host-old.ips "com.apple.Terminal" "com.apple.Terminal" "/System/Applications/Utilities/Terminal.app" old
echo "not json" > "$R/garbage.ips"; touch -t 202610010000 "$R/garbage.ips"
clean --auto > "$T/out"
ok "a dry run deletes no report" "$(gone "$R/daemon-old.ips")" "kept"
clean --apply --auto > "$T/out"
ok "deleted an old simulator daemon report" "$(gone "$R/daemon-old.ips")" "removed"
ok "deleted an old report from a com.apple simulator app" "$(gone "$R/poster-old.ips")" "removed"
ok "kept a recent one" "$(gone "$R/daemon-new.ips")" "kept"
ok "kept an installed app's crash" "$(gone "$R/app-old.ips")" "kept"
ok "kept a crash with a bundle id of our own" "$(gone "$R/ours-old.ips")" "kept"
ok "kept a host report" "$(gone "$R/host-old.ips")" "kept"
ok "kept what it cannot read" "$(gone "$R/garbage.ips")" "kept"
ok "counted them" "$(grep -A1 'simulator daemon crash reports' "$T/out" | grep -c '2 files')" "1"

echo "== work trees: a checkout's ignored output and any cache beside it, never tracked files =="
setup 90
echo 120 > "$T/free"
echo "RL-web" > "$T/busy"
for r in ios web; do
  co="$T/$r/_work/$r/$r"
  mkdir -p "$co"
  git -C "$co" init -q
  printf 'build/\nnode_modules/\n' > "$co/.gitignore"
  echo src > "$co/main.txt"
  git -C "$co" add -A && git -C "$co" -c user.email=t@t -c user.name=t commit -qm init
  mkdir -p "$co/build/out" "$co/node_modules/x" "$co/app/build"
  echo obj > "$co/build/out/a.o"
  echo js > "$co/node_modules/x/i.js"
  echo stray > "$co/untracked.txt"
  # Caches the old name list missed: a venv folder, a one-off native build tree.
  mkdir -p "$T/$r/_work/$r/venvs/py" "$T/$r/_work/$r/duckdb-native-work/build"
  touch "$T/$r/_work/$r/venvs/py/x" "$T/$r/_work/$r/duckdb-native-work/build/x"
done
touch -t 202601010000 "$T/ios/_work/ios/duckdb-native-work/build/x" "$T/ios/_work/ios/duckdb-native-work/build" \
  "$T/ios/_work/ios/duckdb-native-work"
clean --apply > "$T/out"
co="$T/ios/_work/ios/ios"
ok "removed the checkout's ignored build output" "$(gone "$co/build")" "removed"
ok "removed its node_modules" "$(gone "$co/node_modules")" "removed"
ok "removed an untracked file" "$(gone "$co/untracked.txt")" "removed"
ok "kept the tracked files" "$(gone "$co/main.txt")" "kept"
ok "kept .git" "$(gone "$co/.git")" "kept"
ok "removed a week-old native build tree whatever its name" "$(gone "$T/ios/_work/ios/duckdb-native-work")" "removed"
ok "kept a venv used this week, with room on the disk" "$(gone "$T/ios/_work/ios/venvs")" "kept"
ok "left a building runner's checkout output" "$(gone "$T/web/_work/web/web/build")" "kept"
ok "the trash is emptied" "$(find "$T/.work-trash" -mindepth 1 -maxdepth 1 -name 'run.*' 2>/dev/null | wc -l | tr -d ' ')" "0"
echo 45 > "$T/free"
FLEET_WORK_TRIM_KEEP="ven*" clean --apply > "$T/out"
ok "under pressure FLEET_WORK_TRIM_KEEP keeps a cache" "$(gone "$T/ios/_work/ios/venvs")" "kept"
clean --apply > "$T/out"
ok "under pressure an idle runner's venv goes too" "$(gone "$T/ios/_work/ios/venvs")" "removed"
ok "...and never a building runner's" "$(gone "$T/web/_work/web/venvs")" "kept"

echo "== CI simulators: agent-shots devices count, and a long-unused one is deleted =="
setup 91
echo 120 > "$T/free"
echo 1 > "$T/.cleanup-last-full"
for u in SHOTS OLD NEW; do mkdir -p "$T/sim/$u/data"; touch "$T/sim/$u/device.plist"; done
touch -t 202601010000 "$T/sim/OLD/device.plist"
cat > "$T/sims.json" <<EOF
{"devices": {
  "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
    {"name": "agent-shots-RL-ios_", "udid": "U-SHOTS", "state": "Shutdown", "dataPathSize": 5368709120, "dataPath": "$T/sim/SHOTS/data"},
    {"name": "agent-shots-RL-gone", "udid": "U-SHOTSGONE", "state": "Shutdown", "dataPathSize": 1048576, "dataPath": "$T/sim/OLD/data"},
    {"name": "ci-RL-android iOS 27.0", "udid": "U-OLD", "state": "Shutdown", "dataPathSize": 1048576, "dataPath": "$T/sim/OLD/data"},
    {"name": "ci-RL-web iOS 27.0", "udid": "U-NEW", "state": "Shutdown", "dataPathSize": 1048576, "dataPath": "$T/sim/NEW/data"},
    {"name": "iPhone 17", "udid": "U-PERSON", "state": "Shutdown", "dataPathSize": 12884901888, "dataPath": "$T/sim/OLD/data"},
    {"name": "duo-RL-ios", "udid": "U-DUOBIG", "state": "Shutdown", "dataPathSize": 5368709120, "dataPath": "$T/sim/NEW/data"},
    {"name": "duo-RL-android", "udid": "U-DUOOLD", "state": "Shutdown", "dataPathSize": 1048576, "dataPath": "$T/sim/OLD/data"},
    {"name": "duo-nobody", "udid": "U-DUOX", "state": "Shutdown", "dataPathSize": 5368709120, "dataPath": "$T/sim/OLD/data"}
  ]}}
EOF
clean --apply > "$T/out"
ok "erased an agent-shots device over 3 GB" "$(calls 'simctl erase U-SHOTS$')" "1"
ok "erased a runner's Duo device over 3 GB, used today" "$(calls 'simctl erase U-DUOBIG$')" "1"
ok "deleted a runner's Duo device not booted for days" "$(calls 'simctl delete U-DUOOLD$')" "1"
ok "a Duo name with no runner here is not CI's" "$(calls 'U-DUOX')" "0"
ok "deleted an agent-shots device whose runner is gone" "$(calls 'simctl delete U-SHOTSGONE')" "1"
ok "deleted a CI device not booted for days" "$(calls 'simctl delete U-OLD')" "1"
ok "kept a small CI device used today" "$(calls 'U-NEW')" "0"
ok "never touched a device outside CI, however old" "$(calls 'U-PERSON')" "0"

echo "== stale CI simulators: 24 h untouched, shut down, CI-made, nobody's =="
setup 93
echo 120 > "$T/free"
echo 1 > "$T/.cleanup-last-full"
ago() { date -r $(( $(date +%s) - $1 * 3600 )) +%Y%m%d%H%M; }
for u in OLD25 NEW23 BOOT WARD LAB BUSY EXPLORE DEFAULT SESSION; do
  mkdir -p "$T/sim/$u/data"; touch -t "$(ago 25)" "$T/sim/$u/device.plist"
done
touch -t "$(ago 23)" "$T/sim/NEW23/device.plist"
# lastBootedAt newer than device.plist counts as a touch.
mkdir -p "$T/sim/REBOOT/data"; touch -t "$(ago 30)" "$T/sim/REBOOT/device.plist"
REBOOT_AT="$(date -u -r $(( $(date +%s) - 2 * 3600 )) +%Y-%m-%dT%H:%M:%SZ)"
echo "RL-ios" > "$T/busy"
d() { printf '{"name": "%s", "udid": "%s", "state": "%s", "dataPathSize": %s, "dataPath": "%s"%s}' "$1" "$2" "$3" "$4" "$T/sim/$5/data" "${6:-}"; }
cat > "$T/sims.json" <<EOF
{"devices": {
  "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
    $(d "ci-RL-web iOS 27.0" U-OLD25 Shutdown 2147483648 OLD25),
    $(d "ci-RL-android iOS 27.0" U-NEW23 Shutdown 1048576 NEW23),
    $(d "agent-shots-RL-web_" U-BOOT Booted 5368709120 BOOT),
    $(d "ci-RL-web contoso iOS 27.0" U-WARD Shutdown 1048576 WARD),
    $(d "ci-RL-web watchOS 27.0" U-LAB Shutdown 1048576 LAB),
    $(d "ci-RL-ios iOS 27.0" U-BUSY Shutdown 1048576 BUSY),
    $(d "ci-RL-android tvOS 27.0" U-REBOOT Shutdown 1048576 REBOOT ", \"lastBootedAt\": \"$REBOOT_AT\""),
    $(d "fleet-explore-ios" U-EXPLORE Shutdown 2147483648 EXPLORE),
    $(d "iPhone 17" U-DEFAULT Shutdown 4294967296 DEFAULT),
    $(d "hl-lanes-ios" U-SESSION Shutdown 2147483648 SESSION)
  ]}}
EOF
printf '#!/usr/bin/env bash\n[ "$1 $2" = "status --json" ] || exit 2\necho %s\n' \
  "'{\"resources\":[{\"kind\":\"simDevice\",\"key\":\"U-WARD\"}]}'" > "$T/bin/fakewarden"
chmod +x "$T/bin/fakewarden"
# The registry lists devices by UDID; the stub is curl, as the real call is.
cat > "$T/bin/curl" <<EOF
#!/usr/bin/env bash
case "\$*" in
  *lab.test/api/devices*) [ -f "$T/lab-down" ] && exit 7; echo '{"devices":[{"device_id":"U-LAB","kind":"simulator"}]}' ;;
  *) exit 7 ;;
esac
EOF
chmod +x "$T/bin/curl"
# The fake UDIDs are not UUID-shaped, so the stubs answer with real-looking
# ones mapped back: simpler to give the devices UUIDs. Map them here.
for pair in U-WARD:AAAAAAAA-0000-0000-0000-000000000001 U-LAB:AAAAAAAA-0000-0000-0000-000000000002; do
  from="${pair%%:*}"; to="${pair#*:}"
  sed -i '' "s/$from/$to/g" "$T/sims.json" "$T/bin/fakewarden" "$T/bin/curl" 2>/dev/null \
    || sed -i "s/$from/$to/g" "$T/sims.json" "$T/bin/fakewarden" "$T/bin/curl"
done
export TEST_WARDEN="$T/bin/fakewarden" TEST_LAB_URL="http://lab.test/api/devices"
clean > "$T/out"
ok "a dry run deletes nothing" "$(calls 'simctl delete')" "0"
ok "...and says what it would, with the size" \
  "$(grep -c '2.0 GB  delete ci-RL-web iOS 27.0 (U-OLD25): untouched for 2[5-6]h' "$T/out")" "1"
ok "...and sums it up" \
  "$(grep -c 'delete 1 (2.0 GB), erase 0 (up to 0.0 GB); kept 1 booted, 2 in use by Load Warden or Fleet Runner, 1 on a building runner, 2 recent' "$T/out")" "1"
clean --apply > "$T/out"
ok "deleted the CI device untouched for 25 h" "$(calls 'simctl delete U-OLD25')" "1"
ok "kept one touched 23 h ago" "$(calls 'U-NEW23')" "0"
ok "kept one booted 2 h ago, whatever device.plist says" "$(calls 'U-REBOOT')" "0"
ok "never a booted device" "$(calls 'U-BOOT')" "0"
ok "never one Load Warden tracks" "$(calls 'AAAAAAAA-0000-0000-0000-000000000001')" "0"
ok "never one the Fleet Runner registry lists" "$(calls 'AAAAAAAA-0000-0000-0000-000000000002')" "0"
ok "never one whose runner is building" "$(calls 'U-BUSY')" "0"
ok "never the lab's, the default set or a session's own" "$(grep -cE 'U-(EXPLORE|DEFAULT|SESSION)' "$T/calls")" "0"
ok "deleted unavailable devices with a runner building" "$(calls 'simctl delete unavailable')" "1"
: > "$T/calls"
TEST_WARDEN="$T/bin/nowarden-here" clean --apply > "$T/out"
ok "no warden on PATH is no tracking, not unsure" "$(calls 'simctl delete U-OLD25')" "1"
: > "$T/calls"
printf '#!/usr/bin/env bash\nexit 1\n' > "$T/bin/fakewarden"
clean --apply > "$T/out"
ok "a warden that does not answer changes nothing" "$(grep -cE 'simctl (delete|erase) U-' "$T/calls")" "0"
ok "...and says why, in both simulator steps" "$(grep -c 'changing nothing: Load Warden did not answer' "$T/out")" "2"
: > "$T/calls"
TEST_WARDEN="" ; touch "$T/lab-down"
clean --apply > "$T/out"
ok "an unreachable lab registry changes nothing" "$(grep -cE 'simctl (delete|erase) U-' "$T/calls")" "0"
rm -f "$T/lab-down"
: > "$T/calls"
TEST_LAB_URL="" FLEET_CLEANUP_SIM_IDLE_DAYS=2 clean --apply > "$T/out"
ok "the old days setting still counts, as hours" "$(calls 'simctl delete U-OLD25')" "0"
unset TEST_WARDEN TEST_LAB_URL

echo "== Robolectric runtimes a day old leave the temp folder =="
setup 92
echo 120 > "$T/free"
echo 1 > "$T/.cleanup-last-full"
mkdir -p "$T/tmp/robolectric-nativeruntime111" "$T/tmp/robolectric-nativeruntime222" "$T/tmp/other-old"
touch -t 202601010000 "$T/tmp/robolectric-nativeruntime111" "$T/tmp/other-old"
clean > "$T/out"
ok "a dry run keeps it" "$(gone "$T/tmp/robolectric-nativeruntime111")" "kept"
clean --apply > "$T/out"
ok "removed the day-old runtime" "$(gone "$T/tmp/robolectric-nativeruntime111")" "removed"
ok "kept one a test may be using" "$(gone "$T/tmp/robolectric-nativeruntime222")" "kept"
ok "never touched anything else in the temp folder" "$(gone "$T/tmp/other-old")" "kept"

echo "== test leftovers leave the temp folder: named, old, empty, nobody's =="
setup 94
echo 120 > "$T/free"
echo 1 > "$T/.cleanup-last-full"
L="$T/tmp"
mkdir -p "$L/app-test-old/deep" "$L/app-test-fresh-inside/deep" "$L/app-test-new" "$L/app-test-open" \
  "$L/app-test-named" "$L/app-test-locked/ro" "$L/tmpaaaaaaaa/fixtures" "$L/tmpbbbbbbbb/other" "$L/tmpcccccccc" \
  "$L/com.apple.thing" "$L/somebody-else" "$L/app-test-file/deep"
echo x > "$L/app-test-file/deep/file"
mkdir -p "$L/app-test-locked/ro/deep"
chmod 500 "$L/app-test-locked/ro"
echo keep > "$T/outside"
ln -s "$T/outside" "$L/app-test-link"
# A ctime cannot be set, so this script's clock moves instead: ten days on, only
# what is dated ahead of today is recent.
REAL_PY="$(command -v python3)"
cat > "$T/later.py" <<'PY'
import os, runpy, sys, time
now, later = time.time, float(os.environ.get("TEST_LATER", "0")) * 86400
time.time = lambda: now() + later
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
PY
cat > "$T/bin/python3" <<EOF
#!/usr/bin/env bash
case "\$1" in */temp-leftovers.py) exec "$REAL_PY" "$T/later.py" "\$@" ;; esac
exec "$REAL_PY" "\$@"
EOF
chmod +x "$T/bin/python3"
AHEAD="$(date -r $(( $(date +%s) + 9 * 86400 )) +%Y%m%d%H%M)"
touch -t "$AHEAD" "$L/app-test-fresh-inside/deep" "$L/app-test-new"
( cd "$L/app-test-open" && exec sleep 300 > /dev/null 2>&1 ) & HOLD=$!
bash -c 'sleep 300; :' "$L/app-test-named" < /dev/null > /dev/null 2>&1 & NAMED=$!
left() { find "$L" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' '; }
export TEST_LATER=10
clean --apply > "$T/out"
ok "no names set removes nothing" "$(left)" "13"
ok "...and says it is off" "$(grep -c 'off: FLEET_CLEANUP_TMP_NAMES is not set' "$T/out")" "1"
export FLEET_CLEANUP_TMP_NAMES="app-test-* tmp????????/fixtures tmp????????/"
clean > "$T/out"
ok "a dry run removes nothing" "$(left)" "13"
ok "...and says how many it would" "$(grep -c 'would remove 4 empty folders of 13 items' "$T/out")" "1"
printf '#!/usr/bin/env bash\nexit 1\n' > "$T/bin/lsof"
chmod +x "$T/bin/lsof"
clean --apply > "$T/out"
ok "an lsof that does not answer changes nothing" "$(left)" "13"
ok "...and says so" "$(grep -c 'changing nothing: could not read which files are open' "$T/out")" "1"
rm -f "$T/bin/lsof"
FLEET_CLEANUP_TMP_NAMES="*" clean --apply > "$T/out" 2>&1
ok "a pattern as wide as the system's folders is refused" "$(left) $(grep -c 'refusing the pattern' "$T/out")" "13 1"
clean --apply > "$T/out"
ok "removed an old one" "$(gone "$L/app-test-old")" "removed"
ok "removed one with a read-only folder" "$(gone "$L/app-test-locked")" "removed"
ok "kept a link, and what it points at" \
  "$([ -L "$L/app-test-link" ] && echo kept || echo removed) $(cat "$T/outside")" "kept keep"
ok "kept an old one with a file in it" "$(gone "$L/app-test-file/deep/file")" "kept"
ok "kept a new one" "$(gone "$L/app-test-new")" "kept"
ok "kept an old one with something new deep inside" "$(gone "$L/app-test-fresh-inside")" "kept"
ok "kept one a process works in" "$(gone "$L/app-test-open")" "kept"
ok "kept one a process names" "$(gone "$L/app-test-named")" "kept"
ok "removed a plain tmp folder that holds what the pattern says" "$(gone "$L/tmpaaaaaaaa")" "removed"
ok "removed an empty plain tmp folder" "$(gone "$L/tmpcccccccc")" "removed"
ok "kept a plain tmp folder that holds something else" "$(gone "$L/tmpbbbbbbbb")" "kept"
ok "never touched a name it was not given" "$(gone "$L/com.apple.thing") $(gone "$L/somebody-else")" "kept kept"
kill "$HOLD" "$NAMED" 2>/dev/null
unset FLEET_CLEANUP_TMP_NAMES TEST_LATER

echo "== a runner whose job starts after the busy list is read keeps its work tree =="
# ultra, 2026-11-23: fabrikam-4 was held by admission when the pass began, so
# it counted as idle; the hold lifted, `npm ci` ran, and the trim took its
# node_modules mid-install. Each runner here is idle by GitHub's list.
# repo CO: a checkout whose node_modules is ignored.
repo() {
  mkdir -p "$1"
  git -C "$1" init -q
  printf 'node_modules/\nbuild/\n' > "$1/.gitignore"
  git -C "$1" add .gitignore && git -C "$1" -c user.email=t@t -c user.name=t commit -qm init
}
setup 93
echo 45 > "$T/free"
for r in ios web android; do
  co="$T/$r/_work/$r/$r"
  repo "$co"
  mkdir -p "$T/$r/bin" "$co/node_modules/.bin" "$T/$r/_work/_update/bin"
  echo x > "$co/node_modules/.bin/playwright"
  touch -t 202601010000 "$T/$r/_work/_update"
done
# ios: its job starts while the busy list is being read (a Runner.Worker under
# its directory, as the runner starts one per job).
ln -s /bin/sleep "$T/ios/bin/Runner.Worker"
cat > "$T/bin/gh" <<EOF
#!/usr/bin/env bash
cat "$T/busy"
if mkdir "$T/started" 2>/dev/null; then ( "$T/ios/bin/Runner.Worker" 300 >/dev/null 2>&1 & ); fi
EOF
# android: held by admission when the pass begins; the hold has lifted (no
# waiter, no worker) by the time anything is trimmed.
mkdir -p "$T/.admission/waiters"
# Not a job of this shell: it is killed from the stub, and bash would say so.
HOLD="$(sleep 300 >/dev/null 2>&1 & echo $!)"
W="$T/.admission/waiters/00000000000000000001-RL-android"
printf 'pid=%s\nrunner=RL-android\n' "$HOLD" > "$W"
cat > "$T/bin/fakeps" <<EOF
#!/usr/bin/env bash
if [ "\$*" = "-axo command=" ] && [ -f "$W" ]; then
  rm -f "$W"
  kill $HOLD 2>/dev/null
fi
/bin/ps "\$@" | grep -F "$T/"
exit 0
EOF
clean --apply > "$T/out"
ok "kept node_modules of a runner whose job started mid-pass" "$(gone "$T/ios/_work/ios/ios/node_modules/.bin/playwright")" "kept"
ok "and said why" "$(grep -c 'skipped ios: a job started since this pass began' "$T/out")" "1"
ok "kept its self-update" "$(gone "$T/ios/_work/_update")" "kept"
ok "kept its Playwright browsers" "$(gone "$T/ios/_work/_tool/ms-playwright")" "kept"
ok "kept node_modules of a runner held when the pass began" "$(gone "$T/android/_work/android/android/node_modules")" "kept"
ok "and said why" "$(grep -c 'skipped android: held by admission when this pass began' "$T/out")" "1"
ok "kept its Playwright browsers" "$(gone "$T/android/_work/_tool/ms-playwright")" "kept"
ok "trimmed the runner that stayed idle" "$(gone "$T/web/_work/web/web/node_modules")" "removed"
ok "with its size measured after the move" "$(grep -c 'MB  web/_work/web/web/node_modules (ignored in the checkout)' "$T/out")" "1"
ok "removed its self-update" "$(gone "$T/web/_work/_update")" "removed"
ok "removed its Playwright browsers" "$(gone "$T/web/_work/_tool/ms-playwright")" "removed"
ok "released admission's mutex" "$(gone "$T/.admission/mutex")" "removed"
ok "the trash is emptied" "$(find "$T/.work-trash" -mindepth 1 -maxdepth 1 -name 'run.*' 2>/dev/null | wc -l | tr -d ' ')" "0"
pkill -f -- "$T/" 2>/dev/null
kill "$HOLD" 2>/dev/null

echo "== a work tree is trimmed only holding admission's mutex, and briefly =="
setup 94
echo 120 > "$T/free"
co="$T/web/_work/web/web"
repo "$co"
mkdir -p "$co/node_modules/x"
# A job-started hook holds the mutex (deciding whether to admit a job).
mkdir -p "$T/.admission/mutex"
sleep 300 >/dev/null 2>&1 &
HOLDER=$!
printf '%s' "$HOLDER" > "$T/.admission/mutex/pid"
FLEET_ADMIT_MUTEX_TRIES=1 clean --apply > "$T/out"
ok "left the work tree while the mutex was busy" "$(gone "$co/node_modules")" "kept"
ok "and said why" "$(grep -c "skipped web: admission's mutex stayed busy" "$T/out")" "1"
ok "never took a mutex it did not own" "$(cat "$T/.admission/mutex/pid")" "$HOLDER"
{ kill "$HOLDER"; wait "$HOLDER"; } 2>/dev/null
rm -rf "$T/.admission/mutex"
clean > "$T/out"
ok "a dry run asks too, without the mutex" "$(grep -c '\[dry-run\] 0 MB  web/_work/web/web/node_modules' "$T/out")" "1"
ok "and takes no mutex" "$(gone "$T/.admission/mutex")" "removed"
FLEET_CLEANUP_LOCK_BUDGET_S=0 clean --apply > "$T/out"
ok "past the mutex budget nothing more moves" "$(gone "$co/node_modules")" "kept"
ok "and it says it stopped" "$(grep -c 'stopped web part way' "$T/out")" "1"
clean --apply > "$T/out"
ok "the next pass trims it" "$(gone "$co/node_modules")" "removed"
ok "and releases the mutex" "$(gone "$T/.admission/mutex")" "removed"

echo "== other simulators: erased after 3 days untouched, never the lab's, a booted or a busy runner's =="
setup 95
echo 120 > "$T/free"
echo 1 > "$T/.cleanup-last-full"
echo "RL-web" > "$T/busy"
daysago() { date -r $(( $(date +%s) - $1 * 86400 )) +%Y%m%d%H%M; }
# osim <udid> <days since touched> <MB of data>
osim() {
  mkdir -p "$T/sim/$1/data"
  dd if=/dev/zero of="$T/sim/$1/data/blob" bs=1048576 count="$3" 2>/dev/null
  touch -t "$(daysago "$2")" "$T/sim/$1/device.plist" "$T/sim/$1/data"
}
for u in DEF DUO DUOBUSY FLEET GF BOOTED CI WARD REBOOT; do osim "$u" 4 2; done
osim RECENT 2 2
osim SMALL 4 0
REBOOT_AT="$(date -u -r $(( $(date +%s) - 86400 )) +%Y-%m-%dT%H:%M:%SZ)"
d() { printf '{"name": "%s", "udid": "%s", "state": "%s", "dataPathSize": 1, "dataPath": "%s"%s}' "$1" "$2" "$3" "$T/sim/$4/data" "${5:-}"; }
cat > "$T/sims.json" <<EOF
{"devices": {
  "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
    $(d "iPhone 17" U-DEF Shutdown DEF),
    $(d "duo-someone" U-DUO Shutdown DUO),
    $(d "hinge-RL-web" U-DUOBUSY Shutdown DUOBUSY),
    $(d "duo-RL-ios" U-DUOCI Shutdown CI),
    $(d "fleet-explore-ios" U-FLEET Shutdown FLEET),
    $(d "gf-duo-own" U-GF Shutdown GF),
    $(d "iPad (A16)" U-BOOTED Booted BOOTED),
    $(d "iPhone Air" U-RECENT Shutdown RECENT),
    $(d "Apple TV" U-SMALL Shutdown SMALL),
    $(d "ci-RL-ios iOS 27.0" U-CI Shutdown CI),
    $(d "Apple Watch SE 3 (40mm)" AAAAAAAA-0000-0000-0000-000000000003 Shutdown WARD),
    $(d "iPhone 18" U-REBOOT Shutdown REBOOT ", \"lastBootedAt\": \"$REBOOT_AT\""),
    {"name": "iPhone 16", "udid": "U-NOPATH", "state": "Shutdown", "dataPathSize": 1}
  ]}}
EOF
printf '#!/usr/bin/env bash\n[ "$1 $2" = "status --json" ] || exit 2\necho %s\n' \
  "'{\"resources\":[{\"kind\":\"simDevice\",\"key\":\"AAAAAAAA-0000-0000-0000-000000000003\"}]}'" > "$T/bin/fakewarden"
chmod +x "$T/bin/fakewarden"
export TEST_WARDEN="$T/bin/fakewarden" TEST_LAB_URL=""
FLEET_CLEANUP_SIM_ERASE_MIN_MB=1 clean > "$T/out"
ok "a dry run erases nothing" "$(calls 'simctl erase')" "0"
ok "...and says what it would" "$(grep -c '\[dry-run\] xcrun simctl erase U-DEF' "$T/out")" "1"
FLEET_CLEANUP_SIM_ERASE_MIN_MB=1 clean --apply > "$T/out"
ok "erased a default device untouched 4 days" "$(calls 'simctl erase U-DEF')" "1"
ok "erased a Duo device no runner here owns" "$(calls 'simctl erase U-DUO$')" "1"
ok "never deletes one" "$(grep -cE 'simctl delete U-(DEF|DUO)$' "$T/calls")" "0"
ok "kept a device named for a building runner" "$(calls 'U-DUOBUSY')" "0"
ok "left a runner's own Duo device to the CI step" "$(calls 'simctl erase U-DUOCI')" "0"
ok "kept the lab's devices by name" "$(grep -cE 'U-(FLEET|GF)' "$T/calls")" "0"
ok "kept a booted device" "$(calls 'U-BOOTED')" "0"
ok "kept one touched 2 days ago" "$(calls 'U-RECENT')" "0"
ok "kept one too small to matter" "$(calls 'U-SMALL')" "0"
ok "left CI's own device to the CI step" "$(calls 'simctl erase U-CI')" "0"
ok "kept one Load Warden tracks" "$(calls 'AAAAAAAA-0000-0000-0000-000000000003')" "0"
ok "kept one booted yesterday, whatever device.plist says" "$(calls 'U-REBOOT')" "0"
ok "kept one whose age cannot be read" "$(calls 'U-NOPATH')" "0"
ok "and summed it up" \
  "$(grep -c 'erase 2 (0.0 GB); kept 1 booted, 2 by name, 1 in use by Load Warden or Fleet Runner, 1 on a building runner, 2 recent, 1 under 1 MB' "$T/out")" "1"
: > "$T/calls"
FLEET_CLEANUP_SIM_ERASE_MIN_MB=1 FLEET_CLEANUP_DEVICE_IDLE_DAYS=1 clean --apply > "$T/out"
ok "a shorter idle window takes the 2-day-old one" "$(calls 'simctl erase U-RECENT')" "1"
: > "$T/calls"
clean --apply > "$T/out"
ok "under 256 MB by default, nothing is worth erasing" "$(calls 'simctl erase')" "0"
: > "$T/calls"
FLEET_CLEANUP_SIM_ERASE_MIN_MB=1 FLEET_CLEANUP_DEVICE_KEEP="iPhone* duo-*" clean --apply > "$T/out"
ok "FLEET_CLEANUP_DEVICE_KEEP replaces the names kept" "$(grep -cE 'simctl erase U-(DEF|DUO|FLEET|GF)$' "$T/calls")" "2"
: > "$T/calls"
printf '#!/usr/bin/env bash\nexit 1\n' > "$T/bin/fakewarden"
FLEET_CLEANUP_SIM_ERASE_MIN_MB=1 clean --apply > "$T/out"
ok "a warden that does not answer erases nothing" "$(calls 'simctl erase')" "0"
unset TEST_WARDEN TEST_LAB_URL

echo "== idle snapshot AVDs are wiped to their base images, never deleted, never open or busy =="
setup 96
echo 120 > "$T/free"
echo 1 > "$T/.cleanup-last-full"
echo "RL-web" > "$T/busy"
A="$T/home/.android/avd"
mkdir -p "$A"
for n in ci-RL-ios-a34-google_apis-pixel_6 ci-RL-android-a34-google_apis-pixel_6 ci-RL-web-a34-google_apis-pixel_6 ci-RL-ios-a34-android-tv-tv_1080p dzh-play-phone; do
  mkdir -p "$A/$n.avd"; : > "$A/$n.avd/config.ini"; : > "$A/$n.avd/userdata-qemu.img"
  : > "$A/$n.avd/cache.img.qcow2"; : > "$A/$n.avd/encryptionkey.img.qcow2"
done
snap ci-RL-ios-a34-google_apis-pixel_6 days 4 with-snapshot
snap ci-RL-android-a34-google_apis-pixel_6 days 4 with-snapshot
snap ci-RL-web-a34-google_apis-pixel_6 days 4 with-snapshot
snap ci-RL-ios-a34-android-tv-tv_1080p days 2 with-snapshot
snap dzh-play-phone days 4 with-snapshot
# A lock whose emulator is gone: not open, but not proof nothing will open it.
echo 99999999 > "$A/ci-RL-android-a34-google_apis-pixel_6.avd/hardware-qemu.ini.lock"
touch -t "$(daysago 4)" "$A/ci-RL-android-a34-google_apis-pixel_6.avd/hardware-qemu.ini.lock" "$A/ci-RL-android-a34-google_apis-pixel_6.avd"
I="$A/ci-RL-ios-a34-google_apis-pixel_6.avd"
clean > "$T/out"
ok "a dry run wipes nothing" "$(gone "$I/userdata-qemu.img.qcow2")" "kept"
ok "...and says what it would" "$(grep -c 'ci-RL-ios-a34-google_apis-pixel_6: wiped to its base images (untouched 3d)' "$T/out")" "1"
clean --apply > "$T/out"
ok "wiped an idle runner's data overlay" "$(gone "$I/userdata-qemu.img.qcow2")" "removed"
ok "and the other overlays" "$(gone "$I/encryptionkey.img.qcow2")" "removed"
ok "and its snapshot" "$(gone "$I/snapshots")" "removed"
ok "and its snapshot key" "$(gone "$I/ci-snapshot.key")" "removed"
ok "but kept the AVD" "$(gone "$I/config.ini")" "kept"
ok "and its base image" "$(gone "$I/userdata-qemu.img")" "kept"
ok "and its .ini" "$(gone "$A/ci-RL-ios-a34-google_apis-pixel_6.ini")" "kept"
ok "kept one with a lock file" "$(gone "$A/ci-RL-android-a34-google_apis-pixel_6.avd/userdata-qemu.img.qcow2")" "kept"
ok "kept a building runner's" "$(gone "$A/ci-RL-web-a34-google_apis-pixel_6.avd/userdata-qemu.img.qcow2")" "kept"
ok "kept one used 2 days ago" "$(gone "$A/ci-RL-ios-a34-android-tv-tv_1080p.avd/snapshots")" "kept"
ok "never touched the lab's AVD" "$(gone "$A/dzh-play-phone.avd/userdata-qemu.img.qcow2")" "kept"
ok "and counted it" "$(grep -c '0 AVDs deleted, 1 wiped' "$T/out")" "1"
clean --apply > "$T/out"
ok "a wiped AVD is not wiped again" "$(grep -c 'wiped to its base images' "$T/out")" "0"
FLEET_CLEANUP_DEVICE_IDLE_DAYS=1 clean --apply > "$T/out"
ok "a shorter idle window takes the 2-day-old one" "$(gone "$A/ci-RL-ios-a34-android-tv-tv_1080p.avd/snapshots")" "removed"
rm -rf "$A"

echo "== Gradle's transform retention follows FLEET_CLEANUP_GRADLE_CREATED_DAYS =="
setup 97
echo 120 > "$T/free"
echo 1 > "$T/.cleanup-last-full"
G="$T/home/.gradle/init.d/fleet-cache-retention.gradle"
FLEET_CLEANUP_GRADLE_CREATED_DAYS=3 clean > "$T/out"
ok "a dry run writes nothing" "$(gone "$G")" "removed"
ok "...and says it would" "$(grep -c "\[dry-run\] write $G" "$T/out")" "1"
FLEET_CLEANUP_GRADLE_CREATED_DAYS=3 clean --apply > "$T/out"
ok "wrote the init script" "$(grep -c 'createdResources.removeUnusedEntriesAfterDays = 3$' "$G")" "1"
FLEET_CLEANUP_GRADLE_CREATED_DAYS=3 clean --apply > "$T/out"
ok "and leaves it be when it is right" "$(grep -c '==> Gradle' "$T/out")" "0"
FLEET_CLEANUP_GRADLE_CREATED_DAYS=5 clean --apply > "$T/out"
ok "rewrote it for a new value" "$(grep -c 'removeUnusedEntriesAfterDays = 5$' "$G")" "1"
FLEET_CLEANUP_GRADLE_CREATED_DAYS=x clean --apply > "$T/out"
ok "a value that is not a number counts as unset" "$(gone "$G")" "removed"
FLEET_CLEANUP_GRADLE_CREATED_DAYS=4 clean --apply > "$T/out"
clean --apply > "$T/out"
ok "unset, it removes its script" "$(gone "$G")" "removed"

echo "== GitHub's busy check asks several repositories at once, each for a bounded time =="
setup 98
echo 120 > "$T/free"
mkdir -p "$T/asking"
# Each call waits (10 s at most) until all three repositories are being asked.
cat > "$T/bin/gh" <<EOF
#!/usr/bin/env bash
: > "$T/asking/\$\$"
for _ in \$(seq 100); do
  [ "\$(ls "$T/asking" | wc -l)" -ge 3 ] && { echo RL-web; exit 0; }
  sleep 0.1
done
exit 1
EOF
clean > "$T/out"
ok "all three were asked together" "$(grep -c '^  RL-web$' "$T/out")" "1"
ok "...and none failed" "$(grep -c "busy check failed" "$T/out")" "0"
printf '#!/usr/bin/env bash\nexec sleep 60\n' > "$T/bin/gh"
START="$(date +%s)"
FLEET_CLEANUP_GH_TIMEOUT_S=1 clean --apply > "$T/out"
ok "a call that hangs is given up" "$([ $(( $(date +%s) - START )) -lt 40 ] && echo yes || echo no)" "yes"
ok "...and counts as no answer: every runner is building" "$(grep -c 'every runner counts as building' "$T/out")" "1"
ok "...so no simulator is touched" "$(calls 'simctl erase')" "0"

echo "== the dashboard's busy list is used first, and GitHub is asked only for what it lacks =="
# state AGE_S RUNNER...: the dashboard's /api/state, last tick AGE_S ago. Each
# RUNNER is repo:name:flag, flag idle, busy, unknown (GitHub's fetch failed that
# tick) or gone (GitHub does not list it).
state() {
  python3 - "$T/state.json" "$@" <<'PY'
import json, sys, time
out, age, rows = sys.argv[1], int(sys.argv[2]), []
for spec in sys.argv[3:]:
    repo, name, flag = spec.split(":")
    rows.append({"repo": "acme/" + repo, "name": name, "registered": flag not in ("gone", "unknown"),
                 "ghUnknown": flag == "unknown", "ghBusy": flag == "busy", "workingLocally": False})
json.dump({"starting": False, "collector": {"lastFast": int((time.time() - age) * 1000)},
           # as on an agent host: .runners are the coordinator's own
           "runners": [{"repo": "acme/web", "name": "HUB-web", "registered": True, "ghUnknown": False, "ghBusy": True}],
           "fleetRunners": rows}, open(out, "w"))
PY
}
# Each question to GitHub is logged with its repository; android is busy there.
asked() { grep -c '^gh ' "$T/calls"; }
asked_for() { grep '^gh ' "$T/calls" | grep -o 'repos/[^ ]*'; }
building_list() { grep '^  RL-' "$T/out" | tr -d ' ' | paste -sd ' ' -; }
dash_case() {
  setup "$1"
  echo 120 > "$T/free"
  cat > "$T/bin/gh" <<EOF
#!/usr/bin/env bash
echo "gh \$*" >> "$T/calls"
case "\$*" in *acme/android*) echo RL-android ;; esac
EOF
}
TEST_STATE_URL="file://$BASE/case-100/state.json"
dash_case 100
state 60 web:RL-web:busy android:RL-android:idle ios:RL-ios:idle
clean --apply > "$T/out"
ok "fresh: GitHub is not asked at all" "$(asked)" "0"
ok "only the dashboard's busy runner is building" "$(building_list)" "RL-web"
ok "so its simulator is left alone" "$(calls 'simctl erase U-WEB')" "0"
ok "a busy runner of another host is not counted" "$(grep -c '^(1 busy runner(s) of the same repos are on other hosts' "$T/out")" "1"
ok "the log counts the questions" "$(grep -c 'the dashboard answered for 3 of 3 repositories, 6[0-9] s old; GitHub asked 0 times' "$T/out")" "1"
state 60 web:RL-web:idle android:RL-android:idle ios:RL-ios:idle
clean --apply > "$T/out"
ok "all idle: the idle runner's simulator is erased" "$(calls 'simctl erase U-WEB')" "1"
ok "...still without asking GitHub" "$(asked)" "0"

# A job GitHub gave the runner after the dashboard's last tick.
mkdir -p "$T/ios/bin" && ln -s /bin/sleep "$T/ios/bin/Runner.Worker"
"$T/ios/bin/Runner.Worker" 300 >/dev/null 2>&1 &
WORKER=$!
clean > "$T/out"
{ kill "$WORKER"; wait "$WORKER"; } 2>/dev/null
ok "a runner idle on the dashboard with a live Runner.Worker is building" "$(building_list)" "RL-ios"
printf '#!/usr/bin/env bash\nexit 1\n' > "$T/bin/fakeps"
clean > "$T/out"
ok "if ps fails, GitHub is asked for every repository" "$(asked)" "3"

# every_repo WHEN WHY: GitHub was asked for all three, and its answer was used.
every_repo() {
  ok "$1: GitHub is asked for every repository" "$(asked)" "3"
  ok "...and its answer is the one used" "$(building_list)" "RL-android"
  ok "...and the log says why" "$(grep -c "$2.*; GitHub asked 3 times" "$T/out")" "1"
  : > "$T/calls"
}
TEST_STATE_URL="file://$BASE/case-101/state.json"
dash_case 101
state 600 web:RL-web:busy android:RL-android:idle ios:RL-ios:idle
clean > "$T/out"
every_repo "stale" 'the dashboard is stale (last tick 60[0-9] s ago)'
state -600 web:RL-web:idle android:RL-android:idle ios:RL-ios:idle
clean > "$T/out"
every_repo "a tick from the future" 'the dashboard is stale'
state 60 web:RL-web:idle android:RL-android:idle ios:RL-ios:idle
FLEET_CLEANUP_STATE_MAX_AGE_S=30 clean > "$T/out"
every_repo "older than FLEET_CLEANUP_STATE_MAX_AGE_S" 'the dashboard is stale'
echo '<html>not the dashboard</html>' > "$T/state.json"
clean > "$T/out"
every_repo "an answer that is not the dashboard's" 'the dashboard answer could not be read'
rm "$T/state.json"
clean > "$T/out"
every_repo "unreachable" 'the dashboard did not answer'
printf '#!/usr/bin/env bash\nexit 1\n' > "$T/bin/gh"
clean > "$T/out"
ok "with GitHub failing too, every runner counts as building" "$(grep -c 'every runner counts as building' "$T/out")" "1"

TEST_STATE_URL="file://$BASE/case-102/state.json"
dash_case 102
state 60 web:RL-web:busy ios:RL-ios:idle
clean > "$T/out"
ok "a missing repository: GitHub is asked for that one alone" "$(asked_for)" "repos/acme/android/actions/runners"
ok "...and both answers count" "$(building_list)" "RL-android RL-web"
for flag in unknown gone; do
  : > "$T/calls"
  state 60 web:RL-web:busy "android:RL-android:$flag" ios:RL-ios:idle
  clean > "$T/out"
  ok "a runner the dashboard has as $flag is asked about too" "$(asked_for)" "repos/acme/android/actions/runners"
done
printf '#!/usr/bin/env bash\nexit 1\n' > "$T/bin/gh"
clean > "$T/out"
ok "and if GitHub does not answer for it, every runner counts as building" "$(grep -c 'every runner counts as building' "$T/out")" "1"
TEST_STATE_URL=""

echo "== a checkout whose .git outgrew the repo goes whole, only on an idle runner and past both limits =="
# ultra, 2026-12-21: partial clones with gc.auto=0 gain packs with every job;
# one idle runner's .git was 10.7 GB in 963 packs for 0.33 GB of objects.
# grown CO PACKS KB: a checkout with that many packs, whose .git du calls KB.
grown() {
  local i
  repo "$1"
  mkdir -p "$1/.git/objects/pack" "$1/build"
  for ((i = 0; i < $2; i++)); do : > "$1/.git/objects/pack/pack-$i.pack"; done
  echo "$3" > "$1/.git/.du-kb"
}
setup 99
echo 120 > "$T/free"
echo "RL-web" > "$T/busy"
cat > "$T/bin/du" <<'STUB'
#!/usr/bin/env bash
p="${*: -1}"
if [ "$1" = -sk ] && [ -f "$p/.du-kb" ]; then printf '%s\t%s\n' "$(cat "$p/.du-kb")" "$p"; else exec /usr/bin/du "$@"; fi
STUB
chmod +x "$T/bin/du"
GB3=$((3 * 1048576))
W="$T/ios/_work"
grown "$W/ios/ios" 301 "$GB3"
grown "$W/_tool/_tool" 301 "$GB3"           # the runner's own folders
grown "$W/ios/fixtures" 301 "$GB3"          # beside the checkout, not it
grown "$T/web/_work/web/web" 301 "$GB3"     # building
grown "$T/android/_work/android/android" 301 $((2 * 1048576)) # packs, but 2 GB is not over 2 GB
grown "$T/android/_work/big/big" 300 "$GB3" # big, but 300 packs is not over 300
mkdir -p "$T/android/_work/linked/linked" "$W/ios/DerivedData-App" "$W/ios/spm-App" "$W/ios/venvs"
echo "gitdir: $W/ios/ios/.git" > "$T/android/_work/linked/linked/.git"
clean > "$T/out"
LINE='MB  ios/_work/ios/ios (.git is 3072 MB in 301 packs; the next job clones it fresh)'
ok "a dry run lists it with its size and packs" "$(grep -F '[dry-run]' "$T/out" | grep -cF "$LINE")" "1"
ok "and nothing else" "$(grep -c 'clones it fresh' "$T/out")" "1"
ok "and counts it" "$(grep -c '^    1 checkouts, ' "$T/out")" "1"
ok "and does not list its build output again" "$(grep -c 'ios/_work/ios/ios/build' "$T/out")" "0"
ok "and removes nothing" "$(gone "$W/ios/ios/.git")" "kept"
FLEET_CLEANUP_GIT_MAX_GB=0 clean > "$T/out"
ok "FLEET_CLEANUP_GIT_MAX_GB=0 turns it off" "$(grep -c 'outgrew the repo\|clones it fresh' "$T/out")" "0"
FLEET_CLEANUP_GIT_MAX_GB=1 FLEET_CLEANUP_GIT_MAX_PACKS=299 clean > "$T/out"
ok "both limits can be set" "$(grep -c 'clones it fresh' "$T/out")" "3"
FLEET_CLEANUP_GIT_MAX_GB=2x FLEET_CLEANUP_GIT_MAX_PACKS=many clean > "$T/out"
ok "a limit that is no number is the default" "$(grep -c 'clones it fresh' "$T/out")" "1"
FLEET_CLEANUP_LOCK_BUDGET_S=0 clean --apply > "$T/out"
ok "past the mutex budget it stays" "$(gone "$W/ios/ios/.git")" "kept"
ok "and it says so" "$(grep -c "left ios/_work/ios/ios: admission's mutex" "$T/out")" "1"
ln -s /bin/sleep "$T/ios/bin-worker"
mkdir -p "$T/ios/bin" && mv "$T/ios/bin-worker" "$T/ios/bin/Runner.Worker"
"$T/ios/bin/Runner.Worker" 300 >/dev/null 2>&1 &
WORKER=$!
clean --apply > "$T/out"
ok "a runner whose job just started keeps its checkout" "$(gone "$W/ios/ios/.git")" "kept"
ok "and it says why" "$(grep -c 'skipped ios/_work/ios/ios: a job started since this pass began' "$T/out")" "1"
{ kill "$WORKER"; wait "$WORKER"; } 2>/dev/null
clean --apply > "$T/out"
ok "an idle runner's outgrown checkout goes" "$(gone "$W/ios/ios")" "removed"
ok "with its line in the log" "$(grep -cF "$LINE" "$T/out")" "1"
ok "its DerivedData stays" "$(gone "$W/ios/DerivedData-App")" "kept"
ok "its SwiftPM cache stays" "$(gone "$W/ios/spm-App")" "kept"
ok "its venvs stay" "$(gone "$W/ios/venvs")" "kept"
ok "another checkout beside it stays" "$(gone "$W/ios/fixtures/.git")" "kept"
ok "the runner's own _tool stays" "$(gone "$W/_tool/_tool/.git")" "kept"
ok "a building runner's stays" "$(gone "$T/web/_work/web/web/.git")" "kept"
ok "many packs under the size limit stay" "$(gone "$T/android/_work/android/android/.git")" "kept"
ok "a big .git in few packs stays" "$(gone "$T/android/_work/big/big/.git")" "kept"
ok "a .git that is a file stays" "$(gone "$T/android/_work/linked/linked/.git")" "kept"
ok "admission's mutex is released" "$(gone "$T/.admission/mutex")" "removed"
ok "the trash is emptied" "$(find "$T/.work-trash" -mindepth 1 -maxdepth 1 -name 'run.*' 2>/dev/null | wc -l | tr -d ' ')" "0"

echo
echo "passed $PASS, failed $FAIL"
[ "$FAIL" -eq 0 ]
