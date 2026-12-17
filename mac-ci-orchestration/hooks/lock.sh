# shellcheck shell=bash
# Shared helpers for the Mac-wide CI lock. Sourced by job-started.sh and
# job-completed.sh. Written for macOS's bash 3.2: no associative arrays, no
# ${var,,}, no mapfile, no `wait -n`.
#
# The lock is a directory created with mkdir (atomic on every file system).
# Inside it, a file `owner` holds three lines: the job key, the owner's pid
# and the start time (epoch seconds).

CI_LOCK_DIR="${CI_LOCK_DIR:-$HOME/.ci-locks}"
CI_LOCK_PATH="$CI_LOCK_DIR/mac.lock"
CI_LOCK_WAIT_SECONDS="${CI_LOCK_WAIT_SECONDS:-10800}"      # give up after 3 h of waiting
CI_LOCK_MAX_AGE_SECONDS="${CI_LOCK_MAX_AGE_SECONDS:-86400}" # backstop if a pid is reused
CI_LOCK_POLL_SECONDS="${CI_LOCK_POLL_SECONDS:-5}"
CI_MIN_FREE_GB="${CI_MIN_FREE_GB:-5}"
CI_LOG_MAX_BYTES="${CI_LOG_MAX_BYTES:-1048576}"

ci_log() { printf '[ci-lock] %s\n' "$*"; }

ci_job_key() {
  printf '%s|%s|%s|%s|%s' \
    "${RUNNER_NAME:-runner-$PPID}" "${GITHUB_REPOSITORY:-?}" \
    "${GITHUB_RUN_ID:-?}" "${GITHUB_RUN_ATTEMPT:-?}" "${GITHUB_JOB:-?}"
}

ci_lock_field() { # $1 = line number in the owner file
  [ -f "$CI_LOCK_PATH/owner" ] && sed -n "${1}p" "$CI_LOCK_PATH/owner" 2>/dev/null || true
}

ci_lock_describe() {
  if [ -f "$CI_LOCK_PATH/owner" ]; then
    printf 'held by %s (pid %s) since %s' "$(ci_lock_field 1)" "$(ci_lock_field 2)" "$(ci_lock_field 3)"
  else
    printf 'held by an unknown job'
  fi
}

# One read of the owner file. Every decision below is made on this snapshot, so
# a lock that is released and re-taken while we look can never be judged on a
# mix of two owners.
ci_lock_snapshot() {
  [ -f "$CI_LOCK_PATH/owner" ] && cat "$CI_LOCK_PATH/owner" 2>/dev/null || true
}

# ci_lock_judge SNAPSHOT -> 0 when the snapshot looks like a dead owner.
ci_lock_judge() {
  local snap="$1" pid started now
  pid="$(printf '%s\n' "$snap" | sed -n 2p)"
  started="$(printf '%s\n' "$snap" | sed -n 3p)"
  case "$pid" in
    ''|*[!0-9]*)
      # No readable owner: a holder may be mid-acquire, so only call the lock
      # stale once the folder is more than a minute old.
      [ -n "$(find "$CI_LOCK_PATH" -maxdepth 0 -mmin +1 2>/dev/null)" ]
      return ;;
  esac
  if ! ps -p "$pid" >/dev/null 2>&1; then return 0; fi
  case "$started" in ''|*[!0-9]*) return 1 ;; esac
  now="$(date +%s)"
  [ $((now - started)) -gt "$CI_LOCK_MAX_AGE_SECONDS" ]
}

# Called by a waiter on every poll. A lock is removed only when the SAME owner
# snapshot is judged dead on two looks in a row (one poll apart) and once more
# inside a one-at-a-time guard. A lock that was released and re-taken between
# looks has a different snapshot, so a live lock is never removed. A dead owner
# cannot release, so a confirmed snapshot cannot be swapped before the rm.
CI_STALE_SEEN=""
ci_lock_reap_if_stale() {
  local snap tag
  if [ ! -d "$CI_LOCK_PATH" ]; then CI_STALE_SEEN=""; return 0; fi
  snap="$(ci_lock_snapshot)"
  tag="${snap:-NOOWNER}"
  if ! ci_lock_judge "$snap"; then CI_STALE_SEEN=""; return 0; fi
  if [ "$CI_STALE_SEEN" != "$tag" ]; then CI_STALE_SEEN="$tag"; return 0; fi
  if [ -d "$CI_LOCK_PATH.reap" ] && [ -n "$(find "$CI_LOCK_PATH.reap" -maxdepth 0 -mmin +2 2>/dev/null)" ]; then
    rmdir "$CI_LOCK_PATH.reap" 2>/dev/null || true
  fi
  if mkdir "$CI_LOCK_PATH.reap" 2>/dev/null; then
    snap="$(ci_lock_snapshot)"
    if [ -d "$CI_LOCK_PATH" ] && [ "${snap:-NOOWNER}" = "$tag" ] && ci_lock_judge "$snap"; then
      ci_log "removing stale lock (owner gone: ${snap:-no owner file})"
      rm -rf "$CI_LOCK_PATH"
    fi
    rmdir "$CI_LOCK_PATH.reap" 2>/dev/null || true
  fi
  CI_STALE_SEEN=""
}

ci_event_log() { # event key wait_seconds held_seconds
  mkdir -p "$CI_LOCK_DIR"
  local f="$CI_LOCK_DIR/jobs.tsv" size
  if [ -f "$f" ]; then
    size="$(wc -c < "$f" | tr -d ' ')"
    if [ "${size:-0}" -gt "$CI_LOG_MAX_BYTES" ]; then
      tail -n 2000 "$f" > "$f.tmp" && mv "$f.tmp" "$f"
    fi
  fi
  printf '%s\t%s\t%s\t%s\t%s\n' "$(date +%s)" "$1" "$2" "${3:-}" "${4:-}" >> "$f"
}

# ci_lock_acquire KEY OWNER_PID  -> 0 when held, 1 when the wait ran out.
ci_lock_acquire() {
  local key="$1" owner_pid="$2" start now last_note=0
  mkdir -p "$CI_LOCK_DIR"
  start="$(date +%s)"
  while :; do
    if mkdir "$CI_LOCK_PATH" 2>/dev/null; then
      # Write to a temp name and rename, so a waiter never reads a half-written file.
      printf '%s\n%s\n%s\n' "$key" "$owner_pid" "$(date +%s)" > "$CI_LOCK_PATH/owner.tmp"
      mv "$CI_LOCK_PATH/owner.tmp" "$CI_LOCK_PATH/owner"
      CI_LOCK_WAITED=$(( $(date +%s) - start ))
      return 0
    fi
    ci_lock_reap_if_stale
    now="$(date +%s)"
    if [ $((now - start)) -ge "$CI_LOCK_WAIT_SECONDS" ]; then
      CI_LOCK_WAITED=$((now - start))
      return 1
    fi
    if [ $((now - last_note)) -ge 60 ]; then
      ci_log "waiting for the Mac ($(ci_lock_describe)); waited $((now - start)) s"
      last_note="$now"
    fi
    sleep "$CI_LOCK_POLL_SECONDS"
  done
}

# ci_lock_release KEY -> removes the lock only if KEY owns it.
ci_lock_release() {
  [ -d "$CI_LOCK_PATH" ] || return 0
  if [ "$(ci_lock_field 1)" = "$1" ]; then
    CI_LOCK_HELD="$(( $(date +%s) - $(ci_lock_field 3 | sed 's/[^0-9]//g;s/^$/0/') ))"
    rm -rf "$CI_LOCK_PATH"
    return 0
  fi
  ci_log "not releasing: the lock is $(ci_lock_describe), not this job"
  return 0
}

ci_free_gb() {
  local kb
  kb="$(df -Pk "$HOME" | awk 'NR==2 {print $4}')"
  printf '%s' $((kb / 1048576))
}
