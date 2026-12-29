// The third part of the staged import (#223, docs/design/import-at-scale.md §6): files that go up many at once, verify that asks many shards
// at once, and what the plan warns about. In memory: the target keeps files and rows and nothing else.
import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { deflate } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DocSetHash, defineImport, defineSchema, defineShard, defineTable, makeConvexId, seededRandom, storageDigestDoc, v } from "@freecorps/ember-server";
import type { Project } from "../src/config.ts";
import { importConvex, indexBytes, inOrder, verifyConvex, type ConvexImportOptions, type ImportTarget } from "../src/import-convex.ts";
import { ZipWriter } from "../src/zip.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `import-storage-${process.pid}`);
const project = { root, dir: root, stateDir: join(root, ".ember") } as unknown as Project;
const schema = defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    notes: defineTable({ org: v.string(), file: v.optional(v.file()) }).index("by_org", ["org"]),
    users: defineTable({ org: v.string() }).shard("org", "org").index("by_org", ["org"]),
  },
});
vi.mock("../src/build.ts", async (original) => ({
  ...(await original<typeof import("../src/build.ts")>()),
  loadProjectCode: async () => ({ schema, codeHash: "a", importConfig: defineImport({ route: (_t, d) => (d.org ? `org:${d.org}` : null) }) }),
}));

// (Nothing here cuts the power.)
vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()), fsyncSync: () => {}, fsync: (_fd: number, done: (e: null) => void) => queueMicrotask(() => done(null)) }));

beforeAll(() => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => rmSync(join(root, ".ember"), { recursive: true, force: true }));

const rnd = seededRandom(4);
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
type FileOf = { id: string; text: string; orgs: string[]; sha256?: string };
/** A snapshot with a note for each file and shard that has it. */
async function snapshot(name: string, files: FileOf[]): Promise<string> {
  const zip = join(root, name);
  const w = new ZipWriter(zip);
  const lines = (rows: object[]) => rows.map((x) => `${JSON.stringify(x)}\n`).join("");
  await w.add("_tables/documents.jsonl", lines([{ name: "notes", id: 10001 }, { name: "users", id: 10002 }]));
  await w.add("notes/documents.jsonl", lines(files.flatMap((f) => f.orgs.map((org) => ({ _id: makeConvexId(10001, rnd), _creationTime: 1, org, file: f.id })))));
  await w.add("_storage/documents.jsonl", lines(files.map((f) => ({ _id: f.id, _creationTime: 1, ...(f.sha256 ? { sha256: f.sha256 } : {}) }))));
  for (const f of files) await w.add(`_storage/${f.id}`, f.text);
  await w.close();
  return zip;
}
const filesOf = (n: number, orgs: (i: number) => string[]): FileOf[] => Array.from({ length: n }, (_, i) => ({ id: makeConvexId(10003, rnd), text: `file ${i % 900}`, orgs: orgs(i) }));

type Row = { id: string; sha256: string };
function environment(o: { bucket?: boolean; layout?: string } = {}) {
  const blobs = new Set<string>();
  const rows = new Map<string, Map<string, Row>>();
  const at = { calls: [] as string[], now: 0, most: 0, puts: new Map<string, number>(), mostPuts: 0 };
  /** Before the answer to call `n`. */
  const world = { on: (_path: string, _n: number): Response | void | Promise<Response | void> => undefined, blobs, rows, at, /** This shard says that it lacks a file. */ lacks: null as string | null };
  const answer = (path: string, q: URLSearchParams, init?: RequestInit): object => {
    if (path === "blob") {
      const [shard, hash] = [q.get("shard")!, q.get("sha256")!];
      expect(sha(init!.body as Uint8Array)).toBe(hash);
      blobs.add(`${shard} ${hash}`);
      return { key: hash, exists: false };
    }
    if (path === "hash") {
      const shard = q.get("shard")!;
      const tables = q.get("tables")!.split(",").map((table) => {
        const h = new DocSetHash();
        if (table === "_storage") for (const r of rows.get(shard)?.values() ?? []) h.add(storageDigestDoc({ ...r, size: (r as unknown as { size: number }).size, contentType: null }));
        return { table, count: h.count, sum: h.sum };
      });
      return { tables, next: null };
    }
    const b = JSON.parse(typeof init!.body === "string" ? init!.body : new TextDecoder().decode(init!.body as Uint8Array)) as { shard: string; rows: Row[]; tables: Array<{ table: string; docs: unknown[] }> };
    if (path === "load") return { state: "applied", tables: b.tables.map((t) => ({ table: t.table, written: t.docs.length, invalid: [] })) };
    if (path === "finish") return world.lacks === b.shard ? { missingFiles: { count: 1, ids: ["x"] } } : {};
    if (path !== "files") return {};
    for (const r of b.rows) {
      if (!blobs.has(`${b.shard} ${r.sha256}`)) throw new Error(`${b.shard} got ${r.id} before its bytes`);
      rows.set(b.shard, rows.get(b.shard) ?? new Map()).get(b.shard)!.set(r.id, r);
    }
    return { here: [] };
  };
  const target: ImportTarget = {
    url: "http://127.0.0.1:3/",
    adminToken: "t",
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const path = url.pathname.split("/").at(-1)!;
      if (path === "capabilities") return Response.json({ features: ["import/load", "import/hash/tables"], directory: { layout: o.layout ?? "buckets" } });
      at.calls.push(path);
      const shard = url.searchParams.get("shard")!;
      at.most = Math.max(at.most, ++at.now);
      if (path === "blob") at.puts.set(shard, (at.puts.get(shard) ?? 0) + 1), (at.mostPuts = Math.max(at.mostPuts, at.puts.get(shard)!));
      try {
        await new Promise((f) => setImmediate(f));
        const other = await world.on(path, at.calls.length);
        if (other) return other;
        if (path === "blob" && o.bucket === false) return Response.json({ ok: false, error: { code: "files_unavailable", message: "no bucket" } }, { status: 501 });
        return Response.json({ ok: true, value: answer(path, url.searchParams, init) });
      } finally {
        at.now--;
        if (path === "blob") at.puts.set(shard, at.puts.get(shard)! - 1);
      }
    }) as typeof fetch,
  };
  const log: string[] = [];
  const run = (zip: string, x: Partial<ConvexImportOptions> = {}) => importConvex({ project, zip, target, patienceMs: 0, log: (l) => log.push(l), ...x });
  const verify = (zip: string, concurrency?: number) => verifyConvex({ project, zip, target, log: (l) => log.push(l), ...(concurrency ? { concurrency } : {}) });
  /** Each file is in the shards of its documents, with its own bytes, and in no other. */
  const whole = (files: FileOf[]) => {
    const has = [...rows].flatMap(([shard, all]) => [...all.values()].map((r) => `${shard} ${r.id} ${r.sha256}`)).sort();
    expect(has).toEqual(files.flatMap((f) => f.orgs.map((org) => `org:${org} ${f.id} ${sha(f.text)}`)).sort());
  };
  return { ...world, world, log, run, verify, whole };
}

describe("files", () => {
  it("go up many at once, also to one shard, never more than --concurrency, and before the rows that name them", async () => {
    const files = filesOf(2300, (i) => (i % 10 ? ["a"] : ["a", `b${i % 70}`]));
    const zip = await snapshot("many.zip", files);
    const e = environment();
    // The first 20 are answered once all of them are there.
    let [n, go] = [0, () => {}];
    const all = new Promise<void>((f) => (go = f));
    e.world.on = (path) => (path !== "blob" || ++n > 20 ? undefined : n === 20 ? go() : all);
    const r = await e.run(zip, { concurrency: 20 });
    e.whole(files);
    expect(r.files).toMatchObject({ entries: 2300, imported: 2300, uploads: 2530, shaMismatch: 0 });
    expect([e.at.most, e.at.mostPuts > 10]).toEqual([20, true]);
    // The next run has nothing to do.
    e.at.calls.length = 0;
    await e.run(zip);
    expect(e.at.calls).toEqual([]);
  });

  it("a run that was stopped sends again only the block that was under way", async () => {
    const files = filesOf(2300, (i) => [`o${i % 7}`]);
    const zip = await snapshot("stopped.zip", files);
    // In the bytes of the second block, and at its rows.
    for (const [path, nth] of [["blob", 1500], ["files", 7 * 1 + 3]] as const) {
      rmSync(join(root, ".ember"), { recursive: true, force: true });
      const e = environment();
      let seen = 0;
      e.world.on = (p) => (p === path && ++seen === nth ? Response.json({ ok: false, error: { code: "Stop", message: "stopped" } }, { status: 400 }) : undefined);
      await expect(e.run(zip, { concurrency: 8 })).rejects.toThrow("stopped");
      expect(e.at.now).toBe(0);
      e.at.calls.length = 0;
      await e.run(zip, { concurrency: 8 });
      expect(e.at.calls.filter((c) => c === "blob")).toHaveLength(1300);
      e.whole(files);
    }
  });

  it("go again to a shard that lacks some, and to no other", async () => {
    const files = filesOf(40, (i) => (i % 4 ? ["a"] : ["a", "b"]));
    const zip = await snapshot("again.zip", files);
    const e = environment();
    e.world.lacks = "org:b";
    expect((await e.run(zip)).missing).toEqual(["org:b"]);
    e.rows.get("org:b")!.clear();
    e.world.lacks = null;
    e.at.calls.length = 0;
    expect((await e.run(zip)).missing).toBeUndefined();
    expect(e.at.calls.filter((c) => c !== "begin")).toEqual([...Array<string>(10).fill("blob"), "files", "finish"]);
    e.whole(files);
  });

  it("a stop while they go again to a shard is no reason to send one again to another, where the app deleted it", async () => {
    const files = filesOf(2300, (i) => (i % 2 ? ["a"] : ["a", "b"]));
    const zip = await snapshot("again-stopped.zip", files);
    const e = environment();
    e.world.lacks = "org:b";
    await e.run(zip);
    const gone = files.at(-1)!;
    e.rows.get("org:a")!.delete(gone.id);
    // (In the second block of two.)
    let seen = 0;
    e.world.on = (p) => (p === "blob" && ++seen === 1100 ? Response.json({ ok: false, error: { code: "Stop", message: "stopped" } }, { status: 400 }) : undefined);
    await expect(e.run(zip)).rejects.toThrow("stopped");
    e.world.on = () => undefined;
    e.world.lacks = null;
    await e.run(zip);
    expect(e.rows.get("org:a")!.has(gone.id)).toBe(false);
    expect([e.rows.get("org:a")!.size, e.rows.get("org:b")!.size]).toEqual([2299, 1150]);
  });

  it("never more than 64 MB of them at once: the Worker holds each one whole", async () => {
    const files = filesOf(5, () => ["a"]).map((f, i) => ({ ...f, text: String(i).padEnd(20 * 1024 * 1024, "x") }));
    const e = environment();
    // The first three are answered after more work than it takes to read the other two, which would be here by then.
    let [n, go] = [0, () => {}];
    const three = new Promise<void>((f) => (go = f));
    e.world.on = async (path) => {
      if (path !== "blob" || ++n > 3) return;
      if (n === 3) go();
      await three;
      await promisify(deflate)(files.map((f) => f.text).join(""));
    };
    await e.run(await snapshot("heavy.zip", files));
    expect(e.at.mostPuts).toBe(3);
    e.whole(files);
  });

  it("without a bucket: said once, the documents stay, and a later run sends the files", async () => {
    const files = filesOf(30, () => ["a"]);
    const zip = await snapshot("bucket.zip", files);
    const o = { bucket: false };
    const e = environment(o);
    const r = await e.run(zip, { concurrency: 4 });
    // (Four files, each asked for four times, as after any 5xx. No other one is tried.)
    expect(e.at.calls.filter((c) => c === "blob")).toHaveLength(16);
    expect(r.warnings.filter((w) => /has no files bucket/.test(w))).toHaveLength(1);
    expect([r.files.imported, r.tables.notes!.imported, e.rows.size]).toEqual([0, 30, 0]);
    o.bucket = true;
    expect((await e.run(zip)).files.imported).toBe(30);
    e.whole(files);
  });

  it("whose bytes are not what the snapshot says are named in its order, by the import and by verify", async () => {
    const files = filesOf(200, () => ["a"]).map((f, i) => (i % 50 === 7 ? { ...f, sha256: "0".repeat(64) } : f));
    const zip = await snapshot("bytes.zip", files);
    const e = environment();
    expect((await e.run(zip)).files.shaMismatch).toBe(4);
    const wrong = files.filter((f) => f.sha256).map((f) => f.id);
    const named = () => e.log.flatMap((l) => /_storage (\S+): sha256 in the snapshot/.exec(l)?.[1] ?? []);
    expect(named()).toEqual(wrong);
    e.log.length = 0;
    expect((await e.verify(zip)).warnings).toHaveLength(4);
    expect(named()).toEqual(wrong);
  });
});

describe("verify", () => {
  it("asks many shards at once, no more than --concurrency, and names what differs in the order of the shards", async () => {
    const files = filesOf(300, (i) => [`s${String(i % 100).padStart(2, "0")}`]);
    const zip = await snapshot("verify.zip", files);
    const e = environment();
    await e.run(zip);
    e.at.most = 0;
    let [n, go] = [0, () => {}];
    const all = new Promise<void>((f) => (go = f));
    e.world.on = () => (++n > 12 ? undefined : n === 12 ? go() : all);
    for (const s of ["org:s70", "org:s03", "org:s41"]) e.rows.get(s)!.clear();
    const r = await e.verify(zip, 12);
    expect(e.at.most).toBe(12);
    // (This target has the hash of its files alone.)
    expect(r.mismatches.filter((m) => m.table === "_storage").map((m) => [m.shard, m.expected.count, m.actual.count])).toEqual([["org:s03", 3, 0], ["org:s41", 3, 0], ["org:s70", 3, 0]]);
    expect(r.mismatches.map((m) => m.shard)).toEqual(r.mismatches.map((m) => m.shard).sort());
    expect(r.compared).toBe(200);
  });

  it("ends with the error of a shard, and asks no other after it", async () => {
    const files = filesOf(300, (i) => [`s${i}`]);
    const zip = await snapshot("refused.zip", files);
    const e = environment();
    await e.run(zip);
    e.at.calls.length = 0;
    e.world.on = (path, n) => (path === "hash" && n === 20 ? Response.json({ ok: false, error: { code: "Broken", message: "no hash" } }, { status: 400 }) : undefined);
    await expect(e.verify(zip, 4)).rejects.toThrow("no hash");
    expect(e.at.calls.length).toBeLessThan(30);
    expect(e.at.now).toBe(0);
  });
});

describe("what is read many at once", () => {
  it("comes in its order, and one that fails before its turn is an error at its turn", async () => {
    const later = (ms: number) => new Promise((f) => setTimeout(f, ms));
    const items = async function* () { for (let i = 0; i < 20; i++) yield i; };
    const got: number[] = [];
    let ended = 0;
    const all = async () => {
      for await (const x of inOrder(items(), 8, async (i) => {
        try {
          if (i === 9) throw new Error("the tenth");
          await later(i % 8 ? 0 : 20);
          return i;
        } finally {
          ended++;
        }
      })) got.push(x);
    };
    // (A rejection that nobody hears would fail this run.)
    await expect(all()).rejects.toThrow("the tenth");
    expect([got, ended]).toEqual([[0, 1, 2, 3, 4, 5, 6, 7, 8], 17]);
  });
});

describe("what the plan warns about", () => {
  it("shards that get too much, with what the indexes add, the largest first", async () => {
    const zip = await snapshot("large.zip", filesOf(60, (i) => [i < 30 ? "a" : i < 50 ? "b" : "c"]));
    const said = async (largeShard: number) => {
      rmSync(join(root, ".ember"), { recursive: true, force: true });
      return (await environment().run(zip, { largeShard })).warnings.flatMap((w) => /^(\S+) gets about/.exec(w)?.[1] ?? []);
    };
    const each = 120 + JSON.stringify({ _id: makeConvexId(10001, rnd), _creationTime: 1, org: "a", file: makeConvexId(10003, rnd) }).length;
    expect(await said(10 * each + 100)).toEqual(["org:a", "org:b"]);
    expect(await said(20 * each + 100)).toEqual(["org:a"]);
    expect(await said(30 * each + 100)).toEqual([]);
  });

  it("more than 10,000 shards that the older shard catalog has to write one by one", async () => {
    const notes = async (name: string, n: number) => {
      const w = new ZipWriter(join(root, name));
      await w.add("notes/documents.jsonl", Array.from({ length: n }, (_, i) => `${JSON.stringify({ _id: makeConvexId(10001, rnd), _creationTime: 1, org: `n${i}` })}\n`).join(""));
      await w.close();
      return join(root, name);
    };
    const said = async (layout: string, zip: string) => {
      rmSync(join(root, ".ember"), { recursive: true, force: true });
      return (await environment({ layout }).run(zip)).warnings.filter((w) => /ember shards directory migrate/.test(w));
    };
    const many = await notes("shards.zip", 10_001);
    expect(await said("global", many)).toEqual([expect.stringContaining("writes to 10001 shards")]);
    expect(await said("buckets", many)).toEqual([]);
    expect(await said("global", await notes("few.zip", 10_000))).toEqual([]);
  });

  it("counts an index's keys, which are longer in a table without .shard()", () => {
    expect([indexBytes(schema.manifest.tables.notes!), indexBytes(schema.manifest.tables.users!)]).toEqual([120, 47]);
  });
});
