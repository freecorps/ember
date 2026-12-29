// Several machines load one snapshot (docs/design/import-at-scale.md §5): each its own shards, all by the same plan.
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";
import { onlyRun } from "./import-files.ts";
import { readPlan, shardHash } from "./import-plan.ts";
import { hash64 } from "./import-routes.ts";
import type { ImportPaths, ImportState } from "./import-state.ts";

/** Machine `i` of `n`, from 1. */
export type Partition = { i: number; n: number };

export function parsePartition(text: string): Partition {
  const m = /^([1-9]\d{0,3})\/([1-9]\d{0,3})$/.exec(text);
  const [i, n] = [Number(m?.[1]), Number(m?.[2])];
  if (!m || i > n || n < 2) throw new Error(`--partition ${text}: it is i/N, which of N machines this one is: 1/4, 2/4, 3/4 and 4/4 are four of them`);
  return { i, n };
}

/** Whether `shard` is loaded by this machine: the same answer on every one, and in every version of the CLI. */
export function isMine(p: Partition | undefined): (shard: string) => boolean {
  if (!p) return () => true;
  const known = new Map<string, boolean>();
  return (shard) => {
    let mine = known.get(shard);
    if (mine === undefined) known.set(shard, (mine = shardHash(shard) % p.n === p.i - 1));
    return mine;
  };
}

/**
 * Which document goes to which shard, in a few characters: their number, and a sum over them, in any order. Two plans that differ in a
 * document's shard differ in it. (Nobody chooses the ids to make two alike.) It says nothing of what is in a document.
 */
export class PlanDigest {
  private count = 0;
  private a = 0;
  private b = 0;

  add(table: string, id: string, shard: string): void {
    const [a, b] = hash64(`${table} ${id} ${shard}`);
    this.a = (this.a + a) >>> 0;
    this.b = (this.b + b) >>> 0;
    this.count++;
  }

  toString(): string {
    return `${this.count}-${[this.a, this.b].map((x) => x.toString(16).padStart(8, "0")).join("")}`;
  }
}

/** Runs of several partitions that start together look at the same state, one after another. */
const LOOKS_MS = 3000;

/** Whether something was sent by `state`, or a plan before its own. */
function hasSent(dir: string, name: string, state: Partial<ImportState> & { begun?: string[] }): boolean {
  if (state.sent || state.begun?.length || state.files?.line) return true;
  if (!state.plan) return false;
  const plan = join(dir, `${name}.plan-${state.plan}`);
  const log = join(plan, "log.jsonl");
  if (!readPlan(plan) || !existsSync(log)) return true;
  // (Its first line names the plan. What comes after it is a request. A log may have some millions of them.)
  const fd = openSync(log, "r");
  try {
    const start = Buffer.alloc(4096);
    const end = start.subarray(0, readSync(fd, start)).indexOf(10);
    return end < 0 || fstatSync(fd).size > end + 1;
  } finally {
    closeSync(fd);
  }
}

/**
 * A snapshot goes to a target by one division: as a whole, or by N machines. Another one's state stops the run, once something was sent by
 * it: this one knows nothing of what is there already. `clear`, once this run has its plan: the files of one that sent nothing (`--plan`) go.
 */
export function oneDivision(at: ImportPaths, whole: string, p: Partition | undefined, clear: boolean): void {
  const mine = new RegExp(`^(${whole}(?:-\\d+of(\\d+))?)\\.json$`);
  for (const f of readdirSync(at.dir)) {
    const m = mine.exec(f);
    if (!m || (m[2] === undefined ? undefined : Number(m[2])) === p?.n) continue;
    const [name, n] = [m[1]!, m[2]];
    const release = onlyRun(join(at.dir, name), `this import (${n ? `as one of ${n} machines` : "without --partition"})`, LOOKS_MS);
    try {
      // (Another machine's run that starts beside this one may have cleared it by now.)
      if (!existsSync(join(at.dir, f))) continue;
      if (hasSent(at.dir, name, JSON.parse(readFileSync(join(at.dir, f), "utf8")) as ImportState)) {
        throw new Error(
          `an earlier run of this import sent documents ${n ? `as one of ${n} machines` : "without --partition"} (${join(at.dir, f)}), and this one is ${p ? `${p.i}/${p.n}` : "for the whole snapshot"}: it does not know what is there already. Nothing was sent now. ` +
            `Go on as it began: ${n ? `with --partition, each of the ${n}` : "without --partition"}`,
        );
      }
      if (clear) for (const x of readdirSync(at.dir)) if (x.startsWith(`${name}.`) && !x.startsWith(`${name}.lock`)) rmSync(join(at.dir, x), { recursive: true, force: true });
    } finally {
      release();
    }
  }
}
