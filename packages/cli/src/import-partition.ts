// Several machines load one snapshot (docs/design/import-at-scale.md §5): each its own shards, all by the same plan.
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { onlyRun, syncFolder } from "./import-files.ts";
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

  /** And all that `d` has. */
  merge(d: PlanDigest): void {
    this.a = (this.a + d.a) >>> 0;
    this.b = (this.b + d.b) >>> 0;
    this.count += d.count;
  }

  toString(): string {
    return `${this.count}-${[this.a, this.b].map((x) => x.toString(16).padStart(8, "0")).join("")}`;
  }
}

/** Whether a request was sent from the plan in `dir`: the first line of its log names the plan, and what comes after it is one. (Cut short in that line, there was none: the log is on the disk before a request goes. A log may have some millions of them.) */
function sentFrom(dir: string): boolean {
  const log = join(dir, "log.jsonl");
  if (!existsSync(log)) return false;
  const fd = openSync(log, "r");
  try {
    const start = Buffer.alloc(4096);
    const end = start.subarray(0, readSync(fd, start)).indexOf(10);
    return end >= 0 && fstatSync(fd).size > end + 1;
  } finally {
    closeSync(fd);
  }
}

/** Whether something was sent by `state`, whose files are named `name`, or by a plan before its own. (The CLI before plans had a state only once it sent.) */
export function hasSent(dir: string, name: string, state: Partial<Omit<ImportState, "version">> & { version?: number }): boolean {
  if (state.version === 1 || state.sent || state.files?.line) return true;
  if (!state.plan) return false;
  const plan = join(dir, `${name}.plan-${state.plan}`);
  return !readPlan(plan) || !existsSync(join(plan, "log.jsonl")) || sentFrom(plan);
}

/** The one of a division's `files` that shows that it sent something. null: none does. */
function shows(dir: string, name: string, files: readonly string[]): string | null {
  const state = `${name}.json`;
  if (files.includes(state)) {
    let was: ImportState;
    try {
      was = JSON.parse(readFileSync(join(dir, state), "utf8")) as ImportState;
    } catch (e) {
      throw new Error(`${join(dir, state)}, the state of another run of this import, is damaged (${(e as Error).message}), so nobody knows what that run sent. Nothing was sent now. ${MOVE_AWAY(name)}`);
    }
    if (hasSent(dir, name, was)) return state;
  }
  // What is left of a division whose state is gone: where it sent documents, a plan that it sent from, and what a later run of it put aside.
  return files.find((f) => /\.(old|moved-\d+\.jsonl)$/.test(f) || (f === `${name}.sent.jsonl` && statSync(join(dir, f)).size > 0) || (f.startsWith(`${name}.plan-`) && sentFrom(join(dir, f)))) ?? null;
}

const MOVE_AWAY = (name: string) => `If nothing of this snapshot is in the environment, move the files ${name}.* away and run this again`;

/**
 * A snapshot goes to a target by one division: as a whole, or by N machines. What another one left in this folder stops the run, once
 * something was sent by it, or while it runs: this one knows nothing of what is there already. The caller holds the lock of its own files,
 * so of two that start at once one sees the other. `clear`, once this run has its plan: the files of one that sent nothing (`--plan`) go.
 */
export function oneDivision(at: ImportPaths, whole: string, p: Partition | undefined, clear: boolean, log: (l: string) => void): void {
  const others = new Map<string, string | undefined>();
  const list = () => (existsSync(at.dir) ? readdirSync(at.dir) : []);
  for (const f of list()) {
    const m = new RegExp(`^(${whole}(?:-\\d+of(\\d+))?)\\.`).exec(f);
    if (m && (m[2] === undefined ? undefined : Number(m[2])) !== p?.n) others.set(m[1]!, m[2]);
  }
  for (const [name, n] of others) {
    const as = n ? `as one of ${n} machines` : "without --partition";
    const release = onlyRun(join(at.dir, name), `this import (${as})`, { looks: true, log });
    try {
      // (Now that nobody else has them: another machine's run that starts beside this one may have cleared them.)
      const files = list().filter((f) => f.startsWith(`${name}.`) && !f.startsWith(`${name}.lock`));
      const by = shows(at.dir, name, files);
      if (by !== null) {
        throw new Error(
          `an earlier run of this import sent documents ${as} (${join(at.dir, by)}), and this one is ${p ? `${p.i}/${p.n}` : "for the whole snapshot"}: it does not know what is there already. Nothing was sent now. ` +
            `Go on as it began: ${n ? `with --partition, each of the ${n}` : "without --partition"}.${by === `${name}.json` ? "" : ` Its state file is gone, or was made anew since. ${MOVE_AWAY(name)}`}`,
        );
      }
      if (!clear) continue;
      // (The state first: without the rest it would read as one whose plan is lost.)
      const state = `${name}.json`;
      if (files.includes(state)) {
        rmSync(join(at.dir, state));
        syncFolder(at.dir);
      }
      for (const f of files) if (f !== state) rmSync(join(at.dir, f), { recursive: true, force: true });
    } finally {
      release();
    }
  }
}
