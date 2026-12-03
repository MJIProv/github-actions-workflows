/**
 * Self-check. Run with: npm run build && npm run smoke
 *
 * Default (fixture) mode builds a fake runner folder with a fake running job,
 * then calls every tool. Nothing on GitHub is changed: the write tools are only
 * called with arguments they must refuse.
 *
 * SMOKE_LIVE=1 instead calls the read-only tools against the real runners on
 * this machine (use it on the Mac after installing).
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const live = process.env.SMOKE_LIVE === "1";
const text = (r: { content: unknown }) => ((r.content as { text?: string }[])[0]?.text ?? "");

let env: Record<string, string> = { ...getDefaultEnvironment() };
let root = "";
let fakeWorker: ReturnType<typeof spawn> | null = null;

if (!live) {
  root = mkdtempSync(join(tmpdir(), "mac-ci-smoke-"));
  const runner = join(root, "runners", "Yendra");
  mkdirSync(join(runner, "_diag"), { recursive: true });
  mkdirSync(join(runner, "bin"), { recursive: true });
  mkdirSync(join(root, "ci-work", "runners", "yendra", "_work", "Yendra"), { recursive: true });
  // Real .runner files start with a UTF-8 byte order mark.
  writeFileSync(join(runner, ".runner"), "﻿" + JSON.stringify({
    agentName: "mac-yendra", gitHubUrl: "https://github.com/MJIProv/Yendra",
    workFolder: join(root, "ci-work", "runners", "yendra", "_work")
  }));
  const old = "2026-12-03 23:31:05Z";
  writeFileSync(join(runner, "_diag", "Worker_20261203-233103-utc.log"), [
    `[2026-12-03 23:31:03Z INFO Worker] Version: 2.330.0`,
    `  "jobDisplayName": "transport",`,
    `          "k": "ref",`, `          "v": "refs/pull/96/merge"`,
    `          "k": "repository",`, `          "v": "MJIProv/Yendra"`,
    `          "k": "run_id",`, `          "v": "47221221002"`,
    `          "k": "run_attempt",`, `          "v": "1"`,
    `          "k": "workflow",`, `          "v": "YENDRA reliability"`,
    `          "k": "head_ref",`, `          "v": "claude/pricing-store-listing-fix"`,
    `          "k": "event_name",`, `          "v": "pull_request"`,
    `[${old} INFO Git] git fetch with Authorization: Basic eC1hY2Nlc3MtdG9rZW46Z2hzX0FCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFla`,
    `[${old} INFO Git] token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 leaked`,
    `[${old} INFO Git] checkout started`
  ].join("\n") + "\n");
  writeFileSync(join(runner, "_diag", "Runner_20261203-085000-utc.log"),
    `[2026-12-03 23:31:02Z INFO Terminal] WRITE LINE: 2026-12-03 23:31:02Z: Running job: transport\n`);
  // A fake busy worker: ps shows the symlink path as the command, like the real Runner.Worker.
  symlinkSync("/bin/sleep", join(runner, "bin", "Runner.Worker"));
  fakeWorker = spawn(join(runner, "bin", "Runner.Worker"), ["120"], { stdio: "ignore" });
  await new Promise(r => setTimeout(r, 300));

  env = {
    ...env,
    CI_RUNNERS_ROOT: join(root, "runners"),
    CI_WORK_PATH: join(root, "ci-work"),
    CI_DRIVE_PATH: join(root, "no-such-drive"),
    CI_BASELINE_DIR: root,
    CI_STALL_MINUTES: "10",
    GH_BIN: process.env.GH_BIN ?? "gh",
    ...(process.env.HTTPS_PROXY ? { HTTPS_PROXY: process.env.HTTPS_PROXY } : {}),
    ...(process.env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS } : {}),
    ...(process.env.GH_TOKEN ? { GH_TOKEN: process.env.GH_TOKEN } : {})
  };
}
for (const k of ["PATH", "HOME", "SSL_CERT_FILE", "HTTPS_PROXY", "https_proxy", "GH_CONFIG_DIR"]) if (process.env[k]) env[k] = process.env[k]!;

const client = new Client({ name: "smoke-test", version: "1.0.0" });
await client.connect(new StdioClientTransport({ command: "node", args: ["dist/index.js"], env }));

try {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(t => t.name).sort(), [
    "ci_cancel_run", "ci_disk_health", "ci_io_probe", "ci_list_jobs", "ci_rerun_failed_jobs",
    "ci_restart_runner_service", "ci_runner_log", "ci_runner_status"
  ]);
  for (const t of tools) assert.ok(t.annotations && t.description && t.title, `${t.name} needs a title, description and annotations`);

  const status = await client.callTool({ name: "ci_runner_status", arguments: { response_format: "json" } });
  assert.ok(!status.isError, text(status));
  const s = status.structuredContent as { runners: { id: string; busy: boolean; possibly_stalled: boolean; job: { name: string; run_id: string; branch: string; workflow: string } | null }[] };
  assert.ok(s.runners.length >= 1, "at least one runner");
  console.error(text(await client.callTool({ name: "ci_runner_status", arguments: {} })));

  if (!live) {
    const y = s.runners[0];
    assert.equal(y.busy, true, "fake worker should count as busy");
    assert.equal(y.possibly_stalled, true, "log silent since 2026-12-03 should be flagged");
    assert.deepEqual([y.job?.name, y.job?.run_id, y.job?.workflow, y.job?.branch],
      ["transport", "47221221002", "YENDRA reliability", "claude/pricing-store-listing-fix"]);

    const log = await client.callTool({ name: "ci_runner_log", arguments: { runner: "Yendra", lines: 10 } });
    assert.ok(!log.isError, text(log));
    assert.ok(!text(log).includes("ghp_ABCDEFGHIJ"), "GitHub token must be redacted");
    assert.ok(!text(log).includes("eC1hY2Nlc3MtdG9r"), "Basic credential must be redacted");
    const filtered = await client.callTool({ name: "ci_runner_log", arguments: { runner: "mac-yendra", kind: "runner", filter: "running job" } });
    assert.match(text(filtered), /Running job: transport/);
    const missing = await client.callTool({ name: "ci_runner_log", arguments: { runner: "Nope" } });
    assert.equal(missing.isError, true);
    assert.match(text(missing), /Known runners: Yendra/);

    const probeBusy = await client.callTool({ name: "ci_io_probe", arguments: {} });
    assert.equal(probeBusy.isError, true, "probe must refuse while a job runs");
    const probe = await client.callTool({ name: "ci_io_probe", arguments: { allow_during_job: true, small_files: 50, sequential_mb: 8, response_format: "json" } });
    assert.ok(!probe.isError, text(probe));
    const pr = probe.structuredContent as { results: { perFileMs: number | null; sequentialMBps: number | null; error: string | null }[] };
    assert.equal(pr.results.length, 2);
    for (const r of pr.results) assert.ok(r.error === null && r.perFileMs !== null && r.sequentialMBps !== null, JSON.stringify(r));

    const cancel = await client.callTool({ name: "ci_cancel_run", arguments: { repo: "someone/else", run_id: 1 } });
    assert.equal(cancel.isError, true, "write tools must refuse repositories no runner serves");
    const rerun = await client.callTool({ name: "ci_rerun_failed_jobs", arguments: { repo: "someone/else", run_id: 1 } });
    assert.equal(rerun.isError, true);
    if (process.platform !== "darwin") {
      const restart = await client.callTool({ name: "ci_restart_runner_service", arguments: { runner: "Yendra" } });
      assert.equal(restart.isError, true);
    } else {
      const restart = await client.callTool({ name: "ci_restart_runner_service", arguments: { runner: "Yendra" } });
      assert.equal(restart.isError, true, "restart must refuse a busy runner");
    }
  }

  const disk = await client.callTool({ name: "ci_disk_health", arguments: { response_format: "json" } });
  assert.ok(!disk.isError, text(disk));
  console.error(text(await client.callTool({ name: "ci_disk_health", arguments: {} })));

  const jobs = await client.callTool({ name: "ci_list_jobs", arguments: { repo: "MJIProv/Yendra", limit: 3, response_format: "json" } });
  if (jobs.isError) {
    assert.match(text(jobs), /GitHub|gh /, "a GitHub failure must say what to do");
    console.error(`ci_list_jobs could not reach GitHub here: ${text(jobs)}`);
  } else {
    console.error(text(await client.callTool({ name: "ci_list_jobs", arguments: { repo: "MJIProv/Yendra", limit: 3 } })).slice(0, 1500));
  }

  const invalid = await client.callTool({ name: "ci_runner_log", arguments: { runner: "Yendra", lines: 0 } });
  assert.equal(invalid.isError, true, "lines=0 must be rejected");

  console.error(`Smoke test passed (${live ? "live" : "fixture"} mode)`);
} finally {
  await client.close();
  fakeWorker?.kill();
  if (root) rmSync(root, { recursive: true, force: true });
}
