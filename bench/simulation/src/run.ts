// The runner: `bun run sim [--seeds 10000] [--from 0]` runs a range of seeds over the machine's cores; `--seed 42` runs one and prints
// its trace; `--faults [name,...]` finds the first seed that catches each planted bug; `--json file` keeps the summary.
import { fork } from "node:child_process";
import { writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildCode } from "./build.ts";
import { confirmWitness, faultSearch, workerSlot } from "./fault-search.ts";
import { FAULTS } from "./faults.ts";
import { programsOf, simulate, unhandled, type Programs } from "./scenario.ts";

interface Task {
  from: number;
  to: number;
  fault?: string | undefined;
  confirm?: string;
}
interface Done {
  seeds: number;
  events: number;
  ops: number;
  counts: Record<string, number>;
  bad: Array<{ seed: number; violation: string }>;
}

/** Seeds that a process takes at once. */
const CHUNK = 50;
/** Of so many seeds one runs twice: the second run has to be the same. */
const TWICE = 50;
/** A seed takes some ms. One that is still running after this never gives its process back: a loop inside one turn. */
const STUCK_MS = 60_000;

const programs = async (fault?: string): Promise<Programs> => {
  if (fault && !Object.hasOwn(FAULTS, fault)) throw new Error(`no such fault: ${fault} (there are ${Object.keys(FAULTS).join(", ")})`);
  const f = fault ? FAULTS[fault]! : undefined;
  return { ...programsOf(await buildCode(f?.planted)), noOutputGate: f?.noOutputGate ?? false, reconnectFault: f?.reconnectFault };
};

async function child(): Promise<void> {
  // Keep only the current bundle when a worker switches faults.
  let built: { key: string; programs: Programs } | undefined;
  async function run({ from, to, fault, confirm }: Task) {
    if (confirm !== undefined) {
      if (!fault || to !== from + 1) throw new Error("Expected one fault witness");
      process.send!(from);
      await confirmWitness(fault, { seed: from, violation: confirm }, FAULTS[fault]!.symptom,
        async (seed, name) => (await simulate(seed, await programs(name))).violation);
      process.send!("confirmed");
      return;
    }
    const key = fault ?? "";
    if (built?.key !== key) built = { key, programs: await programs(fault) };
    const p = built.programs;
    const done: Done = { seeds: 0, events: 0, ops: 0, counts: {}, bad: [] };
    for (let seed = from; seed < to; seed++) {
      process.send!(seed);
      const o = await simulate(seed, p);
      done.seeds++;
      done.events += o.events;
      done.ops += o.ops;
      for (const [k, n] of Object.entries(o.counts)) done.counts[k] = (done.counts[k] ?? 0) + n;
      if (o.violation) done.bad.push({ seed, violation: o.violation });
      else if (seed % TWICE === 0) {
        const replay = await simulate(seed, p);
        if (replay.violation || replay.digest !== o.digest)
          done.bad.push({ seed, violation: replay.violation ?? "two runs of this seed differ: something in it is not simulated" });
      }
      if (done.bad.length) break;
    }
    process.send!(done);
  }
  process.on("message", (task: Task) => void run(task).catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  }));
  process.send!("ready");
}

/** Gives `next()` to the children until it has none, and `took` what each gave. A child that dies fails the run. */
async function spread<T extends Task>(jobs: number, next: () => T | null, took: (t: T, d: Done) => void): Promise<void> {
  const slot = () => workerSlot(next, (first, more) => new Promise<void>((resolve, reject) => {
    const p = fork(fileURLToPath(import.meta.url), ["--child"], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
    let at = -1;
    let task: T | null = first;
    let watch: NodeJS.Timeout | undefined;
    p.on("message", (m: Done | "ready" | "confirmed" | number) => {
      clearTimeout(watch);
      if (typeof m === "number") {
        at = m;
        watch = setTimeout(() => {
          console.error(`simulation watchdog: seed ${at} reached ${STUCK_MS} ms, stopping worker ${p.pid}`);
          p.kill("SIGKILL");
        }, STUCK_MS);
        return;
      }
      if (m === "ready") return p.send(task!);
      if (!task || (m === "confirmed") !== (task.confirm !== undefined))
        throw new Error("Unexpected simulation worker reply");
      if (m !== "confirmed") took(task, m);
      at = -1;
      task = more();
      if (task) p.send(task);
      else p.disconnect();
    });
    p.on("error", reject);
    p.on("exit", (code, signal) => {
      clearTimeout(watch);
      if (!task && code === 0) return resolve();
      const where = at < 0 ? "before starting a seed" : `at seed ${at}`;
      reject(new Error(`simulation worker died (${signal ?? code}) ${where}${task?.fault ? " for " + task.fault : ""}`));
    });
  }));
  await Promise.all(Array.from({ length: jobs }, slot));
}

async function main(): Promise<void> {
  const { values: o } = parseArgs({
    options: { seeds: { type: "string", default: "1000" }, from: { type: "string", default: "0" }, seed: { type: "string" }, faults: { type: "string" }, fault: { type: "string" }, jobs: { type: "string" }, json: { type: "string" } },
    // (`--faults` alone is all of them.)
    args: process.argv.slice(2).flatMap((a, i, all) => (a === "--faults" && (all[i + 1] ?? "--").startsWith("--") ? ["--faults", Object.keys(FAULTS).join()] : [a])),
  });
  const from = Number(o.from);
  const seeds = Number(o.seeds);
  // On a desk, somebody works beside it.
  const jobs = Number(o.jobs ?? (process.env.CI ? availableParallelism() : Math.max(1, availableParallelism() - 3)));
  const start = Number(o.seed ?? o.from);
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(seeds) || seeds < 1 ||
      start + (o.seed === undefined ? seeds : 1) > 2 ** 32 || !Number.isSafeInteger(jobs) || jobs < 1)
    throw new Error("Expected a nonempty range of 32-bit seeds and at least one worker");
  if (o.fault !== undefined && (o.seed === undefined || !o.fault)) throw new Error("Use --fault NAME with --seed N");
  if (o.faults !== undefined && (o.seed !== undefined || o.faults.split(",").some((n) => !Object.hasOwn(FAULTS, n))))
    throw new Error("Use --faults with known fault names and without --seed");
  const began = performance.now();
  const took = () => `${((performance.now() - began) / 1000).toFixed(1)} s`;

  if (o.seed !== undefined) {
    const r = await simulate(Number(o.seed), await programs(o.fault), true);
    console.log(r.log.join("\n"));
    console.log(r.violation ?? "nothing wrong");
    process.exitCode = r.violation ? 1 : 0;
    return;
  }

  if (o.faults) {
    const search = faultSearch(o.faults.split(","), from, seeds, CHUNK);
    await spread(jobs, search.next, search.took);
    // Use a separate pool. The parent retains only witness data and never
    // compiles the entire catalogue of faulty bundles into its own heap.
    const checks = search.searches.flatMap(({ fault, first }) => first
      ? [{ fault, from: first.seed, to: first.seed + 1, confirm: first.violation }] : []);
    let index = 0;
    await spread(jobs, () => checks[index++] ?? null, () => { throw new Error("Expected a confirmation"); });
    for (const { fault, first: f } of search.searches) {
      console.log(f ? `${fault}: found at seed ${f.seed}\n    ${f.violation.split("\n").slice(0, 4).join("\n    ").slice(0, 700)}` : `${fault}: NOT FOUND in ${seeds} seeds`);
      if (!f) process.exitCode = 1;
    }
    console.log(took());
    return;
  }

  const all: Done = { seeds: 0, events: 0, ops: 0, counts: {}, bad: [] };
  let at = from;
  await spread(
    jobs,
    // Stop giving out work after the first failure.
    () => (at >= from + seeds || all.bad.length > 0 ? null : { from: at, to: Math.min((at += CHUNK), from + seeds) }),
    (_t, d) => {
      all.seeds += d.seeds;
      all.events += d.events;
      all.ops += d.ops;
      for (const [k, n] of Object.entries(d.counts)) all.counts[k] = (all.counts[k] ?? 0) + n;
      for (const b of d.bad) {
        all.bad.push(b);
        console.log(`seed ${b.seed}: ${b.violation}\n  again, with its trace: bun run sim --seed ${b.seed} (in bench/simulation)\n`);
      }
    },
  );
  all.bad.sort((a, b) => a.seed - b.seed);
  console.log(`${all.seeds} seeds from ${from}, ${all.ops} operations, ${all.events} events, ${all.bad.length} with something wrong; ${took()} in ${jobs} processes`);
  console.log(Object.entries(all.counts).sort().map(([k, n]) => `  ${k}: ${n}`).join("\n"));
  if (o.json) writeFileSync(o.json, `${JSON.stringify({ from, ...all }, null, 2)}\n`);
  if (all.bad.length || all.seeds !== seeds) process.exitCode = 1;
}

// Attribute rejections to the active seed in every process, including single-seed traces.
process.on("unhandledRejection", unhandled);
await (process.argv.includes("--child") ? child() : main());
