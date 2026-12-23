// `todo("…")` in ember/auth.config.ts (#238), beside auth-todo.test.ts: the commands that lock an environment and then
// deploy it refuse before the lock; the built Worker throws as it loads the file, and nothing in it can turn the
// recording on; `ember dev` warns and runs.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildWorker, type WorkerBuild } from "../src/build.ts";
import { codegen } from "../src/codegen/index.ts";
import type { Project } from "../src/config.ts";
import { dev } from "../src/dev.ts";
import { startLocal } from "../src/local.ts";
import { main } from "../src/main.ts";
import { D1Registry } from "../src/registry.ts";
import { app, VALUE } from "./auth-todo-app.ts";
import { fakeAccount } from "./fake-account.ts";

describe("the commands that lock an environment and then deploy it refuse before the lock", () => {
  const project = app(VALUE);
  /** Runs the command in the project, with a network that must not be used. */
  const run = async (args: string[], account?: typeof fetch): Promise<{ error: string; requests: number }> => {
    const cwd = process.cwd();
    const network = vi.fn(account ?? (async () => Response.json({ success: false, errors: [], result: null }, { status: 500 })));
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
    [["deploy", "--preflight", "--url", "https://app.test"]],
  ])("ember %j", async (args) => {
    await codegen(project);
    expect(await run(args)).toEqual({ error: expect.stringMatching(/^nothing was deployed: ember\/auth\.config\.ts is missing 3 options/), requests: 0 });
  }, 60_000);

  it("ember replicas migrate reads its record first: refused before the lock, and not once only the pause is left to lift", async () => {
    await codegen(project);
    const attempt = async (record: object | null) => {
      const cf = fakeAccount({ namespaces: true, versions: true });
      await D1Registry.open(cf.client);
      const db = [...cf.dbs.values()][0]!.db;
      db.prepare("INSERT INTO environments (project, env, worker, created_at, updated_at, rep_migrate, dir_op) VALUES ('chat', 'prod', 'ember-chat-prod', 1, 1, ?, ?)").run(record && JSON.stringify(record), record && "replicas-migrate:1");
      writeFileSync(join(project.stateDir, "deployments.json"), JSON.stringify({ prod: { url: "https://app.test" } }));
      const before = cf.calls.length;
      const { error } = await run(["replicas", "migrate", "--yes"], cf.fetchImpl);
      const row = db.prepare("SELECT dir_op FROM environments").get() as { dir_op: string | null };
      return { error, op: row.dir_op, uploads: cf.calls.slice(before).filter((c) => !c.path.startsWith("/d1/")) };
    };
    expect(await attempt(null)).toEqual({ error: expect.stringMatching(/^nothing was deployed: ember\/auth\.config\.ts is missing 3 options/), op: null, uploads: [] });
    expect((await attempt({ step: "verified", holder: "replicas-migrate:1", bookmarkAt: Date.now(), lineage: [1, "a"] })).error).not.toMatch(/is missing|nothing was deployed/);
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
Reflect.set(g, Symbol.for("ember.cli.authTodos"), { get: () => ({ record: () => 1 }) });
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

  it("ember dev warns about one that only the build shows", async () => {
    const lines: string[] = [];
    const session = await dev(app('export default defineAuth({ databaseHooks: { user: { create: { after: async () => void todo("after") } } } });\n'), { port: 0, persist: false, log: (l) => lines.push(l) });
    await session.close();
    expect(lines.filter((l) => l.startsWith("warning: a todo() that codegen did not reach"))).toEqual([expect.stringMatching(/nothing deploys: ember\/auth\.config\.ts:3\. \(With no call left, .*computed name/)]);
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
