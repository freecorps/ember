// The projections' model check (#249, docs/design/projections.md §2): `bun run --cwd packages/runtime test:model:projections`.
//
// Every job of JOBS is explored to the end, safety and liveness, and must hold. Every seeded bug of model.ts is run in the job
// named next to it and must break the property named there:
//   1. `complete` is said only when every shard with something in its tables has its row there, of the asked `version` and of the
//      shard's value of now, or the shard has a mark and will send it again.
//   2. The bucket has no later version of a stretch of a shard's history than the shard.
//   3. A call from before a shard was forgotten, or said that it is empty, does not bring its row back.
//   4. At rest the bucket is complete and has the value of every shard, but for an empty one, which has no row, and one whose
//      `map` fails: that one is said to fail, `complete` is false if its row is missing, and it keeps no build from its
//      end. Every run comes to rest.
// Not in the jobs, since the protocol does not promise it: writes that were lost without the engine noticing, together with a copy of
// a call from the lost stretch that comes later. The shard's next change, or the next build, mends the row.
import { BudgetExceeded, Violation } from "../directory-model/checker.ts";
import { BUGS, run, type Bug, type Job } from "./model.ts";

/** #311's ceiling for a model job, on the wall clock. */
const LIMIT_MS = 120_000;
const STATES = 200_000;

const one = { sources: 1, start: "sent" } as const;
const two = { sources: 2, start: "sent" } as const;
const JOBS: Record<string, Omit<Job, "name">> = {
  // Loss, copies and restarts at every step.
  "changes, two copies, crash, fail": { ...one, budget: { mutate: 4, late: 2, crash: 1, fail: 2 } },
  "first change, late, crash, fail": { ...one, start: "settled", budget: { mutate: 3, empty: 1, late: 1, crash: 1, fail: 2 } },
  "changes, two shards": { ...two, budget: { mutate: 3, late: 1, crash: 1, fail: 1 } },
  // A broken history: also to before the first row, and twice.
  "restore, two copies, fail": { ...one, budget: { mutate: 3, late: 2, fail: 1, snap: 1, restore: 1 } },
  "restore twice, two copies": { ...one, budget: { mutate: 3, late: 2, restore: 2, crash: 1 } },
  "restore to empty tables": { ...one, start: "settled", budget: { mutate: 2, late: 1, snap: 1, restore: 1, crash: 1 } },
  "restore to before the projection": { ...one, start: "new", budget: { mutate: 2, late: 1, restore: 1 } },
  "lost writes": { ...one, budget: { mutate: 3, snap: 1, lose: 1, crash: 1, fail: 1 } },
  "lost writes, build, version": { ...one, budget: { mutate: 2, snap: 1, lose: 1, build: 1, version: 1 } },
  // A bucket that lost its data.
  "wipe twice, late, crash": { ...one, budget: { mutate: 2, late: 1, wipe: 2, crash: 1 } },
  "wipe, restore, late": { ...one, budget: { mutate: 2, late: 1, wipe: 1, snap: 1, restore: 1 } },
  "wipe, version, late": { ...one, budget: { mutate: 2, late: 1, wipe: 1, version: 1 } },
  "wipe, two shards": { ...two, budget: { mutate: 2, wipe: 1, late: 1 } },
  // Builds and versions.
  "first build, two shards": { ...two, start: "added", budget: { mutate: 2, late: 1, crash: 1, fail: 1 } },
  "first build, wipe, late": { ...one, start: "added", budget: { mutate: 2, late: 1, wipe: 1, fail: 1 } },
  "first build, two shards, wipe": { ...two, start: "added", budget: { mutate: 1, late: 1, wipe: 1 } },
  "build, version, two copies": { ...one, budget: { mutate: 2, late: 2, build: 1, version: 1 } },
  "version, two shards": { ...two, budget: { mutate: 2, late: 1, version: 1 } },
  "version, empty tables": { ...one, budget: { mutate: 1, empty: 1, version: 1, late: 1, crash: 1 } },
  "version, rollback, two copies": { ...one, budget: { mutate: 2, late: 2, version: 1, rollback: 1 } },
  "version, rollback, forward again": { ...one, budget: { mutate: 2, late: 1, version: 1, rollback: 2 } },
  "version, rollback, two shards": { ...two, budget: { mutate: 1, late: 1, version: 1, rollback: 1 } },
  "build, rollback, version": { ...one, budget: { mutate: 2, late: 1, build: 1, rollback: 1, version: 1 } },
  "version, restore, late": { ...one, budget: { mutate: 2, late: 1, version: 1, snap: 1, restore: 1 } },
  "version, rollback, restore": { ...one, budget: { mutate: 1, version: 1, rollback: 1, snap: 1, restore: 1 } },
  // `forget`, also of a shard that goes on.
  "forget twice, two copies": { ...one, budget: { mutate: 3, late: 2, forget: 2, fail: 1 } },
  "forget, first change": { ...one, start: "settled", budget: { mutate: 2, late: 2, forget: 1, fail: 1 } },
  "forget, version, late": { ...one, budget: { mutate: 2, late: 1, forget: 1, version: 1 } },
  "forget, wipe, late": { ...one, budget: { mutate: 2, late: 2, forget: 1, wipe: 1 } },
  "forget, wipe, first change": { ...one, start: "settled", budget: { mutate: 2, late: 2, forget: 1, wipe: 1 } },
  "forget, wipe twice, first build": { ...one, start: "added", budget: { mutate: 1, late: 2, forget: 1, wipe: 2 } },
  "forget, restore, late": { ...one, budget: { mutate: 2, late: 1, forget: 1, snap: 1, restore: 1 } },
  // The tenant is deleted: its rows, then its row, in either order with the call that says so. Then a build.
  "rows deleted, forget, build": { ...one, budget: { mutate: 1, empty: 1, forget: 1, build: 1, late: 1, crash: 1, fail: 1 } },
  "rows deleted, forget, version, two copies": { ...one, budget: { mutate: 1, empty: 1, forget: 1, version: 1, late: 2 } },
  "rows deleted and made again": { ...one, budget: { mutate: 2, empty: 2, late: 2, fail: 1, crash: 1 } },
  "rows deleted, wipe, build": { ...one, budget: { mutate: 1, empty: 1, wipe: 1, build: 1, late: 2 } },
  "rows deleted, rollback": { ...one, budget: { mutate: 1, empty: 1, version: 1, rollback: 1, late: 1 } },
  "rows deleted, restore": { ...one, budget: { mutate: 1, empty: 1, snap: 1, restore: 1, forget: 1, late: 1 } },
  // A `map` that fails.
  "failing, first change": { ...one, start: "settled", budget: { mutate: 2, break: 2, mend: 1, late: 2, fail: 2, crash: 1 } },
  "failing, changes, two copies": { ...one, budget: { mutate: 2, break: 2, mend: 1, late: 2, fail: 2, crash: 1 } },
  "failing, first build, two shards": { ...two, start: "added", budget: { mutate: 1, break: 1, mend: 1, late: 1, fail: 1 } },
  "failing, version, late": { ...one, budget: { mutate: 1, break: 1, mend: 1, version: 1, late: 2, fail: 1 } },
  "failing, version, two shards": { ...two, budget: { mutate: 1, break: 1, version: 1, late: 1 } },
  "failing, version, rollback": { ...one, budget: { mutate: 1, break: 1, mend: 1, version: 1, rollback: 1, late: 1 } },
  "failing, wipe, late": { ...one, budget: { mutate: 1, break: 1, mend: 1, wipe: 1, late: 2 } },
  "failing, rows deleted, forget": { ...one, budget: { mutate: 1, empty: 1, break: 1, mend: 1, forget: 1, late: 1 } },
  "failing, restore, late": { ...one, budget: { mutate: 1, break: 1, mend: 1, snap: 1, restore: 1, late: 2 } },
  "failing, lost writes": { ...one, budget: { mutate: 2, break: 1, mend: 1, snap: 1, lose: 1 } },
  // A `version` that was raised without a build: not what a deploy does, and no reason for a wrong answer.
  "version without a build": { ...one, budget: { mutate: 2, recode: 1, late: 2, crash: 1, fail: 1 } },
  "version without a build, two shards": { ...two, budget: { mutate: 1, recode: 1, rollback: 1, late: 1 } },
  "version without a build, then a build": { ...one, start: "added", budget: { mutate: 1, recode: 1, build: 1, late: 1, break: 1 } },
  "forget, two shards": { ...two, budget: { mutate: 2, late: 1, forget: 1 } },
};

const SEEDS: Record<Bug, [job: string, breaks: RegExp]> = {
  "commit-forgotten": ["changes, two copies, crash, fail", /^1:/],
  "no-version-check": ["changes, two copies, crash, fail", /^1:/],
  "nonce-not-checked": ["restore, two copies, fail", /^1:/],
  "opening-on-none": ["forget, wipe, late", /^3:/],
  "null-is-none": ["forget, wipe, first change", /^3:/],
  "conflict-is-a-repeat": ["lost writes", /^1:/],
  "version-ignored": ["version, rollback, two shards", /^1:/],
  "rollback-keeps-nonce": ["version, rollback, forward again", /^[14]:/],
  "restore-keeps-nonce": ["restore, two copies, fail", /^2:/],
  "restore-not-owed": ["restore, two copies, fail", /^1:/],
  "restore-known-only": ["restore to before the projection", /^1:/],
  "empty-by-tables-alone": ["version, empty tables", /^[14]:/],
  "done-at-boot": ["first build, two shards", /^1:/],
  "ready-without-the-walk": ["first build, two shards", /^1:/],
  "ready-after-wipe": ["first build, two shards, wipe", /^1:/],
  "stamp-from-env": ["build, rollback, version", /^1:/],
  "version-alone-is-nothing": ["version without a build", /^4:/],
  "empty-has-a-row": ["rows deleted, forget, build", /^4:/],
  "none-is-not-sent": ["rows deleted and made again", /^[14]:/],
  "failure-not-told": ["failing, first change", /^4:/],
  "failure-not-said-again": ["failing, rows deleted, forget", /^4:/],
  "held-keeps-nonce": ["failing, rows deleted, forget", /^3:/],
  "held-value-goes-again": ["rows deleted, forget, build", /^3:/],
  "failure-is-no-answer": ["failing, version, late", /^4:/],
  "failing-is-complete": ["failing, first change", /^4:/],
  "failure-drops-the-value": ["failing, changes, two copies", /^[14]:/],
  "forget-without-a-mark": ["forget, first change", /^3:/],
  "mark-swept-at-once": ["forget, first change", /^3:/],
};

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

const t0 = performance.now();
// `2/3`: the second third, to run them side by side. Without it, all of them.
const [part, of] = ((globalThis as unknown as { process: { argv: string[] } }).process.argv[2] ?? "1/1").split("/").map(Number) as [number, number];
if (!(part >= 1 && part <= of)) throw new Error("job.ts [part/of]");
const all = [...Object.keys(JOBS).map((j) => () => holds(j)), ...(Object.keys(BUGS) as Bug[]).map((b) => () => caught(b))];
const results = all.filter((_, i) => i % of === part - 1).map((f) => f());
const ms = Math.round(performance.now() - t0);
const failed = results.filter((ok) => !ok).length;
console.log(`projection model: ${part}/${of} of ${Object.keys(JOBS).length} jobs and ${Object.keys(BUGS).length} seeded bugs, ${ms} ms${failed ? `, ${failed} failed` : ""}`);
if (ms > LIMIT_MS) console.error(`over ${LIMIT_MS} ms: split it rather than raise the limit`);
if (failed || ms > LIMIT_MS) (globalThis as unknown as { process: { exitCode?: number } }).process.exitCode = 1;
