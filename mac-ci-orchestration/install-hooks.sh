#!/usr/bin/env bash
# Install the Mac-wide CI lock hooks into every self-hosted runner on this Mac.
#
#   install-hooks.sh                 preview: shows what would change, changes nothing
#   install-hooks.sh --apply         copy the hooks and add two lines to each runner's .env
#   install-hooks.sh --uninstall     remove those two lines (hooks stay on disk)
#
# Settings: CI_RUNNERS_ROOT (default ~/actions-runners), CI_HOOKS_DIR (default ~/ci-hooks).
# GitHub requires the hook scripts to live outside the runner's own folder, and a
# changed .env only takes effect after the runner restarts. This script never
# restarts a runner: restart each one when it is idle (svc.sh stop, then start).
set -eu

mode=preview
case "${1:-}" in
  --apply) mode=apply ;;
  --uninstall) mode=uninstall ;;
  ''|--preview) mode=preview ;;
  *) echo "Unknown option: $1" >&2; exit 2 ;;
esac

root="${CI_RUNNERS_ROOT:-$HOME/actions-runners}"
dest="${CI_HOOKS_DIR:-$HOME/ci-hooks}"
src="$(cd "$(dirname "$0")" && pwd)/hooks"
started="ACTIONS_RUNNER_HOOK_JOB_STARTED=$dest/job-started.sh"
completed="ACTIONS_RUNNER_HOOK_JOB_COMPLETED=$dest/job-completed.sh"

[ -d "$root" ] || { echo "Runner folder $root not found. Set CI_RUNNERS_ROOT." >&2; exit 1; }

runners=""
for d in "$root"/*/; do
  [ -f "${d}.runner" ] && runners="$runners ${d%/}"
done
[ -n "$runners" ] || { echo "No runners (folders with a .runner file) under $root." >&2; exit 1; }

if [ "$mode" = apply ]; then
  mkdir -p "$dest"
  cp "$src/lock.sh" "$src/job-started.sh" "$src/job-completed.sh" "$dest/"
  chmod 755 "$dest/job-started.sh" "$dest/job-completed.sh"
  chmod 644 "$dest/lock.sh"
  echo "Hooks copied to $dest"
fi

set_env_line() { # file key line
  local file="$1" key="$2" line="$3" current
  current="$(grep "^${key}=" "$file" 2>/dev/null | tail -n 1 || true)"
  if [ "$current" = "$line" ]; then echo "  already set: $key"; return; fi
  if [ -n "$current" ]; then
    echo "  WARNING: $key is already set to a different script ($current). Not overwriting; merge by hand."
    return
  fi
  if [ "$mode" = apply ]; then
    [ -f "$file" ] && [ -n "$(tail -c 1 "$file")" ] && printf '\n' >> "$file"
    printf '%s\n' "$line" >> "$file"
    echo "  added: $key"
  else
    echo "  would add: $line"
  fi
}

remove_env_line() { # file key line
  local file="$1" key="$2" line="$3"
  [ -f "$file" ] || return 0
  if grep -qxF "$line" "$file"; then
    grep -vxF "$line" "$file" > "$file.tmp" || true
    mv "$file.tmp" "$file"
    echo "  removed: $key"
  else
    echo "  not present (or set to something else): $key"
  fi
}

for r in $runners; do
  echo "Runner: $r"
  env_file="$r/.env"
  if [ "$mode" = uninstall ]; then
    remove_env_line "$env_file" ACTIONS_RUNNER_HOOK_JOB_STARTED "$started"
    remove_env_line "$env_file" ACTIONS_RUNNER_HOOK_JOB_COMPLETED "$completed"
  else
    set_env_line "$env_file" ACTIONS_RUNNER_HOOK_JOB_STARTED "$started"
    set_env_line "$env_file" ACTIONS_RUNNER_HOOK_JOB_COMPLETED "$completed"
  fi
done

echo
case "$mode" in
  preview)   echo "Preview only. Run again with --apply to install." ;;
  apply)     echo "Done. Each runner picks the hooks up after it restarts. Restart only idle runners:  cd <runner folder> && ./svc.sh stop && ./svc.sh start" ;;
  uninstall) echo "Done. Restart each idle runner for the change to take effect." ;;
esac
