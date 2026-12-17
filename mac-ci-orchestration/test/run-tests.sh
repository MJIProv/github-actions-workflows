#!/usr/bin/env bash
# Self-contained tests for the lock hooks, the installer and the storage script.
# Uses temporary folders only. Run:  bash mac-ci-orchestration/test/run-tests.sh
set -u
root="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"; kill $(jobs -p) 2>/dev/null || true' EXIT
pass=0; fail=0
ok()  { pass=$((pass + 1)); echo "PASS  $1"; }
bad() { fail=$((fail + 1)); echo "FAIL  $1"; }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected '$3', got '$2')"; fi; }

export CI_LOCK_POLL_SECONDS=0.2
export CI_MIN_FREE_GB=0

# --- 1. mutual exclusion across "runners" -----------------------------------
export CI_LOCK_DIR="$tmp/locks1"
trace="$tmp/trace1.log"; : > "$trace"
job() { # name run-id
  ( export RUNNER_NAME="$1" GITHUB_REPOSITORY="o/$1" GITHUB_RUN_ID="$2" GITHUB_RUN_ATTEMPT=1 GITHUB_JOB=build
    bash -e "$root/hooks/job-started.sh" >/dev/null || { echo "started-failed $1" >> "$trace"; exit 1; }
    echo "enter $1.$2" >> "$trace"; sleep 0.4; echo "leave $1.$2" >> "$trace"
    bash -e "$root/hooks/job-completed.sh" >/dev/null ) &
}
job yendra 1; job ukashula 2; job yendra 3; job ukashula 4
wait
sequence="$(grep -E '^(enter|leave)' "$trace" | awk '{print $1}' | tr '\n' ' ')"
check "four jobs from two runners never overlap" "$sequence" "enter leave enter leave enter leave enter leave "
check "no job failed to start" "$(grep -c started-failed "$trace")" "0"
check "lock folder is gone after all jobs" "$([ -d "$CI_LOCK_DIR/mac.lock" ] && echo present || echo gone)" "gone"
check "event log has 4 starts and 4 dones" "$(awk -F'\t' '$2=="start"{s++} $2=="done"{d++} END{print s"/"d}' "$CI_LOCK_DIR/jobs.tsv")" "4/4"

# --- 2. stale lock from a dead pid is recovered -----------------------------
export CI_LOCK_DIR="$tmp/locks2"; mkdir -p "$CI_LOCK_DIR/mac.lock"
sleep 0.01 & deadpid=$!; wait $deadpid
printf 'old|key\n%s\n%s\n' "$deadpid" "$(date +%s)" > "$CI_LOCK_DIR/mac.lock/owner"
RUNNER_NAME=r GITHUB_RUN_ID=9 CI_LOCK_WAIT_SECONDS=10 bash -e "$root/hooks/job-started.sh" >"$tmp/out2" 2>&1
check "dead owner's lock is taken over" "$?" "0"
check "takeover is logged" "$(grep -c 'removing stale lock' "$tmp/out2")" "1"
RUNNER_NAME=r GITHUB_RUN_ID=9 bash -e "$root/hooks/job-completed.sh" >/dev/null 2>&1

# --- 3. live owner is respected and the wait times out -----------------------
export CI_LOCK_DIR="$tmp/locks3"; mkdir -p "$CI_LOCK_DIR/mac.lock"
sleep 30 & holder=$!
printf 'someone|key\n%s\n%s\n' "$holder" "$(date +%s)" > "$CI_LOCK_DIR/mac.lock/owner"
RUNNER_NAME=r GITHUB_RUN_ID=8 CI_LOCK_WAIT_SECONDS=2 bash -e "$root/hooks/job-started.sh" >"$tmp/out3" 2>&1
check "wait gives up with exit 1" "$?" "1"
check "live owner's lock is left alone" "$(sed -n 1p "$CI_LOCK_DIR/mac.lock/owner")" "someone|key"
# --- 4. completed hook by a non-owner does not release -----------------------
RUNNER_NAME=other GITHUB_RUN_ID=7 bash -e "$root/hooks/job-completed.sh" >/dev/null 2>&1
check "completed hook exits 0 for a non-owner" "$?" "0"
check "non-owner cannot release the lock" "$([ -d "$CI_LOCK_DIR/mac.lock" ] && echo present || echo gone)" "present"
kill "$holder" 2>/dev/null || true

# --- 5. low disk fails the job and releases the lock -------------------------
export CI_LOCK_DIR="$tmp/locks5"
CI_MIN_FREE_GB=99999999 RUNNER_NAME=r GITHUB_RUN_ID=6 bash -e "$root/hooks/job-started.sh" >"$tmp/out5" 2>&1
check "low disk exits 1" "$?" "1"
check "low disk releases the lock" "$([ -d "$CI_LOCK_DIR/mac.lock" ] && echo present || echo gone)" "gone"

# --- 6. installer: preview changes nothing, apply is idempotent, uninstall reverts
export CI_RUNNERS_ROOT="$tmp/runners" CI_HOOKS_DIR="$tmp/hooks-out"
mkdir -p "$CI_RUNNERS_ROOT/Yendra" "$CI_RUNNERS_ROOT/Ukashula" "$CI_RUNNERS_ROOT/notarunner"
echo '{}' > "$CI_RUNNERS_ROOT/Yendra/.runner"; echo '{}' > "$CI_RUNNERS_ROOT/Ukashula/.runner"
printf 'LANG=en_US.UTF-8' > "$CI_RUNNERS_ROOT/Yendra/.env"   # no trailing newline on purpose
bash "$root/install-hooks.sh" >/dev/null
check "preview writes nothing" "$([ -d "$CI_HOOKS_DIR" ] && echo present || echo none)" "none"
bash "$root/install-hooks.sh" --apply >/dev/null
bash "$root/install-hooks.sh" --apply >/dev/null
check "each .env gets exactly 2 hook lines" "$(grep -c ACTIONS_RUNNER_HOOK "$CI_RUNNERS_ROOT/Yendra/.env")/$(grep -c ACTIONS_RUNNER_HOOK "$CI_RUNNERS_ROOT/Ukashula/.env")" "2/2"
check "existing .env content survives" "$(sed -n 1p "$CI_RUNNERS_ROOT/Yendra/.env")" "LANG=en_US.UTF-8"
check "folder without .runner is skipped" "$([ -e "$CI_RUNNERS_ROOT/notarunner/.env" ] && echo touched || echo untouched)" "untouched"
check "installed hooks are executable" "$([ -x "$CI_HOOKS_DIR/job-started.sh" ] && [ -x "$CI_HOOKS_DIR/job-completed.sh" ] && echo yes || echo no)" "yes"
bash "$root/install-hooks.sh" --uninstall >/dev/null
check "uninstall removes the lines" "$(cat "$CI_RUNNERS_ROOT"/*/.env | grep -c ACTIONS_RUNNER_HOOK)" "0"
check "uninstall keeps other settings" "$(sed -n 1p "$CI_RUNNERS_ROOT/Yendra/.env")" "LANG=en_US.UTF-8"

# --- 7. storage script on a fake home ---------------------------------------
export HOME="$tmp/home"; X="$HOME/Library/Developer/Xcode"
export CI_COLD_VOLUME="$tmp/vol"
mkdir -p "$X/Archives/a.xcarchive" "$X/iOS DeviceSupport/17.0" "$tmp/vol" "$tmp/slow/npm" "$HOME"
echo data > "$X/Archives/a.xcarchive/f"; echo sym > "$X/iOS DeviceSupport/17.0/f"
ln -s "$X/Archives/a.xcarchive/f" "$X/Archives/a.xcarchive/link"
mkdir -p "$tmp/slow-vol"; ln -s "/Volumes/ci-work/npm" "$HOME/.npm"   # a hot path pointing at the slow volume
bash "$root/ci-storage.sh" >"$tmp/rep" 2>&1
check "report flags the slow hot path" "$(grep -c 'SLOW: .*\.npm' "$tmp/rep")" "1"
check "report changes nothing" "$([ -L "$HOME/.npm" ] && [ -d "$X/Archives/a.xcarchive" ] && echo unchanged || echo changed)" "unchanged"
bash "$root/ci-storage.sh" --apply >"$tmp/app" 2>&1
check "apply turns the .npm link into a real folder" "$([ -d "$HOME/.npm" ] && [ ! -L "$HOME/.npm" ] && echo real || echo link)" "real"
check "apply moves cold Archives and leaves a link" "$([ -L "$X/Archives" ] && echo link || echo notlink)" "link"
check "moved data (incl. an internal symlink) is intact" "$(cat "$tmp/vol/cold/Archives/a.xcarchive/f")/$([ -L "$tmp/vol/cold/Archives/a.xcarchive/link" ] && echo symlink-kept)" "data/symlink-kept"
check "data reachable through the original path" "$(cat "$X/Archives/a.xcarchive/f")" "data"
bash "$root/ci-storage.sh" --apply >"$tmp/app2" 2>&1
check "second apply is a no-op" "$(grep -c 'already moved' "$tmp/app2")" "2"

echo
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
