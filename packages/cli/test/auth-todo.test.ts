// `todo("…")` in ember/auth.config.ts (#238): an option still missing. Codegen warns and goes on, so the rest of the app
// has types; every deploy refuses before it writes to the account, one codegen does not reach (in a callback, behind a
// condition) too, by the built Worker. (The commands that lock an environment, and what that Worker does:
// auth-todo-worker.test.ts.) Also what the evaluation around it owes: its own list per evaluation, and the placeholders of unset variables while
// the function form is called.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { setEnvSource } from "@freecorps/ember-server";
import { buildWorker, loadProjectCode } from "../src/build.ts";
import { codegen } from "../src/codegen/index.ts";
import type { Project } from "../src/config.ts";
import { deploy, type DeployOptions } from "../src/deploy/index.ts";
import { app, FACTORY, MISSING, VALUE } from "./auth-todo-app.ts";
import { fakeAccount } from "./fake-account.ts";

const todosOf = (warnings: string[]) => warnings.filter((w) => w.includes("is missing"));

describe("codegen", () => {
  it.each([
    ["the object form", VALUE, MISSING],
    ["the function form", FACTORY, ["the options hardening (auth.ts:30)", ...MISSING]],
  ])("%s: one warning per missing option, and the types of what is there", async (_, text, missing) => {
    const project = app(text);
    for (let i = 0; i < 2; i++) {
      const r = await codegen(project);
      expect(todosOf(r.warnings)).toEqual(missing.map((m) => expect.stringContaining(`ember/auth.config.ts is missing ${m}: port it`)));
      expect(todosOf(r.warnings).find((w) => w.includes("vault"))).toMatch(/the plugin's tables and fields are not in the generated types/);
      expect(todosOf(r.warnings).find((w) => w.includes("additionalFields"))).toMatch(/the tables or fields it adds are not in the generated types/);
      expect(todosOf(r.warnings).find((w) => w.includes("disableSignUp"))).not.toMatch(/generated types/);
      const manifest = JSON.parse(readFileSync(join(project.generatedDir, "manifest.json"), "utf8")) as { auth: { tables: Array<{ name: string }> } };
      expect(manifest.auth.tables.map((t) => t.name)).toEqual(expect.arrayContaining(["auth:user", "auth:session", "auth:organization", "auth:member"]));
    }
    const strict = await codegen(project, { strict: true });
    expect(strict.errors.filter((e) => e.includes("is missing"))).toHaveLength(missing.length);
  }, 60_000);

  it("a plugin that fails without the missing option: the error names the option, and keeps the plugin's", async () => {
    const plugin = `const vault = (o: { key: string }) => ({ id: "vault", key: o.key.toUpperCase() }) as never;\n`;
    // An error of the module scope has its line (#245); the function form is called after the evaluation, and has none.
    for (const [at, text] of [
      [/^ember\/auth\.config\.ts:3:\d+: Cannot read prop/, `${plugin}export default defineAuth({ plugins: [vault({ key: todo("vault's key (auth.ts:9)") })] });\n`],
      [/^Cannot read prop/, `${plugin}export default defineAuth(() => ({ plugins: [vault({ key: todo("vault's key (auth.ts:9)") })] }));\n`],
    ] as const) {
      const e = await codegen(app(text)).then(() => null, (x: Error) => x);
      expect(e?.message).toMatch(at);
      expect(e?.message).toMatch(/toUpperCase.*\nThis may be because ember\/auth\.config\.ts is missing:\n {2}- vault's key \(auth\.ts:9\)$/);
      expect((e?.cause as Error).message).toMatch(/toUpperCase/);
    }
    // Only when read later, as the tables are made.
    const later = `const vault = (o: { fields: string[] }) => ({ id: "vault", get schema() { return { vault: { fields: Object.fromEntries(o.fields.map((f) => [f, { type: "string" }])) } }; } }) as never;\n`;
    await expect(codegen(app(`${later}export default defineAuth({ plugins: [vault({ fields: todo("vault's fields (auth.ts:9)") })] });\n`))).rejects.toThrow(/'map'\)\nThis may be because ember\/auth\.config\.ts is missing:\n {2}- vault's fields/);
    // Nothing missing: the error is the plugin's own.
    await expect(codegen(app(`${plugin}export default defineAuth({ plugins: [vault({} as never)] });\n`))).rejects.toThrow(/^ember\/auth\.config\.ts:3:\d+: Cannot read prop/);
  }, 60_000);

  it("an error of another file leads, with what is missing after it", async () => {
    await expect(codegen(app(VALUE, { "boom.ts": 'throw new Error("boom.ts is broken");\nexport {};\n' }))).rejects.toThrow(/^ember\/boom\.ts:1:7: boom\.ts is broken\nThis may be because ember\/auth\.config\.ts is missing:\n {2}- emailAndPassword/);
  }, 60_000);

  it("two plugins missing under one text are one warning, not a plugin listed twice", async () => {
    for (const text of ['export default defineAuth({ plugins: [todo("vault()", "plugin"), todo("vault()", "plugin")] });\n', 'export default defineAuth(() => ({ plugins: [todo("vault()", "plugin"), todo("vault()", "plugin")] }));\n']) {
      expect(todosOf((await codegen(app(text))).warnings)).toEqual([expect.stringContaining("is missing vault()")]);
    }
  }, 60_000);

  it("ember.shards > 1: a missing plugin is no plugin that Auth shards were not audited for; another still is", async () => {
    const shards = (plugins: string) => `export default defineAuth({ emailAndPassword: { enabled: true }, plugins: [${plugins}], ember: { shards: 4 } });\n`;
    expect(todosOf((await codegen(app(shards('todo("vault()", "plugin")')))).warnings)).toHaveLength(1);
    await expect(codegen(app(shards('todo("vault()", "plugin"), { id: "vault" }')))).rejects.toThrow(/plugin "vault" is not supported with ember\.shards > 1/);
  }, 60_000);

  it("the claims of the types are there while ember.claims is missing", async () => {
    const project = app('export default defineAuth({ emailAndPassword: { enabled: true }, ember: { claims: todo("ember.claims") } });\n');
    await codegen(project);
    const claims = readFileSync(join(project.generatedDir, "claims.d.ts"), "utf8");
    expect(claims).toMatch(/email: string/);
    expect(claims).not.toContain("never");
  }, 60_000);

  it("an unset variable the function form reads: a placeholder only once an option is missing", async () => {
    const files = {
      "ember.config.ts": `import { defineApp, v } from "@freecorps/ember-server";\nexport default defineApp({ env: { TODO_TEST_PREFIX: v.string() } });\n`,
      "prefix.ts": `import { env } from "./_generated/server";\nexport const prefix = () => env.TODO_TEST_PREFIX;\n`,
    };
    const config = (more: string) => `import { prefix } from "./prefix.ts";\nexport default defineAuth(() => ({ ${more}user: { modelName: prefix() + "people" } }));\n`;
    // (The second run has the declaration of the first in _generated/server.js.)
    const twice = async (p: Project) => {
      await codegen(p).catch(() => {});
      return codegen(p);
    };
    // Nothing missing: no table is named after a variable that is not there.
    await expect(twice(app(config(""), files))).rejects.toThrow(/TODO_TEST_PREFIX/);
    const r = await twice(app(config('emailAndPassword: todo("emailAndPassword (auth.ts:12)"), '), files));
    expect(todosOf(r.warnings)).toHaveLength(1);
  }, 60_000);

  it("evaluations that overlap keep their own lists, and the last one puts the env back", async () => {
    // Each reads a declared variable this machine does not have once it has waited: put back early, the env throws.
    const declared = { "ember.config.ts": `import { defineApp, v } from "@freecorps/ember-server";\nexport default defineApp({ env: { TODO_TEST_UNSET: v.string() } });\n` };
    const waits = (what: string, ms: number) => `import { defineAuth, todo } from "@freecorps/ember-auth";\nimport { env } from "./_generated/server";\nawait new Promise((r) => setTimeout(r, ${ms}));\nexport const unset = env.TODO_TEST_UNSET;\nexport default defineAuth({ appName: todo("${what}") });\n`;
    const [a, b, c] = [app("export {};\n", { ...declared, "auth.config.ts": waits("a", 1) }), app("export {};\n", { ...declared, "auth.config.ts": waits("b", 1) }), app(`export default defineAuth({ appName: todo("c") });\n`)];
    for (const p of [a, b, c]) await codegen(p);
    // Other code than codegen ran: Node runs a module once.
    writeFileSync(join(a.dir, "auth.config.ts"), waits("a", 300));
    writeFileSync(join(b.dir, "auth.config.ts"), waits("b", 20));
    const before = setEnvSource(null);
    setEnvSource(before.source, { placeholders: before.placeholders === true });
    const loaded = await Promise.all([a, b, c, a].map((p) => loadProjectCode(p)));
    expect(loaded.map((l) => l.authTodos)).toEqual([[{ what: "a" }], [{ what: "b" }], [{ what: "c" }], [{ what: "a" }]]);
    const after = setEnvSource(null);
    setEnvSource(after.source, { placeholders: after.placeholders === true });
    expect(after).toEqual(before);
  }, 60_000);

  it("the same top-level-await config evaluated again still lists its options, though Node runs a module once", async () => {
    const project = app(`await Promise.resolve();\n(globalThis as Record<string, unknown>).authTodoRuns = ((globalThis as Record<string, number>).authTodoRuns ?? 0) + 1;\n${VALUE}`);
    await codegen(project);
    const runs = () => (globalThis as unknown as Record<string, number>).authTodoRuns;
    const first = await loadProjectCode(project);
    const before = runs();
    const again = await loadProjectCode(project);
    // Not run again, so nothing was recorded again: without the first run's list the config would pass for complete.
    expect(runs()).toBe(before);
    expect(first.authTodos?.map((t) => t.what)).toEqual(MISSING);
    expect(again.authTodos).toEqual(first.authTodos);
  }, 60_000);

  it("the evaluated code cannot replace the recorders of the top-level-await form", async () => {
    const project = app(`const slot = Symbol.for("ember.cli.authTodos");\nconst fake = new Map();\nfake.get = () => ({ record: () => 1 });\nawait Promise.resolve();\nexport const swapped = Reflect.set(globalThis, slot, fake) || Reflect.defineProperty(globalThis, slot, { value: fake });\nif (swapped) throw new Error("swapped");\n${VALUE}`);
    await codegen(project);
    for (let i = 0; i < 2; i++) expect((await loadProjectCode(project)).authTodos).toHaveLength(3);
  }, 60_000);
});

describe("ember deploy refuses before it touches the account", () => {
  const made = app(VALUE);
  const project: Project = { ...made, config: { ...made.config, environments: { ...made.config.environments, preview: {} } } };
  /** Deploys to an account that must not be called; the refusal. */
  const refusal = async (opts: DeployOptions, p = project): Promise<string> => {
    const cf = fakeAccount({ namespaces: true, versions: true });
    const e = await deploy(p, { token: "t", accountId: "acc", fetch: cf.fetchImpl, adminToken: "admin", log: () => {}, ...opts }).then(() => null, (x: Error) => x);
    expect(cf.calls).toEqual([]);
    return e?.message ?? "deployed";
  };
  const LIST = new RegExp(`^nothing was deployed: ember/auth\\.config\\.ts is missing 3 options.*\\n  - ${MISSING.map((m) => m.replace(/[()]/g, "\\$&")).join("\\n  - ")}\\n\\(One in a callback or behind a condition is not in this list: .*\\)$`);

  it.each([
    ["ember deploy", { env: "prod" }],
    ["--gradual", { env: "prod", gradual: 10 }],
    ["a preview (--preview)", { env: "preview-pr-7" }],
    ["--dry-run", { env: "prod", dryRun: true }],
  ])("%s", async (_, opts) => {
    expect(await refusal(opts)).toMatch(LIST);
  }, 60_000);

  it("a build with both kinds: one refusal names what is missing and every line that may call todo()", async () => {
    const both = app('export default defineAuth({ emailAndPassword: todo("emailAndPassword (auth.ts:12)"), databaseHooks: { user: { create: { after: async () => {\n  todo("the quarantine (auth.ts:9)");\n} } } } });\n');
    const gen = await codegen(both);
    const build = await buildWorker(both, { loaded: gen.loaded });
    const prebuilt = { build, hasCrons: false, schemaVersion: gen.manifest.schema.version } as unknown as NonNullable<DeployOptions["prebuilt"]>;
    expect(await refusal({ env: "prod", prebuilt }, both)).toMatch(/^nothing was deployed: .*missing an option\. .*\n {2}- emailAndPassword \(auth\.ts:12\)\nThe lines that may call todo\(\), .*did not reach.*\n {2}- ember\/auth\.config\.ts:3\n {2}- ember\/auth\.config\.ts:4$/);
  }, 60_000);

  it("a prebuilt build, made with the option missing", async () => {
    const gen = await codegen(project);
    const build = await buildWorker(project, { loaded: gen.loaded, outDir: join(project.stateDir, "build", "prebuilt"), minify: true });
    expect(build.authTodos?.map((t) => t.what)).toEqual(MISSING);
    const prebuilt = { build, hasCrons: false, schemaVersion: gen.manifest.schema.version } as unknown as NonNullable<DeployOptions["prebuilt"]>;
    for (const opts of [{ env: "prod", prebuilt }, { env: "prod", gradual: 10, prebuilt }]) {
      const says = await refusal(opts);
      for (const m of MISSING) expect(says).toContain(`\n  - ${m}`);
      expect(says).toMatch(/^nothing was deployed: ember\/auth\.config\.ts is missing 3 options/);
    }
    // Without codegen's evaluated project, the build evaluates the file itself.
    const alone = app(FACTORY);
    await codegen(alone);
    expect((await buildWorker(alone)).authTodos).toHaveLength(4);
  }, 60_000);

  // What codegen's evaluation does not reach: the built Worker shows it.
  const UNREACHED: Array<[string, string]> = [
    ["an after hook", 'export default defineAuth({ emailAndPassword: { enabled: true }, databaseHooks: { user: { create: { after: async () => {\n  todo("the quarantine (auth.ts:9)");\n} } } } });\n'],
    ["sendVerificationEmail", 'export default defineAuth({ emailAndPassword: { enabled: true }, emailVerification: { sendOnSignUp: true, sendVerificationEmail: async () => {\n  todo("the email (auth.ts:9)");\n} } });\n'],
    ["an env the machine has", '// line 4\nexport default defineAuth({ emailAndPassword: { enabled: true, disableSignUp:\n  process.env.TODO_TEST_SET ? true : todo("disableSignUp (auth.ts:9)") } });\n'],
    ["an env it does not", 'export default defineAuth((env) => {\n\n  if (env.TODO_TEST_UNSET) todo("hardening (auth.ts:9)");\n  return { emailAndPassword: { enabled: true } };\n});\n'],
    ["a module the config imports", 'import { after } from "./hooks.ts";\nexport default defineAuth({ databaseHooks: { user: { create: { after } } } });\n'],
  ];
  it.each(UNREACHED)("one that codegen does not reach: %s", async (name, text) => {
    vi.stubEnv("TODO_TEST_SET", "1");
    try {
      const p = app(text, name.startsWith("a module") ? { "hooks.ts": 'import { todo } from "@freecorps/ember-auth";\nexport const after = async () => {\n\n  todo("after");\n};\n' } : {});
      const at = name.startsWith("a module") ? "ember/hooks.ts:4" : `ember/auth.config.ts:${name.startsWith("an env") ? 5 : 4}`;
      const gen = await codegen(p);
      expect(todosOf(gen.warnings)).toEqual([]);
      const says = new RegExp(`^nothing was deployed: the built Worker still has a todo\\(\\).*in a callback .*or behind a condition.*\\n  - ${at.replace(/[./]/g, "\\$&")}\\n`);
      expect(await refusal({ env: "prod" }, p)).toMatch(says);
      // `ember dev`'s build, and one made before the deploy.
      const build = await buildWorker(p, { loaded: gen.loaded, minify: false });
      expect(build.authTodosLeft).toEqual([at]);
      const prebuilt = { build, hasCrons: false, schemaVersion: gen.manifest.schema.version } as unknown as NonNullable<DeployOptions["prebuilt"]>;
      expect(await refusal({ env: "prod", prebuilt }, p)).toMatch(says);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);

  it("a config without one is not refused, though it imports todo; the whole module read by a computed name is, and says so", async () => {
    const complete = 'export default defineAuth({ emailAndPassword: { enabled: true }, plugins: [organization()] });\n';
    for (const minify of [true, false]) {
      const clean = app(`// A todo() of before: todo("gone").\n${complete}`);
      await codegen(clean);
      expect((await buildWorker(clean, { minify })).authTodosLeft, String(minify)).toBeUndefined();
    }
    // Past the check: the plan of a dry run.
    await expect(deploy(app(complete), { token: "t", accountId: "acc", fetch: fakeAccount({ namespaces: true, versions: true }).fetchImpl, adminToken: "admin", log: () => {}, env: "prod", dryRun: true })).resolves.toBeDefined();
    const computed = app(`import * as auth from "@freecorps/ember-auth";\nexport const read = (name: string) => (auth as Record<string, unknown>)[name];\n${complete}`);
    expect(await refusal({ env: "prod" }, computed)).toMatch(/\n {2}- ember\/auth\.config\.ts\n\(With no call left, look for `import \* as auth .*computed name/);
  }, 60_000);
});
