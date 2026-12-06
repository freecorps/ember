// CPU of the server (the workerd processes the harness spawned) and of the harness itself (#233). macOS reads `ps`;
// Linux reads /proc/<pid>/stat (`ps` time has 1 s resolution there). Unknown is null, never 0: no workerd process
// found, or one of them gone before the window closed.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** The workerd processes below `root` (Miniflare's children; not esbuild's service nor another run's workerd). */
export function workerdPids(root: number): number[] {
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8" });
  const children = new Map<number, number[]>();
  const comm = new Map<number, string>();
  for (const line of out.trim().split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    comm.set(pid, m[3]!);
    (children.get(ppid) ?? children.set(ppid, []).get(ppid)!).push(pid);
  }
  const pids: number[] = [];
  const queue = [...(children.get(root) ?? [])];
  while (queue.length) {
    const p = queue.shift()!;
    if (/workerd/.test(comm.get(p) ?? "")) pids.push(p);
    queue.push(...(children.get(p) ?? []));
  }
  return pids;
}

let clockTicks: number | undefined;
function ticksPerSecond(): number {
  if (clockTicks === undefined) {
    try {
      clockTicks = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim()) || 100;
    } catch {
      clockTicks = 100;
    }
  }
  return clockTicks;
}

/** CPU seconds (user + system) the processes have used so far; null when unknown (no pid, or one vanished). */
export function cpuSeconds(pids: readonly number[]): number | null {
  if (!pids.length) return null;
  if (process.platform === "linux") {
    let ticks = 0;
    for (const pid of pids) {
      let stat: string;
      try {
        stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      } catch {
        return null;
      }
      // Fields after the command (which may hold spaces, inside parentheses): state is field 3, utime 14, stime 15.
      const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      ticks += Number(f[11]) + Number(f[12]);
    }
    return ticks / ticksPerSecond();
  }
  let out: string;
  try {
    out = execFileSync("ps", ["-o", "time=", "-p", pids.join(",")], { encoding: "utf8" });
  } catch {
    return null;
  }
  const rows = out.trim().split("\n").filter(Boolean);
  if (rows.length !== pids.length) return null;
  // `[[dd-]hh:]mm:ss.ss`.
  return rows.reduce((a, t) => a + t.trim().replace(/^(\d+)-/, (_, d: string) => `${Number(d) * 24}:`).split(":").map(Number).reduce((acc, x) => acc * 60 + x, 0), 0);
}

export type CpuWindow = { wall: number; cpu: number | null; pct: number | null; clientPct: number };

/** Opens a window: server CPU (the processes) and the harness's own (this process: the clients). */
export function cpuMeter(pids: readonly number[]): () => CpuWindow {
  const s0 = cpuSeconds(pids);
  const c0 = process.cpuUsage();
  const t0 = performance.now();
  return () => {
    const wall = (performance.now() - t0) / 1000;
    const s1 = cpuSeconds(pids);
    const cpu = s0 === null || s1 === null ? null : s1 - s0;
    const c = process.cpuUsage(c0);
    return { wall, cpu, pct: cpu === null ? null : Math.round((cpu / wall) * 100), clientPct: Math.round(((c.user + c.system) / 1e6 / wall) * 100) };
  };
}
