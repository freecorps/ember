// `ember export` and `ember import verify` of a shard whose old rows have left for R2 (`.retain()`, #222, docs/design/cold-tier.md §7.6), against
// a local runtime (Miniflare, local R2). What the runtime answers page by page is runtime `test/cold.test.ts`.
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeJson } from "@freecorps/ember-values";
import { buildWorker } from "../src/build.ts";
import { codegen } from "../src/codegen/index.ts";
import { loadProject, type Project } from "../src/config.ts";
import { exportEmber, exportLacks, importEmber } from "../src/export.ts";
import { verifyConvex, type ImportTarget } from "../src/import-convex.ts";
import { startLocal } from "../src/local.ts";
import { ZipReader, ZipWriter } from "../src/zip.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `cold-export-${process.pid}`);
const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    orders: defineTable({ org: v.string(), status: v.string(), closedAt: v.optional(v.number()), scan: v.optional(v.file()) }).shard("org", "org")
      .index("by_status_closed", ["status", "closedAt"]).retain({ hot: "30d", by: "closedAt", where: { status: "closed" } }),
    lines: defineTable({ org: v.string(), order: v.id("orders"), text: v.string(), n: v.optional(v.int64()) }).shard("org", "org").within("orders", "order"),
    carts: defineTable({ org: v.string() }).shard("org", "org"),
  },
});
`;
const FUNCTIONS = `import { actionGeneric, mutationGeneric, v } from "@freecorps/ember-server";
export const seed = mutationGeneric({ args: { org: v.string(), days: v.array(v.number()), scan: v.optional(v.string()) }, handler: (ctx, { org, days, scan }) => {
  const docs = { orders: [], lines: [] };
  for (const d of days) {
    const order = ctx.db.insert("orders", { org, status: "open", ...(scan ? { scan } : {}) });
    for (let i = 0; i < 3; i++) docs.lines.push(ctx.db.get(ctx.db.insert("lines", { org, order, text: "é\\u2028\\n" + i, n: 9007199254740993n })));
    ctx.db.patch(order, { status: "closed", closedAt: Date.now() - d * 86400000 });
    docs.orders.push(ctx.db.get(order));
  }
  return docs;
} });
export const store = actionGeneric({ args: {}, handler: (ctx) => ctx.storage.store(new Blob(["a scan"])) });
`;
type Doc = { _id: string };

let project: Project;
let mf: Miniflare;
let target: ImportTarget;
const lines: string[] = [];
const log = (l: string) => void lines.push(l);
/** The app in `dir`, which `project`, `mf` and `target` are then. */
const start = async (dir: string, schema: string, functions: string, persist: boolean) => {
  mkdirSync(join(dir, "ember"), { recursive: true });
  writeFileSync(join(dir, "ember.json"), JSON.stringify({ project: "cold", compatibilityDate: "2026-10-01", environments: { prod: {} }, resources: { files: true } }));
  writeFileSync(join(dir, "ember", "schema.ts"), schema);
  writeFileSync(join(dir, "ember", "t.ts"), functions);
  writeFileSync(join(dir, "ember", "import.config.ts"), `import { defineImport } from "@freecorps/ember-server";\nexport default defineImport({ route: (_t, doc) => "org:" + doc.org });\n`);
  project = loadProject(dir);
  await codegen(project);
  ({ mf } = await startLocal(project, await buildWorker(project), { persist, vars: { EMBER_ADMIN_TOKEN: "local-admin" } }));
  target = { url: (await mf.ready).href, adminToken: "local-admin", fetch: ((input: RequestInfo | URL, init?: RequestInit) => mf.dispatchFetch(String(input), init as never)) as unknown as typeof fetch };
};
beforeAll(async () => {
  rmSync(root, { recursive: true, force: true });
  await start(root, SCHEMA, FUNCTIONS, false);
}, 120_000);
afterAll(async () => {
  await mf?.dispose();
  rmSync(root, { recursive: true, force: true });
});

const ask = async (path: string, body?: object): Promise<any> => {
  const res = await mf.dispatchFetch(new URL(path, target.url), { method: body ? "POST" : "GET", headers: { "content-type": "application/json", ...(path.includes("/_ember/") ? { authorization: "Bearer local-admin" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const answer = (await res.json()) as { ok: boolean; value?: unknown; error?: { message: string } };
  if (!answer.ok) throw new Error(answer.error?.message);
  return decodeJson(JSON.stringify(answer.value ?? null));
};
const call = (kind: string, fn: string, args: object, shard: string) => ask(`/api/${kind}`, { fn: `t:${fn}`, args, shard });
const archived = async (shard: string) => ((await ask(`/api/_ember/cold?shard=${shard}`)) as { tables: Array<{ files: number; documents: number }> }).tables[0] ?? { files: 0, documents: 0 };
/** Two files of old rows, 8 documents and 4, whose orders name a file, and an order that stays and names none. `docs`: all of them, as they were written. */
const shop = async (shard: string) => {
  const org = shard.slice(4);
  const scan = await call("action", "store", {}, shard);
  const seed = (days: number[], more: object = { scan }): Promise<{ orders: Doc[]; lines: Doc[] }> => call("mutation", "seed", { org, days, ...more }, shard);
  const old = await seed([50, 45]);
  await expect.poll(() => archived(shard), { timeout: 15_000 }).toMatchObject({ files: 1, documents: 8 });
  const more = await seed([40]);
  const young = await seed([1], {});
  await expect.poll(() => archived(shard), { timeout: 15_000 }).toMatchObject({ files: 2, documents: 12 });
  const docs = { orders: [...old.orders, ...more.orders, ...young.orders], lines: [...old.lines, ...more.lines, ...young.lines] };
  return { orders: docs.orders.map((d) => d._id), docs, scan: scan as string };
};
const byId = (rows: readonly Doc[]) => [...rows].sort((a, b) => (a._id < b._id ? -1 : 1));
/** The documents that an export has of a shard. */
const inZip = async (path: string, shard: string) => {
  const zip = await ZipReader.open(path);
  const out: Record<string, Doc[]> = {};
  for (const e of zip.entries) {
    const [, table] = new RegExp(`^shards/${Buffer.from(shard).toString("base64url")}/(\\w+)/`).exec(e.name) ?? [];
    if (table) for await (const line of zip.lines(e)) (out[table] ??= []).push(decodeJson(line) as Doc);
  }
  const files = zip.entries.filter((e) => e.name.startsWith("files/")).length;
  await zip.close();
  return { ...out, files } as Record<string, Doc[]> & { files: never };
};

/** As Convex exports them. */
const snapshot = async (name: string, docs: Record<string, Doc[]>) => {
  const path = join(root, `${name}-snapshot.zip`);
  const w = new ZipWriter(path);
  await w.add("_tables/documents.jsonl", ["orders", "lines"].map((t, i) => `${JSON.stringify({ name: t, id: 10001 + i })}\n`).join(""));
  for (const [t, rows] of Object.entries(docs)) await w.add(`${t}/documents.jsonl`, rows.map((r) => `${JSON.stringify(r, (_k, x: unknown) => (typeof x === "bigint" ? String(x) : x))}\n`).join(""));
  await w.close();
  return path;
};

describe("a shard whose old rows are in R2", () => {
  it("is exported whole, with the files that they name; and nothing is imported beside them", async () => {
    const { docs, scan } = await shop("org:whole");
    const out = join(root, "whole.zip");
    const m = await exportEmber({ project, target, shards: ["org:whole", "org:none"], out, log });
    expect(m.shards).toMatchObject([{ name: "org:none", tables: {} }, { name: "org:whole", tables: { orders: 4, lines: 12 }, archived: 12, files: 1 }]);
    expect(m.shards[0]).not.toHaveProperty("archived");
    expect(exportLacks(m)).toBeNull();
    const got = await inZip(out, "org:whole");
    expect(byId(got.orders!)).toEqual(byId(docs.orders));
    expect(byId(got.lines!)).toEqual(byId(docs.lines));
    expect([got._storage, got.files]).toEqual([[expect.objectContaining({ id: scan })], 1]);
    expect(lines.join("\n")).toContain("org:whole: 16 documents (12 of them old rows from R2), 1 files");
    expect(readdirSync(root).filter((f) => f.startsWith("whole.zip"))).toEqual(["whole.zip"]);
    await expect(importEmber({ project, target, zip: out, log })).rejects.toThrow("nothing is imported beside them");
  }, 60_000);

  it("is compared with its snapshot whole", async () => {
    const { orders, docs } = await shop("org:verify");
    const zip = await snapshot("verify", docs);
    expect(await verifyConvex({ project, zip, target, log })).toMatchObject({ ok: true, compared: 2, mismatches: [], warnings: [] });
    // An operator's command between two pages: the shard is asked again from its start.
    let done = 0;
    const restoring = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/import/cold?") && done++ === 0) await ask("/api/_ember/cold/restore", { shard: "org:verify", id: orders[0], holdMs: 1e9 });
      return target.fetch!(input, init);
    }) as typeof fetch;
    expect(await verifyConvex({ project, zip, target: { ...target, fetch: restoring }, log })).toMatchObject({ ok: true });
    expect(done).toBeGreaterThan(1);
    await ask("/api/_ember/cold/erase", { shard: "org:verify", id: orders[1] });
    expect((await verifyConvex({ project, zip, target, log })).mismatches.map((x) => [x.table, x.expected.count, x.actual.count])).toEqual([["lines", 12, 9], ["orders", 4, 3]]);
  }, 60_000);

  it("whose archive changes on the way is not exported by halves", async () => {
    const { orders } = await shop("org:changed");
    const out = join(root, "changed.zip");
    let n = 0;
    const restoring = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/import/export?") && n++ === 0) await ask("/api/_ember/cold/restore", { shard: "org:changed", id: orders[0], holdMs: 1e9 });
      return target.fetch!(input, init);
    }) as typeof fetch;
    await expect(exportEmber({ project, target: { ...target, fetch: restoring }, shards: ["org:changed"], out, log })).rejects.toThrow(/ArchiveChanged.*run it again/);
    expect([existsSync(out), readdirSync(root).filter((f) => f.startsWith("changed.zip"))]).toEqual([false, []]);
    expect((await exportEmber({ project, target, shards: ["org:changed"], out, log })).shards).toMatchObject([{ tables: { orders: 4, lines: 12 }, archived: 8 }]);
  }, 60_000);

  it("says what R2 has lost, and has the rest", async () => {
    const { docs, scan } = await shop("org:lost");
    const bucket = await mf.getR2Bucket("EMBER_FILES");
    const [first] = (await bucket.list({ prefix: `c/${Buffer.from("org:lost").toString("base64url")}/` })).objects.sort((a, b) => b.size - a.size);
    await bucket.delete(first!.key);
    const out = join(root, "lost.zip");
    const m = await exportEmber({ project, target, shards: ["org:lost"], out, log });
    expect(m.shards).toMatchObject([{ tables: { orders: 2, lines: 6 }, archived: 4, archiveLost: 8 }]);
    expect(exportLacks(m)).toContain("it lacks 8 old rows of org:lost");
    expect(byId((await inZip(out, "org:lost")).orders!)).toEqual(byId(docs.orders.slice(2)));
    expect(lines.join("\n")).toContain(`R2 does not have it (${first!.key})`);
    const bad = await verifyConvex({ project, zip: await snapshot("lost", docs), target, log });
    expect([bad.ok, bad.warnings]).toEqual([false, [`org:lost: 8 old rows of orders and what is below them cannot be compared: R2 does not have it (${first!.key})`]]);
    // A file that only an old row names, and that the shard does not have.
    const without = (async (input: RequestInfo | URL, init?: RequestInit) => (String(input).includes("table=_storage") ? Response.json({ ok: true, value: { docs: [], next: null } }) : target.fetch!(input, init))) as typeof fetch;
    expect((await exportEmber({ project, target: { ...target, fetch: without }, shards: ["org:lost"], out, log })).shards).toMatchObject([{ missing: [scan] }]);
  }, 60_000);
});

it("an export with old rows is imported into an empty app of the same schema, also when one of their fields is not in it any more", async () => {
  await mf.dispose();
  const dir = join(root, "again");
  await start(dir, SCHEMA.replace("status: v.string(),", "status: v.string(), note: v.optional(v.string()),"), FUNCTIONS.replace('status: "open"', 'status: "open", ...(days.length > 1 ? { note: "n" } : {})'), true);
  const { docs, scan } = await shop("org:again");
  expect(docs.orders.filter((d) => "note" in d).length).toBe(2);
  await mf.dispose();
  await start(dir, SCHEMA, FUNCTIONS, true);
  const [out, back] = [join(root, "again.zip"), join(root, "back.zip")];
  const m = await exportEmber({ project, target, shards: ["org:again"], out, log });
  expect(m.shards).toMatchObject([{ tables: { orders: 4, lines: 12 }, archived: 12, files: 1 }]);
  expect(lines.join("\n")).toContain("warning: org:again: orders.note left out of 2 old rows: the schema has no such field any more");
  await mf.dispose();
  await start(dir, SCHEMA, FUNCTIONS, false);
  expect(await importEmber({ project, target, zip: out, log })).toMatchObject({ shards: [{ documents: 16, invalid: 0 }] });
  await exportEmber({ project, target, shards: ["org:again"], out: back, log });
  const [a, b] = [await inZip(out, "org:again"), await inZip(back, "org:again")];
  for (const x of ["orders", "lines"]) expect(byId(b[x]!)).toEqual(byId(a[x]!));
  expect(byId(a.orders!)).toEqual(byId(docs.orders.map(({ note: _n, ...d }: Doc & { note?: string }) => d)));
  expect(b._storage).toMatchObject([{ id: scan }]);
}, 90_000);
