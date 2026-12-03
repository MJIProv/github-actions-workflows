import { GH_BIN } from "./config.js";
import { redact, run } from "./exec.js";

/**
 * Calls the GitHub REST API through the signed-in `gh` CLI, so no token is
 * stored by this server. Only repositories a local runner serves are allowed.
 */
export async function ghApi<T>(
  path: string,
  opts: { method?: "GET" | "POST"; signal?: AbortSignal } = {}
): Promise<T> {
  const args = ["api", "-H", "Accept: application/vnd.github+json", "-H", "X-GitHub-Api-Version: 2022-11-28"];
  if (opts.method && opts.method !== "GET") args.push("-X", opts.method);
  args.push(path);
  const res = await run(GH_BIN, args, { timeoutMs: 30_000, signal: opts.signal });
  if (res.timedOut) throw new Error("GitHub did not answer within 30 seconds. Try again in a minute.");
  if (res.code === 127) throw new Error(`The GitHub CLI was not found at ${GH_BIN}. Install it (brew install gh) or set GH_BIN.`);
  if (res.code !== 0) {
    const msg = redact(`${res.stderr} ${res.stdout}`.trim());
    if (/HTTP 401|auth login|not logged/i.test(msg)) throw new Error("The GitHub CLI is not signed in. Run `gh auth login` on the Mac.");
    if (/HTTP 403/.test(msg)) throw new Error(`GitHub refused the request (403). The signed-in account needs the 'repo' and 'workflow' scopes: ${msg.slice(0, 300)}`);
    if (/HTTP 404/.test(msg)) throw new Error(`Not found (404). Check the run id; ci_list_jobs lists current runs. ${msg.slice(0, 200)}`);
    if (/HTTP 409|HTTP 422/.test(msg)) throw new Error(`GitHub declined: ${msg.slice(0, 300)}`);
    throw new Error(`gh api ${path} failed: ${msg.slice(0, 400)}`);
  }
  const out = res.stdout.trim();
  return (out ? JSON.parse(out) : {}) as T;
}

export interface GhRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  head_branch: string;
  head_sha: string;
  event: string;
  created_at: string;
  run_attempt: number;
  html_url: string;
}

export interface GhJob {
  id: number;
  run_id: number;
  name: string;
  status: string;
  conclusion: string | null;
  runner_name: string | null;
  labels: string[];
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}
