// `.replicated()` tables through the imports and the export (#456), against local runtimes: their rows are written in `global:main` alone,
// which sends them to the other shards. What the runtime refuses is in runtime test/replicated-migrate.test.ts.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Miniflare } from "miniflare";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { makeConvexId, seededRandom } from "@freecorps/ember-server";
import { buildWorker } from "../src/build.ts";
import { codegen } from "../src/codegen/index.ts";
import { loadProject, type Project } from "../src/config.ts";
import { exportEmber, importEmber, type ExportManifest } from "../src/export.ts";
import { importConvexDeltas } from "../src/import-convex-delta.ts";
import { importConvex, verifyConvex, type ImportTarget } from "../src/import-convex.ts";
import { startLocal } from "../src/local.ts";
import { ZipReader, ZipWriter } from "../src/zip.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `import-replicated-${process.pid}`);
const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    plans: defineTable({ name: v.string(), seats: v.number() }).replicated(),
    projects: defineTable({ org: v.string(), name: v.string(), plan: v.id("plans") }),
  },
});
`;
const config = (plans: string) => `import { defineImport } from "@freecorps/ember-server";
export default defineImport({ route: (table, doc) => (table === "plans" ? ${plans} : "org:" + doc.org) });
`;
const FUNCTIONS = `import { mutationGeneric, queryGeneric, v } from "@freecorps/ember-server";
export const plans = queryGeneric({ args: {}, handler: (ctx) => ctx.db.query("plans").collect() });
export const projects = queryGeneric({ args: {}, handler: (ctx) => ctx.db.query("projects").collect() });
export const seats = mutationGeneric({ args: { id: v.id("plans"), seats: v.number() }, handler: (ctx, { id, seats }) => ctx.db.patch(id, { seats }) });
`;
const rnd = seededRandom(456);
const [PLANS, PROJECTS] = [10051, 10052];
const plans = ["free", "team", "scale"].map((name, i) => ({ _id: makeConvexId(PLANS, rnd), _creationTime: 1700000000000 + i + 0.5, name, seats: i }));
const projects = ["acme", "globex"].map((org, i) => ({ _id: makeConvexId(PROJECTS, rnd), _creationTime: 1700000001000 + i, org, name: `p${i}`, plan: plans[i]!._id }));
const ORGS = ["org:acme", "org:globex"];

let project: Project;
const running: Miniflare[] = [];
const lines: string[] = [];
const log = (l: string) => void lines.push(l);
const told = (text: string) => lines.filter((l) => l.includes(text));

/** A new environment. */
async function environment(build: Awaited<ReturnType<typeof buildWorker>>): Promise<ImportTarget> {
  const { mf } = await startLocal(project, build, { persist: false, vars: { EMBER_ADMIN_TOKEN: "local-admin" } });
  running.push(mf);
  return { url: (await mf.ready).href, adminToken: "local-admin", fetch: ((input: RequestInfo | URL, init?: RequestInit) => mf.dispatchFetch(String(input), init as never)) as unknown as typeof fetch };
}
async function call<T>(t: ImportTarget, shard: string, fn: string, args: object = {}, kind = "query"): Promise<T> {
  const res = await t.fetch!(new URL(`/api/${kind}`, t.url), { method: "POST", headers: { "content-type": "application/json" }, body: encodeJson({ fn: `data:${fn}`, args, shard }) });
  const body = decodeJson(await res.text()) as { ok: boolean; value: T; error?: { message: string } };
  if (!body.ok) throw new Error(body.error?.message);
  return body.value;
}
type Row = Record<string, unknown> & { _id: string };
const rows = async (t: ImportTarget, shard: string) => (await call<Row[]>(t, shard, "plans")).sort((a, b) => (a._id < b._id ? -1 : 1));
/** Every shard of `shards` ends with the rows that `global:main` has. */
async function same(t: ImportTarget, shards: string[], want: readonly object[]): Promise<void> {
  const sorted = [...(want as Row[])].sort((a, b) => (a._id < b._id ? -1 : 1));
  expect(await rows(t, "global:main")).toEqual(sorted);
  for (const s of shards) await expect.poll(() => rows(t, s), { timeout: 15_000, message: s }).toEqual(sorted);
}
/** Which shards got batches of `table`. */
function spied(t: ImportTarget): { target: ImportTarget; to: (table: string) => string[] } {
  const batches: Array<{ shard: string; table: string }> = [];
  return {
    target: { ...t, fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname.endsWith("/import/batch")) batches.push(JSON.parse(new TextDecoder().decode(init!.body as Uint8Array)));
      return t.fetch!(input, init);
    }) as typeof fetch },
    to: (table) => [...new Set(batches.filter((b) => b.table === table).map((b) => b.shard))].sort(),
  };
}
const configure = (text: string) => writeFileSync(join(root, "ember", "import.config.ts"), config(text));
async function snapshot(path: string): Promise<string> {
  const w = new ZipWriter(path);
  const jsonl = (x: unknown[]) => x.map((r) => `${JSON.stringify(r)}\n`).join("");
  await w.add("_tables/documents.jsonl", jsonl([{ name: "plans", id: PLANS }, { name: "projects", id: PROJECTS }]));
  await w.add("plans/documents.jsonl", jsonl(plans));
  await w.add("projects/documents.jsonl", jsonl(projects));
  await w.close();
  return path;
}

let source: ImportTarget;
let zip: string;
let build: Awaited<ReturnType<typeof buildWorker>>;
beforeAll(async () => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, "ember"), { recursive: true });
  writeFileSync(join(root, "ember.json"), JSON.stringify({ project: "copies", compatibilityDate: "2026-10-01", environments: { prod: {} }, resources: { files: true } }));
  writeFileSync(join(root, "ember", "schema.ts"), SCHEMA);
  writeFileSync(join(root, "ember", "data.ts"), FUNCTIONS);
  configure(`"global:main"`);
  project = loadProject(root);
  zip = await snapshot(join(root, "snapshot.zip"));
  await codegen(project);
  build = await buildWorker(project);
  source = await environment(build);
}, 120_000);
afterAll(async () => {
  await Promise.all(running.map((mf) => mf.dispose()));
  rmSync(root, { recursive: true, force: true });
});

describe("ember import convex", () => {
  it("a route to another shard stops the import and names the document and the shard, in a dry run too", async () => {
    configure(`"org:acme"`);
    const why = `import.config: plans ${plans[0]!._id} → "org:acme", but plans is a .replicated() table: its documents go to "global:main" alone, which sends them to the other shards`;
    await expect(importConvex({ project, zip, dryRun: true })).rejects.toThrow(why);
    const to = spied(source);
    await expect(importConvex({ project, zip, target: to.target })).rejects.toThrow(why);
    expect(to.to("plans")).toEqual([]);
    configure(`"global:main"`);
  }, 60_000);

  it("its documents go to global:main alone, and every shard ends with them; verify agrees", async () => {
    const to = spied(source);
    const r = await importConvex({ project, zip, target: to.target });
    expect(r.tables.plans).toMatchObject({ imported: 3, invalid: 0, shards: { "global:main": 3 } });
    expect(to.to("plans")).toEqual(["global:main"]);
    expect(to.to("projects")).toEqual(ORGS);
    await same(source, ORGS, plans);
    expect(await verifyConvex({ project, zip, target: source })).toMatchObject({ ok: true, compared: 4 });
  }, 60_000);
});

describe("ember import convex --from-deployment", () => {
  it("a run of an earlier version sent a document to another shard: its change and its deletion go to global:main", async () => {
    // The deployment: a snapshot, then a change of one plan and the deletion of another.
    const changed = { ...plans[1]!, seats: 50 };
    let deltas: object[] = [];
    let cursor = "1731000000000000001";
    const convexFetch = (async (input: RequestInfo | URL) => {
      const u = new URL(String(input));
      if (u.pathname === "/api/json_schemas") return Response.json({ plans: {}, projects: {} });
      if (u.pathname === "/api/list_snapshot") return Response.json({ values: (u.searchParams.get("tableName") === "plans" ? plans : projects).map((d) => ({ ...d, _ts: 1 })), hasMore: false, snapshot: "1731000000000000000", cursor: null });
      return Response.json({ values: deltas, hasMore: false, cursor });
    }) as typeof fetch;
    const t = await environment(build);
    const run = (target: ImportTarget) => importConvexDeltas({ project, target, deployment: "http://127.0.0.1:1", deployKey: "prod:fake|key", convexFetch, log });
    const first = await run(t);
    await same(t, ORGS, plans);
    const db = new DatabaseSync(first.stateFile);
    db.prepare("UPDATE routes SET shard = 'org:acme' WHERE tbl = 'plans' AND id IN (?, ?)").run(plans[1]!._id, plans[2]!._id);
    db.close();
    deltas = [{ ...changed, _table: "plans", _ts: 2 }, { _id: plans[2]!._id, _table: "plans", _ts: 3, _deleted: true }];
    cursor = "1731000000000000009";
    const to = spied(t);
    expect((await run(to.target)).deltas).toMatchObject({ upserts: 1, deletes: 1 });
    expect(to.to("plans")).toEqual(["global:main"]);
    await same(t, ORGS, [plans[0]!, changed]);
  }, 60_000);
});

describe("ember export and ember import ember", () => {
  const out = () => join(root, "export.zip");

  it("the export has the rows of global:main alone and says so; imported, every shard ends with them", async () => {
    lines.length = 0;
    const m = await exportEmber({ project, target: source, shards: ["global:main", ...ORGS], out: out(), log });
    expect(m.shards.map((s) => [s.name, s.tables])).toEqual([["global:main", { plans: 3 }], ["org:acme", { projects: 1 }], ["org:globex", { projects: 1 }]]);
    expect(told("plans")).toEqual(ORGS.map((s) => `${s}: plans left out: here they are copies, whose rows come from their source`));
    const t = await environment(build);
    const r = await importEmber({ project, target: t, zip: out(), log });
    expect(r.shards.map((s) => [s.documents, s.skippedTables])).toEqual([[3, []], [1, []], [1, []]]);
    await same(t, ORGS, plans);
    for (const s of ORGS) expect(await call(t, s, "projects")).toEqual(await call(source, s, "projects"));
    // They are copies like any other: the next write reaches them.
    await call(t, "global:main", "seats", { id: plans[0]!._id, seats: 9 }, "mutation");
    await same(t, ORGS, [{ ...plans[0]!, seats: 9 }, plans[1]!, plans[2]!]);
  }, 60_000);

  /** The export as an earlier version made it: the shards' copies are in it, with the rows that they had then. */
  async function earlier(path: string, copies: Record<string, readonly object[]>, without: (entry: string) => boolean = () => false): Promise<string> {
    const from = await ZipReader.open(out());
    const w = new ZipWriter(path);
    const manifest = JSON.parse((await from.bytes(from.entry("ember-export.json")!)).toString("utf8")) as ExportManifest;
    for (const e of from.entries) if (e.name !== "ember-export.json" && !without(e.name)) await w.add(e.name, await from.bytes(e));
    for (const s of manifest.shards) {
      const b64 = Buffer.from(s.name, "utf8").toString("base64url");
      for (const t of Object.keys(s.tables)) if (without(`shards/${b64}/${t}/documents.jsonl`)) delete s.tables[t];
      if (s.name === "global:main") continue;
      for (const [table, docs] of Object.entries(copies)) {
        await w.add(`shards/${b64}/${table}/documents.jsonl`, docs.map((d) => `${encodeJson(d)}\n`).join(""));
        s.tables[table] = docs.length;
      }
    }
    await w.add("ember-export.json", JSON.stringify(manifest));
    await w.close();
    await from.close();
    return path;
  }

  it("an export of an earlier version has the copies: they are not imported, and every shard ends with the rows of global:main", async () => {
    // One copy was behind, and one row was no longer at the source.
    const stale = [{ ...plans[0]!, seats: 1000 }, { ...plans[1]!, _id: makeConvexId(PLANS, rnd) }];
    const member = [{ _id: "auth:member_01JD0000000000000000000000", _creationTime: 1, id: "m1", role: "owner" }];
    const old = await earlier(join(root, "earlier.zip"), { plans: stale, "auth:member": member });
    const t = await environment(build);
    const to = spied(t);
    lines.length = 0;
    const r = await importEmber({ project, target: to.target, zip: old, log });
    expect(to.to("plans")).toEqual(["global:main"]);
    expect(to.to("auth:member")).toEqual([]);
    expect(r.shards.map((s) => [s.documents, s.invalid, s.skippedTables.sort()])).toEqual([[3, 0, []], [1, 0, ["auth:member", "plans"]], [1, 0, ["auth:member", "plans"]]]);
    expect(told("not imported").sort()).toEqual(ORGS.map((s) => expect.stringMatching(new RegExp(`^${s}: (plans, auth:member|auth:member, plans) not imported: here they are copies, whose rows come from their source$`))));
    await same(t, ORGS, plans);
  }, 60_000);

  it("rows that no other shard of the export has are a warning: the table was not .replicated() yet, or global:main is not in it", async () => {
    const main = Buffer.from("global:main", "utf8").toString("base64url");
    const old = await earlier(join(root, "no-source.zip"), { plans }, (e) => e === `shards/${main}/plans/documents.jsonl`);
    const t = await environment(build);
    lines.length = 0;
    await importEmber({ project, target: t, zip: old, log });
    expect(told("warning")).toEqual(ORGS.map((s) => `warning: ${s}: plans: .replicated() in ember/schema.ts, with rows in this shard and none in the export's global:main: those rows are not imported anywhere`));
    expect(await rows(t, "global:main")).toEqual([]);
  }, 60_000);
});
