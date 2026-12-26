// `ember migrate convex` (#238): the cases of migrate-started.test.ts, converted, and the codemod run again on what it wrote: what the
// first run left as it was, for a Promise that is not awaited where it is made, stays so.
import { expect, it } from "vitest";
import { migrateFiles } from "./migrate-oracle.ts";
import { cased, CASES, fnOf, ignoreRejections, STATE } from "./migrate-started-cases.ts";

ignoreRejections();

it.each(Object.entries(CASES))("the codemod changes nothing when it runs again on what it wrote: %s", (_, cases) => {
  const left: string[] = [];
  for (const [n, c] of Object.entries(cases)) {
    const source = cased(fnOf("f0", c));
    const first = migrateFiles({ "b.ts": source, ...STATE });
    const again = migrateFiles({ "b.ts": first.outputs["b.ts"] ?? source, ...STATE });
    if (Object.keys(again.outputs).some((f) => f !== "ember.config.ts")) left.push(n);
  }
  expect(left).toEqual([]);
}, 240_000);
