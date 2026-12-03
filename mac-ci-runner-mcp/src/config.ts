import { homedir } from "node:os";
import { join } from "node:path";

/** Every setting can be overridden by environment variable; defaults match the Mac. */
export const RUNNERS_ROOT = process.env.CI_RUNNERS_ROOT ?? join(homedir(), "actions-runners");
/** The APFS image that holds the runners' work folders. */
export const CI_WORK = process.env.CI_WORK_PATH ?? "/Volumes/ci-work";
/** The external drive that holds the image. */
export const CI_DRIVE = process.env.CI_DRIVE_PATH ?? "/Volumes/MC external";
/** GitHub CLI; must already be signed in (`gh auth status`). */
export const GH_BIN = process.env.GH_BIN ?? (process.platform === "darwin" ? "/opt/homebrew/bin/gh" : "gh");
/** Internal-disk folder used as the baseline in the I/O probe. */
export const BASELINE_DIR = process.env.CI_BASELINE_DIR ?? homedir();

export const CHARACTER_LIMIT = 25_000;
/** A busy runner whose job log has been silent this long is reported as possibly stalled. */
export const STALL_MINUTES = Number(process.env.CI_STALL_MINUTES ?? 10);
