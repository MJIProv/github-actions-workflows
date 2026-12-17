#!/usr/bin/env bash
# ACTIONS_RUNNER_HOOK_JOB_STARTED: runs after GitHub assigns a job to this
# runner and before the job starts. A non-zero exit fails the job (GitHub docs,
# "Running scripts before or after a job"), so every failure path releases the
# Mac-wide lock first.
#
# Effect: only one job at a time runs on this Mac, across every runner on it,
# and a job stops early if the internal disk is short of space.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lock.sh
. "$here/lock.sh"

key="$(ci_job_key)"
ci_log "job assigned: $key"

if ! ci_lock_acquire "$key" "$PPID"; then
  ci_event_log timeout "$key" "${CI_LOCK_WAITED:-}" ""
  ci_log "ERROR: still waiting after ${CI_LOCK_WAITED:-?} s ($(ci_lock_describe)). Giving up so this job fails visibly instead of hanging."
  exit 1
fi

free="$(ci_free_gb)"
if [ "$free" -lt "$CI_MIN_FREE_GB" ]; then
  ci_lock_release "$key"
  ci_event_log lowdisk "$key" "${CI_LOCK_WAITED:-}" ""
  ci_log "ERROR: only ${free} GB free on the internal disk (minimum ${CI_MIN_FREE_GB} GB). Free space, then re-run the job."
  exit 1
fi

ci_event_log start "$key" "${CI_LOCK_WAITED:-0}" ""
ci_log "lock acquired after ${CI_LOCK_WAITED:-0} s; ${free} GB free"
