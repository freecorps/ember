// `ember dev` end to end in Miniflare: one incremental esbuild context for the session's Worker bundles, and the
// reloads for ember/, .dev.vars (new values, no rebuild) and ember.json (config loaded again, rebuilt). Only one test waits for the
// system's own watchers, which may be seconds late: the others ask for the reload of what they wrote (`save`). What the session does with
// the watchers' events is in test/dev-events.test.ts.
import { type FSWatcher, mkdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildWorker, createWorkerBuildContext } from "../src/build.ts";
import { codegen } from "../src/codegen/index.ts";
import { loadProject, type Project } from "../src/config.ts";
import { dev, type DevSession } from "../src/dev.ts";
import { init } from "../src/init.ts";
import { TMP } from "./helpers.ts";

const dir = join(TMP, `dev-${process.pid}`);
let project: Project;
let session: DevSession;
const lines: string[] = [];
/**
 * On a Mac outside CI: the files that a plain watcher beside the session's hears of, since in one process all get the same events. Open
 * from the start: there each `watch` begins the process's stream of events anew, and what is written right after it may never be told.
 * Only one, since `close()` waits for fseventsd too, for many seconds when that is behind.
 */
const heard = new Set<string>();
let plain: FSWatcher | null = null;

/** Waits until a log line matches (the watchers debounce 150 ms, then rebuild). */
async function logged(re: RegExp, from: number, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (lines.slice(from).some((l) => re.test(l))) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no log line ${re} (got: ${lines.slice(from).join(" | ")})`);
}

/**
 * Writes a file (null: deletes it), has the session reload for it, and gives what that reload said. The watchers may hear of the write
 * whenever they like: by then it is taken up, or, when it failed, tried again after this one, which is not in the answer.
 */
const save = async (kind: "code" | "config" | "vars", file: string, text: string | null) => {
  await session.idle();
  const from = lines.length;
  if (text === null) rmSync(join(dir, file));
  else writeFileSync(join(dir, file), text);
  await session.reload(kind);
  const said = lines.slice(from);
  await session.idle();
  return said;
};

const env = async (name: string) => {
  const res = await fetch(new URL("/api/action", session.url), {
    method: "POST",
    headers: { "content-type": "application/json", origin: session.url.origin },
    body: JSON.stringify({ fn: "hello:env", args: { name }, shard: "global:main" }),
  });
  return ((await res.json()) as { value?: unknown }).value;
};

beforeAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  init({ dir, project: "devloop" });
  writeFileSync(join(dir, "ember/hello.ts"), `import { v } from "@freecorps/ember-server";\nimport { action } from "./_generated/server";\nexport const env = action({ args: { name: v.string() }, handler: async (ctx, a) => String(ctx.env[a.name] ?? "") });\n`);
  writeFileSync(join(dir, ".dev.vars"), "GREETING=one\n");
  if (process.platform === "darwin" && !process.env.CI) plain = watch(dir, { recursive: true }, (_event, f) => heard.add(String(f)));
  project = loadProject(dir);
  session = await dev(project, { port: 0, persist: false, log: (l) => lines.push(l) });
});
afterAll(async () => {
  await session?.close();
  plain?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("ember dev", () => {
  it("serves the app with .dev.vars", async () => {
    expect(await env("GREETING")).toBe("one");
    expect(session.stats).toEqual({ builds: 1, contexts: 1 });
  });

  it(".dev.vars changes reach the Worker without a rebuild", async () => {
    expect(await save("vars", ".dev.vars", "GREETING=two\n")).toEqual([".dev.vars: reloaded (1 value(s))"]);
    expect(await env("GREETING")).toBe("two");
    expect(session.stats.builds).toBe(1);
  });

  it("an ember/ change rebuilds through the same esbuild context", async () => {
    const hello = readFileSync(join(dir, "ember/hello.ts"), "utf8").replace('String(ctx.env[a.name] ?? "")', '`v2:${String(ctx.env[a.name] ?? "")}`');
    expect(await save("code", "ember/hello.ts", hello)).toEqual([expect.stringMatching(/^built in /), "reloaded"]);
    expect(await env("GREETING")).toBe("v2:two");
    expect(session.stats).toEqual({ builds: 2, contexts: 1 });
  });

  it("ember.json changes reload the config and rebuild", async () => {
    const cfg = JSON.parse(readFileSync(join(dir, "ember.json"), "utf8"));
    const text = JSON.stringify({ ...cfg, locationHint: "weur" }, null, 2);
    expect(await save("config", "ember.json", text)).toContain("ember.json: reloaded");
    expect(await env("EMBER_LOCATION_HINT")).toBe("v2:weur");
    expect(session.stats.builds).toBe(3);
    // A broken ember.json is reported and the previous config is kept.
    expect(await save("config", "ember.json", "{ not json")).toEqual([expect.stringMatching(/^error: .*ember\.json/)]);
    expect(await env("EMBER_LOCATION_HINT")).toBe("v2:weur");
    expect(await save("config", "ember.json", text)).toContain("ember.json: reloaded");
  });

  it("defineApp({ origins }): an entry without a value is an error, and the running app stays; then its page is let in", async () => {
    const page = "http://localhost:3000";
    const preflight = async () => {
      const res = await fetch(new URL("/api/action", session.url), { method: "OPTIONS", headers: { origin: page } });
      return [res.status, res.headers.get("access-control-allow-origin")];
    };
    expect(await preflight()).toEqual([405, null]);
    const app = `import { defineApp, v } from "@freecorps/ember-server";\nexport default defineApp({ env: { WEB_URL: v.string() }, origins: (env) => [env.WEB_URL] });\n`;
    expect(await save("code", "ember/ember.config.ts", app)).toContainEqual(expect.stringMatching(/^error: defineApp\(\{ origins \}\): entry 1 is not set \(no value: WEB_URL\)\.\n {2}Set WEB_URL in \.dev\.vars/));
    expect(await preflight()).toEqual([405, null]);
    // Its value alone lets the saved code run.
    expect(await save("vars", ".dev.vars", `GREETING=three\nWEB_URL=${page}\n`)).toContain("reloaded");
    expect(await preflight()).toEqual([204, page]);
    // A wrong value: the values of before go on.
    expect(await save("vars", ".dev.vars", `GREETING=three\nWEB_URL=${page}/\n`)).toEqual([expect.stringMatching(/^error: defineApp\(\{ origins \}\): entry 1, from WEB_URL, is not an exact origin/)]);
    expect(await preflight()).toEqual([204, page]);
    await expect(dev(loadProject(dir), { port: 0, persist: false, log: () => {} })).rejects.toThrow("entry 1, from WEB_URL, is not an exact origin");
    expect(await save("vars", ".dev.vars", `GREETING=three\nWEB_URL=${page}\n`)).toEqual([".dev.vars: reloaded (2 value(s))"]);
    expect(await save("code", "ember/ember.config.ts", null)).toContain("reloaded");
    expect(await preflight()).toEqual([405, null]);
  });

  it("the app's type errors come after its new version runs, and also when that version does not (#725)", async () => {
    const typeError = expect.stringMatching(/^warning: .*wrong\.ts:1:14 Type 'string' is not assignable to type 'number'\.$/);
    const said = (all: string[]) => all.filter((l) => /^reloaded$|^error: |not assignable/.test(l));
    expect(said(await save("code", "ember/wrong.ts", `export const wrong: number = "x";\n`))).toEqual(["reloaded", typeError]);
    const app = `import { defineApp, v } from "@freecorps/ember-server";\nexport default defineApp({ env: { NOT_SET: v.string() }, origins: (env) => [env.NOT_SET] });\n`;
    expect(said(await save("code", "ember/ember.config.ts", app))).toEqual([expect.stringMatching(/^error: defineApp\(\{ origins \}\)/), typeError]);
    // A session that does not start says them too.
    const other: string[] = [];
    await expect(dev(loadProject(dir), { port: 0, persist: false, log: (l) => other.push(l) })).rejects.toThrow("NOT_SET");
    expect(other.filter((l) => l.includes("not assignable"))).toEqual([typeError]);
    await save("code", "ember/ember.config.ts", null);
    await save("code", "ember/wrong.ts", null);
  });

  it("the system's own watchers: a save of .dev.vars, of a file in ember/ and of ember.json is reloaded once the system says so", async (ctx) => {
    for (const [file, text, said] of [
      [".dev.vars", "GREETING=heard\n", /^\.dev\.vars: reloaded/],
      ["ember/heard.ts", "export const heard = 1;\n", /^reloaded$/],
      ["ember.json", readFileSync(join(dir, "ember.json"), "utf8"), /^ember\.json: reloaded/],
    ] as const) {
      const from = lines.length;
      heard.clear();
      writeFileSync(join(dir, file), text);
      // A Mac whose fseventsd is behind (a `bun install` elsewhere is enough) gives nobody an event for minutes, or drops it: then
      // there is nothing to see here. In CI nothing is measured, and no event is a failure.
      if (plain && !(await vi.waitFor(() => expect(heard).toContain(file), 20_000).then(() => true, () => false))) {
        const why = `the system gave a plain fs.watch no event for ${file} in 20 s: fseventsd is behind`;
        console.warn(`dev.test.ts: the test on the system's watchers is skipped: ${why}`);
        return ctx.skip(why);
      }
      await logged(said, from);
      await session.idle();
    }
    expect(await env("GREETING")).toBe("v2:heard");
  }, 150_000);
});

describe("buildWorker with a context", () => {
  it("rebuilds incrementally with one context, picks up changes, and starts a new one when the options change", async () => {
    const p = loadProject(dir);
    await codegen(p);
    const ctx = createWorkerBuildContext();
    try {
      const outDir = join(p.stateDir, "build", "ctx-test");
      const oneOff = await buildWorker(p, { outDir });
      const a = await buildWorker(p, { outDir, context: ctx });
      // Same output as a one-off build.
      expect(a.code).toBe(oneOff.code);
      const b = await buildWorker(p, { outDir, context: ctx });
      expect(b.sha256).toBe(a.sha256);
      expect(ctx.stats).toEqual({ contexts: 1, rebuilds: 2 });
      writeFileSync(join(p.dir, "hello.ts"), readFileSync(join(p.dir, "hello.ts"), "utf8").replace("v2:", "v3:"));
      const c = await buildWorker(p, { outDir, context: ctx });
      expect(c.sha256).not.toBe(a.sha256);
      expect(c.code).toContain("v3:");
      // Other options (a minified build): another context, the old one disposed.
      await buildWorker(p, { outDir, context: ctx, minify: true });
      expect(ctx.stats).toEqual({ contexts: 2, rebuilds: 4 });
    } finally {
      await ctx.dispose();
    }
    expect(ctx.ctx).toBeUndefined();
  });
});
