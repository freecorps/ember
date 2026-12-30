// Global indexes end to end in `ember dev` (#248 slice 2c2): a real build, the Worker that ships, local shards and buckets.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { loadProject } from "../src/config.ts";
import { dev, type DevSession } from "../src/dev.ts";
import { DevIndexes, INDEXES_FILE } from "../src/dev-indexes.ts";
import { init } from "../src/init.ts";
import { adminRequest } from "../src/shards.ts";
import { TMP } from "./helpers.ts";

const dir = join(TMP, `dev-indexes-${process.pid}`);
const file = join(dir, ".ember/state", INDEXES_FILE);
let session: DevSession | null = null;
let lines: string[] = [];

const schema = (global: string) => writeFileSync(join(dir, "ember/schema.ts"), `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
export default defineSchema({
  shards: { room: defineShard({ key: v.string() }) },
  tables: { boxes: defineTable({ address: v.string() }).index("by_address", ["address"]${global}) },
});
`);
/** One reload for what was just written, and the watcher's own for the same write: it would cut the next request (#673). */
const reload = async () => {
  await session!.reload("code");
  await session!.idle();
};
const start = async () => {
  lines = [];
  session = await dev(loadProject(dir), { port: 0, log: (l) => void lines.push(l) });
  await session.idle();
};
const add = async (shard: string, address: string) => {
  const res = await fetch(new URL("/api/mutation", session!.url), { method: "POST", headers: { "content-type": "application/json", origin: session!.url.origin }, body: JSON.stringify({ fn: "boxes:add", args: { address }, shard }) });
  expect(res.status, await res.clone().text()).toBe(200);
};
const lookup = async (address: string) => {
  const r = await adminRequest<{ claimants: Array<{ shard: string }>; complete: boolean }>({ url: session!.url.origin, adminToken: session!.adminToken }, "POST", "/api/_ember/directory/lookup", { index: "boxes.by_address", key: [address] });
  return { shards: r.claimants.map((c) => c.shard).sort(), complete: r.complete };
};
/**
 * `complete` follows a walk once the shards' last batches say that nothing more comes (`more: false`), at once as a rule. The
 * watcher's own reload, after a file this test wrote, may kill a shard just before: then its alarm sends it, 30 s later at most (§3.3).
 */
const settled = (address: string, shards: string[]) => vi.waitFor(async () => expect(await lookup(address)).toEqual({ shards, complete: true }), { timeout: 45_000, interval: 50 });
/** After a build: every claimant is there at once. */
const built = async (address: string, shards: string[]) => {
  expect((await lookup(address)).shards).toEqual(shards);
  await settled(address, shards);
};
const kept = () => JSON.parse(readFileSync(file, "utf8")) as { secret: string; indexes: Record<string, { build: number; removed: number; erased: number; ready: number }> };
const said = () => lines.filter((l) => l.includes("global indexes"));

beforeAll(() => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  init({ dir, project: "devgidx" });
  for (const f of ["messages", "crons"]) rmSync(join(dir, `ember/${f}.ts`), { force: true });
  writeFileSync(join(dir, "ember/boxes.ts"), `import { v } from "@freecorps/ember-server";
import { mutation } from "./_generated/server";
export const add = mutation({ args: { address: v.string() }, handler: (ctx, a) => void ctx.db.insert("boxes", a) });
`);
  schema("");
});
afterAll(async () => {
  await session?.close();
  rmSync(dir, { recursive: true, force: true });
});

it("a reload that adds an index collects the rows of idle shards, a restart keeps the build, and an index that was away is built again", async () => {
  await start();
  await add("room:a", "x@example.com");
  expect(said()).toEqual([]);

  schema(", { global: true }");
  await reload();
  expect(said()).toEqual(["global indexes: boxes.by_address: complete (2 shards asked)"]);
  await built("x@example.com", ["room:a"]);
  await settled("nobody@example.com", []);
  const [id, first] = Object.entries(kept().indexes)[0]!;

  // The same build, and nothing asked.
  await session!.reload("vars");
  await session!.close();
  await start();
  expect(said()).toEqual([]);
  expect(kept().indexes[id]).toEqual(first);
  expect(await lookup("nobody@example.com")).toEqual({ shards: [], complete: true });

  // Away: what is written meanwhile reaches no bucket.
  schema("");
  await reload();
  expect(kept().indexes[id]).toMatchObject({ build: first.build, ready: 0 });
  expect(kept().indexes[id]!.removed).toBeGreaterThan(first.build);
  expect(kept().indexes[id]!.erased).toBe(kept().indexes[id]!.removed);
  await add("room:b", "x@example.com");
  schema(", { global: true }");
  await reload();
  await built("x@example.com", ["room:a", "room:b"]);
  expect(kept().indexes[id]!.build).toBeGreaterThan(kept().indexes[id]!.removed);
}, 240_000);

it("a build that a session did not end is gone on with by the next one", async () => {
  await session!.close();
  const s = kept();
  const [id, r] = Object.entries(s.indexes)[0]!;
  writeFileSync(file, JSON.stringify({ ...s, indexes: { [id]: { ...r, ready: 0 } } }));
  await start();
  expect(said()).toEqual(["global indexes: boxes.by_address: complete (3 shards asked)"]);
  expect(kept().indexes[id]).toEqual(r);
}, 60_000);

it("buckets that are not those the build was announced to: a new build, by the next reload", async () => {
  await session!.close();
  const s = kept();
  const [id, r] = Object.entries(s.indexes)[0]!;
  writeFileSync(file, JSON.stringify({ ...s, indexes: { [id]: { ...r, ready: 0, incs: "other" } } }));
  await start();
  expect(said()).toEqual([expect.stringContaining(`the index buckets are not those of the build ${r.build}`)]);
  await reload();
  expect(kept().indexes[id]!.build).toBeGreaterThan(r.build);
  expect(kept().indexes[id]!.ready).toBe(kept().indexes[id]!.build);
  await built("x@example.com", ["room:a", "room:b"]);
}, 120_000);

it("a new state with an index: the runtime is not restarted after the session says that it is ready (#1047)", async () => {
  await session!.close();
  rmSync(join(dir, ".ember/state"), { recursive: true, force: true });
  const setOptions = vi.spyOn(Miniflare.prototype, "setOptions");
  let before = -1;
  lines.length = 0;
  session = await dev(loadProject(dir), {
    port: 0,
    log: (l) => {
      lines.push(l);
      if (l.startsWith("ember dev: ")) before = setOptions.mock.calls.length;
    },
  });
  await session.idle();
  expect(said()).toEqual([expect.stringMatching(/complete/)]);
  expect(before).toBeGreaterThan(0);
  expect(setOptions.mock.calls.length).toBe(before);
  setOptions.mockRestore();
}, 60_000);

it("a local state in the global layout refuses an index, naming the state to delete", async () => {
  const { codegen } = await import("../src/codegen/index.ts");
  const manifest = (await codegen(loadProject(dir))).manifest.schema;
  const plan = (layout: "global" | "buckets") => () => new DevIndexes(loadProject(dir), { persist: false, layout }).plan(manifest as never);
  expect(plan("global")).toThrow(/boxes\.by_address\) live in the buckets.*delete .*\.ember\/state/s);
  expect(plan("buckets")).not.toThrow();
});
