// `ember import convex` end to end against a local runtime (Miniflare, local R2), from a synthetic Convex snapshot
// ZIP built here: routing with `via`, ids / `_creationTime` / storage ids kept, invalid documents reported, dry run,
// an interrupted run resumed, and `ember import verify` (match, then a mismatch after a write).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Miniflare } from "miniflare";
import { decodeJson } from "@freecorps/ember-values";
import { checkImportDoc, defineImport, defineSchema, defineTable, isE2eeEnvelope, makeConvexId, makeId, seededRandom, v } from "@freecorps/ember-server";
import { buildWorker } from "../src/build.ts";
import { codegen } from "../src/codegen/index.ts";
import { loadProject, type Project } from "../src/config.ts";
import { fromConvexJson, importConvex, makePipeline, normalizeSha256, verifyConvex, type ImportTarget } from "../src/import-convex.ts";
import { startLocal } from "../src/local.ts";
import { ZipReader, ZipWriter } from "../src/zip.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `import-convex-${process.pid}`);
const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    orgs: defineTable({ name: v.string() }),
    projects: defineTable({ orgId: v.id("orgs"), name: v.string() }).index("by_org", ["orgId"]),
    tasks: defineTable({ projectId: v.id("projects"), title: v.string(), points: v.number(), big: v.optional(v.int64()), raw: v.optional(v.bytes()), file: v.optional(v.file()) })
      .index("by_project", ["projectId"]),
  },
});
`;
const CONFIG = `import { defineImport } from "@freecorps/ember-server";
export default defineImport({
  route(table, doc) {
    if (table === "orgs") return doc.name === "skip me" ? null : "org:" + doc._id;
    if (table === "projects") return doc.orgId === globalThis.__skippedOrg ? null : "org:" + doc.orgId;
    return null;
  },
  via: { tasks: "projectId" },
  skip: ["auditLog"],
  transform(table, doc) {
    return table === "projects" ? { ...doc, name: doc.name.trim() } : doc;
  },
});
`;
const FUNCTIONS = `import { mutationGeneric, queryGeneric, v } from "@freecorps/ember-server";
export const get = queryGeneric({ args: { id: v.id("tasks") }, handler: (ctx, { id }) => ctx.db.get(id) });
export const byProject = queryGeneric({ args: { projectId: v.id("projects") }, handler: (ctx, { projectId }) => ctx.db.query("tasks").withIndex("by_project", (q) => q.eq("projectId", projectId)).collect() });
export const meta = queryGeneric({ args: { id: v.string() }, handler: (ctx, { id }) => ctx.storage.getMetadata(id) });
export const rename = mutationGeneric({ args: { id: v.id("tasks"), title: v.string() }, handler: (ctx, { id, title }) => ctx.db.patch(id, { title }) });
`;

const rnd = seededRandom(3);
const N = { orgs: 10001, projects: 10002, tasks: 10003, auditLog: 10004, _storage: 28 };
const id = (t: keyof typeof N) => makeConvexId(N[t], rnd);
const orgs = [{ _id: id("orgs"), _creationTime: 1690000000000.25, name: "Acme" }, { _id: id("orgs"), _creationTime: 1690000000001.5, name: "Globex" }, { _id: id("orgs"), _creationTime: 1690000000002.75, name: "skip me" }];
const projects = [
  { _id: id("projects"), _creationTime: 1690000001000.1, orgId: orgs[0]!._id, name: " Rockets " },
  { _id: id("projects"), _creationTime: 1690000001000.2, orgId: orgs[1]!._id, name: "Lasers" },
  { _id: id("projects"), _creationTime: 1690000001000.3, orgId: orgs[2]!._id, name: "Hidden" },
];
const fileBytes = Buffer.from("a picture, honestly");
const storageId = id("_storage");
const unreferenced = id("_storage");
const tasks = Array.from({ length: 23 }, (_, i) => ({
  _id: id("tasks"),
  _creationTime: 1700697415295.742 + i / 7,
  projectId: projects[i % 3]!._id,
  title: `task ${i}`,
  points: i + 0.5,
  ...(i === 4 ? { big: "9007199254740993" } : {}),
  ...(i === 5 ? { raw: Buffer.from([1, 2, 3]).toString("base64") } : {}),
  ...(i === 6 ? { file: storageId } : {}),
}));
// Invalid: a title that is a number (reported, not imported). Its project (Acme) is imported.
const invalidTask = { _id: id("tasks"), _creationTime: 1700697415999, projectId: projects[0]!._id, title: 42, points: 1 };

async function writeSnapshot(path: string) {
  const w = new ZipWriter(path);
  const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  await w.add("_tables/documents.jsonl", jsonl(Object.entries(N).filter(([t]) => t !== "_storage").map(([name, n]) => ({ name, id: n }))));
  await w.add("orgs/documents.jsonl", jsonl(orgs));
  await w.add("orgs/generated_schema.jsonl", `${JSON.stringify("{_creationTime: normalfloat64, _id: string, name: string}")}\n`);
  await w.add("projects/documents.jsonl", jsonl(projects));
  // Streamed in chunks (like a multi-GB entry would be).
  await w.add("tasks/documents.jsonl", (function* () {
    for (const t of [...tasks, invalidTask]) yield `${JSON.stringify(t)}\n`;
  })());
  await w.add("auditLog/documents.jsonl", jsonl([{ _id: id("auditLog"), _creationTime: 1, what: "x" }]));
  await w.add("unknownTable/documents.jsonl", jsonl([{ _id: makeConvexId(10099, rnd), _creationTime: 1, x: 1 }]));
  await w.add("_storage/documents.jsonl", jsonl([
    { _id: storageId, _creationTime: 1690000000000.5, sha256: createHash("sha256").update(fileBytes).digest("base64"), size: fileBytes.length, contentType: "image/png" },
    { _id: unreferenced, _creationTime: 1690000000000.6, sha256: "0".repeat(64), size: 3, contentType: "text/plain" },
  ]));
  await w.add(`_storage/${storageId}`, fileBytes);
  await w.add(`_storage/${unreferenced}`, Buffer.from("abc"));
  await w.close();
}

let project: Project;
let mf: Miniflare;
let target: ImportTarget;
const zip = join(root, "snapshot.zip");
const logs: string[] = [];
const log = (l: string) => logs.push(l);

beforeAll(async () => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, "ember"), { recursive: true });
  writeFileSync(join(root, "ember.json"), JSON.stringify({ project: "imp", compatibilityDate: "2026-10-01", environments: { prod: {} }, resources: { files: true } }));
  writeFileSync(join(root, "ember", "schema.ts"), SCHEMA);
  writeFileSync(join(root, "ember", "import.config.ts"), CONFIG);
  writeFileSync(join(root, "ember", "tasks.ts"), FUNCTIONS);
  project = loadProject(root);
  await writeSnapshot(zip);
  (globalThis as Record<string, unknown>).__skippedOrg = orgs[2]!._id;
  await codegen(project);
  const build = await buildWorker(project);
  ({ mf } = await startLocal(project, build, { persist: false, vars: { EMBER_ADMIN_TOKEN: "local-admin" } }));
  const url = await mf.ready;
  target = { url: url.href, adminToken: "local-admin", fetch: ((input: RequestInfo | URL, init?: RequestInit) => mf.dispatchFetch(String(input), init as never)) as unknown as typeof fetch };
}, 120_000);
afterAll(async () => {
  await mf?.dispose();
  rmSync(root, { recursive: true, force: true });
});

const call = async (kind: "query" | "mutation", fn: string, args: unknown, shard: string) => {
  const res = await mf.dispatchFetch(new URL(`/api/${kind}`, target.url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn, args, shard }) });
  const body = (await res.json()) as { ok: boolean; value?: unknown; error?: { message: string } };
  if (!body.ok) throw new Error(body.error?.message);
  return decodeJson(JSON.stringify(body.value ?? null));
};

describe("convex values and the zip reader", () => {
  it("converts Convex JSON by the Ember shape", () => {
    expect(fromConvexJson({ kind: "int64" }, "-12")).toBe(-12n);
    expect(fromConvexJson({ kind: "number" }, "NaN")).toBeNaN();
    expect(fromConvexJson({ kind: "bytes" }, "AQID")).toEqual(Uint8Array.of(1, 2, 3));
    expect(fromConvexJson({ kind: "union", members: [{ kind: "null" }, { kind: "int64" }] }, "5")).toBe(5n);
    // A malformed Int64 literal is left as it is (validation reports it), not a SyntaxError out of the pipeline.
    expect(fromConvexJson({ kind: "literal", value: { $int64: "1" } } as never, "1")).toBe(1n);
    expect(fromConvexJson({ kind: "literal", value: { $int64: "1" } } as never, "one")).toBe("one");
    expect(normalizeSha256("A".repeat(64))).toBe("a".repeat(64));
    expect(normalizeSha256(Buffer.alloc(32, 1).toString("base64"))).toBe("01".repeat(32));
    expect(normalizeSha256("nope")).toBeNull();
  });

  it("routes an .e2ee() table's rows with the stored document's shape: _e2ee bytes decode, fields in clear convert as before", () => {
    const s = defineSchema({
      tables: {
        req: defineTable({ mailboxId: v.string(), n: v.int64(), body: v.string() }).e2ee({ mode: "required", scope: { kind: "mailbox", field: "mailboxId" }, fields: ["body"] }),
        opt: defineTable({ mailboxId: v.string(), n: v.int64(), count: v.optional(v.int64()) }).e2ee({ mode: "optional", scope: { kind: "mailbox", field: "mailboxId" }, fields: ["count"] }),
      },
    });
    const m = s.manifest;
    const pipe = makePipeline(m, defineImport({ route: () => "org:acme" }), ["opt", "req"]);
    const b64 = (n: number, fill: number) => Buffer.alloc(n, fill).toString("base64");
    const envelope = { __e2ee: 1, alg: "aes-256-gcm", scope: "mailbox:mbx_1", epoch: 0, wk: b64(80, 1), wkm: "scope-aes-gcm", iv: b64(12, 2), ct: b64(32, 3), kc: b64(32, 4) };
    const tableOfId = (id: string) => (id.startsWith(m.tables.req!.idPrefix + "_") ? "req" : id.startsWith(m.tables.opt!.idPrefix + "_") ? "opt" : undefined);
    const check = (table: "req" | "opt", raw: object) => {
      const { doc } = pipe.route(table, { _id: makeId(m.tables[table]!.idPrefix, 1000, seededRandom(1)), _creationTime: 1000, ...raw });
      return { doc, checked: checkImportDoc(table, m.tables[table]!, doc, { tableOfId, documentSize: 1 << 20 }) };
    };
    const sealed = check("req", { mailboxId: "mbx_1", n: "7", _e2ee: envelope });
    expect(isE2eeEnvelope(sealed.doc._e2ee)).toBe(true);
    expect((sealed.doc._e2ee as { wk: Uint8Array }).wk).toEqual(new Uint8Array(80).fill(1));
    expect(sealed.doc.n).toBe(7n);
    expect(typeof sealed.checked).not.toBe("string");
    // "optional": in clear, a covered field converts as before; encrypted, the envelope decodes too.
    const clear = check("opt", { mailboxId: "mbx_1", n: "1", count: "2" });
    expect(clear.doc).toMatchObject({ n: 1n, count: 2n });
    expect(typeof clear.checked).not.toBe("string");
    const optSealed = check("opt", { mailboxId: "mbx_1", n: "1", _e2ee: envelope });
    expect(isE2eeEnvelope(optSealed.doc._e2ee)).toBe(true);
    expect(typeof optSealed.checked).not.toBe("string");
  });

  it("an .e2ee() \"required\" table's covered field in clear is converted before the transform (v.int64 → bigint)", () => {
    const s = defineSchema({
      tables: {
        req: defineTable({ mailboxId: v.string(), amount: v.int64() }).e2ee({ mode: "required", scope: { kind: "mailbox", field: "mailboxId" }, fields: ["amount"] }),
      },
    });
    const m = s.manifest;
    const seen: unknown[] = [];
    const pipe = makePipeline(m, defineImport({ route: () => "org:acme", transform: (_t, doc) => (seen.push(doc.amount), doc) }), ["req"]);
    pipe.route("req", { _id: makeId(m.tables.req!.idPrefix, 1000, seededRandom(1)), _creationTime: 1000, mailboxId: "mbx_1", amount: "7" });
    // The transform sees the converted value (the import then seals it or refuses the plaintext row, as before).
    expect(seen).toEqual([7n]);
  });

  it("a union table's rows are converted with their own variant: \"7\" stays text where the variant has text", () => {
    const m = defineSchema({
      tables: {
        users: defineTable({ name: v.string() }),
        teams: defineTable({ name: v.string() }),
        t: defineTable(
          v.union(
            v.object({ kind: v.literal("count"), x: v.int64(), owner: v.id("users") }),
            v.object({ kind: v.literal("text"), x: v.string(), owner: v.id("teams") }),
            v.object({ kind: v.literal("raw"), x: v.bytes() }),
          ),
        ),
      },
    }).manifest;
    const id = (t: string, n: number) => makeId(m.tables[t]!.idPrefix, 1000, seededRandom(n));
    const [user, team] = [id("users", 1), id("teams", 2)];
    // `via` a field with ids of two tables: each is a parent, read first, and gives the shard of its own children.
    const pipe = makePipeline(m, defineImport<string>({ route: (t) => (t === "users" ? "org:u" : "org:t"), via: { t: "owner" } }), ["t", "teams", "users"]);
    expect(pipe.order.at(-1)).toBe("t");
    pipe.route("users", { _id: user, _creationTime: 1, name: "u" });
    pipe.route("teams", { _id: team, _creationTime: 1, name: "t" });
    const row = (fields: object) => pipe.route("t", { _id: id("t", 3), _creationTime: 1, ...fields });
    expect(row({ kind: "count", x: "7", owner: user })).toMatchObject({ doc: { x: 7n }, shard: "org:u" });
    expect(row({ kind: "text", x: "7", owner: team })).toMatchObject({ doc: { x: "7" }, shard: "org:t" });
    expect(row({ kind: "raw", x: "AQID" })).toMatchObject({ doc: { x: Uint8Array.of(1, 2, 3) }, shard: null, why: "orphan" });
    // The row's own key order and system fields are kept.
    expect(Object.keys(row({ kind: "text", x: "7", owner: team }).doc)).toEqual(["_id", "_creationTime", "kind", "x", "owner"]);
  });

  it("a table within another follows its parent without `via`, as with it; `via` overrides", () => {
    const tables = (within: boolean) => {
      const tasks = defineTable({ projectId: v.id("projects"), reviewId: v.id("reviews") });
      return { projects: defineTable({ org: v.string() }), reviews: defineTable({ org: v.string() }), tasks: within ? tasks.within("projects", "projectId") : tasks, notes: within ? defineTable({ taskId: v.id("tasks") }).within("tasks", "taskId") : defineTable({ taskId: v.id("tasks") }) };
    };
    const [plain, grouped] = [defineSchema({ tables: tables(false) }).manifest, defineSchema({ tables: tables(true) }).manifest];
    const random = seededRandom(9);
    const ids = Object.fromEntries(["projects", "reviews", "tasks", "notes"].map((t) => [t, Array.from({ length: 20 }, () => makeId(t, 1000, random))])) as Record<string, string[]>;
    const pick = (t: string) => ids[t]![Math.floor(random() * 20)]!;
    const rows: Record<string, Record<string, unknown>[]> = {
      projects: ids.projects!.slice(2).map((_id, i) => ({ _id, org: i % 7 ? `o${i % 5}` : "skipped" })), // two are missing
      reviews: ids.reviews!.map((_id) => ({ _id, org: "r" })),
      tasks: ids.tasks!.map((_id) => ({ _id, projectId: pick("projects"), reviewId: pick("reviews") })),
      notes: ids.notes!.map((_id) => ({ _id, taskId: pick("tasks") })),
    };
    const routes = (m: typeof plain, via?: Record<string, string | undefined>) => {
      const route = (t: string, d: Record<string, unknown>) => (d.org === "skipped" ? null : `org:${String(d.org ?? t)}`);
      const pipe = makePipeline(m, defineImport<string>({ route, ...(via ? { via: via as Record<string, string> } : {}) }), ["notes", "projects", "reviews", "tasks"]);
      return pipe.order.map((t) => [t, rows[t]!.map((r) => (({ shard, why }) => [shard, why])(pipe.route(t, { _creationTime: 1, ...r })))]);
    };
    const via = { tasks: "projectId", notes: "taskId" };
    const want = routes(plain, via);
    expect(routes(grouped)).toEqual(want);
    // Of every kind: with its parent, and without one because it was skipped or is missing.
    expect(new Set(want.flatMap(([, r]) => (r as unknown[][]).map(([shard, why]) => why ?? typeof shard)))).toEqual(new Set(["string", "skipped", "orphan"]));
    expect(routes(grouped, { tasks: "reviewId" })).toEqual(routes(plain, { ...via, tasks: "reviewId" }));
    expect(routes(grouped, { tasks: undefined })).toEqual(routes(plain, { notes: "taskId" }));
  });

  it("a row that several variants read as different types is told, with the field and the count and never the value", async () => {
    const dir = join(root, "unsure");
    mkdirSync(join(dir, "ember"), { recursive: true });
    writeFileSync(join(dir, "ember.json"), JSON.stringify({ project: "unsure", compatibilityDate: "2026-10-01", environments: { prod: {} } }));
    writeFileSync(
      join(dir, "ember", "schema.ts"),
      `import { defineSchema, defineTable, v } from "@freecorps/ember-server";
const [count, text] = [v.object({ x: v.int64(), n: v.optional(v.number()) }), v.object({ x: v.string(), n: v.optional(v.number()) })];
export default defineSchema({ tables: { t: defineTable(v.union(count, text)), same: defineTable(v.union(v.object({ x: v.string() }), v.object({ x: v.string(), y: v.optional(v.number()) }))) } });
`,
    );
    writeFileSync(join(dir, "ember", "import.config.ts"), `import { defineImport } from "@freecorps/ember-server";\nexport default defineImport({ route: () => "org:a" });\n`);
    const p = join(root, "unsure.zip");
    const w = new ZipWriter(p);
    const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    const row = (table: number, fields: object) => ({ _id: makeConvexId(table, rnd), _creationTime: 1690000000000, ...fields });
    await w.add("_tables/documents.jsonl", jsonl([{ name: "t", id: 10001 }, { name: "same", id: 10002 }]));
    // "7421" is an int64 or text; "hello" and 1.5 are only one thing each.
    await w.add("t/documents.jsonl", jsonl([row(10001, { x: "7421", n: 1.5 }), row(10001, { x: "7422" }), row(10001, { x: "hello" })]));
    await w.add("same/documents.jsonl", jsonl([row(10002, { x: "7421" })]));
    await w.close();
    const sent: string[] = [];
    const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/capabilities")) return Response.json({ features: ["import/load"] });
      if (!String(input).endsWith("/import/load")) return Response.json({ ok: true, value: {} });
      const body = new TextDecoder().decode(init!.body as Uint8Array);
      sent.push(body);
      const { tables } = JSON.parse(body) as { tables: Array<{ table: string; docs: unknown[] }> };
      return Response.json({ ok: true, value: { state: "applied", tables: tables.map((t) => ({ table: t.table, written: t.docs.length, invalid: [] })) } });
    }) as typeof fetch;
    for (const how of [{ dryRun: true }, { target: { url: "http://localhost/", adminToken: "x", fetch: fake } }]) {
      const told: string[] = [];
      const r = await importConvex({ project: loadProject(dir), zip: p, log: (l) => told.push(l), ...how });
      const unsure = r.warnings.filter((x) => /several variants/.test(x));
      expect(unsure).toEqual([expect.stringMatching(/^t\.x: 2 document\(s\) match several variants that read it as different types; the first of them was used/)]);
      expect(unsure[0]).not.toMatch(/742/);
      expect(told).toContain(`warning: ${unsure[0]}`);
      expect(r.tables.t).toMatchObject({ read: 3, imported: 3, invalid: 0 });
    }
    // The first variant's reading, as warned.
    expect(sent.join()).toContain('"x":{"$int64":"7421"}');
  }, 60_000);

  it("a dry run reports a row that `route` sends to another shard than its .shard() field names (#214)", async () => {
    const dir = join(root, "stray");
    mkdirSync(join(dir, "ember"), { recursive: true });
    writeFileSync(join(dir, "ember.json"), JSON.stringify({ project: "stray", compatibilityDate: "2026-10-01", environments: { prod: {} } }));
    writeFileSync(join(dir, "ember", "schema.ts"), `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
export default defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { notes: defineTable({ org: v.string(), to: v.string() }).shard("org", "org") } });
`);
    writeFileSync(join(dir, "ember", "import.config.ts"), `import { defineImport } from "@freecorps/ember-server";\nexport default defineImport({ route: (table, doc) => "org:" + doc.to });\n`);
    const p = join(root, "stray.zip");
    const w = new ZipWriter(p);
    const rows = ["acme", "globex"].map((to) => ({ _id: makeConvexId(10001, rnd), _creationTime: 1690000000000, org: "acme", to }));
    await w.add("_tables/documents.jsonl", `${JSON.stringify({ name: "notes", id: 10001 })}\n`);
    await w.add("notes/documents.jsonl", rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
    await w.close();
    const r = await importConvex({ project: loadProject(dir), zip: p, dryRun: true, log });
    expect(r.tables.notes).toMatchObject({ read: 2, imported: 1, invalid: 1 });
    expect(r.invalid).toEqual([{ table: "notes", id: rows[1]!._id, shard: "org:globex", message: 'notes.org is "acme", which belongs in org:acme, not in org:globex' }]);
  }, 60_000);

  it("reads a ZIP written by another tool (stored and deflated entries)", async () => {
    const p = join(root, "py.zip");
    const { execFileSync } = await import("node:child_process");
    try {
      execFileSync("python3", ["-c", `import zipfile\nz=zipfile.ZipFile(${JSON.stringify(p)},'w')\nz.writestr('a/documents.jsonl','{"x":1}\\n{"x":2}\\n',compress_type=zipfile.ZIP_DEFLATED)\nz.writestr('b.bin',b'\\x00\\x01',compress_type=zipfile.ZIP_STORED)\nz.close()`]);
    } catch {
      return; // no python3 here
    }
    const z = await ZipReader.open(p);
    const lines: string[] = [];
    for await (const l of z.lines(z.entry("a/documents.jsonl")!)) lines.push(l);
    expect(lines).toEqual(['{"x":1}', '{"x":2}']);
    expect([...(await z.bytes(z.entry("b.bin")!))]).toEqual([0, 1]);
    await z.close();
  });

  it("closes an entry's stream when the reader stops early", async () => {
    const p = join(root, "early.zip");
    const w = new ZipWriter(p);
    await w.add("a/documents.jsonl", Array.from({ length: 5000 }, (_, i) => `{"x":${i}}`).join("\n"));
    await w.close();
    const z = await ZipReader.open(p);
    const streams: Array<import("node:stream").Readable> = [];
    const stream = z.stream.bind(z);
    z.stream = async (e) => {
      const s = await stream(e);
      streams.push(s);
      return s;
    };
    for await (const l of z.lines(z.entry("a/documents.jsonl")!)) {
      expect(l).toBe('{"x":0}');
      break;
    }
    expect(streams).toHaveLength(1);
    expect(streams[0]!.destroyed).toBe(true);
    const h = await z.digest(z.entry("a/documents.jsonl")!);
    expect(h.size).toBe(Buffer.byteLength(Array.from({ length: 5000 }, (_, i) => `{"x":${i}}`).join("\n")));
    await z.close();
  });
});

describe("ember import convex", () => {
  it("dry run: routes, validates and reports without uploading", async () => {
    const r = await importConvex({ project, zip, dryRun: true, log });
    expect(r.tables.orgs).toMatchObject({ read: 3, imported: 2, skipped: 1 });
    expect(r.tables.projects).toMatchObject({ read: 3, imported: 2, skipped: 1 });
    // 23 tasks: 7 under the skipped org's project (orphans); one invalid.
    expect(r.tables.tasks).toMatchObject({ read: 24, imported: 16, invalid: 1, orphans: 7 });
    expect(r.invalid).toEqual([expect.objectContaining({ table: "tasks", id: invalidTask._id, message: expect.stringMatching(/title/) })]);
    expect(r.shards).toEqual([`org:${orgs[0]!._id}`, `org:${orgs[1]!._id}`].sort());
    expect(r.files).toMatchObject({ entries: 2, imported: 1, skipped: 1 });
    expect(r.warnings.join("\n")).toMatch(/unknownTable of the snapshot is not in ember\/schema.ts/);
    expect(r.warnings.join("\n")).toMatch(/tasks: 1 of the first 24 documents fail the Ember schema at title/);
    expect(r.warnings.join("\n")).not.toMatch(/auditLog/);
    expect(r.foreignIds.convex).toEqual({ "10001": "orgs", "10002": "projects", "10003": "tasks" });
    // Nothing reached the shard: it does not even know the table numbers yet.
    const shard = `org:${orgs[0]!._id}`;
    expect(await call("query", "tasks:get", { id: tasks[0]!._id }, shard)).toBeNull();
    const meta = await target.fetch!(new URL(`/api/_ember/import/meta?shard=${encodeURIComponent(shard)}`, target.url), { headers: { authorization: `Bearer ${target.adminToken}` } });
    const { value } = (await meta.json()) as { value: { foreignIds: unknown; tables: Array<{ rows: number }>; files: number } };
    expect(value).toMatchObject({ foreignIds: null, files: 0 });
    expect(value.tables.length).toBeGreaterThan(0);
    expect(value.tables.filter((t) => t.rows > 0)).toEqual([]);
  });

  it("an interrupted run resumes from its checkpoint; ids, _creationTime and files are kept", async () => {
    const first = await importConvex({ project, zip, target, log, batchDocs: 2, stopAfterBatches: 3 });
    expect(first.interrupted).toBe(true);
    const saved = JSON.parse(readFileSync(first.stateFile!, "utf8"));
    // The plan that it was sending, and its log beside it.
    expect(existsSync(join(`${first.stateFile!.slice(0, -"json".length)}plan-${saved.plan}`, "log.jsonl"))).toBe(true);
    const second = await importConvex({ project, zip, target, log, batchDocs: 2 });
    expect(second.interrupted).toBeUndefined();
    expect(logs.join("\n")).toMatch(/resuming the import/);
    expect(second.tables.orgs).toMatchObject({ imported: 2 });
    expect(second.tables.tasks).toMatchObject({ imported: 16, invalid: 1, orphans: 7 });
    expect(second.files).toMatchObject({ imported: 1, skipped: 1, uploads: 1 });
    expect(second.warnings.filter((x) => x.includes("_storage"))).toEqual([expect.stringMatching(/^1 file\(s\) of the snapshot were not imported: no v\.file\(\) field names them/)]);

    const acme = `org:${orgs[0]!._id}`;
    const t4 = await call("query", "tasks:get", { id: tasks[3]!._id }, acme);
    expect(t4).toEqual({ ...tasks[3] });
    const big = (await call("query", "tasks:get", { id: tasks[4]!._id }, `org:${orgs[1]!._id}`)) as Record<string, unknown>;
    expect(big.big).toBe(9007199254740993n);
    const raw = (await call("query", "tasks:get", { id: tasks[5]!._id }, acme)) as Record<string, unknown>;
    // tasks[5] → projects[2] (skipped org): not imported anywhere.
    expect(raw).toBeNull();
    const listed = (await call("query", "tasks:byProject", { projectId: projects[0]!._id }, acme)) as Array<{ _id: string; _creationTime: number }>;
    expect(listed.map((t) => t._id)).toEqual(tasks.filter((_, i) => i % 3 === 0).map((t) => t._id));
    expect(listed.map((t) => t._creationTime)).toEqual(tasks.filter((_, i) => i % 3 === 0).map((t) => t._creationTime));
    // The file keeps its Convex storage id and is served by the shard of the document that references it.
    expect(await call("query", "tasks:meta", { id: storageId }, acme)).toMatchObject({ storageId, size: fileBytes.length, contentType: "image/png", sha256: createHash("sha256").update(fileBytes).digest("hex") });

    // A third run finds everything done.
    const third = await importConvex({ project, zip, target, log });
    expect(third.tables.tasks).toMatchObject({ imported: 16 });
  }, 60_000);

  it("ember export carries the files with their storage ids; importing the export again changes nothing", async () => {
    const { exportEmber, importEmber } = await import("../src/export.ts");
    const acme = `org:${orgs[0]!._id}`;
    const out = join(root, "acme.zip");
    const m = await exportEmber({ project, target, shards: [acme], out });
    expect(m.shards[0]).toMatchObject({ name: acme, files: 1, tables: { orgs: 1, projects: 1, tasks: 8 } });
    const z = await ZipReader.open(out);
    const sha = createHash("sha256").update(fileBytes).digest("hex");
    expect([...(await z.bytes(z.entry(`files/${sha}`)!))]).toEqual([...fileBytes]);
    const rows: string[] = [];
    for await (const l of z.lines(z.entry(`shards/${Buffer.from(acme).toString("base64url")}/_storage/documents.jsonl`)!)) rows.push(l);
    // The unreferenced entry was routed nowhere (`route("_storage")` returns null).
    expect(rows.map((l) => JSON.parse(l).id)).toEqual([storageId]);
    await z.close();
    const r = await importEmber({ project, target, zip: out });
    expect(r.shards[0]).toMatchObject({ documents: 10, files: 1 });
  }, 60_000);

  it("verify matches, then reports the (table, shard) a later write changed", async () => {
    const ok = await verifyConvex({ project, zip, target, log });
    expect(ok).toMatchObject({ ok: true, mismatches: [] });
    expect(ok.compared).toBe(2 * 4);
    // The same, from a shard that answers three documents at a time: a page ends inside a table, and between two.
    const asked: string[] = [];
    const small = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/import/hash?")) asked.push(url);
      return fetch(url.replace("limit=2000", "limit=3"), init);
    }) as typeof fetch;
    expect(await verifyConvex({ project, zip, target: { ...target, fetch: small }, log })).toMatchObject({ ok: true, mismatches: [], compared: 2 * 4 });
    expect(asked.length).toBeGreaterThan(2 * 2);
    expect(asked.every((u) => u.includes("tables=") && u.includes("limit=2000"))).toBe(true);
    const acme = `org:${orgs[0]!._id}`;
    await call("mutation", "tasks:rename", { id: tasks[0]!._id, title: "changed" }, acme);
    const bad = await verifyConvex({ project, zip, target, log });
    expect(bad.ok).toBe(false);
    expect(bad.mismatches).toEqual([expect.objectContaining({ table: "tasks", shard: acme, expected: expect.objectContaining({ count: 8 }), actual: expect.objectContaining({ count: 8 }) })]);
  }, 60_000);

  it("--only uploads those tables and leaves the others to a later run; verify hashes the files' bytes", async () => {
    const org = { _id: id("orgs"), _creationTime: 1690000000000, name: "Initech" };
    const project2 = { _id: id("projects"), _creationTime: 1690000000001, orgId: org._id, name: "Staplers" };
    const file = id("_storage");
    const bytes = Buffer.from("a stapler");
    const tasks2 = Array.from({ length: 3 }, (_, i) => ({ _id: id("tasks"), _creationTime: 1690000000002 + i, projectId: project2._id, title: `t${i}`, points: i, ...(i === 0 ? { file } : {}) }));
    // A system field: the shard refuses it, so dry run reports it and verify does not expect it.
    const sys = { _id: id("tasks"), _creationTime: 1690000000009, projectId: project2._id, title: "sys", points: 1, _extra: 1 };
    const p = join(root, "only.zip");
    const w = new ZipWriter(p);
    const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    await w.add("_tables/documents.jsonl", jsonl(Object.entries(N).filter(([t]) => t !== "_storage").map(([name, n]) => ({ name, id: n }))));
    await w.add("orgs/documents.jsonl", jsonl([org]));
    await w.add("projects/documents.jsonl", jsonl([project2]));
    await w.add("tasks/documents.jsonl", jsonl([...tasks2, sys]));
    // The declared sha256 is not the bytes': the import stores the bytes' hash, and verify compares that one.
    await w.add("_storage/documents.jsonl", jsonl([{ _id: file, _creationTime: 1690000000000, sha256: "1".repeat(64), size: 99, contentType: "text/plain" }]));
    await w.add(`_storage/${file}`, bytes);
    await w.close();

    const dry = await importConvex({ project, zip: p, dryRun: true });
    expect(dry.tables.tasks).toMatchObject({ imported: 3, invalid: 1 });
    expect(dry.invalid).toEqual([expect.objectContaining({ id: sys._id, message: expect.stringMatching(/system field _extra/) })]);

    const calls: Array<{ path: string; body: unknown }> = [];
    const spy: ImportTarget = {
      ...target,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        const body = () => JSON.parse(typeof init!.body === "string" ? init!.body : new TextDecoder().decode(init!.body as Uint8Array));
        if (path.endsWith("/import/finish")) calls.push({ path: "finish", body: body() });
        if (path.endsWith("/import/load")) calls.push({ path: "load", body: { shard: body().shard, tables: body().tables.map((t: { table: string }) => t.table) } });
        return target.fetch!(input, init);
      }) as typeof fetch,
    };
    const shard = `org:${org._id}`;
    const first = await importConvex({ project, zip: p, target: spy, only: ["orgs"], log });
    expect(first.tables.orgs).toMatchObject({ imported: 1 });
    expect(first.tables.projects).toMatchObject({ imported: 0 });
    // Only the table that got documents there is prepared for them.
    expect(calls).toEqual([{ path: "load", body: { shard, tables: ["orgs"] } }, { path: "finish", body: { shard } }]);
    const saved = JSON.parse(readFileSync(first.stateFile!, "utf8"));
    expect(saved.tables.orgs.done).toBe(true);
    expect(saved.tables.projects?.done).not.toBe(true);
    expect(saved.tables.tasks?.done).not.toBe(true);

    calls.length = 0;
    logs.length = 0;
    const second = await importConvex({ project, zip: p, target: spy, log });
    expect(logs.join("\n")).not.toMatch(/projects: already imported|tasks: already imported/);
    expect(second.tables.projects).toMatchObject({ imported: 1 });
    expect(second.tables.tasks).toMatchObject({ imported: 3, invalid: 1 });
    expect(second.files).toMatchObject({ imported: 1, uploads: 1, shaMismatch: 1 });
    expect(calls.filter((c) => c.path === "load").map((c) => (c.body as { tables: string[] }).tables)).toEqual([["projects", "tasks"]]);
    // The shard finished by the first run got writes again: finished again (aggregates, refcounts).
    expect(calls.filter((c) => c.path === "finish")).toEqual([{ path: "finish", body: { shard } }]);
    expect(await call("query", "tasks:get", { id: tasks2[1]!._id }, shard)).toEqual(tasks2[1]);
    expect(await call("query", "tasks:meta", { id: file }, shard)).toMatchObject({ size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });

    const v = await verifyConvex({ project, zip: p, target, log });
    expect(v).toMatchObject({ ok: true, mismatches: [] });
    expect(v.warnings.join("\n")).toMatch(new RegExp(`_storage ${file}: sha256 in the snapshot .* differs from its bytes`));
  }, 60_000);

  it("a document whose file the shard does not have is written, and the import says so until the bytes come", async () => {
    const org = { _id: id("orgs"), _creationTime: 1690000000000, name: "Umbrella" };
    const own = { _id: id("projects"), _creationTime: 1690000000001, orgId: org._id, name: "Labs" };
    const file = id("_storage");
    const task = { _id: id("tasks"), _creationTime: 1690000000002, projectId: own._id, title: "a", points: 1, file };
    const p = join(root, "missing.zip");
    const w = new ZipWriter(p);
    await w.add("_tables/documents.jsonl", Object.entries(N).filter(([t]) => t !== "_storage").map(([name, n]) => `${JSON.stringify({ name, id: n })}\n`).join(""));
    for (const [t, d] of Object.entries({ orgs: org, projects: own, tasks: task })) await w.add(`${t}/documents.jsonl`, `${JSON.stringify(d)}\n`);
    await w.add("_storage/documents.jsonl", `${JSON.stringify({ _id: file, _creationTime: 1690000000000, sha256: createHash("sha256").update("x").digest("hex"), size: 1, contentType: "text/plain" })}\n`);
    await w.add(`_storage/${file}`, Buffer.from("x"));
    await w.close();
    const about = (r: { warnings: string[] }) => r.warnings.filter((x) => x.includes("does not have"));
    logs.length = 0;
    const bare = await importConvex({ project, zip: p, target, only: ["orgs", "projects", "tasks"], log });
    expect(about(bare)).toEqual([expect.stringMatching(new RegExp(`^org:${org._id}: its documents name 1 file\\(s\\) or v\\.blob\\(\\) bodies that this shard does not have \\("${file}"\\): import again`))]);
    expect(logs).toContain(`warning: ${about(bare)[0]}`);
    expect(await call("query", "tasks:get", { id: task._id }, `org:${org._id}`)).toMatchObject({ file });
    const whole = await importConvex({ project, zip: p, target, log });
    expect([whole.files.imported, about(whole)]).toEqual([1, []]);
  }, 60_000);

  it("documents of one _creationTime: Convex's order, counted in the report, and the same to `verify`", async () => {
    const org = { _id: id("orgs"), _creationTime: 1690000000000, name: "Tyrell" };
    const own = { _id: id("projects"), _creationTime: 1690000000001, orgId: org._id, name: "Nexus" };
    const T = 1690000000002;
    // The file is in the order of the ids, as Convex writes it; the last one has a time of its own, right behind the others.
    const tied = [...Array.from({ length: 6 }, (_, i) => ({ _id: id("tasks"), _creationTime: T, projectId: own._id, title: `t${i}`, points: 1 })), { _id: id("tasks"), _creationTime: T + 1 / 4096, projectId: own._id, title: "after", points: 1 }].sort((a, b) => (a._id < b._id ? -1 : 1));
    const p = join(root, "tied.zip");
    const w = new ZipWriter(p);
    await w.add("_tables/documents.jsonl", Object.entries(N).filter(([t]) => t !== "_storage").map(([name, n]) => `${JSON.stringify({ name, id: n })}\n`).join(""));
    for (const [t, d] of Object.entries({ orgs: [org], projects: [own], tasks: tied })) await w.add(`${t}/documents.jsonl`, d.map((x) => `${JSON.stringify(x)}\n`).join(""));
    await w.close();
    const run = async (fresh: boolean) => {
      const r = await importConvex({ project, zip: p, target, fresh, log });
      expect(r).toMatchObject({ moved: 6, tables: { tasks: { imported: 7, invalid: 0 } } });
      const got = (await call("query", "tasks:byProject", { projectId: own._id }, `org:${org._id}`)) as Array<{ _id: string; _creationTime: number }>;
      expect(got.map((d) => d._creationTime)).toEqual(tied.map((_, i) => T + i / 4096));
      return got.map((d) => d._id);
    };
    const want = [...tied].sort((a, b) => a._creationTime - b._creationTime || (a._id < b._id ? -1 : 1)).map((d) => d._id);
    expect(await run(false)).toEqual(want);
    // Sent again, whole: nothing moves again.
    expect(await run(true)).toEqual(want);
    expect(await verifyConvex({ project, zip: p, target, log })).toMatchObject({ ok: true, mismatches: [] });
  }, 60_000);

  it("a document that names a file which the snapshot does not list is normal data, unless it has no list of files", async () => {
    const documents = () => {
      const org = { _id: id("orgs"), _creationTime: 1690000000000, name: "Cyberdyne" };
      const own = { _id: id("projects"), _creationTime: 1690000000001, orgId: org._id, name: "Labs" };
      const file = id("_storage");
      return { org, own, file, task: { _id: id("tasks"), _creationTime: 1690000000002, projectId: own._id, title: "a", points: 1, file } };
    };
    const snapshot = async (name: string, listed: boolean | "with it", { org, own, file, task } = documents()) => {
      const p = join(root, `${name}.zip`);
      const w = new ZipWriter(p);
      await w.add("_tables/documents.jsonl", Object.entries(N).filter(([t]) => t !== "_storage").map(([name, n]) => `${JSON.stringify({ name, id: n })}\n`).join(""));
      for (const [t, d] of Object.entries({ orgs: org, projects: own, tasks: task })) await w.add(`${t}/documents.jsonl`, `${JSON.stringify(d)}\n`);
      const it = listed === "with it";
      if (listed) await w.add("_storage/documents.jsonl", `${JSON.stringify({ _id: it ? file : id("_storage"), _creationTime: 1690000000000, sha256: it ? createHash("sha256").update("y").digest("hex") : "0".repeat(64), size: 1 })}\n`);
      if (it) await w.add(`_storage/${file}`, Buffer.from("y"));
      await w.close();
      return { p, task, org, own, file };
    };
    const said = (r: { warnings: string[] }) => r.warnings.filter((x) => x.includes("not in the snapshot's list of files"));
    const { p, task, org, file } = await snapshot("deleted", true);
    logs.length = 0;
    const r = await importConvex({ project, zip: p, target, log });
    expect([r.missing, r.warnings.filter((x) => x.includes("does not have"))]).toEqual([undefined, []]);
    const where = `\\(org:${org._id}: "${file}"\\)$`;
    expect(said(r)).toEqual([expect.stringMatching(new RegExp(`^1 file\\(s\\) that documents name are not in the snapshot's list of files \\(_storage\\), and their shards do not have them: .*${where}`))]);
    expect(logs).toContain(`warning: ${said(r)[0]}`);
    expect(await call("query", "tasks:get", { id: task._id }, `org:${org._id}`)).toMatchObject({ file });
    // An export of it lacks nothing either.
    const { exportEmber } = await import("../src/export.ts");
    const m = await exportEmber({ project, target, shards: [`org:${org._id}`], out: join(root, "deleted-export.zip") });
    expect([m.shards[0]!.deleted, m.shards[0]!.missing]).toEqual([[file], undefined]);
    // A dry run asks no shard, and does not say what one has.
    expect(said(await importConvex({ project, zip: p, target, dryRun: true, log }))).toEqual([expect.stringMatching(new RegExp(`\\(_storage\\): the documents keep the ids\\. .*${where}`))]);
    // The shard has the file, from an earlier snapshot: it stays, and nothing says that it is gone.
    const had = await snapshot("had", "with it");
    expect(said(await importConvex({ project, zip: had.p, target, log }))).toEqual([]);
    const next = await snapshot("next", true, had);
    expect(said(await importConvex({ project, zip: next.p, target, log }))).toEqual([expect.stringMatching(new RegExp(`\\(_storage\\), but their shards have them, .* \\(org:${had.org._id}: "${had.file}"\\)$`))]);
    expect(await call("query", "tasks:meta", { id: had.file }, `org:${had.org._id}`)).toMatchObject({ size: 1, state: "ready" });
    const bare = await snapshot("unlisted", false);
    expect((await importConvex({ project, zip: bare.p, target, log })).missing).toEqual([`org:${bare.org._id}`]);
  }, 60_000);

  // (The last one: the shards end with other documents than the tests above expect. Every stop, in memory: import-convex-stops.test.ts.)
  it("another `route` stops the resume, and --fresh sends all to the new shards and leaves the old ones as they are (#813)", async () => {
    const [old, now] = [`org:${orgs[0]!._id}`, `org:v2-${orgs[0]!._id}`];
    const config = join(root, "ember", "import.config.ts");
    const titles = async (shard: string) => ((await call("query", "tasks:byProject", { projectId: projects[0]!._id }, shard)) as Array<{ title: string }>).map((t) => t.title);
    const sent = tasks.filter((_, i) => i % 3 === 0).map((t) => t.title);
    await call("mutation", "tasks:rename", { id: tasks[3]!._id, title: "edited by the app" }, old);
    const before = await titles(old);
    writeFileSync(config, CONFIG.replaceAll('"org:"', '"org:v2-"'));
    try {
      await expect(importConvex({ project, zip, target, log })).rejects.toThrow(/`route` .* has changed since this import began: 21 document\(s\)/);
      expect(await titles(now)).toEqual([]);
      const r = await importConvex({ project, zip, target, log, fresh: true });
      expect([await titles(now), await titles(old)]).toEqual([sent, before]);
      expect(before).toContain("edited by the app");
      expect(r.warnings.at(-1)).toContain("earlier runs sent 21 document(s) to 2 shard(s) that `route` no longer names for them");
      expect(readFileSync(r.movedFile!, "utf8").trim().split("\n").length).toBe(21); // (With the one that was refused.)
      // It asks the new shards alone.
      expect(await verifyConvex({ project, zip, target, log })).toMatchObject({ ok: true });
    } finally {
      writeFileSync(config, CONFIG);
    }
  }, 60_000);
});
