// `todo("…")` in ember/auth.config.ts (#238): an option still missing. Codegen warns and goes on, so the rest of the app
// has types; every deploy refuses before it touches the account; the built Worker throws as it loads the file, and
// nothing in it can turn the recording on. Also what the evaluation around it owes: its own list per evaluation, and the
// placeholders of unset variables while the function form is called.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { setEnvSource } from "@freecorps/ember-server";
import { buildWorker, loadProjectCode, type WorkerBuild } from "../src/build.ts";
import { codegen } from "../src/codegen/index.ts";
import { loadProject, type Project } from "../src/config.ts";
import { deploy, type DeployOptions } from "../src/deploy/index.ts";
import { dev } from "../src/dev.ts";
import { init } from "../src/init.ts";
import { startLocal } from "../src/local.ts";
import { main } from "../src/main.ts";
import { fakeAccount } from "./fake-account.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `auth-todo-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
/** An app whose auth.config.ts is `text` (after the import of defineAuth and todo). */
function app(text: string, files: Record<string, string> = {}): Project {
  const dir = join(root, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  init({ dir, project: "chat", auth: true, force: true });
  const project = loadProject(dir);
  for (const [f, t] of Object.entries({ "auth.config.ts": `import { defineAuth, todo } from "@freecorps/ember-auth";\nimport { organization } from "@freecorps/ember-auth/plugins";\n${text}`, ...files })) {
    mkdirSync(join(project.dir, f, ".."), { recursive: true });
    writeFileSync(join(project.dir, f), t);
  }
  return project;
}
const OPTIONS = `{
  emailAndPassword: { enabled: true, disableSignUp: todo("emailAndPassword.disableSignUp (auth.ts:12)") },
  user: { additionalFields: todo("user.additionalFields (auth.ts:15)", "tables") },
  plugins: [organization(), todo("the plugin vault() (auth.ts:20)", "plugin")],
}`;
const VALUE = `export default defineAuth(${OPTIONS});\n`;
const FACTORY = `export default defineAuth((env) => {\n  void todo("the options hardening (auth.ts:30)");\n  return ${OPTIONS};\n});\n`;
const MISSING = ["emailAndPassword.disableSignUp (auth.ts:12)", "user.additionalFields (auth.ts:15)", "the plugin vault() (auth.ts:20)"];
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
    for (const text of [`${plugin}export default defineAuth({ plugins: [vault({ key: todo("vault's key (auth.ts:9)") })] });\n`, `${plugin}export default defineAuth(() => ({ plugins: [vault({ key: todo("vault's key (auth.ts:9)") })] }));\n`]) {
      const e = await codegen(app(text)).then(() => null, (x: Error) => x);
      expect(e?.message).toMatch(/is missing what follows, and the rest of it does not evaluate without it \(.*toUpperCase.*\):\n {2}- vault's key \(auth\.ts:9\)$/);
      expect((e?.cause as Error).message).toMatch(/toUpperCase/);
    }
    // Only when read later, as the tables are made.
    const later = `const vault = (o: { fields: string[] }) => ({ id: "vault", get schema() { return { vault: { fields: Object.fromEntries(o.fields.map((f) => [f, { type: "string" }])) } }; } }) as never;\n`;
    await expect(codegen(app(`${later}export default defineAuth({ plugins: [vault({ fields: todo("vault's fields (auth.ts:9)") })] });\n`))).rejects.toThrow(/does not evaluate without it \(.*'map'\)\):\n {2}- vault's fields/);
    // Nothing missing: the error is the plugin's own.
    await expect(codegen(app(`${plugin}export default defineAuth({ plugins: [vault({} as never)] });\n`))).rejects.toThrow(/^Cannot read prop/);
  }, 60_000);

  it("the function form is called with placeholders for unset variables, as module scope is", async () => {
    const project = app(`import { limit } from "./limit.ts";\nexport default defineAuth(() => ({ emailAndPassword: { enabled: true, minPasswordLength: limit() } }));\n`, {
      "ember.config.ts": `import { defineApp, v } from "@freecorps/ember-server";\nexport default defineApp({ env: { TODO_TEST_LIMIT: v.string() } });\n`,
      "limit.ts": `import { env } from "./_generated/server";\nexport const limit = () => Number(env.TODO_TEST_LIMIT) || 8;\n`,
    });
    // The second run has the declaration of the first in _generated/server.js.
    await codegen(project);
    await expect(codegen(project)).resolves.toBeDefined();
  }, 60_000);

  it("evaluations that overlap keep their own lists, and the last one puts the env back", async () => {
    const waits = (what: string, ms: number) => app(`await new Promise((r) => setTimeout(r, ${ms}));\nexport default defineAuth({ appName: todo("${what}") });\n`);
    const [a, b, c] = [waits("a", 300), waits("b", 20), app(`export default defineAuth({ appName: todo("c") });\n`)];
    for (const p of [a, b, c]) await codegen(p);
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
  const LIST = new RegExp(`^nothing was deployed: ember/auth\\.config\\.ts is missing 3 options.*\\n  - ${MISSING.map((m) => m.replace(/[()]/g, "\\$&")).join("\\n  - ")}$`);

  it.each([
    ["ember deploy", { env: "prod" }],
    ["--gradual", { env: "prod", gradual: 10 }],
    ["a preview (--preview)", { env: "preview-pr-7" }],
    ["--dry-run", { env: "prod", dryRun: true }],
  ])("%s", async (_, opts) => {
    expect(await refusal(opts)).toMatch(LIST);
  }, 60_000);

  it("a prebuilt build, made with the option missing", async () => {
    const gen = await codegen(project);
    const build = await buildWorker(project, { loaded: gen.loaded, outDir: join(project.stateDir, "build", "prebuilt"), minify: true });
    expect(build.authTodos?.map((t) => t.what)).toEqual(MISSING);
    const prebuilt = { build, hasCrons: false, schemaVersion: gen.manifest.schema.version } as unknown as NonNullable<DeployOptions["prebuilt"]>;
    expect(await refusal({ env: "prod", prebuilt })).toMatch(LIST);
    expect(await refusal({ env: "prod", gradual: 10, prebuilt })).toMatch(LIST);
    // Without codegen's evaluated project, the build evaluates the file itself.
    const alone = app(FACTORY);
    await codegen(alone);
    expect((await buildWorker(alone)).authTodos).toHaveLength(4);
  }, 60_000);
});

describe("the commands that lock an environment and then deploy it refuse before the lock", () => {
  const project = app(VALUE);
  /** Runs the command in the project, with a network that must not be used. */
  const run = async (args: string[]): Promise<{ error: string; requests: number }> => {
    const cwd = process.cwd();
    const network = vi.fn(async () => Response.json({ success: false, errors: [], result: null }, { status: 500 }));
    vi.stubGlobal("fetch", network);
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "t");
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acc");
    process.chdir(project.root);
    try {
      const error = await main([...args, "--env", "prod", "--admin-token", "adm"]).then(() => "done", (e: Error) => e.message);
      return { error, requests: network.mock.calls.length };
    } finally {
      process.chdir(cwd);
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  };

  it.each([
    [["shards", "directory", "migrate", "--yes"]],
    [["shards", "directory", "reregister", "--yes"]],
    [["shards", "directory", "reregister", "--secrets-only", "--yes"]],
    [["replicas", "migrate", "--yes"]],
    [["deploy", "--preflight", "--url", "https://app.test"]],
  ])("ember %j", async (args) => {
    await codegen(project);
    expect(await run(args)).toEqual({ error: expect.stringMatching(/^nothing was deployed: ember\/auth\.config\.ts is missing 3 options/), requests: 0 });
  }, 60_000);

  it("what only undoes a migration does not ask for the options", async () => {
    for (const args of [["shards", "directory", "migrate", "--unlock"], ["replicas", "migrate", "--abort", "--yes"]]) {
      expect((await run(args)).error, args.join(" ")).not.toMatch(/is missing/);
    }
  }, 60_000);
});

describe("the built Worker", () => {
  /** Tries every way an app could turn the recording on. */
  const FORCE = `const g = globalThis as Record<string | symbol, unknown>;
g.__EMBER_AUTH_TODO__ = () => 1;
g.__ember_auth_todo = () => 1;
g[Symbol.for("ember.cli.authTodos")] = { get: () => ({ record: () => 1 }) };
export const forced = true;
`;
  const code = (b: WorkerBuild) => [b.code, ...(b.modules ?? []).map((m) => m.code)].join("\n");
  const status = async (project: Project, build: WorkerBuild) => {
    const { mf, url } = await startLocal(project, build, { persist: false, vars: { __EMBER_AUTH_TODO__: "1", EMBER_CODEGEN: "1" } });
    try {
      const headers = { "content-type": "application/json", origin: url.origin };
      const signUp = await mf.dispatchFetch(new URL("/api/auth/sign-up/email", url), { method: "POST", body: JSON.stringify({ email: "ada@example.com", password: "correct horse battery", name: "Ada" }), headers });
      const session = await mf.dispatchFetch(new URL("/api/auth/get-session", url), { headers });
      await signUp.text();
      await session.text();
      return [signUp.status, session.status];
    } finally {
      await mf.dispose();
    }
  };

  it.each([true, false])("has no recording branch, and auth fails whatever the app sets (minify: %s)", async (minify) => {
    const project = app(`import { forced } from "./force.ts";\nif (!forced) throw new Error("not forced");\n${VALUE}`, { "force.ts": FORCE });
    await codegen(project);
    const build = await buildWorker(project, { minify });
    // The names are in the app's own module only; `todo` is a throw.
    expect(code(build).replaceAll(/\w+\.__EMBER_AUTH_TODO__\s*=/g, "")).not.toContain("__EMBER_AUTH_TODO__");
    // Minified (every deploy) the branch is gone; `ember dev`'s build keeps its text behind a literal false.
    if (minify) expect(code(build)).not.toContain("ember-todo-");
    else expect(code(build)).toMatch(/function todo\(what, adds\) \{\s*if \(false\) \{/);
    expect(code(build)).toContain("TODO(ember): ember/auth.config.ts is missing");
    // Nothing of the incomplete config is embedded: the Worker cannot verify a token without the file either.
    expect(readFileSync(build.entry, "utf8")).toMatch(/static: null/);
    expect(await status(project, build)).toEqual([500, 500]);
  }, 60_000);

  it("ember dev runs, warns on each build, and auth fails until the option is there", async () => {
    const project = app(VALUE);
    const lines: string[] = [];
    const session = await dev(project, { port: 0, persist: false, log: (l) => lines.push(l) });
    try {
      expect(lines.filter((l) => l.startsWith("warning: ember/auth.config.ts is missing"))).toHaveLength(3);
      expect((await fetch(new URL("/health", session.url))).status).toBe(200);
      expect((await fetch(new URL("/api/auth/get-session", session.url))).status).toBe(500);
      writeFileSync(join(project.dir, "auth.config.ts"), 'import { defineAuth } from "@freecorps/ember-auth";\nexport default defineAuth({ emailAndPassword: { enabled: true } });\n');
      await session.reload("code");
      await session.idle();
      expect((await fetch(new URL("/api/auth/get-session", session.url))).status).toBe(200);
    } finally {
      await session.close();
    }
  }, 60_000);
});
