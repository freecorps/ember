// `ember import convex` and `ember import verify` with a union table (#245, docs/design/union-tables.md), end to end
// against a local runtime (Miniflare): a Convex export holding both variants of a 2-variant table imports and verifies
// clean, and a document matching no variant (a click carrying a view's field) is reported as invalid, by the dry run
// and the import alike, and left out of what verify expects (Gitar, #472: verify used to check against the merged
// document only, so it expected the mixed document the shard refused, and reported a mismatch).
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Miniflare } from "miniflare";
import { decodeJson } from "@freecorps/ember-values";
import { makeConvexId, seededRandom } from "@freecorps/ember-server";
import { buildWorker } from "../src/build.ts";
import { codegen } from "../src/codegen/index.ts";
import { loadProject, type Project } from "../src/config.ts";
import { importConvex, verifyConvex, type ImportTarget } from "../src/import-convex.ts";
import { startLocal } from "../src/local.ts";
import { ZipWriter } from "../src/zip.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `import-convex-union-${process.pid}`);
const SCHEMA = `import { defineSchema, defineTable, v } from "@freecorps/ember-server";
export default defineSchema({
  tables: {
    events: defineTable(
      v.union(
        v.object({ kind: v.literal("click"), page: v.string(), x: v.number(), y: v.number() }),
        v.object({ kind: v.literal("view"), page: v.string(), durationMs: v.number() }),
      ),
    ).index("by_page", ["page"]),
  },
});
`;
const CONFIG = `import { defineImport } from "@freecorps/ember-server";
export default defineImport({ route: () => "global:main" });
`;
const FUNCTIONS = `import { queryGeneric } from "@freecorps/ember-server";
export const all = queryGeneric({ handler: (ctx) => ctx.db.query("events").collect() });
`;

const rnd = seededRandom(7);
const EVENTS = 10001;
const id = () => makeConvexId(EVENTS, rnd);
const clicks = [0, 1].map((i) => ({ _id: id(), _creationTime: 1700000000000 + i, kind: "click", page: `/p${i}`, x: i, y: i * 2 }));
const views = [{ _id: id(), _creationTime: 1700000000010, kind: "view", page: "/p0", durationMs: 1200 }];
// Every field is one of the merged document's, but no variant has them all: a click with a view's field and no y.
const mixed = { _id: id(), _creationTime: 1700000000020, kind: "click", page: "/p1", x: 3, durationMs: 5 };

let project: Project;
let mf: Miniflare;
let target: ImportTarget;
const zip = join(root, "snapshot.zip");

beforeAll(async () => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, "ember"), { recursive: true });
  writeFileSync(join(root, "ember.json"), JSON.stringify({ project: "impu", compatibilityDate: "2026-10-01", environments: { prod: {} } }));
  writeFileSync(join(root, "ember", "schema.ts"), SCHEMA);
  writeFileSync(join(root, "ember", "import.config.ts"), CONFIG);
  writeFileSync(join(root, "ember", "events.ts"), FUNCTIONS);
  project = loadProject(root);
  const w = new ZipWriter(zip);
  const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  await w.add("_tables/documents.jsonl", jsonl([{ name: "events", id: EVENTS }]));
  await w.add("events/documents.jsonl", jsonl([...clicks, ...views, mixed]));
  await w.close();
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

const all = async () => {
  const res = await mf.dispatchFetch(new URL("/api/query", target.url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "events:all", args: {}, shard: "global:main" }) });
  const body = (await res.json()) as { ok: boolean; value?: unknown; error?: { message: string } };
  if (!body.ok) throw new Error(body.error?.message);
  return decodeJson(JSON.stringify(body.value)) as Array<{ _id: string; kind: string }>;
};

describe("ember import convex: a union table", () => {
  it("dry run and import report the document matching no variant; both variants import", async () => {
    const dry = await importConvex({ project, zip, dryRun: true });
    expect(dry.tables.events).toMatchObject({ read: 4, imported: 3, invalid: 1 });
    expect(dry.invalid).toEqual([expect.objectContaining({ table: "events", id: mixed._id })]);
    // The sample check before upload sees it too (against the variants, not the merged document).
    expect(dry.warnings.join("\n")).toMatch(/events: 1 of the first 4 documents fail the Ember schema/);

    const r = await importConvex({ project, zip, target });
    expect(r.tables.events).toMatchObject({ read: 4, imported: 3, invalid: 1 });
    expect(r.invalid).toEqual([expect.objectContaining({ table: "events", id: mixed._id })]);
    const stored = await all();
    expect(stored.map((d) => d.kind).sort()).toEqual(["click", "click", "view"]);
    expect(stored.map((d) => d._id)).not.toContain(mixed._id);
  }, 60_000);

  it("verify is clean: what it expects is what the shard took (the mixed document left out)", async () => {
    const v = await verifyConvex({ project, zip, target });
    expect(v).toMatchObject({ ok: true, mismatches: [] });
    expect(v.compared).toBeGreaterThan(0);
  }, 60_000);
});
