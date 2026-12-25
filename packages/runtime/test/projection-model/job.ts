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
// The hop to `global:main` (§2.1, hop.ts) has jobs and bugs of its own, and these properties:
//   1. The table has no row of another `version` than its code's.
//   2. Once a shard is reported as forgotten, no row from before that is in the table, unless its bucket was set back to where it has it.
//   3. The table never has more than `maxRows` rows.
//   4. At rest it has what the buckets give a reader, or as many of those rows as fit. Every run comes to rest.
//   5. It never has a row that it cannot take, and at rest exactly the shards of such rows are noted.
// Not in the jobs, since the protocol does not promise it: writes that were lost without the engine noticing, together with a copy of
// a call from the lost stretch that comes later. The shard's next change, or the next build, mends the row.
import { BudgetExceeded, Violation } from "../directory-model/checker.ts";
import { HOP_BUGS, type HopBug, type HopJob, runHop } from "./hop.ts";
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

const rest = { shards: [0, 0], maxRows: 9, start: "rest" } as const;
const alone = { ...rest, shards: [0] } as const;
/** A bucket each. */
const pair = { ...rest, shards: [0, 1] } as const;
/** One that stops, or is restored, leaves its requests on their way, as `late` does. */
const HOP_JOBS: Record<string, Omit<HopJob, "name">> = {
  "hop: changes, late, fail": { ...rest, budget: { write: 2, remove: 1, fail: 1, late: 1 } },
  "hop: changes, crash": { ...rest, budget: { write: 2, remove: 1, crash: 1 } },
  "hop: one shard, two faults": { ...alone, budget: { write: 3, crash: 1, late: 1 } },
  "hop: first fill": { ...rest, start: "new", budget: { write: 1, remove: 1, crash: 1 } },
  "hop: first fill, late, fail": { ...rest, start: "new", budget: { write: 1, late: 1, fail: 1 } },
  "hop: first fill, three shards": { ...rest, shards: [0, 0, 0], start: "new", budget: { write: 1, crash: 1 } },
  // `global:main` restored, also twice, and to before its first token.
  "hop: main restored": { ...rest, budget: { write: 1, remove: 1, markMain: 1, restoreMain: 1 } },
  "hop: main restored twice": { ...alone, start: "new", budget: { write: 1, restoreMain: 2 } },
  // A bucket set back, emptied, or with a feed that is too long.
  "hop: bucket set back": { ...alone, budget: { write: 2, markBucket: 1, restoreBucket: 1 } },
  "hop: bucket set back, crash": { ...alone, budget: { write: 1, markBucket: 1, restoreBucket: 1, crash: 1 } },
  "hop: bucket set back, first fill": { ...rest, start: "new", budget: { write: 1, markBucket: 1, restoreBucket: 1 } },
  "hop: bucket emptied": { ...rest, budget: { write: 1, wipe: 1, crash: 1 } },
  "hop: bucket emptied, fail, crash": { ...alone, budget: { write: 1, wipe: 1, fail: 1, late: 1, crash: 1 } },
  // The turn of the bucket that lost its data comes, whichever it was at first.
  "hop: one of two buckets emptied": { ...pair, budget: { write: 1, wipe: 1, crash: 1 } },
  "hop: both buckets emptied, late, fail": { ...pair, budget: { wipe: 2, late: 1, fail: 1 } },
  "hop: one of two buckets set back": { ...pair, budget: { write: 1, markBucket: 1, restoreBucket: 1, crash: 1 } },
  "hop: bucket and main restored": { ...alone, budget: { write: 1, remove: 1, restoreBucket: 1, restoreMain: 1 } },
  "hop: long feed": { ...rest, budget: { write: 2, remove: 1, overflow: 1, crash: 1 } },
  // Another `version`, up and down, and a code without the projection.
  "hop: versions": { ...rest, versions: [2, 1], budget: { version: 2, write: 1 } },
  "hop: versions, one shard": { ...alone, versions: [2, 1], budget: { version: 2, write: 1, crash: 1 } },
  "hop: without the projection, and back": { ...rest, versions: [0, 1], budget: { version: 2, write: 1, remove: 1, late: 1 } },
  "hop: version, main restored": { ...alone, versions: [2], budget: { version: 1, write: 1, restoreMain: 1, markMain: 1 } },
  // `forget`.
  "hop: forget": { ...rest, budget: { write: 1, forget: 1, late: 1, crash: 1 } },
  "hop: forget, main restored": { ...rest, budget: { forget: 1, markMain: 1, restoreMain: 1 } },
  "hop: forget, bucket set back": { ...rest, budget: { forget: 1, markBucket: 1, restoreBucket: 1 } },
  "hop: forget, bucket emptied": { ...rest, budget: { forget: 1, wipe: 1, crash: 1 } },
  "hop: forget, first fill": { ...rest, start: "new", budget: { write: 1, forget: 1, crash: 1 } },
  "hop: forget, version": { ...alone, versions: [2], budget: { forget: 1, version: 1, write: 1, crash: 1 } },
  // A full table.
  "hop: full, one bucket": { ...rest, shards: [0, 0, 0], maxRows: 2, start: "new", budget: { write: 1, remove: 1, crash: 1 } },
  "hop: full, two buckets": { ...pair, maxRows: 1, start: "new", budget: { write: 1, remove: 1 } },
  "hop: full, from nothing": { ...rest, maxRows: 1, start: "empty", budget: { write: 3, remove: 1, late: 1 } },
  "hop: full, forget, restored": { ...rest, maxRows: 1, start: "new", budget: { write: 1, forget: 1, restoreMain: 1 } },
  // A row that the table cannot take. An answer has one row here: that such a row uses no room of its answer's others is a unit test.
  "hop: a bad row": { ...rest, budget: { write: 1, bad: 1, late: 1, crash: 1 } },
  "hop: a bad row, forget, bucket emptied": { ...alone, budget: { write: 1, bad: 1, forget: 1, wipe: 1 } },
  "hop: a bad row, main restored": { ...alone, budget: { write: 1, bad: 1, forget: 1, markMain: 1, restoreMain: 1 } },
  "hop: full, a bad row": { ...rest, maxRows: 1, start: "empty", budget: { write: 2, bad: 1, remove: 1 } },
  // A bucket that runs the version before the feed for a while, and what it does then.
  "hop: earlier bucket": { ...rest, budget: { write: 1, remove: 1, earlier: 1, crash: 1 } },
  "hop: earlier bucket, forget": { ...rest, budget: { write: 1, forget: 1, earlier: 1, late: 1 } },
  "hop: earlier bucket, first fill": { ...rest, start: "new", budget: { write: 1, remove: 1, earlier: 1 } },
  "hop: earlier bucket, set back, emptied": { ...alone, budget: { write: 1, earlier: 1, markBucket: 1, restoreBucket: 1, wipe: 1 } },
  "hop: earlier bucket, version": { ...alone, versions: [2], budget: { write: 1, forget: 1, earlier: 1, version: 1 } },
  "hop: earlier bucket, main restored": { ...alone, budget: { write: 1, forget: 1, earlier: 1, restoreMain: 1 } },
  // "Not followed", from the `global:main` before.
  "hop: not followed, late": { ...alone, versions: [0, 1], budget: { version: 2, write: 2, remove: 1, forget: 1 } },
  "hop: not followed, bucket set back": { ...alone, versions: [0, 1], budget: { version: 2, write: 1, markBucket: 1, restoreBucket: 1 } },
  "hop: without the projection while it is empty": { ...alone, start: "empty", versions: [0, 1], budget: { version: 2, write: 1, remove: 1, crash: 1 } },
  "hop: full, bucket emptied": { ...pair, maxRows: 1, start: "new", budget: { wipe: 1 } },
};
const HOP_SEEDS: Record<HopBug, [job: string, breaks: RegExp]> = {
  "token-is-a-counter": ["hop: bucket set back", /^4:/],
  "token-of-the-feed-only": ["hop: bucket set back, first fill", /^4:/],
  "receipt-at-the-answer": ["hop: changes, crash", /^4:/],
  "receipt-takes-all": ["hop: changes, crash", /^4:/],
  "token-before-rows": ["hop: changes, crash", /^4:/],
  "over-without-check": ["hop: bucket emptied", /^4:/],
  "late-answer-applied": ["hop: forget, main restored", /^[24]:/],
  "restore-keeps-rows": ["hop: forget, main restored", /^2:/],
  "restore-keeps-tokens": ["hop: main restored", /^4:/],
  "version-keeps-rows": ["hop: versions", /^1:/],
  "version-not-looked-at": ["hop: versions", /^1:/],
  "told-once": ["hop: changes, crash", /^4:/],
  "limit-per-bucket": ["hop: full, two buckets", /^3:/],
  "full-refuses-changes": ["hop: full, one bucket", /^4:/],
  "refused-is-forgotten": ["hop: full, from nothing", /^4:/],
  "refused-holds-the-page": ["hop: full, from nothing", /cycle|progress/i],
  "forgotten-in-the-bucket": ["hop: forget", /^2:/],
  "forgotten-by-any-answer": ["hop: forget", /^2:/],
  "nobody-asks-again": ["hop: bucket emptied", /^4:/],
  "turn-never-moves-on": ["hop: one of two buckets emptied", /cycle|progress/i],
  "failed-lane-ignored": ["hop: bucket emptied, fail, crash", /^4:/],
  "overflow-in-silence": ["hop: long feed", /^4:/],
  "bad-row-fails-the-answer": ["hop: a bad row", /cycle|progress/i],
  "bad-row-in-silence": ["hop: a bad row", /^5:/],
  "earlier-version-leaves-no-entry": ["hop: earlier bucket", /^4:/],
  "late-no-drops-the-feed": ["hop: not followed, late", /^4:/],
  "empty-table-keeps-tokens": ["hop: without the projection while it is empty", /^4:/],
};

/** Its trace, without the states: what happened. */
const story = (e: Violation) => [e.property, ...e.trace.join("\n").split("\n").filter((l) => /^  (step|FAULT)/.test(l))].join("\n    ");

function holds(name: string): boolean {
  try {
    const s = name in HOP_JOBS ? runHop({ name, ...HOP_JOBS[name]! }, [], { budget: STATES }) : run({ name, ...JOBS[name]! }, [], { budget: STATES });
    console.log(`ok   ${name}: ${s.states} states, ${s.transitions} transitions, ${s.ms} ms`);
    return true;
  } catch (e) {
    if (!(e instanceof Violation || e instanceof BudgetExceeded)) throw e;
    console.log(`FAIL ${name}: ${e instanceof Violation ? story(e) : e.message}`);
    return false;
  }
}

function caught(bug: Bug | HopBug): boolean {
  const [name, breaks] = { ...SEEDS, ...HOP_SEEDS }[bug];
  try {
    if (bug in HOP_BUGS) runHop({ name, ...HOP_JOBS[name]! }, [bug as HopBug], { budget: STATES });
    else run({ name, ...JOBS[name]! }, [bug as Bug], { budget: STATES });
  } catch (e) {
    if (!(e instanceof Violation || e instanceof BudgetExceeded)) throw e;
    const ok = e instanceof Violation && breaks.test(e.property);
    console.log(`${ok ? "ok  " : "FAIL"} ${bug} [${name}]: ${ok ? e.property : e instanceof Violation ? story(e) : e.message}`);
    return ok;
  }
  console.log(`FAIL ${bug} [${name}]: not found (${{ ...BUGS, ...HOP_BUGS }[bug]})`);
  return false;
}

const t0 = performance.now();
// `2/3`: the second third, to run them side by side. Without it, all of them.
const [part, of] = ((globalThis as unknown as { process: { argv: string[] } }).process.argv[2] ?? "1/1").split("/").map(Number) as [number, number];
if (!(part >= 1 && part <= of)) throw new Error("job.ts [part/of]");
const jobs = [...Object.keys(JOBS), ...Object.keys(HOP_JOBS)];
const bugs = [...(Object.keys(BUGS) as Bug[]), ...(Object.keys(HOP_BUGS) as HopBug[])];
const all = [...jobs.map((j) => () => holds(j)), ...bugs.map((b) => () => caught(b))];
const results = all.filter((_, i) => i % of === part - 1).map((f) => f());
const ms = Math.round(performance.now() - t0);
const failed = results.filter((ok) => !ok).length;
console.log(`projection model: ${part}/${of} of ${jobs.length} jobs and ${bugs.length} seeded bugs, ${ms} ms${failed ? `, ${failed} failed` : ""}`);
if (ms > LIMIT_MS) console.error(`over ${LIMIT_MS} ms: split it rather than raise the limit`);
if (failed || ms > LIMIT_MS) (globalThis as unknown as { process: { exitCode?: number } }).process.exitCode = 1;
