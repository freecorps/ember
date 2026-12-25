// `ember dev` end to end in Miniflare: one incremental esbuild context for the session's Worker bundles, and the
// watchers on ember/, .dev.vars (new values, no rebuild) and ember.json (config loaded again, rebuilt).
import { cpSync, mkdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

/** Waits until a log line matches (the watchers debounce 150 ms, then rebuild). */
async function logged(re: RegExp, from: number, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (lines.slice(from).some((l) => re.test(l))) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no log line ${re} (got: ${lines.slice(from).join(" | ")})`);
}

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
  project = loadProject(dir);
  session = await dev(project, { port: 0, persist: false, log: (l) => lines.push(l) });
});
afterAll(async () => {
  await session?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("ember dev", () => {
  it("serves the app with .dev.vars", async () => {
    expect(await env("GREETING")).toBe("one");
    expect(session.stats).toEqual({ builds: 1, contexts: 1 });
  });

  it(".dev.vars changes reach the Worker without a rebuild", async () => {
    const from = lines.length;
    writeFileSync(join(dir, ".dev.vars"), "GREETING=two\n");
    await logged(/\.dev\.vars: reloaded/, from);
    await session.idle();
    expect(await env("GREETING")).toBe("two");
    expect(session.stats.builds).toBe(1);
  });

  it("an ember/ change rebuilds through the same esbuild context", async () => {
    const from = lines.length;
    writeFileSync(join(dir, "ember/hello.ts"), readFileSync(join(dir, "ember/hello.ts"), "utf8").replace('String(ctx.env[a.name] ?? "")', '`v2:${String(ctx.env[a.name] ?? "")}`'));
    await logged(/^reloaded$/, from);
    await session.idle();
    expect(await env("GREETING")).toBe("v2:two");
    expect(session.stats).toEqual({ builds: 2, contexts: 1 });
  });

  it("ember.json changes reload the config and rebuild", async () => {
    const from = lines.length;
    const cfg = JSON.parse(readFileSync(join(dir, "ember.json"), "utf8"));
    writeFileSync(join(dir, "ember.json"), JSON.stringify({ ...cfg, locationHint: "weur" }, null, 2));
    await logged(/ember\.json: reloaded/, from);
    await session.idle();
    expect(await env("EMBER_LOCATION_HINT")).toBe("v2:weur");
    expect(session.stats.builds).toBe(3);
    // A broken ember.json is reported and the previous config is kept.
    const before = lines.length;
    writeFileSync(join(dir, "ember.json"), "{ not json");
    await logged(/error: .*ember\.json/, before);
    expect(await env("EMBER_LOCATION_HINT")).toBe("v2:weur");
    writeFileSync(join(dir, "ember.json"), JSON.stringify({ ...cfg, locationHint: "weur" }, null, 2));
    await logged(/ember\.json: reloaded/, before);
  });

  it("a functionsDir that fails to build keeps the running config; its directory is watched and builds once fixed", async () => {
    await session.idle();
    const cfg = JSON.parse(readFileSync(join(dir, "ember.json"), "utf8"));
    cpSync(join(dir, "ember"), join(dir, "backend"), { recursive: true, filter: (src) => !src.includes("_generated") });
    const hello = join(dir, "backend/hello.ts");
    const good = readFileSync(hello, "utf8").replace("v2:", "backend:");
    writeFileSync(hello, "export const broken = ;\n");
    let from = lines.length;
    writeFileSync(join(dir, "ember.json"), JSON.stringify({ ...cfg, functionsDir: "backend" }, null, 2));
    await logged(/^error: /, from);
    await session.idle();
    // Still the last build and its config: a vars reload applies them.
    from = lines.length;
    writeFileSync(join(dir, ".dev.vars"), "GREETING=three\n");
    await logged(/\.dev\.vars: reloaded/, from);
    await session.idle();
    expect(await env("GREETING")).toBe("v2:three");
    // A save in the new directory (watched now) builds the pending config.
    from = lines.length;
    writeFileSync(hello, good);
    await logged(/^reloaded$/, from);
    await session.idle();
    expect(await env("GREETING")).toBe("backend:three");
    // And later saves there keep reloading.
    from = lines.length;
    writeFileSync(hello, good.replace("backend:", "backend2:"));
    await logged(/^reloaded$/, from);
    await session.idle();
    expect(await env("GREETING")).toBe("backend2:three");
    // Back to ember/ for the tests below.
    from = lines.length;
    writeFileSync(join(dir, "ember.json"), JSON.stringify(cfg, null, 2));
    await logged(/ember\.json: reloaded/, from);
    await session.idle();
    rmSync(join(dir, "backend"), { recursive: true, force: true });
  });

  it("defineApp({ origins }): an entry without a value is an error, and the running app stays; then its page is let in", async () => {
    const page = "http://localhost:3000";
    const preflight = async () => {
      const res = await fetch(new URL("/api/action", session.url), { method: "OPTIONS", headers: { origin: page } });
      return [res.status, res.headers.get("access-control-allow-origin")];
    };
    const save = async (file: string, text: string, said: RegExp) => {
      const from = lines.length;
      writeFileSync(join(dir, file), text);
      await logged(said, from);
      await session.idle();
    };
    await session.idle();
    expect(await preflight()).toEqual([405, null]);
    const app = `import { defineApp, v } from "@freecorps/ember-server";\nexport default defineApp({ env: { WEB_URL: v.string() }, origins: (env) => [env.WEB_URL] });\n`;
    await save("ember/ember.config.ts", app, /^error: defineApp\(\{ origins \}\): entry 1 is not set \(no value: WEB_URL\)\.\n {2}Set WEB_URL in \.dev\.vars/);
    expect(await preflight()).toEqual([405, null]);
    // Its value alone lets the saved code run.
    await save(".dev.vars", `GREETING=three\nWEB_URL=${page}\n`, /^reloaded$/);
    expect(await preflight()).toEqual([204, page]);
    // A wrong value: the values of before go on.
    await save(".dev.vars", `GREETING=three\nWEB_URL=${page}/\n`, /^error: defineApp\(\{ origins \}\): entry 1, from WEB_URL, is not an exact origin/);
    expect(await preflight()).toEqual([204, page]);
    await expect(dev(loadProject(dir), { port: 0, persist: false, log: () => {} })).rejects.toThrow("entry 1, from WEB_URL, is not an exact origin");
    await save(".dev.vars", `GREETING=three\nWEB_URL=${page}\n`, /\.dev\.vars: reloaded/);
    const from = lines.length;
    rmSync(join(dir, "ember/ember.config.ts"));
    await logged(/^reloaded$/, from);
    await session.idle();
    expect(await preflight()).toEqual([405, null]);
  });

  it("the app's type errors come after its new version runs, and also when that version does not (#725)", async () => {
    await session.idle();
    const save = async (file: string, text: string | null) => {
      const from = lines.length;
      if (text === null) rmSync(join(dir, file));
      else writeFileSync(join(dir, file), text);
      await logged(/^(reloaded$|error: )/, from);
      await session.idle();
      return lines.slice(from).filter((l) => /^reloaded$|^error: |not assignable/.test(l));
    };
    const typeError = expect.stringMatching(/^warning: .*wrong\.ts:1:14 Type 'string' is not assignable to type 'number'\.$/);
    expect(await save("ember/wrong.ts", `export const wrong: number = "x";\n`)).toEqual(["reloaded", typeError]);
    const app = `import { defineApp, v } from "@freecorps/ember-server";\nexport default defineApp({ env: { NOT_SET: v.string() }, origins: (env) => [env.NOT_SET] });\n`;
    expect(await save("ember/ember.config.ts", app)).toEqual([expect.stringMatching(/^error: defineApp\(\{ origins \}\)/), typeError]);
    // A session that does not start says them too.
    const said: string[] = [];
    await expect(dev(loadProject(dir), { port: 0, persist: false, log: (l) => said.push(l) })).rejects.toThrow("NOT_SET");
    expect(said.filter((l) => l.includes("not assignable"))).toEqual([typeError]);
    await save("ember/ember.config.ts", null);
    await save("ember/wrong.ts", null);
  });

  it("idle() waits for a reload that is still in the watcher's debounce (#673)", async () => {
    const file = "saved-just-now.ts";
    const saved = new Promise<void>((r) => {
      const w = watch(join(dir, "ember"), { recursive: true }, (_event, f) => {
        if (String(f) !== file) return;
        w.close();
        r();
      });
    });
    const { builds } = session.stats;
    writeFileSync(join(dir, "ember", file), "export const saved = 1;\n");
    await saved;
    // The session's own watcher hears it at the same time as this one.
    await new Promise((r) => setTimeout(r, 25));
    expect(session.stats.builds).toBe(builds);
    await session.idle();
    expect(session.stats.builds).toBe(builds + 1);
  });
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
