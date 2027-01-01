// The simulation itself, on few seeds: CI's own row runs ten thousand, and looks for the planted bugs (`--faults`).
import { afterAll, beforeAll, expect, test } from "vitest";
import { buildCode } from "../src/build.ts";
import { FAULTS } from "../src/faults.ts";
import { programsOf, simulate, unhandled, type Outcome, type Programs } from "../src/scenario.ts";

let programs: Programs;
let earlyAck: Programs;
beforeAll(async () => {
  process.on("unhandledRejection", unhandled);
  programs = programsOf(await buildCode());
  // Keep the counterexample live. A change of scenario can otherwise turn the same seed into a passing but unrelated run.
  earlyAck = programsOf(await buildCode([{
    file: "client/src/client.ts",
    was: "conn.ack && !outstanding ? conn.gen : undefined",
    is: "conn.ack && !p.restored ? conn.gen : undefined",
  }]));
});

afterAll(() => { process.off("unhandledRejection", unhandled); });

test("a seed gives the same run each time, event by event", async () => {
  for (const seed of [1, 2, 3]) {
    const runs: Outcome[] = [];
    // (From one line: an error's stack is in the log.)
    while (runs.length < 2) runs.push(await simulate(seed, programs, true));
    const [a, b] = runs as [Outcome, Outcome];
    expect(a.log.length).toBeGreaterThan(20);
    expect(b.log).toEqual(a.log);
    expect(b.digest).toBe(a.digest);
  }
});

test("seeds differ, and find nothing", async () => {
  const digests = new Set<number>();
  for (let seed = 0; seed < 100; seed++) {
    const o = await simulate(seed, programs);
    expect(o.violation, `seed ${seed}`).toBeNull();
    digests.add(o.digest);
  }
  expect(digests.size).toBe(100);
});

test("a planted bug is found", async () => {
  const broken = programsOf(await buildCode(FAULTS["stale-resume"]!.planted));
  let found: string | null = null;
  for (let seed = 0; seed < 100 && !found; seed++) found = (await simulate(seed, broken)).violation;
  expect(found).toMatch(/never came to/);
});

test("a fault that no longer fits the code fails the build", async () => {
  await expect(buildCode([{ file: "runtime/src/shard.ts", was: "no such line", is: "" }])).rejects.toThrow(/0 times, not once/);
});


test("seed 7 detects a missing dedup check inside a single commit", async () => {
  const broken = programsOf(await buildCode(FAULTS["batch-dedup"]!.planted));
  expect((await simulate(7, broken)).violation).toMatch(/ran twice/);
});

test("seed 44 accepts a job published while an earlier read is returning", async () => {
  expect((await simulate(44, programs)).violation).toBeNull();
});

test.each([8277082, 8450547, 8647087, 8713529, 8805349])("seed %i keeps the outcome until old frames arrive (#1210)", async (seed) => {
  const result = await simulate(seed, programs);
  expect(result.counts["frame after its client left"]).toBeGreaterThan(0);
  expect((await simulate(seed, earlyAck)).violation).toMatch(/ran twice/);
  expect(result.violation).toBeNull();
});

test.each([8523338, 8920338])("seed %i drops buffered frames when the object crashes", async (seed) => {
  const result = await simulate(seed, programs);
  expect(result.counts["frame after its client left"] ?? 0).toBe(0);
  expect(result.violation).toBeNull();
});

test.each(["drop-pending", "drop-answer", "reject-valid", "late-job"])("seed 0 catches %s", async (name) => {
  const fault = FAULTS[name]!;
  const broken = programsOf(await buildCode(fault.planted));
  expect((await simulate(0, broken)).violation).toMatch(fault.symptom);
});

test.each([[8182656, 1], [10163354, 1], [10859931, 2]] as const)("seed %i keeps the expected alarm retries across unrelated restarts", async (seed, retries) => {
  const result = await simulate(seed, programs);
  expect(result.counts["alarm again"]).toBe(retries);
  expect(result.violation).toBeNull();
});
