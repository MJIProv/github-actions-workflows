# mac-ci-orchestration

Keeps one Mac that hosts several self-hosted GitHub Actions runners (for example one per repository) from running jobs at the same time, and stops hot build caches from living on a slow external drive.

No secrets, account IDs or machine names belong in this folder; the repository is public.

## What it does

| Part | Problem it solves |
|---|---|
| `hooks/job-started.sh`, `hooks/job-completed.sh`, `hooks/lock.sh` | Each runner takes one job at a time, but two runners on the same Mac can run two jobs at once and fight over disk, CPU and Xcode. The hooks take a Mac-wide lock (a `mkdir` lock in `~/.ci-locks`) before a job starts and release it when the job ends. A second job waits (up to 3 h, then fails visibly). A job also fails early if the internal disk has less than `CI_MIN_FREE_GB` (default 5) free. A lock whose owner process is dead is removed only after the same dead owner is seen on two looks in a row. |
| `install-hooks.sh` | Copies the hooks to `~/ci-hooks` and adds two lines to each runner's `.env`. Preview by default. |
| `ci-storage.sh` | Reports where build caches live. Hot small-file caches (DerivedData, CoreSimulator, Homebrew/pnpm/CocoaPods caches, `~/.npm`, `~/.gradle/caches`, `~/.pub-cache`) must stay on the internal disk; cold bulky data (Xcode Archives, iOS/watchOS DeviceSupport) may move to the external volume. |
| `test/run-tests.sh` | 26 self-contained checks using temporary folders only. |

## Why the hooks work this way

From GitHub's runner documentation ("Running scripts before or after a job"): `ACTIONS_RUNNER_HOOK_JOB_STARTED` runs when a job is assigned and before it starts; `ACTIONS_RUNNER_HOOK_JOB_COMPLETED` runs at the end of the job. Each holds an absolute path to a `.sh` file, set in the OS or in the runner folder's `.env`. The script runs as `bash -e {path}` and blocks. A non-zero exit from the started hook fails the job. The script must live outside the runner's application directory. A changed `.env` needs a runner restart.

## Install

```bash
bash mac-ci-orchestration/install-hooks.sh            # preview: changes nothing
bash mac-ci-orchestration/install-hooks.sh --apply    # copy hooks, edit each runner .env
```

Then restart each runner **only when it is idle** (the script never restarts one):

```bash
cd ~/actions-runners/<runner> && ./svc.sh stop && ./svc.sh start
```

Settings: `CI_RUNNERS_ROOT` (default `~/actions-runners`), `CI_HOOKS_DIR` (default `~/ci-hooks`). The installer treats any folder under the runners root that holds a `.runner` file as a runner, and never overwrites a different hook line already in a `.env` (it warns instead).

Tuning (environment variables for the hooks): `CI_LOCK_WAIT_SECONDS` (default 10800), `CI_LOCK_POLL_SECONDS` (5), `CI_LOCK_MAX_AGE_SECONDS` (86400), `CI_MIN_FREE_GB` (5), `CI_LOCK_DIR` (`~/.ci-locks`).

Every start, wait, timeout and finish is appended to `~/.ci-locks/jobs.tsv` (tab-separated: epoch, event, job key, wait seconds, held seconds; trimmed automatically).

## Storage

```bash
bash mac-ci-orchestration/ci-storage.sh            # report only
bash mac-ci-orchestration/ci-storage.sh --apply    # move cold data, repair hot paths
```

`--apply`:
- Replaces a hot cache that is a symlink into `/Volumes/*` with an empty real folder on the internal disk. The old data is **not** deleted; remove it yourself once you have checked.
- Resets Xcode's `IDECustomDerivedDataLocation` if it points into `/Volumes`.
- Moves cold folders to `${CI_COLD_VOLUME:-/Volumes/ci-work}/cold`: copy, compare, delete the original, leave a symlink. Needs a volume that supports symlinks (APFS or HFS+; ExFAT cannot hold them).

## Roll back

```bash
bash mac-ci-orchestration/install-hooks.sh --uninstall   # removes the two .env lines
```

Restart idle runners again afterwards. Hook files stay in `~/ci-hooks` and `~/.ci-locks` can be deleted.

## Verified and not verified

Verified (this repository, Linux sandbox): `bash -n` on every script; `test/run-tests.sh` 26/26 on repeated runs; a stress loop of four contending jobs from two simulated runners with no overlap; the hook semantics quoted above from GitHub's documentation.

Not verified: any run on the real Mac or with a real runner. The Mac was offline when this was written, so the current state of its runners, its disk layout and whether an earlier offload script was ever applied are unknown. Run the `ci-storage.sh` report there first. The scripts target macOS's bash 3.2 but were tested with the sandbox's bash only; `shellcheck` was not available.
