// `.replicated()` tables through the imports and the export (#456), against local runtimes: their rows are written in `global:main` alone,
// which sends them to the other shards. What the runtime refuses is in runtime test/replicated-migrate.test.ts.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Miniflare } from "miniflare";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { makeConvexId, seededRandom } from "@freecorps/ember-server";
import { buildWorker } from "../src/build.ts";
import { codegen } from "../src/codegen/index.ts";
import { loadProject, type Project } from "../src/config.ts";
import { exportEmber, exportLacks, importEmber, type ExportManifest } from "../src/export.ts";
import { copiesLack } from "../src/import-copies.ts";
import { importConvexDeltas } from "../src/import-convex-delta.ts";
import { importConvex, verifyConvex, type ImportTarget } from "../src/import-convex.ts";
import { startLocal } from "../src/local.ts";
import { main } from "../src/main.ts";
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
/** Rows that only a copy has. */
const left = Array.from({ length: 7 }, (_, i) => ({ _id: makeConvexId(PLANS, rnd), _creationTime: 1700000002000 + i, name: `left${i}`, seats: i }));

let project: Project;
const running: Miniflare[] = [];
const targets: ImportTarget[] = [];
const lines: string[] = [];
const log = (l: string) => void lines.push(l);
const told = (text: string) => lines.filter((l) => l.includes(text));

/** A new environment. */
async function environment(build: Awaited<ReturnType<typeof buildWorker>>): Promise<ImportTarget> {
  const { mf } = await startLocal(project, build, { persist: false, vars: { EMBER_ADMIN_TOKEN: "local-admin" } });
  running.push(mf);
  const target: ImportTarget = { url: (await mf.ready).href, adminToken: "local-admin", fetch: ((input: RequestInfo | URL, init?: RequestInit) => mf.dispatchFetch(String(input), init as never)) as unknown as typeof fetch };
  targets.push(target);
  return target;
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
/** Rows that an import of an earlier version wrote in the copy of `shard`, beside those of the source: `global:main` never had them. */
async function leave(t: ImportTarget, shard: string, left: readonly object[]): Promise<void> {
  const [mf] = running.slice(targets.indexOf(t));
  const have = await rows(t, shard);
  const ns = (await mf!.getDurableObjectNamespace("SHARD")) as unknown as { idFromName(n: string): unknown; get(id: unknown): { mutation(...a: unknown[]): Promise<{ ok: boolean }> } };
  const state = (await (await t.fetch!(new URL("/api/_ember/replicas?source=global:main", t.url), { headers: { authorization: "Bearer local-admin" } })).json()) as { sources: Record<string, { seq: number }> };
  const all = [...have.filter((x) => !(left as Row[]).some((y) => y._id === x._id)), ...(left as Row[])];
  const out = await ns.get(ns.idFromName(shard)).mutation(shard, "_ember:replicaApply", { source: "global:main", snapshot: { id: "left", first: true, rows: all.map((doc) => ({ table: "plans", id: doc._id, doc })), end: { cut: state.sources["global:main"]!.seq } } }, null, true);
  expect(out).toMatchObject({ ok: true });
}
const admin = async (t: ImportTarget, path: string, body: object) => (await t.fetch!(new URL(path, t.url), { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer local-admin" }, body: JSON.stringify(body) })).json();
/** Which shards got batches of `table`. */
function spied(t: ImportTarget): { target: ImportTarget; to: (table: string) => string[] } {
  const batches: Array<{ shard: string; table: string }> = [];
  return {
    target: { ...t, fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (/import\/(batch|load)$/.test(path)) {
        const b = JSON.parse(new TextDecoder().decode(init!.body as Uint8Array)) as { shard: string; table: string; tables?: Array<{ table: string }> };
        for (const { table } of b.tables ?? [b]) batches.push({ shard: b.shard, table });
      }
      return t.fetch!(input, init);
    }) as typeof fetch },
    to: (table) => [...new Set(batches.filter((b) => b.table === table).map((b) => b.shard))].sort(),
  };
}
const configure = (text: string) => writeFileSync(join(root, "ember", "import.config.ts"), config(text));
/**
 * `run` as an earlier version did it: `plans` goes to org:acme, whatever it is there. The schema of the project says that it is a table of the
 * shard, so the state file is what a run leaves, and the environment (its schema has the copy) took the rows, as an older runtime did.
 */
async function earlierRun<T>(run: () => Promise<T>): Promise<T> {
  writeFileSync(join(root, "ember", "schema.ts"), SCHEMA.replace(".replicated()", ""));
  configure(`"org:acme"`);
  try {
    return await run();
  } finally {
    writeFileSync(join(root, "ember", "schema.ts"), SCHEMA);
    configure(`"global:main"`);
  }
}
/** An older runtime, which has no `import/load`: it takes every batch for a copy, and tells of them, and none of its rows is here. */
const older = (t: ImportTarget): ImportTarget => ({ ...t, fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = new URL(String(input)).pathname;
  if (path.endsWith("/capabilities")) return Response.json({ features: [] });
  if (!/import\/(begin|batch)$/.test(path)) return t.fetch!(input, init);
  const b = JSON.parse(typeof init!.body === "string" ? init!.body : new TextDecoder().decode(init!.body as Uint8Array)) as { shard: string; table?: string; tables?: string[]; docs?: unknown[] };
  if (b.shard === "global:main" || !(b.table === "plans" || b.tables?.includes("plans"))) return t.fetch!(input, init);
  return Response.json({ ok: true, value: b.tables ? { converted: [] } : { written: b.docs!.length, invalid: [], deleted: 0 } });
}) as typeof fetch });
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

  it("a .replicated() table goes before the others: its wrong route stops the import with nothing written", async () => {
    // By name, "accounts" would be first.
    const t = await environment(build);
    const to = spied(t);
    writeFileSync(join(root, "ember", "schema.ts"), SCHEMA.replace("projects:", "accounts: defineTable({ org: v.string() }),\n    projects:"));
    configure(`"org:acme"`);
    const w = new ZipWriter(join(root, "accounts.zip"));
    await w.add("_tables/documents.jsonl", [["accounts", 10050], ["plans", PLANS]].map(([name, id]) => `${JSON.stringify({ name, id })}\n`).join(""));
    await w.add("accounts/documents.jsonl", `${JSON.stringify({ _id: makeConvexId(10050, rnd), _creationTime: 1, org: "acme" })}\n`);
    await w.add("plans/documents.jsonl", plans.map((p) => `${JSON.stringify(p)}\n`).join(""));
    await w.close();
    await expect(importConvex({ project, zip: join(root, "accounts.zip"), target: to.target })).rejects.toThrow("plans is a .replicated() table");
    expect(to.to("accounts")).toEqual([]);
    writeFileSync(join(root, "ember", "schema.ts"), SCHEMA);
    configure(`"global:main"`);
  }, 60_000);

  it("the state of an earlier version says that it is done, and global:main lacks the documents: it stops and asks for --fresh, which sends them", async () => {
    const t = await environment(build);
    await earlierRun(() => importConvex({ project, zip, target: older(t) }));
    expect(await rows(t, "global:main")).toEqual([]);
    const to = spied(t);
    await expect(importConvex({ project, zip, target: to.target })).rejects.toThrow(/plans to "org:acme".* Run it again with --fresh/s);
    expect([to.to("plans"), to.to("projects")]).toEqual([[], []]);
    await importConvex({ project, zip, target: to.target, fresh: true });
    await same(t, ORGS, plans);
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
  /** A deployment: a snapshot, then `deltas`. */
  function deployment(deltas: () => object[], has: () => object[] = () => projects): typeof fetch {
    return (async (input: RequestInfo | URL) => {
      const u = new URL(String(input));
      if (u.pathname === "/api/json_schemas") return Response.json({ plans: {}, projects: {} });
      if (u.pathname === "/api/list_snapshot") return Response.json({ values: (u.searchParams.get("tableName") === "plans" ? plans : has()).map((d) => ({ ...d, _ts: 1 })), hasMore: false, snapshot: "1731000000000000000", cursor: null });
      return Response.json({ values: deltas(), hasMore: false, cursor: deltas().length ? "1731000000000000009" : "1731000000000000001" });
    }) as typeof fetch;
  }
  const run = (target: ImportTarget, convexFetch: typeof fetch, fresh = false) => importConvexDeltas({ project, target, deployment: "http://127.0.0.1:1", deployKey: "prod:fake|key", convexFetch, log, fresh });

  it("the state of an earlier version sent documents to a copy: nothing is applied, and it asks for --fresh, which sends them all to global:main", async () => {
    const t = await environment(build);
    let deltas: object[] = [];
    let has = projects;
    const convex = deployment(() => deltas, () => has);
    await earlierRun(() => run(older(t), convex));
    // What the earlier version wrote, in the copy alone.
    await leave(t, "org:acme", plans);
    expect([await rows(t, "global:main"), (await rows(t, "org:acme")).length]).toEqual([[], 3]);
    deltas = [{ _id: plans[1]!._id, _table: "plans", _ts: 3, _deleted: true }];
    const to = spied(t);
    await expect(run(to.target, convex)).rejects.toThrow(/plans to "org:acme".* Run it again with --fresh/s);
    expect(to.to("plans")).toEqual([]);
    // Since then one project was deleted, and the other moved to its shard: the state file is all that knows where they are.
    has = [{ ...projects[1]!, org: "acme" }];
    expect((await run(to.target, convex, true)).snapshot).toMatchObject({ moved: 1, deletes: 1 });
    expect([await call(t, "org:acme", "projects"), await call(t, "org:globex", "projects")]).toEqual([has, []]);
    expect(to.to("plans")).toEqual(["global:main"]);
    await same(t, ORGS, [plans[0]!, plans[2]!]);
  }, 60_000);

  it("a row that the source has deleted since stays in the copy: the export names it, and a resync of all the copies removes it", async () => {
    const t = await environment(build);
    await run(t, deployment(() => []));
    await same(t, ORGS, plans);
    const gone = { ...plans[0]!, _id: makeConvexId(PLANS, rnd), name: "gone" };
    await leave(t, "org:acme", [gone]);
    const m = await exportEmber({ project, target: t, shards: ["global:main", ...ORGS], out: join(root, "left.zip"), log });
    expect(m.shards.map((x) => x.unsourced)).toEqual([undefined, { plans: { rows: 1, ids: [gone._id] } }, undefined]);
    await admin(t, "/api/_ember/replicas/resync", { all: true, source: "global:main" });
    await same(t, ORGS, plans);
    expect(exportLacks(await exportEmber({ project, target: t, shards: ["global:main", ...ORGS], out: join(root, "left.zip"), log }))).toBeNull();
  }, 60_000);

  it("a run that stops while it sends a page finds the same page with the routes as they were: a deletion and a move are not lost", async () => {
    const t = await environment(build);
    let deltas: object[] = [];
    const convex = deployment(() => deltas);
    await run(t, convex);
    const moved = { ...projects[1]!, org: "acme" };
    deltas = [{ _id: projects[0]!._id, _table: "projects", _ts: 3, _deleted: true }, { ...moved, _table: "projects", _ts: 4 }];
    const cut: ImportTarget = { ...t, fetch: (async (input: RequestInfo | URL, init?: RequestInit) => (new URL(String(input)).pathname.endsWith("/import/batch") ? new Response("cut", { status: 400 }) : t.fetch!(input, init))) as typeof fetch };
    await expect(run(cut, convex)).rejects.toThrow("cut");
    expect((await run(t, convex)).deltas).toMatchObject({ deletes: 1, moved: 1 });
    expect([await call(t, "org:acme", "projects"), await call(t, "org:globex", "projects")]).toEqual([[moved], []]);
  }, 60_000);
});

describe("ember export and ember import ember", () => {
  const out = () => join(root, "export.zip");

  it("the export has the rows of global:main alone and says so; imported, every shard ends with them", async () => {
    lines.length = 0;
    const m = await exportEmber({ project, target: source, shards: ["global:main", ...ORGS], out: out(), log });
    expect(m.shards.map((s) => [s.name, s.tables])).toEqual([["global:main", { plans: 3 }], ["org:acme", { projects: 1 }], ["org:globex", { projects: 1 }]]);
    expect(told("plans")).toEqual(ORGS.map((s) => `${s}: plans left out: here they are copies, whose rows come from their source`));
    expect([m.shards.map((s) => s.copies), exportLacks(m)]).toEqual([[undefined, ["plans"], ["plans"]], null]);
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

  it("rows that only a copy has: the export and its import name them, and both are not whole", async () => {
    const t = await environment(build);
    await importConvex({ project, zip, target: t });
    await same(t, ORGS, plans);
    // One row is at the source: that alone does not say that the others are.
    await leave(t, "org:acme", [{ ...plans[0]!, seats: 7 }, ...left]);
    const file = join(root, "left.zip");
    lines.length = 0;
    const m = await exportEmber({ project, target: t, shards: ["global:main", ...ORGS], out: file, log });
    const said = (end: string) => [`warning: org:acme: plans: 7 row(s) of this copy are not at the source, global:main (${left.slice(0, 5).map((x) => x._id).join(", ")}, ...): ${end}`];
    expect(told("warning")).toEqual(said("they are not in the export"));
    expect(exportLacks(m)).toMatch(/^the export is not whole: rows of \.replicated\(\) tables are in a shard's copy .*7 of plans in org:acme/);
    lines.length = 0;
    const r = await importEmber({ project, target: await environment(build), zip: file, log });
    expect(told("warning")).toEqual(said("they are not imported"));
    expect(copiesLack(r.shards)).toMatch(/7 of plans in org:acme/);
  }, 60_000);

  it("global:main is not among the shards: the export and its import say what is not in it", async () => {
    const file = join(root, "acme.zip");
    lines.length = 0;
    const m = await exportEmber({ project, target: source, shards: ["org:acme"], out: file, log });
    const said = ["warning: global:main is not among the shards of the export, which has no row of plans for that reason: it is .replicated(), and the shards have copies only"];
    expect([told("warning"), exportLacks(m)]).toEqual([said, null]);
    lines.length = 0;
    await importEmber({ project, target: await environment(build), zip: file, log });
    expect(told("warning")).toEqual(said);
  }, 60_000);

  it("an export of an earlier version has the copies: they are not imported, every shard ends with the rows of global:main, and the rows it lacks are named", async () => {
    // One copy was behind, and one row was not at the source.
    const only = { ...plans[1]!, _id: makeConvexId(PLANS, rnd) };
    const member = [{ _id: "auth:member_01JD0000000000000000000000", _creationTime: 1, id: "m1", role: "owner" }];
    const old = await earlier(join(root, "earlier.zip"), { plans: [{ ...plans[0]!, seats: 1000 }, only], "auth:member": member });
    const t = await environment(build);
    const to = spied(t);
    lines.length = 0;
    const r = await importEmber({ project, target: to.target, zip: old, log });
    expect(to.to("plans")).toEqual(["global:main"]);
    expect(to.to("auth:member")).toEqual([]);
    expect(r.shards.map((s) => [s.documents, s.invalid, s.skippedTables.sort()])).toEqual([[3, 0, []], [1, 0, ["auth:member", "plans"]], [1, 0, ["auth:member", "plans"]]]);
    expect(told("whose rows come from their source").length).toBe(2);
    const warned = ORGS.map((s) => `warning: ${s}: plans: 1 row(s) of this copy are not at the source, global:main (${only._id}): they are not imported`);
    expect(told("warning")).toEqual(warned);
    await same(t, ORGS, plans);
    // A second run has nothing left to do, and is as little whole.
    lines.length = 0;
    const again = await importEmber({ project, target: to.target, zip: old, log });
    expect([again.shards.map((s) => s.documents), told("warning"), copiesLack(again.shards)]).toEqual([[0, 0, 0], warned, copiesLack(r.shards)]);
  }, 60_000);

  it("the same when the export's global:main has no row of the table: it was not .replicated() yet, or was not exported", async () => {
    const main = Buffer.from("global:main", "utf8").toString("base64url");
    const old = await earlier(join(root, "no-source.zip"), { plans }, (e) => e === `shards/${main}/plans/documents.jsonl`);
    const t = await environment(build);
    lines.length = 0;
    const r = await importEmber({ project, target: t, zip: old, log });
    expect(told("warning")).toEqual(ORGS.map((s) => `warning: ${s}: plans: 3 row(s) of this copy are not at the source, global:main (${plans.map((x) => x._id).join(", ")}): they are not imported`));
    expect(copiesLack(r.shards)).toMatch(/3 of plans in org:acme, 3 of plans in org:globex/);
    expect(await rows(t, "global:main")).toEqual([]);
  }, 60_000);

  it("the commands exit 1 with such rows, or 0 with --allow-missing", async () => {
    const t = await environment(build);
    await importConvex({ project, zip, target: t });
    await same(t, ORGS, plans);
    await leave(t, "org:acme", left.slice(0, 1));
    const said: string[] = [];
    const err = vi.spyOn(console, "error").mockImplementation((x) => void said.push(String(x)));
    const out = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const cwd = process.cwd();
    process.chdir(root);
    try {
      const ember = (args: string[], ...more: string[]) => main([...args, "--url", t.url, "--admin-token", "local-admin", ...more]);
      const e = ["export", "--out", "cmd.zip", "--shard", "global:main", "--shard", "org:acme"];
      expect([await ember(e), said.at(-1)]).toEqual([1, expect.stringMatching(/^error: the export is not whole: .*1 of plans in org:acme.*--allow-missing/)]);
      const i = ["import", "ember", "cmd.zip"];
      expect([await ember(i), said.at(-1)]).toEqual([1, expect.stringMatching(/^error: rows of \.replicated\(\) tables .*1 of plans in org:acme.*--allow-missing/)]);
      expect([await ember(e, "--allow-missing"), await ember(i, "--allow-missing")]).toEqual([0, 0]);
    } finally {
      process.chdir(cwd);
      err.mockRestore();
      out.mockRestore();
    }
  }, 60_000);
});
