// The global indexes' model check (#248, docs/design/routing.md §4): `bun run --cwd packages/runtime test:model:gidx`.
//
// Every job of JOBS is explored to the end, safety and liveness, and must hold. Every seeded bug of model.ts is run in
// the job named next to it and must break the invariant named there (the numbers are §4's). The jobs run in as many
// processes as the machine has cores; `job.ts <n>` runs the n-th group alone.
import { spawn } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { BudgetExceeded, Violation } from "../directory-model/checker.ts";
import { BUGS, run, type Bug, type Job } from "./model.ts";

/** #311's ceiling for a model job, on the wall clock. Measured: see docs/design/routing.md §4. */
const LIMIT_MS = 120_000;
const STATES = 400_000;

const one = { sources: 1, buckets: 1, indexes: 1, rows: 1, keys: 1, start: "settled" } as const;
const two = { ...one, buckets: 2, keys: 2 } as const;
/** What each explores: one key that moves, two sources, two buckets, two indexes, or two pages of rows, by events. */
const JOBS: Record<string, Omit<Job, "name">> = {
  // Loss, copies and restarts at every step.
  "move, crash, fail": { ...two, budget: { mutate: 2, crash: 1, fail: 1 } },
  "move, late": { ...two, budget: { mutate: 3, late: 1 } },
  "late, crash, fail": { ...one, budget: { mutate: 3, late: 1, crash: 1, fail: 1 } },
  // A broken history: also to before the first contact, twice, and while something else is owed.
  "restore, bookmark, late": { ...one, budget: { mutate: 3, late: 1, snap: 1, restore: 1 } },
  "restore, move, late": { ...two, budget: { mutate: 2, late: 1, restore: 1 } },
  "restore twice, late": { ...one, budget: { mutate: 2, late: 1, restore: 2 } },
  "restore, crash, fail": { ...one, budget: { mutate: 2, crash: 1, fail: 1, restore: 1 } },
  "restore, build, two indexes": { ...one, indexes: 2, budget: { mutate: 1, restore: 1, build: 1 } },
  "lost writes": { ...one, budget: { mutate: 3, snap: 1, lose: 1, late: 1 } },
  "lost writes, build": { ...one, budget: { mutate: 3, snap: 1, lose: 1, build: 1 } },
  "lost writes, two rows, build": { ...one, rows: 2, start: "bookmarked", budget: { mutate: 3, lose: 1, build: 1 } },
  // A shard that lost the proof of an open layout, and gets it back.
  "closed, late": { ...one, budget: { mutate: 3, late: 1, snap: 1, close: 1 } },
  "closed twice, move": { ...two, budget: { mutate: 2, close: 2 } },
  "closed, build, crash": { ...one, budget: { mutate: 2, close: 1, build: 1, crash: 1 } },
  "closed, two shards": { ...one, sources: 2, budget: { mutate: 2, close: 1 } },
  // A bucket that lost its data.
  "wipe, late": { ...one, budget: { mutate: 2, late: 1, wipe: 1 } },
  "wipe, move, crash, fail": { ...two, budget: { mutate: 2, wipe: 1, crash: 1, fail: 1 } },
  "wipe, restore, late": { ...one, budget: { mutate: 2, late: 1, wipe: 1, restore: 1 } },
  "wipe, restore, two indexes": { ...one, indexes: 2, budget: { mutate: 1, wipe: 1, restore: 1 } },
  "wipe, two shards": { ...one, sources: 2, budget: { mutate: 2, wipe: 1 } },
  // Builds, versions, and an index that goes and comes back.
  "first build, two shards, crash": { ...one, sources: 2, start: "added", budget: { mutate: 1, crash: 1 } },
  "first build, two shards, wipe": { ...one, sources: 2, start: "added", budget: { mutate: 1, wipe: 1 } },
  "first build, two indexes": { ...one, indexes: 2, buckets: 2, start: "added", budget: { mutate: 1 } },
  "first build, two pages, crash": { ...two, rows: 2, start: "added", budget: { mutate: 1, crash: 1 } },
  "first build, two pages, wipe, build": { ...two, rows: 2, start: "added", budget: { wipe: 1, build: 1 } },
  "build, backlog": { ...one, keys: 2, budget: { mutate: 4, build: 1 } },
  "build, rollback, late": { ...one, budget: { mutate: 2, build: 1, rollback: 1, late: 1 } },
  "build, rollback, move": { ...two, budget: { mutate: 2, build: 1, rollback: 1 } },
  "failed deploy, build, move": { ...two, budget: { mutate: 2, abort: 1, build: 1 } },
  "failed deploy, build, crash, late": { ...one, budget: { mutate: 2, abort: 1, build: 1, crash: 1, late: 1 } },
  "failed deploy, remove": { ...one, budget: { mutate: 2, abort: 1, remove: 1 } },
  "remove, late": { ...one, budget: { mutate: 4, late: 1, remove: 1 } },
  "remove, crash, fail": { ...one, budget: { mutate: 2, remove: 1, crash: 1, fail: 1 } },
  "remove, wipe, late": { ...one, budget: { mutate: 2, remove: 1, wipe: 1, late: 1 } },
  "remove, bookmark, restore": { ...one, budget: { mutate: 2, remove: 1, snap: 1, restore: 1 } },
  "remove, rollback": { ...one, budget: { mutate: 2, remove: 1, rollback: 1 } },
  "remove, lost writes": { ...one, start: "bookmarked", budget: { mutate: 3, lose: 1, remove: 1 } },
  "remove, two deploys at once": { ...one, budget: { mutate: 2, remove: 1, race: 1, late: 1 } },
  "remove, two deploys at once, two shards": { ...one, sources: 2, budget: { mutate: 1, remove: 1, race: 1 } },
  "build, remove, two shards": { ...one, sources: 2, budget: { mutate: 1, build: 1, remove: 1 } },
  "remove, backlog": { ...one, keys: 2, budget: { mutate: 3, remove: 1 } },
  // A version without the index that the CLI did not put in service, before, during and after a walk; and a shard that such
  // a version creates while the walk goes on.
  "gap, build, late": { ...one, budget: { mutate: 2, build: 1, gap: 1, late: 1 } },
  "gap twice, build": { ...one, budget: { mutate: 2, build: 1, gap: 2 } },
  // Also when only one of two buckets was told `ready`.
  "build, gap, two buckets": { ...two, budget: { mutate: 1, build: 1, gap: 1 } },
  "build, gap, two buckets, one key": { ...one, buckets: 2, budget: { mutate: 2, build: 1, gap: 1 } },
  "first build, gap, two buckets": { ...two, start: "added", budget: { mutate: 1, gap: 1 } },
  "first build, gap": { ...one, start: "added", budget: { mutate: 2, gap: 1 } },
  "build, gap, two shards": { ...one, sources: 2, budget: { mutate: 1, build: 1, gap: 1 } },
  "first build, a new shard": { ...one, sources: 2, unborn: 1, start: "added", budget: { mutate: 2, born: 1, crash: 1 } },
  "build, a new shard": { ...one, sources: 2, unborn: 1, budget: { mutate: 2, build: 1, born: 1 } },
  // `forget`, and then a write.
  "forget, late": { ...one, budget: { mutate: 3, late: 1, forget: 1 } },
  "forget, two rows, rollback": { ...one, rows: 2, start: "bookmarked", budget: { mutate: 2, forget: 1, rollback: 1 } },
  "forget, two rows, late": { ...one, rows: 2, budget: { mutate: 3, late: 1, forget: 1 } },
  "forget, build, late": { ...one, budget: { mutate: 1, build: 1, forget: 1, late: 1 } },
  "forget, build, two shards": { ...one, sources: 2, budget: { mutate: 2, forget: 1, build: 1 } },
};

const LIVELOCK = /^liveness: a cycle/;
const SEEDS: Record<Bug, [job: string, breaks: RegExp]> = {
  "ack-ignores-ver": ["move, crash, fail", /^2:/],
  "mark-strict": ["move, late", LIVELOCK],
  "no-mark": ["move, late", /^2:/],
  "nonce-not-checked": ["forget, build, late", /^4:/],
  "late-opening-accepted": ["late, crash, fail", /^2:/],
  "opening-on-none": ["forget, build, late", /^[27]:/],
  "floor-before-last-page": ["first build, two pages, wipe, build", /^8:/],
  "late-more-reopens": ["wipe, late", /^7:/],
  "page-outside-the-lane": ["wipe, late", /^2:/],
  "ready-without-the-walk": ["wipe, two shards", /^4:/],
  "boot-drops-job": ["restore, crash, fail", /^2:/],
  "owed-says-done": ["wipe, two shards", /^4:/],
  "done-with-a-closed-lane": ["build, backlog", /^4:/],
  "stamp-from-env": ["build, rollback, late", /^4:/],
  "complete-ignores-open-resend": ["restore, bookmark, late", /^4:/],
  "complete-counts-void": ["remove, backlog", /^7:/],
  "announce-after-the-deploy": ["first build, two pages, wipe, build", /^4:/],
  "removal-up-to-the-live-build": ["failed deploy, remove", /^9:/],
  "number-given-twice": ["wipe, two shards", /^4:/],
  "ready-after-wipe": ["first build, two shards, wipe", /^4:/],
  "remove-without-build": ["remove, late", /^7:/],
  "removal-keeps-inc": ["build, remove, two shards", /^4:/],
  "removal-unseen": ["remove, two deploys at once", /^7:/],
  "old-calls-count": ["remove, late", /^[279]:/],
  "lookup-ignores-since": ["remove, rollback", /^4:/],
  "held-back-drops-owed": ["forget, two rows, rollback", /^[24]:/],
  "held-back-resent": ["forget, two rows, rollback", LIVELOCK],
  "epochs-start-at-one": ["forget, two rows, late", /^[24]:/],
  "resend-keeps-epochs": ["lost writes, two rows, build", /^2:/],
  "job-widened-keeps-cursor": ["first build, two pages, wipe, build", /^4:/],
  "gap-unseen": ["gap twice, build", /^4:/],
  "gap-walked-again": ["gap, build, late", /^2:/],
  "gap-without-a-number": ["gap, build, late", /^2:/],
  "gap-keeps-ready": ["first build, gap, two buckets", /^4:/],
  "new-shard-unseen": ["first build, a new shard", /^4:/],
  "restore-known-buckets-only": ["restore twice, late", /^2:/],
  "closed-for-good": ["closed, late", /^[27]:/],
  "closed-is-no-break": ["closed, late", /^[247]:/],
};

/** The jobs of more than about 10,000 states take a process each; the rest, and the seeds, share the first group. */
const HEAVY = [
  "gap, build, late",
  "gap twice, build",
  "wipe, restore, two indexes",
  "remove, bookmark, restore",
  "wipe, move, crash, fail",
  "lost writes, two rows, build",
  "lost writes, build",
  "remove, wipe, late",
  "restore, bookmark, late",
  "wipe, restore, late",
  "restore, move, late",
  "first build, two shards, wipe",
  "remove, late",
  "forget, build, two shards",
  "restore, build, two indexes",
  "first build, two pages, wipe, build",
  "closed, late",
  "closed twice, move",
];
const GROUPS: string[][] = [Object.keys(JOBS).filter((j) => !HEAVY.includes(j)), ...HEAVY.map((j) => [j])];

/** Its trace, without the states: what happened. */
const story = (e: Violation) => [e.property, ...e.trace.join("\n").split("\n").filter((l) => /^  (step|FAULT)/.test(l))].join("\n    ");

function holds(name: string): boolean {
  try {
    const s = run({ name, ...JOBS[name]! }, [], { budget: STATES });
    console.log(`ok   ${name}: ${s.states} states, ${s.transitions} transitions, ${s.ms} ms`);
    return true;
  } catch (e) {
    if (!(e instanceof Violation || e instanceof BudgetExceeded)) throw e;
    console.log(`FAIL ${name}: ${e instanceof Violation ? story(e) : e.message}`);
    return false;
  }
}

function caught(bug: Bug): boolean {
  const [name, breaks] = SEEDS[bug];
  try {
    run({ name, ...JOBS[name]! }, [bug], { budget: STATES });
  } catch (e) {
    if (!(e instanceof Violation || e instanceof BudgetExceeded)) throw e;
    const ok = e instanceof Violation && breaks.test(e.property);
    console.log(`${ok ? "ok  " : "FAIL"} ${bug} [${name}]: ${ok ? e.property : e instanceof Violation ? story(e) : e.message}`);
    return ok;
  }
  console.log(`FAIL ${bug} [${name}]: not found (${BUGS[bug]})`);
  return false;
}

const proc = (globalThis as unknown as { process: { argv: string[]; execArgv: string[]; execPath: string; exitCode?: number } }).process;
const group = proc.argv[2];
if (group !== undefined) {
  const jobs = GROUPS[Number(group)];
  if (!jobs) throw new Error(`a group from 0 to ${GROUPS.length - 1}, not ${group}`);
  const results = [...jobs.map(holds), ...(group === "0" ? (Object.keys(BUGS) as Bug[]).map(caught) : [])];
  if (results.includes(false)) proc.exitCode = 1;
} else {
  const t0 = performance.now();
  const queue = GROUPS.map((_, n) => n);
  let failed = 0;
  const one = (n: number) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(proc.execPath, [...proc.execArgv, fileURLToPath(import.meta.url), String(n)], { stdio: "inherit" });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) failed++;
        resolve();
      });
    });
  const workers = Math.min(queue.length, availableParallelism());
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (let n = queue.shift(); n !== undefined; n = queue.shift()) await one(n);
    }),
  );
  const ms = Math.round(performance.now() - t0);
  console.log(`global index model: ${Object.keys(JOBS).length} jobs and ${Object.keys(BUGS).length} seeded bugs, ${workers} processes, ${ms} ms${failed ? `, ${failed} groups failed` : ""}`);
  if (ms > LIMIT_MS) console.error(`over ${LIMIT_MS} ms: split a job rather than raise the limit`);
  if (failed || ms > LIMIT_MS) proc.exitCode = 1;
}
