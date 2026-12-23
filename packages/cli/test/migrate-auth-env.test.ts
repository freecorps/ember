// `ember migrate convex` (#238, the review of #524): Better Auth's options that read the environment, wherever the read is.
// Both apps run (auth-apps.ts) with the same variables. A read that a module makes by itself has nothing in a Worker from
// before compatibility date 2025-04-01, so there ember/auth.config.ts refuses to load: no option is ever set from nothing.
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { both, type Files } from "./auth-apps.ts";
import { CONFIG, HTTP, ROOT } from "./better-auth-app.ts";

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const HEAD = 'import { createClient } from "@convex-dev/better-auth";\nimport { convex } from "@convex-dev/better-auth/plugins";\nimport { betterAuth } from "better-auth";\nimport { components } from "./_generated/api";\nexport const authComponent = createClient(components.betterAuth);\n';
const app = (before: string, shut: string, more: Files = {}): Files => ({
  "package.json": "{}",
  "convex/convex.config.ts": CONFIG,
  "convex/schema.ts": 'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n',
  "convex/http.ts": HTTP,
  "convex/auth.ts": `${before}${HEAD}export const createAuth = (ctx: any) => betterAuth({ database: authComponent.adapter(ctx), emailAndPassword: { enabled: true, disableSignUp: ${shut} }, plugins: [convex()] });\n`,
  ...more,
});
/** An app whose callback decides: nobody signs up when `shut`. */
const HOOK = (shut: string) => `false }, databaseHooks: { user: { create: { before: async (_user: any) => { if (${shut}) throw new Error("no"); } } }`;
/** Where the read is; `by`: a module makes it by itself. */
const READS: Array<[name: string, by: boolean, files: Files]> = [
  ["in the options", false, app("", 'process.env.CLOSED === "1"')],
  ["in a constant beside them", false, app('const shut = process.env.CLOSED === "1";\n', "shut")],
  ["in a constant that another needs", false, app("const raw = process.env.CLOSED;\nconst shut = raw === \"1\";\n", "shut")],
  ["in a function beside them", false, app('const shut = () => process.env.CLOSED === "1";\n', "shut()")],
  ["in a function that another calls", false, app('const raw = () => process.env.CLOSED;\nconst shut = () => raw() === "1";\n', "shut()")],
  ["in a constant that takes the environment apart", false, app('const { CLOSED } = process.env;\n', 'CLOSED === "1"')],
  ["in a constant beside them, by the `env` of _generated/server", true, app('import { env } from "./_generated/server";\nconst shut = env.CLOSED === "1";\n', "shut")],
  ["in the options, by the `env` of _generated/server", true, app('import { env } from "./_generated/server";\n', 'env.CLOSED === "1"')],
  ["in a function beside them, by the `env` of _generated/server", true, app('import { env } from "./_generated/server";\nconst shut = () => env.CLOSED === "1";\n', "shut()")],
  ["in a constant of another module", true, app('import { shut } from "./lib/settings";\n', "shut", { "convex/lib/settings.ts": 'export const shut = process.env.CLOSED === "1";\n' })],
  ["in a function of another module", true, app('import { shut } from "./lib/settings";\n', "shut()", { "convex/lib/settings.ts": 'export const shut = () => process.env.CLOSED === "1";\n' })],
  ["in another module, that a constant beside them calls", true, app('import { read } from "./lib/settings";\nconst shut = read() === "1";\n', "shut", { "convex/lib/settings.ts": "export const read = () => process.env.CLOSED;\n" })],
  ["in another module, that a function beside them calls", true, app('import { read } from "./lib/settings";\nfunction shut() { return read() === "1"; }\n', "shut()", { "convex/lib/settings.ts": "export const read = () => process.env.CLOSED;\n" })],
  ["in a module that another imports", true, app('import { shut } from "./lib/settings";\n', "shut()", { "convex/lib/settings.ts": 'import { read } from "./deep";\nexport const shut = () => read() === "1";\n', "convex/lib/deep.ts": "export const read = () => process.env.CLOSED;\n" })],
  ["in a module that another hands on", true, app('import { shut } from "./lib";\n'.replace("./lib", "./lib/all"), "shut", { "convex/lib/all.ts": 'export * from "./settings";\n', "convex/lib/settings.ts": 'export const shut = process.env.CLOSED === "1";\n' })],
  ["in another module, by a namespace", true, app('import * as settings from "./lib/settings";\n', "settings.shut", { "convex/lib/settings.ts": 'export const shut = process.env.CLOSED === "1";\n' })],
  ["in another module, by its `env` of _generated/server", true, app('import { shut } from "./lib/settings";\n', "shut", { "convex/lib/settings.ts": 'import { env } from "../_generated/server";\nexport const shut = env.CLOSED === "1";\n' })],
  ["in a module outside the functions folder", true, app('import { shut } from "../shared/settings";\n', "shut", { "shared/settings.ts": 'export const shut = process.env.CLOSED === "1";\n' })],
  ["in two places", true, app('import { read } from "./lib/settings";\nconst here = process.env.CLOSED;\n', 'read() === "1" && here === "1"', { "convex/lib/settings.ts": "export const read = () => process.env.CLOSED;\n" })],
  ["in a callback", false, app("", HOOK('process.env.CLOSED === "1"'))],
  ["in another module, that a callback calls", true, app('import { shut } from "./lib/settings";\n', HOOK("shut()"), { "convex/lib/settings.ts": 'export const shut = () => process.env.CLOSED === "1";\n' })],
  ["in another module, that a callback loads", true, app("", HOOK('(await import("./lib/settings")).shut'), { "convex/lib/settings.ts": 'export const shut = process.env.CLOSED === "1";\n' })],
];

describe("options that read the environment", () => {
  it.each(READS)("%s", async (name, by, files) => {
    const was: unknown[] = [];
    for (const env of [{ CLOSED: "1" }, {}] as Array<Record<string, string>>) {
      const r = (await both({ says: name, files }, env, `env-${name.replace(/\W+/g, "-")}-${Object.keys(env).length}`))!;
      was.push(r.original);
      expect(r.manual).toEqual([]);
      expect(r.converted, r.config).toEqual(r.original);
      const starved = await r.starved();
      if (by) expect(starved, r.config).toMatch(/needs "compatibilityDate" 2025-04-01 or later/);
      else expect(starved, r.config).toEqual(r.original);
    }
    // (The variable does decide.)
    expect(was[0]).not.toEqual(was[1]);
  });
});

describe("a variable that the app writes as it loads", () => {
  // Better Auth's options read it after that. `defineAuth` is given the variables as they were deployed.
  it.each([
    ["++", "(process.env as any).TRIES++;"],
    ["++ before it", "++process.env.TRIES!;"],
    ["an array taken apart", '[process.env.TRIES] = ["2"];'],
    ["an object taken apart", '({ to: process.env["TRIES"] } = { to: "2" });'],
    ["a loop", 'for (process.env.TRIES of ["2"]);'],
    ["an assignment", 'process.env.TRIES = "2";'],
    ["an assignment through a cast", '(process.env.TRIES as any) = "2";'],
    ["Object.assign", 'Object.assign(process.env, { TRIES: "2" });'],
    ["a default", 'delete process.env.TRIES; process.env.TRIES ??= "2";'],
    ["a constant that holds the environment", 'const all = process.env as any; all.TRIES = "2";'],
  ])("closes: %s", async (name, write) => {
    const inModule = app('import { on } from "./lib/count";\n', 'on && process.env.TRIES == "2"', { "convex/lib/count.ts": `${write}\nexport const on = true;\n` });
    const other = app("", 'process.env.TRIES == "2"', { "convex/setup.ts": `${write}\nexport {};\n`, "convex/http.ts": `import "./setup";\n${HTTP}` });
    for (const [where, files] of [["module", inModule], ["another module", other], ["beside", app(`${write}\n`, 'process.env.TRIES == "2"')]] as Array<[string, Files]>) {
      const r = (await both({ says: name, files }, { TRIES: "1" }, `env-write-${where.length}-${name.replace(/\W+/g, "-")}-${write.length}`))!;
      // The app let nobody sign up.
      expect(r.original, where).toMatchObject({ emailAndPassword: { disableSignUp: true } });
      expect(r.converted, `${where}\n${r.config}`).toBe("closed");
      expect(r.manual.length, where).toBeGreaterThan(0);
    }
  });
  it("negative: a variable the options do not read, and what only reads", async () => {
    for (const [n, before] of ['process.env.TZ = "UTC";\n', "const copy = { ...process.env };\ncopy.TRIES = \"2\";\n", "const all = Object.assign({}, process.env);\nvoid all;\n"].entries()) {
      const r = (await both({ says: before, files: app(before, 'process.env.TRIES == "2"') }, { TRIES: "1" }, `env-kept-${n}`))!;
      expect(r.manual, before).toEqual([]);
      expect(r.converted, before).toEqual(r.original);
    }
  });
});
