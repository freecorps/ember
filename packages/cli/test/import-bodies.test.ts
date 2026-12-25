// The bodies of `v.blob()` fields through `ember export`, `ember import ember` and `ember import convex` (#244, docs/design/blob-fields.md
// §7): the CLI's own client against the engine's importer, with a bucket in memory. The endpoints themselves are in runtime test/blobs.test.ts.
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { BLOB_MAX_BYTES, BlobBodies, createEngine, defineSchema, defineTable, EmberError, makeConvexId, mutationGeneric as mutation, newImportKey, seededRandom, v, type Engine, type ImportBody, type ImportExportPage, type SqlDriver } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { loadProject, type Project } from "../src/config.ts";
import { exportEmber, importEmber } from "../src/export.ts";
import { importConvexDeltas } from "../src/import-convex-delta.ts";
import { importConvex, verifyConvex, type ImportTarget } from "../src/import-convex.ts";
import { ZipReader, ZipWriter } from "../src/zip.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `import-bodies-${process.pid}`);
const PAGES = 10031;
const rnd = seededRandom(12);
const BIG = "é".repeat(20_000);
const SCHEMA = `defineSchema({ tables: { pages: defineTable({ org: v.string(), html: v.blob(), raw: v.optional(v.blob()) }), plain: defineTable({ org: v.string() }) } })`;
const schema = defineSchema({ tables: { pages: defineTable({ org: v.string(), html: v.blob(), raw: v.optional(v.blob()) }), plain: defineTable({ org: v.string() }) } });
const any = v.unsafeAny;
const functions = { t: {
  insert: mutation({ args: { table: any(), doc: any() }, handler: ((ctx: any, a: any) => ctx.db.insert(a.table, a.doc)) as never }),
  patch: mutation({ args: { id: any(), doc: any() }, handler: ((ctx: any, a: any) => ctx.db.patch(a.id, a.doc)) as never }),
} };

type ShardOf = { engine: Engine; driver: SqlDriver };
/** An environment: its shards and its bucket, behind the `import/*` endpoints. `on`: before each call. */
function deployment(o: { on?: (call: string, d: ReturnType<typeof deployment>) => void } = {}) {
  const shards = new Map<string, ShardOf>();
  const bucket = new Map<string, Uint8Array>();
  const calls: string[] = [];
  const shard = (name: string): ShardOf => {
    let s = shards.get(name);
    if (!s) {
      const driver = createNodeSqliteDriver();
      const engine = createEngine({ schema, functions: functions as never, driver, storage: { shard: () => name } });
      engine.migrate();
      shards.set(name, (s = { engine, driver }));
    }
    return s;
  };
  const bodies = (name: string) => BlobBodies.ofDriver(shard(name).driver, { shard: () => name });
  /** What a document's reference gives, as `ctx.blobs.get` does. */
  const read = (name: string, ref: { id: string }): string | null => {
    const r = bodies(name).read(ref.id);
    const bytes = r && (r.bytes ?? bucket.get(r.key));
    return bytes ? new TextDecoder().decode(bytes) : null;
  };
  const answer = (method: string, path: string, q: URLSearchParams, raw: Uint8Array): unknown => {
    const b = method === "POST" ? (decodeJson(new TextDecoder().decode(raw)) as Record<string, any>) : {};
    const name = String(b.shard ?? q.get("shard"));
    const { importer } = shard(name).engine;
    if (path === "meta" || path === "export" ? q.get("blobs") !== "1" : path === "begin" && b.blobs !== true) throw new EmberError("BlobsNotUnderstood", "update the CLI");
    if (path === "meta") return importer.describe();
    if (path === "export") return importer.page(q.get("table")!, Number(q.get("after")), Number(q.get("limit")), q.has("since") ? Number(q.get("since")) : undefined);
    if (path === "hash") return importer.hash(q.get("table")!, Number(q.get("after")), Number(q.get("limit")));
    if (path === "begin") return importer.begin(b as never);
    if (path === "batch") return b.deletes?.length ? (importer.documents(b.table, b.docs), importer.delete(b.table, b.deletes), { written: b.docs.length, invalid: [] }) : importer.documents(b.table, b.docs, { strict: b.strict === true });
    if (path === "body" && method === "PUT") {
      if (createHash("sha256").update(raw).digest("hex") !== q.get("sha256")) throw new EmberError("ValidationError", "sha256");
      const key = newImportKey(name, q.get("id")!);
      bucket.set(key, raw.slice());
      return { key };
    }
    if (path === "bodies") return importer.bodies(b.rows as ImportBody[], { objects: new Map([...bucket].map(([k, x]) => [k, { size: x.byteLength, uploaded: Date.now() }])), maxAgeMs: 1e6 });
    if (path === "finish") return importer.finish();
    throw new Error(`no ${method} ${path}`);
  };
  const target: ImportTarget = {
    url: "http://127.0.0.1:1",
    adminToken: "t",
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const path = url.pathname.split("/").pop()!;
      const method = init?.method ?? "GET";
      const raw = init?.body === undefined ? new Uint8Array() : typeof init.body === "string" ? new TextEncoder().encode(init.body) : (init.body as Uint8Array);
      calls.push(`${method} ${path}`);
      o.on?.(`${method} ${path}`, d);
      if (method === "GET" && path === "body") {
        const r = bodies(url.searchParams.get("shard")!).read(url.searchParams.get("id")!);
        const bytes = r && (r.bytes ?? bucket.get(r.key));
        return bytes ? new Response(bytes as Uint8Array<ArrayBuffer>) : new Response("{}", { status: 404 });
      }
      try {
        return new Response(encodeJson({ ok: true, value: answer(method, path, url.searchParams, raw) }));
      } catch (e) {
        if (!(e instanceof EmberError)) throw e;
        return new Response(encodeJson({ ok: false, error: { code: e.code, message: e.message } }), { status: 400 });
      }
    }) as typeof fetch,
  };
  const d = {
    target, shards, shard, bucket, calls, read,
    insert: (name: string, doc: object, table = "pages") => shard(name).engine.runMutation("t:insert", { table, doc }).value as string,
    docs: (name: string, table = "pages") => (shard(name).engine.importer.page(table, 0) as ImportExportPage).docs as Array<Record<string, any>>,
    texts: (name: string) => d.docs(name).map((x) => [read(name, x.html), x.raw ? read(name, x.raw) : undefined]),
    blobs: (name: string) => shard(name).driver.exec(`SELECT "id", "refcount" AS n, "state", "zero_since" IS NULL AS lives FROM "_files" ORDER BY "id"`).rows,
  };
  return d;
}

let project: Project;
const lines: string[] = [];
const log = (l: string) => void lines.push(l);
const out = (name: string) => join(root, name);
let importConfig: string;
beforeAll(() => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, "ember"), { recursive: true });
  writeFileSync(join(root, "ember.json"), JSON.stringify({ project: "bodies", compatibilityDate: "2026-10-01", environments: { prod: {} }, resources: { files: true } }));
  writeFileSync(join(root, "ember", "schema.ts"), `import { defineSchema, defineTable, v } from "@freecorps/ember-server";\nexport default ${SCHEMA};\n`);
  importConfig = join(root, "ember", "import.config.ts");
  // \`raw\` was bytes there: the snapshot has them as base64.
  writeFileSync(importConfig, `import { defineImport } from "@freecorps/ember-server";\nexport default defineImport({ route: (_t, doc) => "org:" + doc.org, transform: (_t, doc) => typeof doc.raw === "string" ? { ...doc, raw: Uint8Array.from(atob(doc.raw), (c) => c.charCodeAt(0)) } : doc });\n`);
  project = loadProject(root);
});
beforeEach(() => void (lines.length = 0));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("ember export and ember import ember", () => {
  const source = () => {
    const d = deployment();
    d.insert("org:a", { org: "a", html: BIG, raw: new TextEncoder().encode("small") });
    d.insert("org:a", { org: "a", html: "x" });
    d.insert("org:b", { org: "b" }, "plain");
    return d;
  };

  it("carry the bodies, whichever size, and doing it again changes nothing", async () => {
    const from = source();
    const m = await exportEmber({ project, target: from.target, shards: ["org:a", "org:b"], out: out("a.zip"), log });
    expect([m.version, m.shards.map((s) => s.blobs)]).toEqual([2, [3, undefined]]);
    const zip = await ZipReader.open(out("a.zip"));
    const large = from.docs("org:a").map((x) => x.html).find((x) => x.size === 40_000)!;
    expect(zip.entries.map((e) => e.name).filter((x) => x.startsWith("blobs/"))).toEqual([`blobs/${Buffer.from("org:a").toString("base64url")}/${large.id}`]);
    await zip.close();

    const to = deployment();
    const r = await importEmber({ project, target: to.target, zip: out("a.zip"), log });
    expect(r.shards.map((s) => [s.documents, s.blobs, s.invalid])).toEqual([[2, 3, 0], [1, 0, 0]]);
    expect(to.docs("org:a")).toEqual(from.docs("org:a"));
    expect(to.texts("org:a")).toEqual([[BIG, "small"], ["x", undefined]]);
    expect(to.blobs("org:a").map((x) => [x.n, x.lives])).toEqual([[1, 1], [1, 1], [1, 1]]);
    const [blobs, objects] = [to.blobs("org:a"), to.bucket.size];
    const again = await importEmber({ project, target: to.target, zip: out("a.zip"), fresh: true, log });
    expect([again.shards[0]!.blobs, to.blobs("org:a"), to.bucket.size]).toEqual([0, blobs, objects]);
    expect(lines.filter((l) => l.startsWith("warning"))).toEqual([]);
  });

  it("an export without bodies is one that an older CLI imports", async () => {
    const m = await exportEmber({ project, target: source().target, shards: ["org:b"], out: out("b.zip") });
    expect([m.version, "blobs" in m.shards[0]!]).toEqual([1, false]);
  });

  it("a body replaced while the documents were read is there for the document that names it", async () => {
    let replaced = false;
    const from = deployment({ on: (call, d) => {
      // After the documents' page, before the bodies'.
      if (call !== "GET export" || d.calls.filter((c) => c === call).length !== 2 || replaced) return;
      replaced = true;
      d.shard("org:a").engine.runMutation("t:patch", { id: d.docs("org:a")[0]!._id, doc: { html: "later" } });
    } });
    from.insert("org:a", { org: "a", html: "first" });
    await exportEmber({ project, target: from.target, shards: ["org:a"], out: out("c.zip") });
    expect([replaced, from.texts("org:a")]).toEqual([true, [["later", undefined]]]);
    const to = deployment();
    await importEmber({ project, target: to.target, zip: out("c.zip"), log });
    expect(to.texts("org:a")).toEqual([["first", undefined]]);
    // The other one has nobody, and starts its grace.
    expect(to.blobs("org:a").map((x) => [x.n, x.lives]).sort()).toEqual([[0, 0], [1, 1]]);
  });

  it("a body whose object is gone: the export says which, and so does the import", async () => {
    const from = source();
    const doc = from.docs("org:a").find((x) => x.html.size === 40_000)!;
    from.shard("org:a").driver.exec(`UPDATE "_files" SET "state" = 'stored' WHERE "id" = ?`, doc.html.id);
    const m = await exportEmber({ project, target: from.target, shards: ["org:a"], out: out("d.zip"), log });
    expect(m.shards[0]!.missingBlobs).toEqual([doc.html.id]);
    expect(lines.splice(0).filter((l) => l.startsWith("warning"))).toEqual([expect.stringContaining(doc.html.id)]);
    const to = deployment();
    await importEmber({ project, target: to.target, zip: out("d.zip"), log });
    expect(lines.filter((l) => l.startsWith("warning"))).toEqual([expect.stringMatching(/no bytes in the export/), expect.stringMatching(new RegExp(`name 1 file\\(s\\) or v\\.blob\\(\\) bodies .*${doc.html.id}`))]);
  });

  it("an upload that is gone when its row comes is sent again; when it always is, the import says so", async () => {
    await exportEmber({ project, target: source().target, shards: ["org:a"], out: out("e.zip") });
    let lost = 0;
    const lose = (times: number) => deployment({ on: (call, d) => void (call === "POST bodies" && d.bucket.size && lost++ < times && d.bucket.clear()) });
    const to = lose(2);
    await importEmber({ project, target: to.target, zip: out("e.zip") });
    expect([lost, to.calls.filter((c) => c === "PUT body").length, to.texts("org:a")[0]![0] === BIG]).toEqual([3, 3, true]);
    lost = 0;
    await expect(importEmber({ project, target: lose(99).target, zip: out("e.zip"), fresh: true })).rejects.toThrow(/does not take 1 uploaded v\.blob\(\) bodies/);
  });

  it("an import that was cut goes on where it was", async () => {
    await exportEmber({ project, target: source().target, shards: ["org:a", "org:b"], out: out("f.zip") });
    // Every call may be the last one.
    for (let at = 1; ; at++) {
      let n = 0;
      let cut = true;
      const to = deployment({ on: () => {
        if (cut && ++n > at) throw new Error("cut");
      } });
      const go = (fresh: boolean) => importEmber({ project, target: { ...to.target, fetch: (async (...a: Parameters<typeof fetch>) => to.target.fetch!(...a).catch((e: Error) => (e.message === "cut" ? new Response("{}", { status: 400 }) : Promise.reject(e)))) as typeof fetch }, zip: out("f.zip"), fresh });
      const whole = await go(true).then(() => true, () => false);
      cut = false;
      await go(false);
      expect([to.texts("org:a"), to.docs("org:b", "plain").length], `cut after ${at} calls`).toEqual([[[BIG, "small"], ["x", undefined]], 1]);
      if (whole) return expect(at).toBeGreaterThan(5);
    }
  });
});

describe("ember import convex", () => {
  const foreign = () => makeConvexId(PAGES, rnd);
  const page = (o: object) => ({ _id: foreign(), _creationTime: 1_690_000_000_000.5, org: "a", ...o });
  const snapshot = async (name: string, docs: object[]) => {
    const w = new ZipWriter(out(name));
    await w.add("_tables/documents.jsonl", `${JSON.stringify({ name: "pages", id: PAGES })}\n`);
    await w.add("pages/documents.jsonl", docs.map((d) => `${JSON.stringify(d)}\n`).join(""));
    await w.close();
    return out(name);
  };
  const base64 = (s: string) => Buffer.from(s).toString("base64");

  it("text and bytes become bodies; again, and verify, make the same ids", async () => {
    const docs = [page({ html: BIG, raw: base64("bytes") }), page({ html: "same" }), page({ html: "same" })];
    const zip = await snapshot("g.zip", docs);
    const to = deployment();
    const dry = await importConvex({ project, zip, dryRun: true });
    expect(dry.tables.pages).toMatchObject({ imported: 3, invalid: 0 });
    const r = await importConvex({ project, zip, target: to.target, log });
    expect([r.tables.pages!.imported, r.invalid, r.warnings.filter((w) => !/plain/.test(w))]).toEqual([3, [], []]);
    expect(to.texts("org:a")).toEqual([[BIG, "bytes"], ["same", undefined], ["same", undefined]]);
    const [stored, blobs] = [to.docs("org:a"), to.blobs("org:a")];
    // Each document has its own, also with the same content.
    expect(blobs.map((x) => x.n)).toEqual([1, 1, 1, 1]);
    expect((await verifyConvex({ project, zip, target: to.target })).ok).toBe(true);
    await importConvex({ project, zip, target: to.target, fresh: true });
    expect([to.docs("org:a"), to.blobs("org:a")]).toEqual([stored, blobs]);
    // Another content is another document.
    const other = await snapshot("h.zip", [{ ...docs[0], html: "changed" }, ...docs.slice(1)]);
    expect((await verifyConvex({ project, zip: other, target: to.target })).mismatches).toHaveLength(1);
    await importConvex({ project, zip: other, target: to.target });
    expect(to.texts("org:a")[0]).toEqual(["changed", "bytes"]);
    expect(to.blobs("org:a").map((x) => [x.n, x.lives]).sort()).toEqual([[0, 0], [1, 1], [1, 1], [1, 1], [1, 1]]);
    expect((await verifyConvex({ project, zip: other, target: to.target })).ok).toBe(true);
  });

  it("what no body can hold is an invalid document, in a dry run too", async () => {
    const zip = await snapshot("i.zip", [page({ html: "a\ud800" }), page({ html: "x".repeat(BLOB_MAX_BYTES + 1) }), page({ html: 5 }), page({ html: { id: "x", size: 1 } }), page({ html: "good" })]);
    const to = deployment();
    for (const o of [{ dryRun: true }, { target: to.target }]) {
      const r = await importConvex({ project, zip, ...o });
      expect([r.tables.pages!.imported, r.invalid.map((x) => x.message)]).toEqual([1, [
        expect.stringMatching(/html: .*surrogate/), expect.stringMatching(/html: .*2097153/), expect.stringMatching(/takes a string or bytes/), expect.stringMatching(/takes a string or bytes/),
      ]]);
    }
    expect(to.texts("org:a")).toEqual([["good", undefined]]);
    expect((await verifyConvex({ project, zip, target: to.target })).ok).toBe(true);
    await expect(importConvex({ project, zip, target: deployment().target, strict: true, fresh: true })).rejects.toThrow(/surrogate/);
  });

  it("a delta brings the new body, and back the one that was replaced", async () => {
    const doc = page({ html: BIG });
    const rounds = [{ ...doc, html: "second" }, { ...doc, html: BIG }];
    const convexFetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const say = (x: object) => new Response(JSON.stringify(x));
      if (url.pathname.endsWith("json_schemas")) return say({ pages: {} });
      if (url.pathname.endsWith("list_snapshot")) return say({ values: [{ ...doc, _table: "pages", _ts: 1 }], hasMore: false, cursor: null, snapshot: 1 });
      const at = Number(url.searchParams.get("cursor"));
      const next = rounds[at - 1];
      return say({ values: next ? [{ ...next, _table: "pages", _ts: at + 1 }] : [], hasMore: false, cursor: at + (next ? 1 : 0) });
    }) as typeof fetch;
    const to = deployment();
    const seen: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      await importConvexDeltas({ project, target: to.target, deployment: "https://x.convex.cloud", deployKey: "k", convexFetch, log });
      seen.push(to.texts("org:a")[0]![0]);
    }
    expect(seen).toEqual(["second", BIG]);
    expect(to.docs("org:a")).toHaveLength(1);
    // The first one's row lives again, with another object; its old one has a row of its own.
    expect(to.blobs("org:a").map((x) => [String(x.id).slice(0, 5), x.n, x.lives]).sort()).toEqual([["_old_", 0, 0], ["_stor", 0, 0], ["_stor", 1, 1]]);
    expect(lines.filter((l) => l.startsWith("warning") && !/plain/.test(l))).toEqual([]);
  });
});
