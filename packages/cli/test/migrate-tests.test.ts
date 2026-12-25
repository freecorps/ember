// The tests of the functions (#242): `ember migrate convex` converts those in the functions folder, and `ember migrate
// convex-client` those beside it. The gym (fixtures/convex-gym) is a suite that passes on `convex-test` 0.0.76 as it is; here
// it is converted, and passes on Ember with nothing changed but what it imports, loads and installs.
import { execFile, execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateClient } from "../src/migrate-client/index.ts";
import { migrateConvex, type MigrateResult, verifyMigration } from "../src/migrate/index.ts";
import { COMPONENT_ENTRIES } from "../src/migrate/component-entries.ts";
import { exportsOf, testFiles, testPackage } from "../src/migrate/test-files.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `migrate-tests-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));
const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const COMPILER: ts.CompilerOptions = { customConditions: ["@freecorps/ember-source"], types: ["node"] };
/** `vite/client`, as far as a test names it (Vite is no dependency of this package). */
const VITE = "interface ImportMeta { glob(pattern: string | string[]): Record<string, () => Promise<unknown>> }\n";

const put = (dir: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
};
/** What a project has around its folders: Vite's types, and Vitest's config. */
const PROJECT = {
  "node_modules/vite/package.json": '{ "name": "vite", "version": "0.0.0" }',
  "node_modules/vite/client.d.ts": VITE,
  "vitest.config.ts": `import { defineConfig } from "vitest/config";\nimport { sourceResolve } from ${JSON.stringify(join(REPO, "vitest.shared.mjs"))};\nexport default defineConfig({ ...sourceResolve, test: { include: ["ember/**/*.test.ts", "tests/**/*.test.ts"], maxWorkers: 1 } });\n`,
};
/** Runs a project's own tests; how many passed. */
async function runSuite(dir: string, config = "vitest.config.ts"): Promise<{ passed: number; failed: string[] }> {
  const bin = join(REPO, "node_modules/vitest/vitest.mjs");
  const { stdout } = await promisify(execFile)(process.execPath, [bin, "run", "--root", dir, "--config", config, "--reporter=json"], { cwd: dir, maxBuffer: 2 ** 26, env: { ...process.env, VITEST: undefined, VITEST_POOL_ID: undefined, VITEST_WORKER_ID: undefined } }).catch((e: { stdout: string }) => e);
  const r = JSON.parse(stdout.slice(stdout.indexOf("{"))) as { numPassedTests: number; testResults: Array<{ name: string; message: string; status: string; assertionResults: Array<{ status: string; fullName: string; failureMessages: string[] }> }> };
  return {
    passed: r.numPassedTests,
    failed: r.testResults.flatMap((f) => [...(f.message ? [`${f.name}: ${f.message}`] : []), ...f.assertionResults.filter((a) => a.status !== "passed").map((a) => `${a.fullName}: ${a.failureMessages.join("\n")}`)]),
  };
}
/** The lines that two texts do not share, without imports. */
function changed(before: string, after: string): string[] {
  const lines = (s: string) => s.split("\n").filter((l) => l && !/^import .* from ".*";$/.test(l));
  const [was, is] = [lines(before), lines(after)];
  return [...was.filter((l) => !is.includes(l)).map((l) => `- ${l.trim()}`), ...is.filter((l) => !was.includes(l)).map((l) => `+ ${l.trim()}`)];
}
const typeErrors = (dir: string, files: string[]) => {
  const program = ts.createProgram(files.map((f) => join(dir, f)), { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, skipLibCheck: true, allowImportingTsExtensions: true, noUnusedLocals: true, lib: ["lib.es2023.d.ts", "lib.dom.d.ts"], ...COMPILER });
  return files.flatMap((f) => ts.getPreEmitDiagnostics(program, program.getSourceFile(join(dir, f))).map((d) => `${f}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`));
};

describe("the gym", () => {
  const FIXTURE = fileURLToPath(new URL("./fixtures/convex-gym", import.meta.url));
  const dir = join(root, "gym");
  const OUTSIDE = "tests/functions/members.test.ts";
  /** Its harness is a helper beside it, which it knows by an alias of `vitest.config.ts`; `seats.test.ts` has the helper by its path. */
  const ALIASED = "tests/functions/passes.test.ts";
  const HELPERS = ["tests/helpers/gym.ts", "tests/helpers/rows.ts"];
  let r: MigrateResult;
  let client: ReturnType<typeof migrateClient>;
  let diagnostics: string[];
  beforeAll(async () => {
    cpSync(FIXTURE, dir, { recursive: true });
    // (With the packages of this repository from their sources. `vitest.config.ts` is the gym's own, with an alias that no tsconfig has.)
    put(dir, { ...PROJECT, "vitest.config.ts": was("vitest.config.ts"), "run.config.ts": `import { mergeConfig } from "vitest/config";\nimport { sourceResolve } from ${JSON.stringify(join(REPO, "vitest.shared.mjs"))};\nimport own from "./vitest.config";\nexport default mergeConfig(own, { ...sourceResolve, test: { maxWorkers: 1 } });\n` });
    // (The files below TMP are ignored by the repository's git, and the client's command asks git which there are.)
    execFileSync("git", ["init", "-q"], { cwd: dir });
    r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
    const v = await verifyMigration(join(dir, "ember"), { root: dir, compilerOptions: { ...COMPILER, noUnusedLocals: true } });
    diagnostics = [v.codegenError ?? [], v.codegenWarnings, v.diagnostics].flat();
    client = migrateClient({ cwd: dir, src: ["tests", "vitest.config.ts"], force: true });
  });
  const was = (f: string) => readFileSync(join(FIXTURE, f), "utf8");
  const is = (f: string) => readFileSync(join(dir, f), "utf8");

  it("needs no decision, and says where the README has what differs", () => {
    const items = [...r.findings, ...client.findings].filter((f) => /test/.test(f.file) || f.severity === "manual");
    expect(items.map((f) => `${f.file}:${f.line} ${f.severity} ${f.code}`)).toEqual([
      "test.setup.ts:6 review convex-test",
      "test.setup.ts:8 review auth-test",
      `${OUTSIDE}:3 review convex-test`,
      `${OUTSIDE}:8 review auth-test`,
      "tests/helpers/gym.ts:4 review convex-test",
      "tests/helpers/gym.ts:8 review auth-test",
      "tests/helpers/rows.ts:1 review convex-test",
      // (Which tests are run: its alias leads to Ember's folder, and what the project is called is only a name.)
      "vitest.config.ts:11 manual config",
    ]);
    expect(r.report).toContain("t.registerComponent → register(t)");
  });

  it("nothing of the suite changes but its imports, its globs and the install of Better Auth", () => {
    expect(changed(was("convex/classes.test.ts"), is("ember/classes.test.ts"))).toEqual([
      '- for await (const c of ctx.db.query("classes")) await ctx.db.delete(c._id);',
      '+ for await (const c of ctx.db.query("classes").collect()) await ctx.db.delete(c._id);',
    ]);
    expect(changed(was("convex/test.setup.ts"), is("ember/test.setup.ts"))).toEqual([
      '- const authModules = import.meta.glob("./betterAuth/**/*.ts");',
      '- t.registerComponent("betterAuth", authSchema, authModules);',
      "+ registerAuth(t);",
    ]);
    expect(changed(was(OUTSIDE), is(OUTSIDE))).toEqual([
      '- const modules = import.meta.glob("../../convex/**/*.ts");',
      '- t.registerComponent("betterAuth", authSchema, import.meta.glob("../../convex/betterAuth/**/*.ts"));',
      '+ const modules = import.meta.glob("../../ember/**/*.ts");',
      "+ registerAuth(t);",
    ]);
    expect(changed(was("tests/helpers/gym.ts"), is("tests/helpers/gym.ts"))).toEqual([
      '- const modules = import.meta.glob(["../../convex/**/*.ts", "!../../convex/auth.config.ts", "!../../convex/convex.config.ts"]);',
      '- const authModules = import.meta.glob("../../convex/betterAuth/**/*.ts");',
      '- t.registerComponent("betterAuth", authSchema, authModules);',
      '+ const modules = import.meta.glob(["../../ember/**/*.ts"]);',
      "+ registerAuth(t);",
    ]);
    for (const f of [ALIASED, "tests/functions/seats.test.ts", "tests/helpers/rows.ts"]) expect(changed(was(f), is(f))).toEqual([]);
    expect(is(ALIASED).split("\n").slice(0, 4)).toEqual([
      'import { api } from "../../ember/_generated/api";',
      'import { isFull } from "../../ember/lib/seats";',
      'import { openGym } from "@helpers/gym";',
      'import { AppError as ConvexError } from "@freecorps/ember-server";',
    ]);
    for (const f of ["ember/classes.test.ts", "ember/test.setup.ts", OUTSIDE, ALIASED, ...HELPERS]) expect(is(f)).not.toMatch(/["'](convex|@convex-dev)|convex\//);
  });

  it("the packages that the tests import are added", () => {
    expect(client.packages).toEqual([{ file: "package.json", added: ["auth", "rate-limit", "runtime", "server", "testing", "workpool"].map((p) => `@freecorps/ember-${p}`) }]);
  });

  it("type-checks", () => {
    expect(diagnostics).toEqual([]);
    expect(typeErrors(dir, [OUTSIDE, "tests/functions/seats.test.ts", ...HELPERS])).toEqual([]);
  });

  it("passes on Ember", async () => {
    expect(is("vitest.config.ts")).toContain('new URL("./ember", import.meta.url)');
    // What the item of its config asks for.
    put(dir, { "vitest.config.ts": is("vitest.config.ts").replace('"convex/**', '"ember/**') });
    expect(await runSuite(dir, "run.config.ts")).toEqual({ passed: 13, failed: [] });
  });
});

const BETTER_AUTH = {
  "convex.config.ts": 'import { defineApp } from "convex/server";\nimport betterAuth from "@convex-dev/better-auth/convex.config";\nconst app = defineApp();\napp.use(betterAuth);\nexport default app;\n',
  "auth.ts": `import { createClient, type AuthFunctions, type GenericCtx } from "@convex-dev/better-auth";
import { convex } from "@convex-dev/better-auth/plugins";
import { betterAuth } from "better-auth";
import { components, internal } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import authConfig from "./auth.config";
const authFunctions: AuthFunctions = internal.auth;
export const authComponent = createClient<DataModel>(components.betterAuth, {
  authFunctions,
  triggers: { user: { onCreate: async (ctx, user) => { await ctx.db.insert("visits", { who: user.name }); } } },
});
export const { onCreate, onUpdate, onDelete } = authComponent.triggersApi();
export const createAuth = (ctx: GenericCtx<DataModel>) => betterAuth({ database: authComponent.adapter(ctx), emailAndPassword: { enabled: true }, plugins: [convex({ authConfig })] });
`,
  "auth.config.ts": 'import { getAuthConfigProvider } from "@convex-dev/better-auth/auth-config";\nexport default { providers: [getAuthConfigProvider()] };\n',
  "http.ts": 'import { httpRouter } from "convex/server";\nimport { authComponent, createAuth } from "./auth";\nconst http = httpRouter();\nauthComponent.registerRoutes(http, createAuth);\nexport default http;\n',
};
const SCHEMA = 'import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ visits: defineTable({ who: v.string() }) });\n';

it("the packaged Better Auth: its own /test", async () => {
  const dir = join(root, "packaged");
  put(dir, {
    ...PROJECT,
    ...Object.fromEntries(Object.entries({ ...BETTER_AUTH, "schema.ts": SCHEMA }).map(([f, text]) => [`convex/${f}`, text])),
    "convex/visits.ts": 'import { v } from "convex/values";\nimport { mutation } from "./_generated/server";\nexport const enter = mutation({ args: { who: v.string() }, handler: async (ctx, args) => await ctx.db.insert("visits", args) });\n',
    "convex/visits.test.ts": `/// <reference types="vite/client" />
import { register } from "@convex-dev/better-auth/test";
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { api, components } from "./_generated/api";
import schema from "./schema";

test("a visitor with an account", async () => {
  const t = convexTest(schema, import.meta.glob("./**/*.*s"));
  register(t);
  const { adapter } = components.betterAuth;
  const user = await t.mutation(adapter.create, { input: { model: "user", data: { name: "Ana", email: "ana@gym.test", emailVerified: true, createdAt: 1, updatedAt: 1 } } });
  await t.withIdentity({ subject: user._id }).mutation(api.visits.enter, { who: "Ana" });
  expect(await t.query(adapter.findOne, { model: "user", where: [{ field: "email", value: "ana@gym.test" }] })).toMatchObject({ name: "Ana" });
  expect(await t.run(async (ctx) => (await ctx.db.query("visits").collect()).length)).toBe(1);
});
`,
  });
  const r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
  expect(r.findings.filter((f) => f.file.includes("test")).map((f) => `${f.file} ${f.severity} ${f.code}`)).toEqual(["visits.test.ts review convex-test"]);
  const v = await verifyMigration(join(dir, "ember"), { root: dir, compilerOptions: COMPILER });
  expect([v.codegenError, v.diagnostics]).toEqual([undefined, []]);
  expect(await runSuite(dir)).toEqual({ passed: 1, failed: [] });
});

let n = 0;
/** Converts an app with one test: what became of it, and its items. */
function one(test: string, files: Record<string, string> = {}, name = "a.test.ts") {
  const dir = join(root, `one${n++}`, "convex");
  put(dir, { "schema.ts": SCHEMA, [name]: test, ...files });
  const r = migrateConvex({ src: dir, dryRun: true });
  const own = r.findings.filter((f) => f.file === name && f.code !== "convex-test");
  return { r, out: r.outputs[name], items: own.map((f) => `${f.line} ${f.severity} ${f.code}`), messages: own.map((f) => f.message) };
}

describe("the /test of a component", () => {
  it("of each package that has an entry, and of Better Auth", () => {
    for (const from of [...Object.keys(COMPONENT_ENTRIES), "@convex-dev/better-auth"]) {
      const { exports } = JSON.parse(readFileSync(join(REPO, "packages", testPackage(from)!.replace("@freecorps/ember-", ""), "package.json"), "utf8")) as { exports: Record<string, unknown> };
      expect(exports["./test"], from).toBeDefined();
      const { out, items } = one(`import x, { register as add } from "${from}/test";\nadd(t);\nx.register(t);\n`);
      expect(out).toBe(`import x, { register as add } from "${testPackage(from)}/test";\nadd(t);\nx.register(t);\n`);
      expect(items).toEqual([]);
    }
  });

  it("a name that it lacks, and a component with no counterpart, are left with an item", () => {
    const { out, items } = one('import { register, seed } from "@convex-dev/workpool/test";\nimport crons from "@convex-dev/crons/test";\nregister(t, seed);\ncrons.register(t);\n');
    expect(out).toBe('import { register } from "@freecorps/ember-workpool/test";\nimport { seed } from "@convex-dev/workpool/test";\nimport crons from "@convex-dev/crons/test";\nregister(t, seed);\ncrons.register(t);\n');
    expect(items).toEqual(["1 manual convex-component", "2 manual convex-component"]);
  });

  it("a function of a component that Ember's lacks has an item, by the name that the app installs it by", () => {
    const { items, messages } = one(
      'import { components } from "./_generated/api";\nawait t.query(components.agent.threads.getThread, {});\nawait t.query(components.agent.threads.searchThreadTitles, {});\nawait t.mutation(components.writer.gone.add, {});\nawait t.query(components.shop.items.list, {});\ncreateThread(ctx, components.agent, {});\n',
      { "convex.config.ts": 'import { defineApp } from "convex/server";\nimport agent from "@convex-dev/agent/convex.config";\nconst app = defineApp();\napp.use(agent);\napp.use(agent, { name: "writer" });\nexport default app;\n' },
    );
    expect(items).toEqual(["3 manual convex-component", "4 manual convex-component"]);
    expect(messages[0]).toContain("`components.agent.threads.searchThreadTitles`: the component of @freecorps/ember-agent/convex has no such function");
  });
});

describe("t.registerComponent", () => {
  const LOCAL = {
    ...BETTER_AUTH,
    "convex.config.ts": 'import { defineApp } from "convex/server";\nimport betterAuth from "./auth/convex.config";\nimport lockers from "./lockers/convex.config";\nconst app = defineApp();\napp.use(betterAuth, { name: "accounts" });\napp.use(lockers);\nexport default app;\n',
    "auth/convex.config.ts": 'import { defineComponent } from "convex/server";\nexport default defineComponent("betterAuth");\n',
    "auth/schema.ts": 'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n',
    "auth/adapter.ts": 'import { createApi } from "@convex-dev/better-auth";\nexport const { create } = createApi({} as any, {} as any);\n',
    "lockers/convex.config.ts": 'import { defineComponent } from "convex/server";\nexport default defineComponent("lockers");\n',
    "lockers/schema.ts": 'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n',
  };
  const HEAD = 'import { convexTest } from "convex-test";\nimport schema from "./schema";\n';
  const NOW = 'import { convexTest } from "@freecorps/ember-testing/convex-test";\nimport schema from "./schema";\n';

  it("Better Auth's own folder, under the name that the app has it by", () => {
    const { out, items } = one(
      `${HEAD}import accounts from "./auth/schema";\nimport { components } from "./_generated/api";\nconst t = convexTest(schema, import.meta.glob("./**/*.ts"));\nt.registerComponent("accounts", accounts, import.meta.glob("./auth/**/*.ts"));\nawait t.run((ctx) => ctx.runMutation(components.accounts.adapter.create, {}));\n`,
      LOCAL,
    );
    expect(out).toBe(
      `${NOW}import { components } from "./test.components";\nimport { register as registerAuth } from "@freecorps/ember-auth/test";\nconst t = convexTest(schema, import.meta.glob("./**/*.ts"));\nregisterAuth(t, "accounts");\nawait t.run((ctx) => ctx.runMutation(components.accounts.adapter.create, {}));\n`,
    );
    expect(items).toEqual(["4 review auth-test"]);
  });

  it("what the test uses elsewhere too stays: a glob that another call has, and a schema, with an item", () => {
    const { out, items } = one(
      `${HEAD}import accounts from "./auth/schema";\nconst files = import.meta.glob("./auth/**/*.ts");\nconst registerAuth = 1;\nt.registerComponent("accounts", accounts, files);\nconsole.log(files, accounts.tables, registerAuth);\n`,
      LOCAL,
    );
    expect(out).toContain('import { register as registerAuth_ } from "@freecorps/ember-auth/test";');
    expect(out).toContain('import accounts from "./auth/schema";\n');
    expect(out).toContain('const files = import.meta.glob("./auth/**/*.ts");\n');
    expect(out).toContain('registerAuth_(t, "accounts");\n');
    expect(items).toEqual(["3 manual auth-import", "3 review auth-test"]);
  });

  it("a published component by its files, as before it had a /test", () => {
    const { out } = one('import pool from "../node_modules/@convex-dev/workpool/src/component/schema";\nconst files = import.meta.glob("../node_modules/@convex-dev/workpool/src/component/**/*.ts");\nt.registerComponent("emails", pool, files);\nt.registerComponent("workpool", pool, files);\n');
    expect(out).toBe('import { register as registerWorkpool } from "@freecorps/ember-workpool/test";\nregisterWorkpool(t, "emails");\nregisterWorkpool(t);\n');
  });

  it("by the schema and the modules of a /test, which Ember's has too", () => {
    const { out, items } = one('import pool from "@convex-dev/workpool/test";\nt.registerComponent("emails", pool.schema, pool.modules);\n');
    expect([out, items]).toEqual(['import pool from "@freecorps/ember-workpool/test";\nt.registerComponent("emails", pool.schema, pool.modules);\n', []]);
  });

  it("another component of the app's own, and one inside another, are for a person", () => {
    const { out, items, messages } = one(`import lockers from "./lockers/schema";\nt.registerComponent("lockers", lockers, import.meta.glob("./lockers/**/*.ts"));\nimport pool from "../node_modules/@convex-dev/workpool/src/component/schema";\nt.registerComponent("workpool/batch", pool, {});\n`, LOCAL);
    expect(out).toBeUndefined();
    expect(items).toEqual(["1 manual component-import", "2 manual local-component", "4 manual convex-component"]);
    expect(messages[1]).toContain("`lockers` (lockers/) is not converted");
  });
});

describe("what a test imports", () => {
  it("names of convex/server and convex/values, by the name that the test has them by", () => {
    const { out, items } = one('import { ConvexError, v, type Value } from "convex/values";\nimport { makeFunctionReference, type GenericMutationCtx } from "convex/server";\nimport { getDocumentSize } from "convex/values";\nexport const x: Value | GenericMutationCtx<any> = [ConvexError, v, makeFunctionReference, getDocumentSize];\n');
    expect(out).toBe(
      'import { AppError as ConvexError, v, type JSONValue as Value } from "@freecorps/ember-server";\nimport { makeFunctionReference, type MutationCtx as GenericMutationCtx } from "@freecorps/ember-server";\nimport { getDocumentSize } from "convex/values";\nexport const x: Value | GenericMutationCtx<any> = [ConvexError, v, makeFunctionReference, getDocumentSize];\n',
    );
    expect(items).toEqual(["1 review renamed-type", "3 manual unsupported-api"]);
  });

  it("a name that the converted module does not export any more is an item; one that it hands on is none", () => {
    const { items, messages } = one('import { createAuth } from "./auth";\nimport { a, b } from "./lib";\nimport config from "./convex.config";\nvoid [createAuth, a, b, config];\n', {
      ...BETTER_AUTH,
      "lib.ts": 'export * from "./more";\nexport const a = 1;\n',
      "more.ts": "export const b = 1;\n",
    });
    expect(items).toEqual(["1 manual test-import", "3 manual test-import"]);
    expect(messages[0]).toContain("`createAuth` of ./auth");
  });

  it("the names that a module exports", () => {
    expect([...exportsOf("export const { a, b: [c] } = x;\nexport function d() {}\nexport type E = 1;\nexport { f as g };\nexport * as h from './h';\nexport default 1;\nconst no = 1;")!].sort()).toEqual(["E", "a", "c", "d", "default", "g", "h"]);
    expect(exportsOf("export * from './h';")).toBeUndefined();
  });

  it("what stays on Convex's packages says so, imported or named in a call", () => {
    const { out, items } = one('import { asyncMap } from "convex-helpers";\nimport { createAuth } from "@convex-dev/better-auth/client";\nvi.mock("@convex-dev/better-auth", () => ({}));\nvi.mock("./schema");\nvoid [asyncMap, createAuth];\n');
    expect(out).toBeUndefined();
    expect(items).toEqual(["1 manual convex-helpers", "2 manual auth-import", "3 manual module-name"]);
  });
});

describe("the names of convex-test 0.0.76", () => {
  it("each moves, but the types of what Ember's harness refuses, whose item says what that is", () => {
    const types = ["TestConvex", "TestConvexForDataModel", "TestConvexForDataModelAndIdentity", "TestConvexRoot", "ComponentRegistration"];
    const { out, r } = one(`import { convexTest, defineTestApp } from "convex-test";\nimport type { ${types.join(", ")} } from "convex-test";\n`);
    expect(out).toBe(`import { convexTest, defineTestApp } from "@freecorps/ember-testing/convex-test";\nimport type { ${types.join(", ")} } from "@freecorps/ember-testing/convex-test";\n`);
    expect(r.findings.filter((f) => f.code === "convex-test" && f.severity === "manual")).toEqual([]);
    const left = one('import type { DeploymentJwk, DeploymentJwks, TestApp, TestAppDefinition } from "convex-test";\n').r.findings.filter((f) => f.code === "convex-test" && f.severity === "manual");
    expect(left.map((f) => /`([^`]*)`$/.exec(f.message)?.[1])).toEqual(["t.jwks", "t.jwks", "defineTestApp", "defineTestApp"]);
  });
});

describe("globs", () => {
  it("one that leaves out names with two dots gets Ember's configs", () => {
    expect(one("export const modules = import.meta.glob('./**/!(*.*.*)*.*s');\n", {}, "test.setup.ts").out).toBe("export const modules = import.meta.glob(['./**/!(*.*.*)*.*s', './{ember,auth}.config.*']);\n");
    const { out, items } = one('export const modules = import.meta.glob(["./**/*.*s", "!./**/*.*.*s"]);\n', {}, "test.setup.ts");
    expect([out, items]).toEqual([undefined, ["1 manual glob"]]);
  });
  it("one that is put together is for a person", () => {
    // One that leaves out only the configs, which Convex's harness could not load, goes.
    for (const not of [["./auth.config.ts", "./convex.config.ts"], ["./{auth,convex}.config.ts"], ["./{auth.config,convex.config}.ts"], ["./**/auth.config.*"], ["./ember.config.ts"]]) {
      const r = one(`export const modules = import.meta.glob(["./**/*.ts", ${not.map((x) => `"!${x}"`).join(", ")}, "!./**/*.test.ts"]);\n`, {}, "test.setup.ts");
      expect([r.out, r.items], not.join()).toEqual(['export const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);\n', []]);
    }
    expect(one('export const modules = import.meta.glob(["./**/*.ts", "!./*.config.ts"]);\n', {}, "test.setup.ts").items).toEqual(["1 manual glob"]);
    // (Of a component's folder: neither is read there.)
    expect(one('export const modules = import.meta.glob(["./lockers/**/*.ts", "!./lockers/convex.config.ts"]);\n', {}, "test.setup.ts").out).toBeUndefined();
    expect(one("export const modules = import.meta.glob([...all, './**/*.ts']);\n").items).toEqual(["1 manual glob"]);
  });
});

it("a trigger of Better Auth called by hand is to be removed: Ember runs it", () => {
  const { items, messages } = one('import { internal } from "./_generated/api";\nawait t.mutation(internal.auth.onCreate, { model: "user", doc: {} });\nawait t.mutation(internal.visits.onCreate, {});\n', { ...BETTER_AUTH, "visits.ts": "export const onCreate = 1;\n" });
  expect(items).toEqual(["2 manual auth-trigger"]);
  expect(messages[0]).toContain("Remove the call");
});

it("for await over a query, and over a list", () => {
  const loop = (of: string) => `for await (const x of ${of}) f(x);\n`;
  const all = ['ctx.db.query("a")', 'ctx.db.query("a").withIndex("b").order("desc")', 'ctx.db.system.query("_storage")', 'ctx.db.query("a").collect()', "rows", "db.other()"];
  expect(one(all.map(loop).join("")).out).toBe(all.map((x, i) => loop(i < 3 ? `${x}.collect()` : x)).join(""));
});

describe("which files are tests", () => {
  const which = (files: Record<string, string>) => [...testFiles(Object.keys(files), (f) => files[f]!, (from, spec) => (spec.startsWith("./") ? [`${join(dirname(from), spec)}.ts`].find((f) => f in files) : undefined))];
  it("by their name, by what they import, and what only those use of the names with two dots", () => {
    expect(
      which({
        "a.test.ts": 'import "./setup.more";\nimport "./plain";',
        "helpers.ts": 'import { convexTest } from "convex-test";',
        "setup.more.ts": "export const x = 1;",
        "test.setup.ts": 'export const modules = import.meta.glob("./**/*.ts");',
        "plain.ts": "export const y = 1;",
        "other.more.ts": "export const z = 1;",
      }),
    ).toEqual(["a.test.ts", "helpers.ts", "setup.more.ts", "test.setup.ts"]);
  });
  it("a module that may register a function is the app's, though it loads files as a test does or imports a runner", () => {
    const glob = 'const modules = import.meta.glob("./**/*.ts");\n';
    const runner = 'import { convexTest } from "convex-test";\n';
    const builder = 'import { query } from "./_generated/server";\n';
    const custom = 'import { authedQuery } from "./lib/builders";\n';
    const own: Record<string, string> = {
      comment: `// (the tests load this by import.meta.glob)\n${builder}export const list = query({ handler: () => 1 });\n`,
      text: 'export const how = "import.meta.glob(x)";\n',
      builder: `${glob}${builder}export const list = query({ handler: () => 1 });\n`,
      runner: `${runner}${builder}export const list = query({ handler: () => 1 });\n`,
      vitest: `import { expect } from "vitest";\n${custom}export const list = authedQuery({ handler: () => 1 });\n`,
      custom: `${glob}${custom}export const list = authedQuery({ handler: () => 1 });\n`,
      default: `${glob}${custom}export default authedQuery({ handler: () => 1 });\n`,
      later: `${glob}${custom}const list = authedQuery({ handler: () => 1 });\nexport { list };\n`,
      members: `${glob}import * as b from "./lib/builders";\nexport const { read } = { read: b.authed.query({}) } as const;\n`,
      chosen: `${glob}${custom}const a = authedQuery({});\nexport const list = modules ? a : null;\n`,
      made: `${glob}import { crud } from "convex-helpers/server/crud";\nimport schema from "./schema";\nexport const { create, read } = crud(schema, "books");\n`,
      local: `${glob}import { queryGeneric } from "convex/server";\nconst build = (handler) => queryGeneric({ handler });\nexport const list = build(() => 1);\n`,
      http: `${glob}import { httpRouter } from "convex/server";\nconst http = httpRouter();\nexport default http;\n`,
      instance: `${glob}import { Pool } from "./lib/pool";\nconst pool = new Pool({});\nexport const list = pool.define({});\n`,
      taken: `${glob}import * as b from "./lib/builders";\nconst { authed } = b;\nexport const list = authed({}) as unknown;\n`,
      record: `${glob}${custom}const by = { user: authedQuery };\nexport const list = by.user({});\n`,
      mapped: `${glob}${custom}export const { a, b } = Object.fromEntries(["a", "b"].map((n) => [n, authedQuery({ handler: () => n })]));\n`,
      handed: `${glob}${custom}export const [a, b] = [{}, {}].map(authedQuery);\n`,
      packaged: `${glob}export { listBooks } from "ready";\n`,
    };
    expect(which(Object.fromEntries(Object.entries(own).map(([name, text]) => [`${name}.ts`, text])))).toEqual([]);
  });
  it("a helper of the tests with one dot in its name is one, which exports no function of Convex's", () => {
    const helpers: Record<string, string> = {
      glob: 'export const modules = import.meta.glob("./**/*.ts");\n',
      filtered: 'const all = import.meta.glob("./**/*.ts");\nexport const modules = Object.fromEntries(Object.entries(all).filter(([f]) => !f.includes("x")));\n',
      setup: 'import { convexTest } from "convex-test";\nimport { api } from "./_generated/api";\nimport type { MutationCtx } from "./_generated/server";\nimport schema from "./schema";\nconst t = convexTest(schema, import.meta.glob("./**/*.ts"));\nexport const ana = t.withIdentity({ subject: "ana" });\nexport const list = () => t.query(api.books.list);\nexport async function seed(ctx: MutationCtx) { await ctx.db.insert("books", {}); }\nexport { schema };\n',
      vitest: 'import { vi } from "vitest";\nimport { register } from "@convex-dev/workpool/test";\nexport const now = vi.fn();\nexport const at = new Date(Date.now());\nexport { register };\nexport { expect } from "vitest";\n',
    };
    const files = Object.fromEntries(Object.entries(helpers).map(([name, text]) => [`${name}.ts`, text]));
    expect(which(files)).toEqual(Object.keys(files).sort());
  });
  it("a component's `/test` makes one only of a name that Convex does not deploy", () => {
    const text = 'import { register } from "@convex-dev/workpool/test";\nexport const x = register;\n';
    expect(which({ "limits.ts": text, "test.pool.ts": text })).toEqual(["test.pool.ts"]);
  });
  it("one that the app imports is the app's", () => {
    expect(which({ "a.test.ts": "export const x = 1;", "b.ts": 'import { x } from "./a.test";' })).toEqual([]);
    expect(which({ "gym.data.ts": "export const x = 1;", "b.ts": 'import { x } from "./gym.data";', "c.test.ts": 'import { x } from "./gym.data";' })).toEqual(["c.test.ts"]);
  });
});
