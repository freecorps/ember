// `ember migrate convex` on Better Auth (#238): each thing that touches an option in the generated apps (auth-apps.ts), by
// itself against a plain literal, in modules that both apps load, so nothing else in the app closes it for the rule that
// sees that one. The option is where Better Auth's options are, so ember/auth.config.ts has a copy of it.
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { both, BUILT, compose, HOSTILE_WAYS, PLUGINS, READS, TOUCHES } from "./auth-apps.ts";
import { ROOT } from "./better-auth-app.ts";

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const ENV = { CLOSED: "0", ORIGIN: "https://a.test" };
/** Nothing in it but what a test names is any but plain. */
const ALONE = { built: "literal", touch: "", rule: "none", home: "convex/auth.ts", place: "here", by: "here", loads: "import", way: "direct", route: "registerRoutes", kept: "", plugins: "none", declared: "a query" };
type Choices = Partial<typeof ALONE>;
let seq = 0;
const ran = async (set: Choices, env: Record<string, string> = ENV) => (await both(compose(0, { ...ALONE, ...set }), env, `t${seq++}`))!;
const closes = async (set: Choices, env?: Record<string, string>) => {
  const { converted, manual, original, config } = await ran(set, env);
  if (converted === "closed") return expect(manual.length).toBeGreaterThan(0);
  expect(converted, config).toEqual(original);
};
const carries = async (set: Choices, env?: Record<string, string>) => {
  const { converted, manual, original, config } = await ran(set, env);
  expect(converted, `${config}\n${manual.join("\n")}`).toEqual(original);
};
/** Beside the option, or in a module of functions that the routes load too. */
const WHERE: Choices[] = [{ by: "here" }, { by: "convex/setup.ts", loads: "http" }];

describe("one thing at a time, against a plain literal", () => {
  it.each(TOUCHES)("closes, or is the same: %s", async (touch) => {
    for (const where of WHERE) await closes({ touch, ...where });
  });
  it.each([...new Set(READS)].filter(Boolean))("carried: %s", async (touch) => {
    await carries({ touch });
  });
  it.each(Object.keys(BUILT))("the option as %s", async (built) => {
    for (const CLOSED of /CLOSED/.test(BUILT[built]!) ? ["0", "1"] : ["0"]) await closes({ built }, { ...ENV, CLOSED });
  });
  it.each(HOSTILE_WAYS)("the way there: %s", async (way) => {
    for (const OPEN of ["0", "1"]) await closes({ way }, { ...ENV, OPEN });
  });
  it.each(Object.keys(PLUGINS))("plugins with %s: carried", async (plugins) => {
    await carries({ plugins });
  });
});
