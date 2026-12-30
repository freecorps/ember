// `ember dev`'s shard catalog layout (#218 slice 8, docs/design/catalog.md §9.6 W16, Z2, AA4; D-86): a state is new
// only when `.ember/state` is missing, and a new one asked for `buckets` (the default) is born, recorded in a state file
// inside that directory; an existing state without the file stays `global` and is never re-born (the notice names the
// fix); a born state refuses `global` or another N; the layout the local runtime reports must match. End to end in
// Miniflare: a fresh persisted state commits a named shard through its bucket and lists it, the next run reads the
// file, and a state whose file was deleted by hand is refused rather than run `global` over a bucketed catalog.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DirectoryLayoutError, loadProject, projectFrom, validateConfig, type EmberConfigFile, type Project } from "../src/config.ts";
import { dev } from "../src/dev.ts";
import { devDirectory, devDirectoryMismatch, STATE_FILE } from "../src/dev-directory.ts";
import { codegen } from "../src/codegen/index.ts";
import { e2eeDeployGuard } from "../src/deploy/preflight.ts";
import { init } from "../src/init.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `dev-directory-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

let k = 0;
function repo(extra: Partial<EmberConfigFile> = {}): Project {
  const dir = join(root, `p${k++}`);
  mkdirSync(dir, { recursive: true });
  const config = validateConfig({ project: "devdir", compatibilityDate: "2026-10-01", environments: { prod: {} }, ...extra });
  writeFileSync(join(dir, "ember.json"), JSON.stringify(config, null, 2));
  return projectFrom(dir, config);
}
const stateDir = (p: Project) => join(p.stateDir, "state");
const stateFile = (p: Project) => join(stateDir(p), STATE_FILE);

describe("the local state's layout (W16, Z2, AA4, D-86)", () => {
  it("a new persisted state (no .ember/state) is born bucketed with N = 32: the file is written, the binding carries born", () => {
    const p = repo();
    const d = devDirectory(p, { persist: true });
    expect(d).toEqual({ layout: "buckets", n: 32, born: true, binding: "buckets:32:dev:86400:born", created: true });
    expect(JSON.parse(readFileSync(stateFile(p), "utf8"))).toEqual({ layout: "buckets", n: 32, born: true });
    // The next run reads the file: the same layout, not a new state.
    expect(devDirectory(p, { persist: true })).toEqual({ ...d, created: false });
  });

  it("environments.local.directory, else the top-level one, sets the layout and N of a new state", () => {
    expect(devDirectory(repo({ directory: { buckets: 64 } }), { persist: true })).toMatchObject({ layout: "buckets", n: 64, binding: "buckets:64:dev:86400:born" });
    const g = repo({ directory: { layout: "buckets" }, environments: { prod: {}, local: { directory: { layout: "global" } } } });
    expect(devDirectory(g, { persist: true })).toEqual({ layout: "global" });
    expect(existsSync(stateFile(g))).toBe(false);
  });

  it("persistence off: no state directory, every run a fresh born state, no file", () => {
    const p = repo();
    expect(devDirectory(p, { persist: false })).toMatchObject({ layout: "buckets", born: true, created: true });
    expect(existsSync(stateDir(p))).toBe(false);
  });

  it("AA4: an existing state directory without the file stays global, never re-born; buckets asked prints the notice with the fix (D-86)", () => {
    const p = repo();
    mkdirSync(stateDir(p), { recursive: true });
    expect(devDirectory(p, { persist: true })).toEqual({ layout: "global" });
    expect(existsSync(stateFile(p))).toBe(false);
    const asked = repo({ directory: { layout: "buckets" } });
    mkdirSync(stateDir(asked), { recursive: true });
    const d = devDirectory(asked, { persist: true });
    expect(d.layout).toBe("global");
    expect(d.layout === "global" && d.notice).toBe(
      `note: ember.json asks the buckets layout, but the local state in ${stateDir(asked)} predates it and stays global: a local migration has no registry to record it, so it would be lossy (D-86). To start a fresh bucketed state, delete ${stateDir(asked)} (its local data is lost).`,
    );
    // Never migrated or deleted automatically: still no file, the directory kept.
    expect(existsSync(stateFile(asked))).toBe(false);
    expect(existsSync(stateDir(asked))).toBe(true);
  });

  it("a born state refuses global or another N, naming both fixes", () => {
    const p = repo();
    devDirectory(p, { persist: true });
    const global = { ...p, config: { ...p.config, directory: { layout: "global" as const } } };
    expect(() => devDirectory(global, { persist: true })).toThrow(DirectoryLayoutError);
    expect(() => devDirectory(global, { persist: true })).toThrow(new RegExp(`there is no way back to global. Either delete the local state directory ${stateDir(p).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    const other = { ...p, config: { ...p.config, directory: { buckets: 64 } } };
    expect(() => devDirectory(other, { persist: true })).toThrow(/bucketed with N = 32 and ember.json asks directory.buckets = 64: N is fixed once bucketed/);
  });

  it("a bundle whose runtime has no bucket support (review A on #390, A-M2): a new state starts global with the upgrade named and no state file; a born state is refused naming the upgrade, never a fix that loops", () => {
    const p = repo();
    const d = devDirectory(p, { persist: true, protocol: null });
    expect(d).toMatchObject({ layout: "global", notice: expect.stringMatching(/no bucket support, so the new local state starts on the global layout.*upgrade the project's @freecorps\/ember-runtime/) });
    expect(existsSync(stateFile(p))).toBe(false);
    // Miniflare then creates the state directory: the next run stays global (AA4); asked buckets, the notice names the
    // upgrade before the deletion, so deleting alone never re-creates a global state in a loop.
    mkdirSync(stateDir(p), { recursive: true });
    expect(devDirectory(p, { persist: true, protocol: null })).toEqual({ layout: "global" });
    const asked = { ...p, config: { ...p.config, directory: { layout: "buckets" as const } } };
    expect(devDirectory(asked, { persist: true, protocol: null })).toMatchObject({ layout: "global", notice: expect.stringMatching(/To start a fresh bucketed state, upgrade the project's @freecorps\/ember-runtime .*, then delete/) });
    // A born state (its file) on a runtime without bucket support: refused, the upgrade named, no deletion advised.
    const born = repo();
    devDirectory(born, { persist: true, protocol: 1 });
    expect(() => devDirectory(born, { persist: true, protocol: null })).toThrow(DirectoryLayoutError);
    expect(() => devDirectory(born, { persist: true, protocol: null })).toThrow(/the local state is bucketed .* has no bucket support: upgrade the project's @freecorps\/ember-runtime \(`bun add @freecorps\/ember-runtime@latest`\), then run `ember dev` again\.$/);
    // With protocol 1 the state is unchanged.
    expect(devDirectory(born, { persist: true, protocol: 1 })).toMatchObject({ layout: "buckets", born: true, created: false });
  });

  it("a runtime older than /shards/migration (404, `absent`): a global state runs; a bucketed one is refused naming the upgrade (A-M2)", () => {
    const p = repo({ directory: { layout: "global" } });
    expect(devDirectoryMismatch(p, { layout: "global" }, "absent")).toBeNull();
    // An existing pre-slice-8 state (a directory, no file) on that runtime.
    const old = repo();
    mkdirSync(stateDir(old), { recursive: true });
    const decided = devDirectory(old, { persist: true, protocol: null });
    expect(decided.layout).toBe("global");
    expect(devDirectoryMismatch(old, decided, "absent")).toBeNull();
    expect(devDirectoryMismatch(old, { layout: "buckets", n: 32, born: true, binding: "buckets:32:dev:86400:born", created: false }, "absent")).toMatch(/no bucket support .* upgrade the project's @freecorps\/ember-runtime/);
    // Unreadable for another reason: still refused.
    expect(devDirectoryMismatch(old, decided, null)).toMatch(/could not be read/);
  });

  it("a truncated or hand-edited state file is refused with the fixes, never a raw parse error (Mira on #390)", () => {
    const p = repo();
    devDirectory(p, { persist: true });
    for (const text of ['{"layout": "buck', "null", '"buckets"', '{"layout":"buckets"}']) {
      writeFileSync(stateFile(p), text);
      expect(() => devDirectory(p, { persist: true })).toThrow(DirectoryLayoutError);
      expect(() => devDirectory(p, { persist: true })).toThrow(/is not an ember dev state file\. Either delete the local state directory/);
    }
  });

  it("the runtime's layout must be the decided one", () => {
    const p = repo();
    const born = devDirectory(p, { persist: false });
    expect(devDirectoryMismatch(p, born, { layout: "buckets", n: 32, incarnation: "dev" })).toBeNull();
    expect(devDirectoryMismatch(p, born, { layout: "buckets", n: 64 })).toMatch(/runs N = 64, but its state file says N = 32/);
    expect(devDirectoryMismatch(p, born, { layout: "buckets", n: 32, mismatch: "layout disagrees" })).toMatch(/refuses every call \(layout disagrees\)/);
    // Nothing was read, so nothing is wrong with the state: no word of deleting it (#1038).
    const unread = devDirectoryMismatch(p, born, null, { url: new URL("http://127.0.0.1:8787/"), why: "HTTP 401" })!;
    expect(unread).toMatch(/could not be read at http:\/\/127\.0\.0\.1:8787 \(HTTP 401\)/);
    expect(unread).not.toMatch(/delete|ember\.json/i);
    expect(devDirectoryMismatch(p, { layout: "global" }, { layout: "global", n: null })).toBeNull();
    expect(devDirectoryMismatch(p, { layout: "global" }, { layout: "buckets", n: 32 })).toMatch(/runs the buckets layout, but it has no state file and says global/);
  });
});

describe("ember dev with a persisted state, end to end (Miniflare)", () => {
  it("born: a named shard commits through its bucket and is listed; the next run reads the file; a deleted file is refused, not re-born nor run global", async () => {
    const dir = join(root, "e2e");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    init({ dir, project: "devdire2e" });
    writeFileSync(join(dir, "ember/probe.ts"), `import { action } from "./_generated/server";\nexport const rooms = action({ handler: async (ctx) => (await ctx.shards.list("room")).shards.map((s) => s.shard) });\n`);
    const project = loadProject(dir);
    const lines: string[] = [];
    const call = async (url: URL, kind: "mutation" | "action", body: unknown) => {
      const res = await fetch(new URL(`/api/${kind}`, url), { method: "POST", headers: { "content-type": "application/json", origin: url.origin }, body: JSON.stringify(body) });
      const out = (await res.json()) as { ok: boolean; value?: unknown };
      expect(out, JSON.stringify(body)).toMatchObject({ ok: true });
      return out.value;
    };
    const send = (url: URL, shard: string) => call(url, "mutation", { fn: "messages:send", args: { channel: "c", author: "a", body: "hi" }, shard });
    let s = await dev(project, { port: 0, persist: true, log: (l) => lines.push(l) });
    try {
      expect(lines).toContain("shard catalog: buckets (N = 32, born, a new state)");
      expect(JSON.parse(readFileSync(join(project.stateDir, "state", STATE_FILE), "utf8"))).toEqual({ layout: "buckets", n: 32, born: true });
      await send(s.url, "room:a");
      expect(await call(s.url, "action", { fn: "probe:rooms", args: {}, shard: "global:main" })).toEqual(["room:a"]);
    } finally {
      await s.close();
    }
    lines.length = 0;
    s = await dev(project, { port: 0, persist: true, log: (l) => lines.push(l) });
    try {
      expect(lines).toContain("shard catalog: buckets (N = 32, born)");
      await send(s.url, "room:b");
      expect(await call(s.url, "action", { fn: "probe:rooms", args: {}, shard: "global:main" })).toEqual(["room:a", "room:b"]);
      // #203 on the new default (review A on #390, A-m6): the e2ee deploy guard's coverage over a born state (no per-shard
      // D1 row; the catalog is the runtime's `kinds=all` stream and the root's directory conditions) is complete and
      // asks every shard.
      const manifest = (await codegen(project)).manifest.schema as { version: string };
      const report = await e2eeDeployGuard({ url: s.url.href, adminToken: s.adminToken, schema: manifest, catalog: async () => [], directory: true, log: () => {} });
      expect(report).toMatchObject({ complete: true, refusals: [], unchecked: [] });
      expect(report.shards).toBe(3); // global:main, room:a, room:b
    } finally {
      await s.close();
    }
    // The file deleted by hand: the state directory exists, so it is no new state (AA4); the runtime still reports the
    // bucketed catalog the state holds, so the run is refused with the fixes instead of serving it as global.
    rmSync(join(project.stateDir, "state", STATE_FILE));
    await expect(dev(project, { port: 0, persist: true, log: () => {} })).rejects.toThrow(/runs the buckets layout, but it has no state file and says global/);
    expect(existsSync(join(project.stateDir, "state", STATE_FILE))).toBe(false);
  }, 120_000);
});
