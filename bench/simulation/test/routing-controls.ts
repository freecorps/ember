// Each fault compiles a different runtime. Keep the tests in separate
// Vitest forks so one process never holds all the compiled variants.
import { afterAll, beforeAll, expect, test } from "vitest";
import { buildCode } from "../src/build.ts";
import { FAULTS } from "../src/faults.ts";
import { programsOf, simulate, unhandled, type Programs } from "../src/scenario.ts";

export function routingControls(cases: [string, number][]) {
  let programs: Programs;
  beforeAll(async () => {
    process.on("unhandledRejection", unhandled);
    programs = programsOf(await buildCode());
  });
  afterAll(() => { process.off("unhandledRejection", unhandled); });

  test.each(cases)("seeded routing control %s", async (name, seed) => {
    const fault = FAULTS[name]!;
    const broken = programsOf(await buildCode(fault.planted));
    const witness = await simulate(seed, broken, true);
    expect(witness.violation).toMatch(fault.symptom);
    expect(await simulate(seed, broken, true)).toEqual(witness);
    expect((await simulate(seed, programs)).violation).toBeNull();
  });
}
