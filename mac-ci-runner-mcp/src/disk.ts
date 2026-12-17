import { randomBytes } from "node:crypto";
import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { run } from "./exec.js";

export interface VolumeInfo {
  path: string;
  present: boolean;
  sizeGiB: number | null;
  usedGiB: number | null;
  freeGiB: number | null;
  usedPercent: number | null;
  fileSystem: string | null;
  protocol: string | null;
}

const gib = (kib: number) => Math.round((kib / 1024 / 1024) * 10) / 10;

export async function volumeInfo(path: string, signal?: AbortSignal): Promise<VolumeInfo> {
  const df = await run("df", ["-Pk", path], { timeoutMs: 15_000, signal });
  const row = df.code === 0 ? df.stdout.trim().split("\n")[1]?.trim().split(/\s+/) : undefined;
  const info: VolumeInfo = { path, present: Boolean(row), sizeGiB: null, usedGiB: null, freeGiB: null, usedPercent: null, fileSystem: null, protocol: null };
  if (row && row.length >= 5) {
    const [size, used, avail] = [Number(row[1]), Number(row[2]), Number(row[3])];
    info.sizeGiB = gib(size);
    info.usedGiB = gib(used);
    info.freeGiB = gib(avail);
    info.usedPercent = size > 0 ? Math.round((used / size) * 100) : null;
  }
  if (info.present && process.platform === "darwin") {
    const du = await run("diskutil", ["info", path], { timeoutMs: 15_000, signal });
    info.fileSystem = du.stdout.match(/File System Personality:\s*(.+)/)?.[1]?.trim() ?? null;
    info.protocol = du.stdout.match(/Protocol:\s*(.+)/)?.[1]?.trim() ?? null;
  } else if (info.present) {
    const st = await run("stat", ["-f", "-c", "%T", path], { timeoutMs: 5_000, signal });
    info.fileSystem = st.code === 0 ? st.stdout.trim() : null;
  }
  return info;
}

export interface ProbeResult {
  dir: string;
  sequentialMB: number;
  sequentialMBps: number | null;
  smallFiles: number;
  smallFilesMs: number | null;
  perFileMs: number | null;
  error: string | null;
}

/**
 * Times what a checkout and a build do to a disk: many small files created,
 * written and synced (a git checkout), and one large synced write. The probe
 * writes only inside a fresh temporary folder in `dir` and removes it after.
 */
export async function ioProbe(dir: string, sequentialMB: number, smallFiles: number): Promise<ProbeResult> {
  const res: ProbeResult = { dir, sequentialMB, sequentialMBps: null, smallFiles, smallFilesMs: null, perFileMs: null, error: null };
  let tmp: string | null = null;
  try {
    tmp = await mkdtemp(join(dir, ".mac-ci-mcp-probe-"));
    const small = randomBytes(4096);
    let t0 = performance.now();
    for (let i = 0; i < smallFiles; i++) {
      const fh = await open(join(tmp, `f${i}`), "w");
      await fh.write(small);
      await fh.sync();
      await fh.close();
    }
    res.smallFilesMs = Math.round(performance.now() - t0);
    res.perFileMs = Math.round((res.smallFilesMs / smallFiles) * 100) / 100;

    const chunk = randomBytes(1024 * 1024);
    t0 = performance.now();
    const fh = await open(join(tmp, "big"), "w");
    for (let i = 0; i < sequentialMB; i++) await fh.write(chunk);
    await fh.sync();
    await fh.close();
    const secs = (performance.now() - t0) / 1000;
    res.sequentialMBps = Math.round((sequentialMB / secs) * 10) / 10;
  } catch (e) {
    res.error = (e as Error).message;
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
  return res;
}

/** Largest first-level folders under `dir`, in GiB. du can be slow on a busy disk, so it is time-limited. */
export async function largestFolders(dir: string, limit: number, signal?: AbortSignal): Promise<{ name: string; gib: number }[] | string> {
  const res = await run("du", ["-k", "-d", "1", dir], { timeoutMs: 60_000, signal });
  if (res.timedOut) return "du did not finish within 60 seconds (the disk may be busy or slow).";
  return res.stdout
    .split("\n")
    .map(l => l.match(/^(\d+)\s+(.+)$/))
    .filter((m): m is RegExpMatchArray => m !== null && m[2] !== dir)
    .map(m => ({ name: m[2].slice(dir.length + 1), gib: gib(Number(m[1])) }))
    .sort((a, b) => b.gib - a.gib)
    .slice(0, limit);
}

export async function readTail(file: string, lines: number): Promise<string | null> {
  try {
    return (await readFile(file, "utf8")).trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return null;
  }
}
