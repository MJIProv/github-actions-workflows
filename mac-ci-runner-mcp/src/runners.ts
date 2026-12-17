import { open, readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { RUNNERS_ROOT, STALL_MINUTES } from "./config.js";
import { run } from "./exec.js";

export interface Runner {
  /** Folder name under RUNNERS_ROOT, e.g. "Yendra". The id the tools take. */
  id: string;
  dir: string;
  agentName: string;
  repo: string; // owner/name
  workFolder: string;
}

/** Runners are the folders under RUNNERS_ROOT that hold a `.runner` registration file. */
export async function discoverRunners(): Promise<Runner[]> {
  let entries: string[];
  try {
    entries = await readdir(RUNNERS_ROOT);
  } catch {
    throw new Error(`Runner folder ${RUNNERS_ROOT} is not readable. Set CI_RUNNERS_ROOT to the folder that holds the runner installs.`);
  }
  const runners: Runner[] = [];
  for (const id of entries.sort()) {
    const dir = join(RUNNERS_ROOT, id);
    let raw: string;
    try {
      raw = await readFile(join(dir, ".runner"), "utf8");
    } catch {
      continue;
    }
    try {
      const reg = JSON.parse(raw.replace(/^\uFEFF/, "")) as { agentName?: string; gitHubUrl?: string; workFolder?: string };
      const repo = new URL(reg.gitHubUrl ?? "").pathname.replace(/^\/+|\/+$/g, "");
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) continue;
      const wf = reg.workFolder ?? "_work";
      runners.push({ id, dir, agentName: reg.agentName ?? id, repo, workFolder: isAbsolute(wf) ? wf : join(dir, wf) });
    } catch {
      continue;
    }
  }
  return runners;
}

export async function getRunner(id: string): Promise<Runner> {
  const runners = await discoverRunners();
  const r = runners.find(x => x.id.toLowerCase() === id.toLowerCase() || x.agentName.toLowerCase() === id.toLowerCase());
  if (!r) {
    throw new Error(`No runner '${id}'. Known runners: ${runners.map(x => x.id).join(", ") || "none"}. Call ci_runner_status to list them.`);
  }
  return r;
}

export interface Proc {
  pid: number;
  elapsed: string;
  command: string;
}

export async function listProcesses(signal?: AbortSignal): Promise<Proc[]> {
  const res = await run("ps", ["-axo", "pid=,etime=,command="], { signal });
  return res.stdout
    .split("\n")
    .map(line => line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map(m => ({ pid: Number(m[1]), elapsed: m[2], command: m[3] }));
}

export const isWorkerOf = (r: Runner, p: Proc) => p.command.startsWith(join(r.dir, "bin", "Runner.Worker"));
export const isListenerOf = (r: Runner, p: Proc) =>
  p.command.includes(join(r.dir, "bin", "Runner.Listener")) || (p.command.includes("Runner.Listener") && p.command.includes(`/${r.id}/`));

/** launchd label of the runner service, if loaded. Only meaningful on macOS. */
export async function serviceState(r: Runner, signal?: AbortSignal): Promise<{ loaded: boolean | null; label: string | null }> {
  if (process.platform !== "darwin") return { loaded: null, label: null };
  const res = await run("launchctl", ["list"], { signal });
  const prefix = `actions.runner.${r.repo.replace("/", "-")}.`;
  const line = res.stdout.split("\n").find(l => l.split(/\s+/)[2]?.startsWith(prefix));
  return { loaded: Boolean(line), label: line ? line.split(/\s+/)[2] : null };
}

export interface JobLog {
  file: string;
  startedAt: string | null;
  job: string | null;
  workflow: string | null;
  repository: string | null;
  runId: string | null;
  runAttempt: string | null;
  branch: string | null;
  event: string | null;
  result: string | null;
  completed: boolean;
  lastActivityAt: string | null;
  lastLine: string | null;
}

async function latestLog(r: Runner, kind: "Worker" | "Runner"): Promise<string | null> {
  let names: string[];
  try {
    names = await readdir(join(r.dir, "_diag"));
  } catch {
    return null;
  }
  const logs = names.filter(n => n.startsWith(`${kind}_`) && n.endsWith(".log")).sort();
  return logs.length ? join(r.dir, "_diag", logs[logs.length - 1]) : null;
}

/** Reads at most `bytes` from the start and the end of a file (logs reach megabytes). */
async function headAndTail(file: string, bytes: number): Promise<{ head: string; tail: string; size: number }> {
  const fh = await open(file, "r");
  try {
    const { size } = await fh.stat();
    const headBuf = Buffer.alloc(Math.min(bytes, size));
    await fh.read(headBuf, 0, headBuf.length, 0);
    const tailLen = Math.min(bytes, size);
    const tailBuf = Buffer.alloc(tailLen);
    await fh.read(tailBuf, 0, tailLen, size - tailLen);
    return { head: headBuf.toString("utf8"), tail: tailBuf.toString("utf8"), size };
  } finally {
    await fh.close();
  }
}

const ctxValue = (text: string, key: string) =>
  text.match(new RegExp(`"k":\\s*"${key}",\\s*"v":\\s*"([^"]*)"`))?.[1] ?? null;

const lineTime = (line: string) => line.match(/^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)Z/)?.[1]?.replace(" ", "T") ?? null;

/** Parses the newest Worker log: which job ran (or runs), for which run, and how it ended. */
export async function latestJob(r: Runner): Promise<JobLog | null> {
  const file = await latestLog(r, "Worker");
  if (!file) return null;
  const { head, tail } = await headAndTail(file, 2 * 1024 * 1024);
  const lines = tail.trimEnd().split("\n");
  const last = lines[lines.length - 1] ?? null;
  const lastTime = [...lines].reverse().map(lineTime).find(t => t !== null) ?? null;
  const fromName = file.match(/Worker_(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)-utc\.log$/);
  return {
    file,
    startedAt: fromName ? `${fromName[1]}-${fromName[2]}-${fromName[3]}T${fromName[4]}:${fromName[5]}:${fromName[6]}Z` : null,
    job: head.match(/"jobDisplayName":\s*"([^"]*)"/)?.[1] ?? null,
    workflow: ctxValue(head, "workflow"),
    repository: ctxValue(head, "repository"),
    runId: ctxValue(head, "run_id"),
    runAttempt: ctxValue(head, "run_attempt"),
    branch: ctxValue(head, "head_ref") || ctxValue(head, "ref"),
    event: ctxValue(head, "event_name"),
    result: tail.match(/Job result after all job steps finish: (\w+)/)?.[1] ?? null,
    completed: /Worker\] Job completed\./.test(tail),
    lastActivityAt: lastTime ? `${lastTime}Z` : null,
    lastLine: last
  };
}

export async function tailLog(r: Runner, kind: "Worker" | "Runner", lines: number, filter?: string): Promise<{ file: string; text: string; matched: number }> {
  const file = await latestLog(r, kind);
  if (!file) throw new Error(`Runner '${r.id}' has no ${kind} log in ${join(r.dir, "_diag")} yet.`);
  const { tail } = await headAndTail(file, 4 * 1024 * 1024);
  let all = tail.split("\n");
  if (filter) {
    const needle = filter.toLowerCase();
    all = all.filter(l => l.toLowerCase().includes(needle));
  }
  const picked = all.slice(-lines);
  return { file, text: picked.join("\n"), matched: all.length };
}

export function minutesSince(iso: string | null, now = Date.now()): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : Math.round((now - t) / 60_000);
}

export const stalled = (busy: boolean, job: JobLog | null) => {
  const quiet = minutesSince(job?.lastActivityAt ?? null);
  return busy && quiet !== null && quiet >= STALL_MINUTES;
};

export async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}
