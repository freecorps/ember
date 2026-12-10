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
    expect(devDirectoryMismatch(p, born, null)).toMatch(/could not be read/);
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
