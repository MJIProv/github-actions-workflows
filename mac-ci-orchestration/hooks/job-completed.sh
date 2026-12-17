#!/usr/bin/env bash
# ACTIONS_RUNNER_HOOK_JOB_COMPLETED: runs at the end of the job, before it
# completes. Releases the Mac-wide lock. Never fails the job: if the lock
# belongs to someone else, or is already gone, it only says so. A lock left by
# a crashed runner is cleared by the next job's started hook (dead pid).
set -u
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lock.sh
. "$here/lock.sh"

key="$(ci_job_key)"
CI_LOCK_HELD=""
ci_lock_release "$key" || true
ci_event_log done "$key" "" "${CI_LOCK_HELD:-}"
ci_log "lock released for $key (held ${CI_LOCK_HELD:-?} s)"
exit 0
