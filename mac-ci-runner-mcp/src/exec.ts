import { execFile } from "node:child_process";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Runs a program without a shell (arguments are never interpolated) and never
 * throws on a non-zero exit: callers decide what a failure means.
 */
export function run(
  file: string,
  args: string[],
  opts: { timeoutMs?: number; cwd?: string; signal?: AbortSignal; maxBuffer?: number } = {}
): Promise<RunResult> {
  return new Promise(resolve => {
    execFile(
      file,
      args,
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? 20_000,
        maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
        signal: opts.signal,
        encoding: "utf8"
      },
      (error, stdout, stderr) => {
        const err = error as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) | null;
        if (err && err.code === "ENOENT") {
          resolve({ code: 127, stdout: "", stderr: `${file}: not found on this machine`, timedOut: false });
          return;
        }
        resolve({
          code: err ? (typeof err.code === "number" ? err.code : 1) : 0,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          timedOut: Boolean(err?.killed)
        });
      }
    );
  });
}

// Tokens that could appear in runner logs or gh output. The runner already
// masks registered secrets as ***; this is a second line of defence.
const SECRET_PATTERNS: RegExp[] = [
  /\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /(Bearer|token|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\b(sk|rk|pk)_(live|test)_[A-Za-z0-9]{10,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g
];

export function redact(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, m => `${m.slice(0, 4)}…[redacted]`);
  return out;
}
