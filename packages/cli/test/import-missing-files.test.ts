// What an import says of a file that its documents name and the shard does not have (#751): the CLI's own client, with its
// repeats, against the engine's importer and collector in memory. The runtime's side of it is in import-convex.test.ts.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { createEngine, defineSchema, defineTable, EmberError, FileStore, makeConvexId, seededRandom, v, type ImportFileRow } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { loadProject, type Project } from "../src/config.ts";
import { importEmber } from "../src/export.ts";
import { importConvexDeltas } from "../src/import-convex-delta.ts";
import type { ImportTarget } from "../src/import-convex.ts";
import { main } from "../src/main.ts";
import { ZipWriter } from "../src/zip.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `import-missing-${process.pid}`);
const SHARD = "org:acme";
const NOTES = 10021;
const DAY = 24 * 3_600_000 + 1;
const rnd = seededRandom(11);
const schema = defineSchema({ tables: { notes: defineTable({ org: v.string(), file: v.optional(v.file()) }) } });
const foreignIds = { convex: { [NOTES]: "notes" } };
let project: Project;

/** A shard, and its `import/*` endpoints. `on`: before each call. */
function shard(o: { on?: (path: string) => void; old?: boolean } = {}) {
  const driver = createNodeSqliteDriver();
  const engine = createEngine({ schema, driver, storage: { shard: () => SHARD } });
  engine.migrate();
  const store = new FileStore((q, ...p) => driver.exec(q, ...p).rows, { shard: () => SHARD });
  const statuses: string[] = [];
  const { importer } = engine;
  const answer = (path: string, b: { table: string; docs?: unknown[]; deletes?: string[]; rows: ImportFileRow[] }) => {
    if (path === "load") return (b as unknown as { close?: boolean }).close ? importer.close(b as never) : importer.load({ ...(b as object), foreignIds } as never);
    if (path === "begin") return importer.begin({ foreignIds, tables: ["notes"] });
    if (path === "batch") return b.deletes?.length ? importer.delete(b.table, b.deletes) : importer.documents(b.table, b.docs ?? []);
    if (path === "files") return importer.files(b.rows);
    if (path === "blob") return { exists: false };
    const { missingFiles, ...rest } = importer.finish();
    return o.old || !missingFiles ? rest : { ...rest, missingFiles };
  };
  const target: ImportTarget = {
    url: "http://127.0.0.1:1",
    adminToken: "t",
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.split("/").pop()!;
      if (path === "capabilities") return Response.json({ features: o.old ? [] : ["import/load"] });
      o.on?.(path);
      try {
        const body = path === "blob" ? null : decodeJson(typeof init!.body === "string" ? init!.body : new TextDecoder().decode(init!.body as Uint8Array));
        const value = answer(path, body as never);
        statuses.push(`${path} 200`);
        return new Response(encodeJson({ ok: true, value }));
      } catch (e) {
        if (!(e instanceof EmberError)) throw e;
        statuses.push(`${path} 503`);
        return new Response(encodeJson({ ok: false, error: { code: e.code, message: e.message } }), { status: 503 });
      }
    }) as typeof fetch,
  };
  const has = () => driver.exec("SELECT id FROM _files").rows.map((r) => r.id);
  return { target, importer, store, statuses, has, notes: () => driver.exec("SELECT count(*) AS n FROM notes").rows[0]!.n };
}

const file = makeConvexId(28, rnd);
const sha256 = "a".repeat(64);
const row: ImportFileRow = { id: file, sha256, size: 3, contentType: null, createdAt: 1 };
const doc = { _id: makeConvexId(NOTES, rnd), _creationTime: 1, org: "acme", file };
const zips = { bare: join(root, "bare.zip"), whole: join(root, "whole.zip") };
const lines: string[] = [];
const warnings = () => lines.filter((l) => l.startsWith("warning:"));
const says = `warning: ${SHARD}: its documents name 1 file(s) or v.blob() bodies that this shard does not have ("${file}"): import again from a snapshot or an export that has their bytes`;
const run = (target: ImportTarget, zip = zips.bare) => importEmber({ project, target, zip, fresh: true, log: (l) => void lines.push(l) });

beforeAll(async () => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, "ember"), { recursive: true });
  writeFileSync(join(root, "ember.json"), JSON.stringify({ project: "missing", compatibilityDate: "2026-10-01", environments: { prod: {} }, resources: { files: true } }));
  writeFileSync(join(root, "ember", "schema.ts"), `import { defineSchema, defineTable, v } from "@freecorps/ember-server";\nexport default defineSchema({ tables: { notes: defineTable({ org: v.string(), file: v.optional(v.file()) }) } });\n`);
  writeFileSync(join(root, "ember", "import.config.ts"), `import { defineImport } from "@freecorps/ember-server";\nexport default defineImport({ route: (_t, doc) => "org:" + doc.org });\n`);
  project = loadProject(root);
  for (const [kind, path] of Object.entries(zips)) {
    const w = new ZipWriter(path);
    const dir = `shards/${Buffer.from(SHARD).toString("base64url")}`;
    await w.add("ember-export.json", JSON.stringify({ format: "ember-export", version: 1, project: "missing", createdAt: 1, shards: [{ name: SHARD, foreignIds, classicTables: ["notes"], tables: { notes: 1 }, files: 1 }] }));
    await w.add(`${dir}/notes/documents.jsonl`, `${encodeJson(doc)}\n`);
    if (kind === "whole") {
      await w.add(`${dir}/_storage/documents.jsonl`, `${JSON.stringify(row)}\n`);
      await w.add(`files/${sha256}`, Buffer.from("abc"));
    }
    await w.close();
  }
});
beforeEach(() => void (lines.length = 0));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** The shard had the document and its file, and lost the document: the file waits for the collector. */
function waiting(s: ReturnType<typeof shard>) {
  s.importer.begin({ foreignIds, tables: ["notes"] });
  s.importer.files([row]);
  s.importer.documents("notes", [doc]);
  s.importer.finish();
  s.importer.delete("notes", [doc._id]);
  s.importer.finish();
}

describe("a document whose file is gone", () => {
  it("the collector holds the file, and is done with it while the client repeats the batch: written, and said", async () => {
    let refused = 0;
    const s = shard({ on: (path) => void (path === "batch" && refused++ === 1 && s.store.gcFinish([file])) });
    waiting(s);
    expect(s.store.gcBegin(Date.now() + DAY).map((x) => x.id)).toEqual([file]);
    await run(s.target);
    expect(s.statuses).toEqual(["begin 200", "batch 503", "batch 200", "finish 200"]);
    expect([s.notes(), s.has()]).toEqual([1, []]);
    expect(warnings()).toEqual([says]);
  });

  it("the file was collected before the import: the same; and one with the bytes brings it back and says nothing", async () => {
    const s = shard();
    waiting(s);
    s.store.gcFinish(s.store.gcBegin(Date.now() + DAY).map((x) => x.id));
    await run(s.target);
    expect(warnings()).toEqual([says]);
    lines.length = 0;
    await run(s.target, zips.whole);
    expect([warnings(), s.has()]).toEqual([[], [file]]);
  });

  it("a runtime that does not give the count: the import ends as before", async () => {
    const s = shard({ old: true });
    await run(s.target);
    expect([s.notes(), warnings()]).toEqual([1, []]);
  });

  it("the delta import, which brings no file at all, says it once for as long as nothing changes", async () => {
    const s = shard();
    let ts = 10;
    // Each round has the document again; the third one has a second one, with another file.
    const other = { _id: makeConvexId(NOTES, rnd), _creationTime: 1, org: "acme", file: makeConvexId(28, rnd) };
    const convexFetch = (async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/api/json_schemas") return Response.json({ notes: {} });
      const values = (pathname === "/api/list_snapshot" || ts < 12 ? [doc] : [doc, other]).map((d) => ({ ...d, _table: "notes", _ts: ts }));
      return Response.json(pathname === "/api/list_snapshot" ? { values, hasMore: false, snapshot: ts, cursor: null } : { values, hasMore: false, cursor: ++ts });
    }) as typeof fetch;
    await importConvexDeltas({ project, target: s.target, deployment: "http://127.0.0.1:2", deployKey: "k", fresh: true, watch: true, intervalMs: 1, maxRounds: 4, convexFetch, log: (l) => void lines.push(l) });
    expect(s.statuses.filter((x) => x === "finish 200")).toHaveLength(6); // (One for each round, and the end asks a shard that lacks files again.)
    expect(warnings()).toEqual([says, expect.stringContaining("name 2 file(s)")]);
  });
});

describe("the exit code of an import that lacks files", () => {
  /** `ember import ...`, with every call answered in memory. */
  async function ember(s: ReturnType<typeof shard>, args: string[], convexFetch?: typeof fetch) {
    const [cwd, real, key] = [process.cwd(), globalThis.fetch, process.env.CONVEX_DEPLOY_KEY];
    const print = (["error", "log"] as const).map((k) => vi.spyOn(console, k).mockImplementation((l) => void lines.push(String(l))));
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => (String(input).startsWith(s.target.url + "/") ? s.target.fetch! : convexFetch!)(input, init)) as typeof fetch;
    process.env.CONVEX_DEPLOY_KEY = "k";
    process.chdir(root);
    lines.length = 0;
    try {
      const code = await main(["import", ...args, "--url", s.target.url, "--admin-token", "t"]);
      return [code, lines.filter((l) => /^(error|warning): the import/.test(l))];
    } finally {
      process.chdir(cwd);
      globalThis.fetch = real;
      if (key === undefined) delete process.env.CONVEX_DEPLOY_KEY;
      else process.env.CONVEX_DEPLOY_KEY = key;
      for (const p of print) p.mockRestore();
    }
  }
  const lacks = (level: string) => [expect.stringMatching(new RegExp(`^${level}: the import is not whole: .* 1 shard\\(s\\) .*${SHARD}.*${level === "error" ? "--allow-missing" : "above\\)$"}`))];
  beforeEach(() => rmSync(join(root, ".ember", "import"), { recursive: true, force: true }));

  it("import ember: names the documents that the shard refuses, and exits 1 in every run", async () => {
    const zip = join(root, "refused.zip");
    const w = new ZipWriter(zip);
    const bad = makeConvexId(NOTES, rnd);
    await w.add("ember-export.json", JSON.stringify({ format: "ember-export", version: 1, project: "missing", createdAt: 1, shards: [{ name: SHARD, foreignIds, classicTables: ["notes"], tables: { notes: 2 }, files: 0 }] }));
    await w.add(`shards/${Buffer.from(SHARD).toString("base64url")}/notes/documents.jsonl`, `${encodeJson({ _id: makeConvexId(NOTES, rnd), _creationTime: 1, org: "acme" })}\n${encodeJson({ _id: bad, _creationTime: 2, org: 5 })}\n`);
    await w.close();
    const s = shard();
    const out = (level: string) => lines.filter((l) => l.startsWith(`${level}: documents that the schema`) && l.includes(`1 in ${SHARD}`)).length;
    expect((await ember(s, ["ember", zip]))[0]).toBe(1);
    expect([s.notes(), warnings(), out("error")]).toEqual([1, [expect.stringContaining(`${SHARD}: notes ${bad} not imported: `)], 1]);
    // The shard is finished and nothing is sent again: the document is as absent as before.
    expect([(await ember(s, ["ember", zip]))[0], out("error")]).toEqual([1, 1]);
    expect([(await ember(s, ["ember", zip, "--allow-missing"]))[0], out("warning")]).toEqual([0, 1]);
    expect(s.statuses.filter((x) => x === "batch 200")).toHaveLength(1);
  });

  it.each(["ember", "convex"])("import %s: 1 with the documents written, 0 with --allow-missing, and a whole ZIP then sends the file", async (from) => {
    const zip = from === "ember" ? zips : { bare: join(root, "convex-bare.zip"), whole: join(root, "convex-whole.zip") };
    if (from === "convex") {
      for (const [kind, path] of Object.entries(zip)) {
        const w = new ZipWriter(path);
        await w.add("_tables/documents.jsonl", `${JSON.stringify({ name: "notes", id: NOTES })}\n`);
        await w.add("notes/documents.jsonl", `${JSON.stringify(doc)}\n`);
        if (kind === "whole") {
          await w.add("_storage/documents.jsonl", `${JSON.stringify({ _id: file, _creationTime: 1 })}\n`);
          await w.add(`_storage/${file}`, "abc");
        }
        await w.close();
      }
    }
    const s = shard();
    expect(await ember(s, [from, zip.bare])).toEqual([1, lacks("error")]);
    expect([s.notes(), lines.filter((l) => l === says)]).toEqual([1, [says]]);
    expect(await ember(s, [from, zip.bare, "--allow-missing"])).toEqual([0, lacks("warning")]);
    // Accepted, and still not done with: the same command asks the shard again.
    expect(await ember(s, [from, zip.bare])).toEqual([1, lacks("error")]);
    expect(await ember(s, [from, zip.whole, ...(from === "convex" ? ["--only", "_storage"] : [])])).toEqual([0, []]);
    expect(s.has()).toEqual([file]);
    // The files alone: the documents, which the app may have changed since, are not sent again.
    if (from === "convex") expect(s.statuses.filter((x) => x === "load 200")).toHaveLength(1);
    expect(await ember(s, [from, zip.bare])).toEqual([0, []]);
  });

  it("import convex --dry-run: 1 when the import would leave a document out, 0 with --allow-missing or when all are valid (#1137)", async () => {
    const zip = async (name: string, org: unknown) => {
      const w = new ZipWriter(join(root, name));
      await w.add("_tables/documents.jsonl", `${JSON.stringify({ name: "notes", id: NOTES })}\n`);
      await w.add("notes/documents.jsonl", [{ org: "acme" }, { org }].map((d, i) => `${JSON.stringify({ _id: makeConvexId(NOTES, rnd), _creationTime: i, ...d })}\n`).join(""));
      await w.close();
      return join(root, name);
    };
    const s = shard();
    const [good, bad] = [await zip("dry-good.zip", "acme"), await zip("dry-bad.zip", 5)];
    const dry = async (...args: string[]) => [(await ember(s, ["convex", ...args, "--dry-run"]))[0], lines.filter((l) => /^(error|warning): 1 invalid document/.test(l))];
    expect(await dry(good)).toEqual([0, []]);
    expect(await dry(bad)).toEqual([1, ["error: 1 invalid document(s), which the import would leave out; --allow-missing accepts it"]]);
    expect(await dry(bad, "--allow-missing")).toEqual([0, ["warning: 1 invalid document(s), which the import would leave out"]]);
    expect(s.statuses).toEqual([]);
  });

  it("import convex --from-deployment: also in a run with nothing new for the shard, until a ZIP brought the file", async () => {
    const s = shard();
    let ts = 10;
    const convexFetch = (async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/api/json_schemas") return Response.json({ notes: {} });
      if (pathname === "/api/list_snapshot") return Response.json({ values: [{ ...doc, _table: "notes", _ts: ts }], hasMore: false, snapshot: ts, cursor: null });
      return Response.json({ values: [], hasMore: false, cursor: ++ts });
    }) as typeof fetch;
    const deltas = (...more: string[]) => ember(s, ["convex", "--from-deployment", "https://convex.invalid", ...more], convexFetch);
    expect(await deltas()).toEqual([1, lacks("error")]);
    expect(await deltas()).toEqual([1, lacks("error")]);
    expect(await deltas("--allow-missing")).toEqual([0, lacks("warning")]);
    expect((await ember(s, ["ember", zips.whole]))[0]).toBe(0);
    expect(await deltas()).toEqual([0, []]);
  });
});
