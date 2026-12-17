import type { McpServer } from "@modelcontextprotocol/server";
import { join } from "node:path";
import * as z from "zod/v4";
import { BASELINE_DIR, CHARACTER_LIMIT, CI_DRIVE, CI_WORK, RUNNERS_ROOT, STALL_MINUTES } from "./config.js";
import { ioProbe, largestFolders, readTail, volumeInfo, type ProbeResult } from "./disk.js";
import { redact, run } from "./exec.js";
import { ghApi, type GhJob, type GhRun } from "./github.js";
import {
  discoverRunners, getRunner, isListenerOf, isWorkerOf, latestJob, listProcesses,
  minutesSince, pathExists, serviceState, stalled, tailLog, type Runner
} from "./runners.js";

enum ResponseFormat {
  MARKDOWN = "markdown",
  JSON = "json"
}
const formatArg = z.enum(ResponseFormat).default(ResponseFormat.MARKDOWN)
  .describe("'markdown' for readable text, 'json' for structured data");

type Reply = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown> };

function reply(format: ResponseFormat, data: Record<string, unknown>, markdown: () => string): Reply {
  if (format === ResponseFormat.JSON) return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], structuredContent: data };
  return { content: [{ type: "text", text: markdown() }] };
}

const ago = (m: number | null) => (m === null ? "unknown" : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`);

/** Write tools accept only repositories a local runner serves. */
async function assertServedRepo(repo: string): Promise<void> {
  const repos = [...new Set((await discoverRunners()).map(r => r.repo))];
  if (!repos.some(r => r.toLowerCase() === repo.toLowerCase())) {
    throw new Error(`'${repo}' is not served by a runner on this Mac. Served repositories: ${repos.join(", ")}.`);
  }
}

async function runnerSnapshot(r: Runner, signal?: AbortSignal) {
  const procs = await listProcesses(signal);
  const worker = procs.find(p => isWorkerOf(r, p)) ?? null;
  const listener = procs.find(p => isListenerOf(r, p)) ?? null;
  const [service, job, workFolderPresent] = await Promise.all([serviceState(r, signal), latestJob(r), pathExists(r.workFolder)]);
  const busy = worker !== null;
  return {
    id: r.id,
    agent_name: r.agentName,
    repo: r.repo,
    work_folder: r.workFolder,
    work_folder_present: workFolderPresent,
    work_folder_on_ci_image: r.workFolder.startsWith(CI_WORK),
    service_loaded: service.loaded,
    listener_pid: listener?.pid ?? null,
    online: listener !== null,
    busy,
    worker_pid: worker?.pid ?? null,
    worker_elapsed: worker?.elapsed ?? null,
    possibly_stalled: stalled(busy, job),
    job: job && {
      name: job.job,
      workflow: job.workflow,
      repository: job.repository,
      run_id: job.runId,
      run_attempt: job.runAttempt,
      branch: job.branch,
      event: job.event,
      started_at: job.startedAt,
      last_activity_at: job.lastActivityAt,
      minutes_since_activity: minutesSince(job.lastActivityAt),
      finished: job.completed,
      result: job.result
    }
  };
}

export function registerTools(server: McpServer): void {
  // ---------------------------------------------------------------- status
  server.registerTool(
    "ci_runner_status",
    {
      title: "Runner status",
      description: `Show every self-hosted GitHub Actions runner installed on this Mac: repository, whether its service is loaded and its listener is online, whether it is running a job, which job (workflow, job name, run id, branch), when the job log last moved, and whether the job looks stalled (busy with no log activity for ${STALL_MINUTES}+ minutes). Also reports whether the CI work image is attached.

Use this first. Use ci_list_jobs for what GitHub has queued, ci_runner_log to read a runner's log, ci_disk_health for disk space.`,
      inputSchema: z.strictObject({ response_format: formatArg }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ response_format }, ctx) => {
      const runners = await discoverRunners();
      if (runners.length === 0) {
        return { content: [{ type: "text", text: `No runners found under ${RUNNERS_ROOT}. Set CI_RUNNERS_ROOT if they are installed elsewhere.` }] };
      }
      const snaps: Awaited<ReturnType<typeof runnerSnapshot>>[] = [];
      for (const r of runners) snaps.push(await runnerSnapshot(r, ctx.mcpReq.signal));
      const ciAttached = await pathExists(join(CI_WORK, "runners"));
      const data = { checked_at: new Date().toISOString(), ci_work_image_attached: ciAttached, ci_work_path: CI_WORK, runners: snaps };
      return reply(response_format, data, () => {
        const out = [`# Runners on this Mac`, `CI work image (${CI_WORK}): ${ciAttached ? "attached" : "**not attached** — runners using it cannot take jobs"}`, ""];
        for (const s of snaps) {
          const state = !s.online ? "**offline**" : s.busy ? (s.possibly_stalled ? "**busy, possibly stalled**" : "busy") : "idle";
          out.push(`## ${s.id} (${s.agent_name}) — ${state}`);
          out.push(`- Repository: ${s.repo}`);
          out.push(`- Service loaded: ${s.service_loaded === null ? "n/a (not macOS)" : s.service_loaded ? "yes" : "no"} · listener ${s.online ? `pid ${s.listener_pid}` : "not running"}`);
          out.push(`- Work folder: ${s.work_folder}${s.work_folder_present ? "" : " (**missing**)"}`);
          if (s.job) {
            const j = s.job;
            const label = `${j.workflow ?? "?"} / ${j.name ?? "?"} (run ${j.run_id ?? "?"}, ${j.branch ?? "?"})`;
            if (s.busy) out.push(`- Running: ${label}, started ${j.started_at ?? "?"}, log last moved ${ago(j.minutes_since_activity)} ago`);
            else out.push(`- Last job: ${label} → ${j.result ?? (j.finished ? "finished" : "ended without a result line")} (${j.started_at ?? "?"})`);
          } else out.push(`- No job log yet`);
          out.push("");
        }
        return out.join("\n");
      });
    }
  );

  // ---------------------------------------------------------------- queue
  server.registerTool(
    "ci_list_jobs",
    {
      title: "List queued and running CI jobs",
      description: `List the GitHub Actions runs that are queued or in progress for the repositories this Mac's runners serve, with each job's status, which runner took it, and how long it has waited. Read-only; uses the signed-in gh CLI.

Examples:
  - "What is waiting for the Mac?" -> no arguments
  - "Is my PR's CI running?" -> repo="MJIProv/Yendra"
Use ci_runner_status for what the Mac itself is doing right now.`,
      inputSchema: z.strictObject({
        repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/).optional().describe("owner/name; default: every repository a local runner serves"),
        limit: z.number().int().min(1).max(30).default(10).describe("Maximum runs per repository and status"),
        response_format: formatArg
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async ({ repo, limit, response_format }, ctx) => {
      const served = [...new Set((await discoverRunners()).map(r => r.repo))];
      if (repo) await assertServedRepo(repo);
      const repos = repo ? [repo] : served;
      const now = Date.now();
      const rows: Record<string, unknown>[] = [];
      for (const rp of repos) {
        for (const status of ["in_progress", "queued"] as const) {
          const { workflow_runs } = await ghApi<{ workflow_runs: GhRun[] }>(
            `repos/${rp}/actions/runs?status=${status}&per_page=${limit}`, { signal: ctx.mcpReq.signal });
          for (const runInfo of workflow_runs) {
            const { jobs } = await ghApi<{ jobs: GhJob[] }>(`repos/${rp}/actions/runs/${runInfo.id}/jobs?per_page=100`, { signal: ctx.mcpReq.signal });
            rows.push({
              repo: rp,
              run_id: runInfo.id,
              workflow: runInfo.name,
              branch: runInfo.head_branch,
              event: runInfo.event,
              run_status: runInfo.status,
              created_at: runInfo.created_at,
              url: runInfo.html_url,
              jobs: jobs.map(j => ({
                id: j.id,
                name: j.name,
                status: j.status,
                conclusion: j.conclusion,
                runner: j.runner_name || null,
                labels: j.labels,
                waiting_minutes: j.status === "queued" ? minutesSince(j.created_at, now) : null
              }))
            });
          }
        }
      }
      const queuedJobs = rows.flatMap(r => (r.jobs as { status: string }[]).filter(j => j.status === "queued")).length;
      const data = { checked_at: new Date(now).toISOString(), repos, run_count: rows.length, queued_jobs: queuedJobs, runs: rows };
      let result = reply(response_format, data, () => {
        if (rows.length === 0) return `Nothing queued or running for ${repos.join(", ")}.`;
        const out = [`# CI queue — ${rows.length} active runs, ${queuedJobs} queued jobs`, ""];
        for (const r of rows) {
          out.push(`## ${r.workflow} · ${r.branch} (${r.repo}, run ${r.run_id}, ${r.run_status})`);
          for (const j of r.jobs as { name: string; status: string; runner: string | null; waiting_minutes: number | null; conclusion: string | null }[]) {
            const where = j.runner ? ` on ${j.runner}` : "";
            const wait = j.status === "queued" ? `, waiting ${ago(j.waiting_minutes)}` : "";
            out.push(`- ${j.name}: ${j.status}${j.conclusion ? `/${j.conclusion}` : ""}${where}${wait}`);
          }
          out.push("");
        }
        return out.join("\n");
      });
      if (result.content[0].text.length > CHARACTER_LIMIT) {
        result = { content: [{ type: "text", text: `${result.content[0].text.slice(0, CHARACTER_LIMIT - 200)}\n\n[Output shortened. Call again with a smaller limit or a single repo.]` }] };
      }
      return result;
    }
  );

  // ---------------------------------------------------------------- logs
  server.registerTool(
    "ci_runner_log",
    {
      title: "Read a runner's log",
      description: `Return the last lines of a runner's newest diagnostic log. kind='worker' is the current or last job (steps, checkout, timings); kind='runner' is the listener (job assignments, connection to GitHub). Known tokens are redacted.

Examples:
  - "Why is the Yendra job stuck?" -> runner="Yendra", kind="worker", lines=60
  - "Which jobs did the runner take?" -> runner="Yendra", kind="runner", filter="Running job"`,
      inputSchema: z.strictObject({
        runner: z.string().min(1).max(100).describe("Runner folder name or agent name, from ci_runner_status (e.g. 'Yendra')"),
        kind: z.enum(["worker", "runner"]).default("worker").describe("'worker' = job log, 'runner' = listener log"),
        lines: z.number().int().min(1).max(500).default(80).describe("How many lines from the end"),
        filter: z.string().min(2).max(200).optional().describe("Keep only lines containing this text (case-insensitive)")
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ runner, kind, lines, filter }) => {
      const r = await getRunner(runner);
      let n = lines;
      let res = await tailLog(r, kind === "worker" ? "Worker" : "Runner", n, filter);
      while (n > 1 && res.text.length > CHARACTER_LIMIT) {
        n = Math.ceil(n / 2);
        res = await tailLog(r, kind === "worker" ? "Worker" : "Runner", n, filter);
      }
      const header = `${res.file} — last ${Math.min(n, res.matched)} of ${res.matched} ${filter ? `lines matching '${filter}'` : "lines read"}`;
      return { content: [{ type: "text", text: `${header}\n\n${redact(res.text) || "(no matching lines)"}` }] };
    }
  );

  // ---------------------------------------------------------------- disk
  server.registerTool(
    "ci_disk_health",
    {
      title: "Disk health",
      description: `Report free space and file system for the internal disk, the CI work image and the external drive that holds it, plus the last lines of the ci-work guard log. With include_folder_sizes=true, also the largest folders in each runner's work folder (can take up to a minute on a slow disk).

Use ci_io_probe to measure how fast a disk actually is.`,
      inputSchema: z.strictObject({
        include_folder_sizes: z.boolean().default(false).describe("Also list the largest folders in each work folder (slow)"),
        response_format: formatArg
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ include_folder_sizes, response_format }, ctx) => {
      const signal = ctx.mcpReq.signal;
      const volumes = [await volumeInfo("/", signal), await volumeInfo(CI_WORK, signal), await volumeInfo(CI_DRIVE, signal)];
      const warnings: string[] = [];
      const internal = volumes[0];
      if (internal.freeGiB !== null && internal.freeGiB < 20) warnings.push(`Internal disk has ${internal.freeGiB} GiB free; Android and iOS builds need roughly 15–30 GiB [estimate].`);
      if (!volumes[1].present) warnings.push(`CI work image ${CI_WORK} is not attached.`);
      if (volumes[2].fileSystem && /exfat|fat/i.test(volumes[2].fileSystem)) {
        warnings.push(`${CI_DRIVE} is ${volumes[2].fileSystem}: the APFS image's I/O passes through exFAT over USB. Run ci_io_probe to measure it.`);
      }
      const folders: Record<string, unknown> = {};
      if (include_folder_sizes) {
        for (const r of await discoverRunners()) {
          if (await pathExists(r.workFolder)) folders[r.id] = await largestFolders(r.workFolder, 8, signal);
        }
      }
      const guardLog = await readTail(join(RUNNERS_ROOT, "ci-work-guard.log"), 5);
      const data = { checked_at: new Date().toISOString(), volumes, warnings, work_folder_sizes: include_folder_sizes ? folders : null, guard_log_tail: guardLog };
      return reply(response_format, data, () => {
        const out = ["# Disk health", "", "| Volume | Present | Free GiB | Used % | File system | Connection |", "|---|---|---|---|---|---|"];
        for (const v of volumes) out.push(`| ${v.path} | ${v.present ? "yes" : "no"} | ${v.freeGiB ?? "-"} | ${v.usedPercent ?? "-"} | ${v.fileSystem ?? "-"} | ${v.protocol ?? "-"} |`);
        if (warnings.length) out.push("", "**Warnings**", ...warnings.map(w => `- ${w}`));
        for (const [id, list] of Object.entries(folders)) {
          out.push("", `**${id} work folder, largest folders**`);
          if (typeof list === "string") out.push(list);
          else for (const f of list as { name: string; gib: number }[]) out.push(`- ${f.name}: ${f.gib} GiB`);
        }
        if (guardLog) out.push("", "**ci-work guard log (last 5)**", "```", guardLog, "```");
        return out.join("\n");
      });
    }
  );

  // ---------------------------------------------------------------- probe
  server.registerTool(
    "ci_io_probe",
    {
      title: "Measure disk speed",
      description: `Measure real disk speed the way CI uses it: create, write and sync many small 4 KB files (what a git checkout does) and one large synced file (what a build output does), on the CI work image and on the internal disk for comparison. Writes only inside a temporary folder it deletes afterwards.

Refuses while a runner is busy (the probe would slow the job and skew the numbers) unless allow_during_job=true.`,
      inputSchema: z.strictObject({
        target: z.enum(["both", "work", "internal"]).default("both").describe("'work' = CI work image, 'internal' = internal disk, 'both' = compare"),
        small_files: z.number().int().min(50).max(2000).default(300).describe("How many 4 KB files to create and sync"),
        sequential_mb: z.number().int().min(8).max(512).default(64).describe("Size of the large synced write, in MB"),
        allow_during_job: z.boolean().default(false).describe("Run even while a runner is busy"),
        response_format: formatArg
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ target, small_files, sequential_mb, allow_during_job, response_format }, ctx) => {
      const runners = await discoverRunners();
      const procs = await listProcesses(ctx.mcpReq.signal);
      const busy = runners.filter(r => procs.some(p => isWorkerOf(r, p))).map(r => r.id);
      if (busy.length && !allow_during_job) {
        return {
          isError: true,
          content: [{ type: "text", text: `Runner(s) ${busy.join(", ")} are running a job. Wait until ci_runner_status shows them idle, or pass allow_during_job=true (numbers will be skewed and the job slowed).` }]
        };
      }
      const targets: { label: string; dir: string }[] = [];
      if (target !== "internal") {
        if (!(await pathExists(CI_WORK))) throw new Error(`${CI_WORK} is not attached. Attach the CI image first (ci-work-guard does this when the drive is connected).`);
        targets.push({ label: "ci-work image", dir: CI_WORK });
      }
      if (target !== "work") targets.push({ label: "internal disk", dir: BASELINE_DIR });
      const results: ({ label: string } & ProbeResult)[] = [];
      for (const t of targets) results.push({ label: t.label, ...(await ioProbe(t.dir, sequential_mb, small_files)) });
      const ratio = results.length === 2 && results[0].perFileMs && results[1].perFileMs
        ? Math.round((results[0].perFileMs / results[1].perFileMs) * 10) / 10 : null;
      const data = { checked_at: new Date().toISOString(), busy_runners: busy, results, small_file_slowdown_vs_internal: ratio };
      return reply(response_format, data, () => {
        const out = ["# Disk speed", "", "| Disk | Small files (4 KB, synced) | ms per file | Large write MB/s | Error |", "|---|---|---|---|---|"];
        for (const r of results) out.push(`| ${r.label} (${r.dir}) | ${r.smallFiles} in ${r.smallFilesMs ?? "-"} ms | ${r.perFileMs ?? "-"} | ${r.sequentialMBps ?? "-"} | ${r.error ?? ""} |`);
        if (ratio !== null) out.push("", `Small-file work is **${ratio}×** ${ratio >= 1 ? "slower" : "faster"} on the CI image than on the internal disk.`);
        if (busy.length) out.push("", `Measured while ${busy.join(", ")} was busy: treat as an upper bound.`);
        return out.join("\n");
      });
    }
  );

  // ---------------------------------------------------------------- write: rerun
  server.registerTool(
    "ci_rerun_failed_jobs",
    {
      title: "Re-run failed jobs of a run",
      description: `Ask GitHub to re-run only the failed or cancelled jobs of one workflow run. Use for a job that died before its tests ran (checkout, install, runner loss); a test that failed for real will fail again. Get run ids from ci_list_jobs or ci_runner_status.`,
      inputSchema: z.strictObject({
        repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/).describe("owner/name, a repository served by a runner on this Mac"),
        run_id: z.number().int().positive().describe("Workflow run id")
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async ({ repo, run_id }, ctx) => {
      await assertServedRepo(repo);
      await ghApi(`repos/${repo}/actions/runs/${run_id}/rerun-failed-jobs`, { method: "POST", signal: ctx.mcpReq.signal });
      return { content: [{ type: "text", text: `Re-run of failed jobs requested for ${repo} run ${run_id}. They join the queue; check with ci_list_jobs.` }] };
    }
  );

  // ---------------------------------------------------------------- write: cancel
  server.registerTool(
    "ci_cancel_run",
    {
      title: "Cancel a workflow run",
      description: `Cancel one queued or running workflow run, for example a superseded run hogging the single Mac runner. Its unfinished jobs stop and report 'cancelled'. Cannot be undone; re-run it with ci_rerun_failed_jobs.`,
      inputSchema: z.strictObject({
        repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/).describe("owner/name, a repository served by a runner on this Mac"),
        run_id: z.number().int().positive().describe("Workflow run id, from ci_list_jobs")
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
    },
    async ({ repo, run_id }, ctx) => {
      await assertServedRepo(repo);
      await ghApi(`repos/${repo}/actions/runs/${run_id}/cancel`, { method: "POST", signal: ctx.mcpReq.signal });
      return { content: [{ type: "text", text: `Cancellation requested for ${repo} run ${run_id}. GitHub stops its jobs within a minute or so.` }] };
    }
  );

  // ---------------------------------------------------------------- write: restart
  server.registerTool(
    "ci_restart_runner_service",
    {
      title: "Restart an idle runner service",
      description: `Stop and start one runner's launchd service (svc.sh stop / start), for a runner that is offline or not picking up queued jobs. Refuses while the runner is running a job, because that would kill the job. macOS only.`,
      inputSchema: z.strictObject({
        runner: z.string().min(1).max(100).describe("Runner folder name or agent name, from ci_runner_status")
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async ({ runner }, ctx) => {
      if (process.platform !== "darwin") throw new Error("Restarting a runner service is only supported on macOS (launchd).");
      const r = await getRunner(runner);
      const procs = await listProcesses(ctx.mcpReq.signal);
      if (procs.some(p => isWorkerOf(r, p))) {
        return { isError: true, content: [{ type: "text", text: `${r.id} is running a job. Restarting now would kill it. Wait until ci_runner_status shows it idle, or cancel the run first.` }] };
      }
      if (!(await pathExists(r.workFolder))) {
        return { isError: true, content: [{ type: "text", text: `${r.id}'s work folder ${r.workFolder} is missing (CI image not attached?). A restarted runner would write elsewhere or fail; attach the image first.` }] };
      }
      const svc = join(r.dir, "svc.sh");
      const stop = await run(svc, ["stop"], { cwd: r.dir, timeoutMs: 60_000 });
      const start = await run(svc, ["start"], { cwd: r.dir, timeoutMs: 60_000 });
      const ok = start.code === 0;
      const text = `${ok ? "Restarted" : "Restart failed for"} ${r.id}.\n\nstop (exit ${stop.code}): ${redact(stop.stdout + stop.stderr).trim().slice(-600)}\n\nstart (exit ${start.code}): ${redact(start.stdout + start.stderr).trim().slice(-600)}`;
      return ok ? { content: [{ type: "text", text }] } : { isError: true, content: [{ type: "text", text }] };
    }
  );
}
