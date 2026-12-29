// The machine's heavy lock (AGENTS.md: `mkdir /tmp/ember-heavy.lock` and your shell's pid in it): benchmarks run alone.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const LOCK = "/tmp/ember-heavy.lock";

/** This process's ancestors (pid chain up to 1). */
function ancestors(): Set<number> {
  const out = new Set<number>();
  for (let pid = process.pid; pid > 1 && !out.has(pid); ) {
    out.add(pid);
    try {
      pid = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim());
    } catch {
      break;
    }
  }
  return out;
}

/** Ends the process when one that is not its ancestor holds the lock; warns when nobody does. */
export function requireHeavyLock(name: string): void {
  if (existsSync(LOCK)) {
    const holder = Number(existsSync(join(LOCK, "pid")) ? readFileSync(join(LOCK, "pid"), "utf8").trim() : NaN);
    if (ancestors().has(holder)) return;
    console.error(`${name}: ${LOCK} is held by pid ${Number.isNaN(holder) ? "unknown" : holder}, not by this run: wait for it (benchmarks run alone)`);
    process.exit(2);
  }
  console.warn(`${name}: ${LOCK} is not held; run alone on an idle machine (AGENTS.md)`);
}
