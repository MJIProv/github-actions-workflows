# mac-ci-runner-mcp-server

An MCP server that runs on the Mac hosting the self-hosted GitHub Actions
runners. It answers "what is CI doing and why is it slow" without opening a
terminal, and handles the few safe actions a single shared runner needs.

stdio only: it reads local processes, runner logs and disks, so it must run on
the Mac itself.

## Tools

| Tool | What it does | Changes anything? |
|---|---|---|
| `ci_runner_status` | Every runner under `~/actions-runners`: service loaded, listener online, busy/idle, current or last job (workflow, job, run id, branch, result), minutes since the job log last moved, stall flag | No |
| `ci_list_jobs` | Queued and running GitHub runs for the repositories the runners serve, with each job's runner and wait time | No |
| `ci_runner_log` | Tail (and optional filter) of the newest Worker (job) or Runner (listener) log; tokens redacted | No |
| `ci_disk_health` | Free space and file system of the internal disk, the CI image and the external drive; optional largest folders; ci-work guard log | No |
| `ci_io_probe` | Times small synced 4 KB files (a git checkout) and a large synced write on the CI image and the internal disk. Refuses while a job runs unless told otherwise | Temporary files only, deleted after |
| `ci_rerun_failed_jobs` | Re-runs the failed or cancelled jobs of one run | Yes (GitHub) |
| `ci_cancel_run` | Cancels one run | Yes (GitHub), destructive |
| `ci_restart_runner_service` | `svc.sh stop` and `start` for one runner; refuses while it runs a job or if its work folder is missing | Yes (local) |

Write tools accept only repositories that a runner on this Mac serves.

## Requirements

- Node.js 20.3 or newer
- GitHub CLI signed in (`gh auth status`), with the `repo` and `workflow`
  scopes. The server stores no token; it calls `gh api`.

## Install

```bash
cd mac-ci-runner-mcp
npm install
npm run build
npm run smoke                 # fixture self-check; changes nothing on GitHub
SMOKE_LIVE=1 npm run smoke    # read-only check against the real runners
```

Register it with Claude Code (use the absolute path of `node` if your MCP
client does not inherit your shell's PATH):

```bash
claude mcp add mac-ci -- "$(command -v node)" "$PWD/dist/index.js"
```

## Settings (environment variables)

| Variable | Default |
|---|---|
| `CI_RUNNERS_ROOT` | `~/actions-runners` |
| `CI_WORK_PATH` | `/Volumes/ci-work` |
| `CI_DRIVE_PATH` | `/Volumes/MC external` |
| `GH_BIN` | `/opt/homebrew/bin/gh` on macOS, else `gh` |
| `CI_BASELINE_DIR` | home folder (internal-disk side of the I/O probe) |
| `CI_STALL_MINUTES` | `10` |
