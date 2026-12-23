// `ember migrate convex` on Better Auth (#238): one property over generated apps (auth-apps.ts), in place of a list of cases.
// What the converted app gives Better Auth is what the original gave it, or the app is closed: a manual item, and a `todo()`
// that makes `ember deploy` refuse.
import { rmSync } from "node:fs";
import { posix } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { both, BUILT, compose, HOSTILE_WAYS, PLUGINS, READS, RULE, TOUCHES } from "./auth-apps.ts";
import { ROOT } from "./better-auth-app.ts";

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

/** A run of many more, by hand, starts at another seed: `EMBER_PROPERTY=1000-3000`. */
const [FIRST, LAST] = (process.env.EMBER_PROPERTY ?? "0-120").split("-").map(Number) as [number, number];
const PARTS = 4;
describe("the converted app gives Better Auth what the original gave it, or is closed", () => {
  it.each(Array.from({ length: PARTS }, (_, i) => i))("generated apps, part %i", async (part) => {
    let same = 0;
    for (let seed = FIRST + part; seed < LAST; seed += PARTS) {
      const app = compose(seed);
      const show = () => `${app.says}\n${Object.entries(app.files).filter(([f]) => !/config\.ts|schema|package/.test(f)).map(([f, t]) => `// ${f}\n${t}`).join("\n")}`;
      const env = { CLOSED: "0", ORIGIN: "https://a.test", ...(seed % 2 ? { OPEN: "1" } : {}) };
      const ran = await both(app, env, `p${seed}`);
      if (!ran) continue;
      const { original, converted, manual, config } = ran;
      if (converted === "closed") {
        expect(manual.length, `closed, with no manual item: ${show()}`).toBeGreaterThan(0);
        expect(app.plain, `only read, and refused: ${show()}\n${manual.join("\n")}`).toBe(false);
      } else {
        expect(converted, `${show()}\n// auth.config.ts\n${config}`).toEqual(original);
        same++;
      }
    }
    expect(same, "apps that convert").toBeGreaterThan((LAST - FIRST) / PARTS / 8);
  }, 600_000);

  // What only the callbacks use: changed by a module that both apps load, only the original, or only Ember.
  it.each(Object.keys(RULE).filter((x) => x !== "none"))("%s, by whichever app loads the module that changes it", async (rule) => {
    const LOADS = [["convex/setup.ts", "import", "nothing"], ["convex/setup.ts", "http", "a query"], ["convex/_lib/setup.ts", "named", "nothing"], ["convex/setup.ts", "test", "a query"], ["convex/setup.ts", "gone", "a query"], ["convex/setup.ts", "gone", "an action"], ["convex/setup.ts", "gone", "an action of a builder of its own"]] as const;
    for (const [by, loads, declared] of LOADS) {
      const app = compose(0, { rule, by, loads, declared, way: "direct" }); // (seed 0: nothing else is hostile)
      const { original, converted, manual, config } = (await both(app, { CLOSED: "0", ORIGIN: "https://a.test" }, `w${posix.basename(by)}${loads}`))!;
      if (converted === "closed") expect(manual.length, app.says).toBeGreaterThan(0);
      else expect(converted, `${app.says}\n${config}`).toEqual(original);
    }
  });

  it("the generator reaches every shape", () => {
    const seen = Array.from({ length: 120 }, (_, seed) => compose(seed).says).join("\n");
    for (const x of [...Object.keys(BUILT), ...Object.keys(RULE), ...Object.keys(PLUGINS), ...HOSTILE_WAYS, "a wrapper", "a query", "an action", "an action of a builder of its own", "a module loaded as it runs", "gone", "in an if", "in a function", "in a loop", "in a loop over nothing", "a client", "a plain object"]) expect(seen.includes(JSON.stringify(x)), x).toBe(true);
    for (const x of [...TOUCHES, ...READS]) expect(seen.includes(`"touch":${JSON.stringify(x)}`), x).toBe(true);
  });
});
