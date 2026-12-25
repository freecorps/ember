// What an import says of a file that its documents name and the shard does not have (#751): the CLI's own client, with its
// repeats, against the engine's importer and collector in memory. The runtime's side of it is in import-convex.test.ts.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { createEngine, defineSchema, defineTable, EmberError, FileStore, makeConvexId, seededRandom, v, type ImportFileRow } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { loadProject, type Project } from "../src/config.ts";
import { importEmber } from "../src/export.ts";
import { importConvexDeltas } from "../src/import-convex-delta.ts";
import type { ImportTarget } from "../src/import-convex.ts";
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
    expect(s.statuses.filter((x) => x === "finish 200")).toHaveLength(5);
    expect(warnings()).toEqual([says, expect.stringContaining("name 2 file(s)")]);
  });
});
