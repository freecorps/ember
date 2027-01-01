// The storage benchmark (#251) at 2,000 rows: what its numbers rest on. The bytes are SQLite's own and add up to the whole
// database, the same fixture gives the same ones, and each format gives back every document.

import { describe, expect, it } from "vitest";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { FORMATS, runStorage, sizeOf, summarizeStorage, type Format, type StorageRun } from "../storage.ts";
import { rootRangeEngine, rootTokenIndex } from "../../../packages/server/src/range-storage.ts";
import { mutationGeneric } from "@freecorps/ember-server";
import { verifyRootTokens } from "../storage-token.ts";
import { ORG, STORAGE_SEED, storageData, storageSchema, TABLE } from "../storage-shape.ts";

const o = { rows: 2_000, seed: STORAGE_SEED, samples: 20 };
const runs = Object.fromEntries((Object.keys(FORMATS) as Format[]).map((f) => [f, runStorage(f, o)])) as Record<Format, StorageRun>;

describe("storage benchmark", () => {
  it("the fixture is index-heavy: 14 indexes, 12 of them led by a shard key of 32 characters", () => {
    const t = storageSchema.manifest.tables[TABLE]!;
    expect(t.indexes).toHaveLength(14);
    expect(t.indexes.filter((i) => i.fields[0] === t.shard!.field)).toHaveLength(12);
    expect(ORG).toHaveLength(32);
    const docs = [...storageData(50).rows({ tables: ["entries"], check: true })].map((r) => r.doc);
    // Each way of being absent or null is there: they are the hard cases of a key format.
    expect(new Set(docs.map((d) => d.priority)).has(null)).toBe(true);
    expect(docs.some((d) => d.priority === undefined)).toBe(true);
    expect(docs.some((d) => d.externalId === undefined)).toBe(true);
  });

  it("the same rows and seed give the same bytes and documents", () => {
    const again = runStorage("compact3", o);
    expect(again.size).toEqual(runs.compact3.size);
    expect(again.hash).toBe(runs.compact3.hash);
    expect(() => summarizeStorage([runs.compact3, { ...again, size: { ...again.size, bytes: again.size.bytes + 1 } }])).toThrow("two runs differ");
  });

  it("formats 2 and 3 hold the same documents, and differ by the creation time's key alone", () => {
    expect(runs.compact2.hash).toBe(runs.compact3.hash);
    const column = runs.compact2.size.indexes.find((i) => i.name === "by_creation_time")!;
    expect(column).toEqual({ name: "by_creation_time", tree: 0, column: 45 });
    expect(runs.compact2.size.keyColumnsPerDoc - runs.compact3.size.keyColumnsPerDoc).toBeCloseTo(45, 1);
  });

  const columns = (f: Format) => new Map(runs[f].size.indexes.map((i) => [i.name, i.column]));

  it("format 4 holds the same documents, and leaves the creation time and the id out of every key", () => {
    expect(runs.compact4tied.hash).toBe(runs.compact3.hash);
    const [three, four] = [columns("compact3"), columns("compact4tied")];
    expect([...four.keys()].sort()).toEqual([...three.keys()].sort());
    for (const [name, bytes] of four) if (name !== "by_external") expect(three.get(name)! - bytes, name).toBeCloseTo(45, 1);
  });

  it("and with `.shard()` the shard key too, where it leads one; an index on nothing else takes no bytes", () => {
    expect(runs.compact4.hash).toBe(runs.compact3.hash);
    const [tied, four] = [columns("compact4tied"), columns("compact4")];
    expect([...tied.keys()].filter((name) => !four.has(name))).toEqual(["by_org"]);
    for (const [name, bytes] of four) expect(tied.get(name)! - bytes, name).toBeCloseTo(name.startsWith("by_org_") ? ORG.length + 2 : 0, 1);
  });

  it("an upgraded table is, byte for byte, as large as a new one, and the dry run said so", () => {
    for (const [upgraded, made] of [["upgraded", "compact4"], ["upgradedtied", "compact4tied"]] as const) {
      expect(runs[upgraded].hash).toBe(runs[made].hash);
      expect(columns(upgraded)).toEqual(columns(made));
      const u = runs[upgraded].upgrade!;
      for (const x of [runs[upgraded].size.usedPerDoc / runs[made].size.usedPerDoc, u.estimate.before, u.estimate.after]) expect(Math.abs(x - 1), upgraded).toBeLessThan(0.1);
      expect(u.peak).toBeLessThan(1.7);
    }
  });

  it("an imported table holds the documents of a classic one with the keys of format 4, and one index of its ids besides", () => {
    for (const [imported, made] of [["imported", "compact4"], ["importedtied", "compact4tied"]] as const) {
      expect(runs[imported].hash).toBe(runs.classic.hash);
      const { by_id, ...rest } = Object.fromEntries(columns(imported));
      expect(by_id).toBe(0);
      expect(rest).toEqual(Object.fromEntries(columns(made)));
      expect(runs.classic.size.usedPerDoc - runs[imported].size.usedPerDoc).toBeGreaterThan(80);
    }
  });

  it("native classic isolates full keys from the cost of changing ids or importing", () => {
    const native = runs.classicNative;
    expect(native.hash).toBe(runs.compact4.hash);
    expect(native.hash).not.toBe(runs.classic.hash);
    expect(native.size.rows).toBe(o.rows);
    expect(columns("classicNative").get("by_creation_time")).toBe(45);
    expect(native.size.indexes.find((i) => i.name === "by_creation_time")?.tree).toBeGreaterThan(0);
    expect(native.size.indexes.find((i) => i.name === `sqlite_autoindex_${TABLE}_1`)?.tree).toBeGreaterThan(0);
    expect(summarizeStorage([runs.compact4, native])).toHaveLength(2);
    expect(() => summarizeStorage([runs.compact4, { ...native, hash: runs.classic.hash }])).toThrow("different documents");
  });

  it("the range SQL control must preserve classic storage and the supplied documents", () => {
    const { compact4, classicNative, classicGuard, classicToken } = runs;
    expect(classicGuard.size).toEqual(classicNative.size);
    expect(summarizeStorage([compact4, classicNative, classicGuard, classicToken])).toHaveLength(4);
    expect(() => summarizeStorage([compact4, { ...classicGuard, hash: "wrong" }])).toThrow("different documents");
    expect(() => summarizeStorage([classicNative, { ...classicGuard, size: classicToken.size }])).toThrow("changed classic storage");
  });

  it("the token fixture adds one physical index and preserves every document and index key", () => {
    const { compact4, classicNative, classicToken } = runs;
    expect(classicToken.indexedRoots).toEqual({ before: o.rows, after: o.rows });
    expect(classicToken.hash).toBe(classicNative.hash);
    expect(classicToken.size.indexes.filter(i => i.name !== rootTokenIndex(TABLE))).toEqual(classicNative.size.indexes);
    expect(classicToken.size.indexes.find(i => i.name === rootTokenIndex(TABLE))?.tree).toBeGreaterThan(0);
    expect(summarizeStorage([compact4, classicNative, classicToken])).toHaveLength(3);
    expect(() => summarizeStorage([compact4, { ...classicToken, hash: "wrong" }])).toThrow("different documents");
  });

  it("refuses a changed token, missing rows or a missing token index", () => {
    const driver = createNodeSqliteDriver();
    try {
      const doc = [...storageData(50).rows({ tables: ["entries"], check: true })][0]!.doc;
      const { _id, _creationTime, ...fields } = doc;
      const e = rootRangeEngine({ schema: storageSchema, driver, now: () => Number(_creationTime) + 1000 }, `org:${ORG}`, "create");
      e.runMutation(mutationGeneric({ handler: ctx => ctx.db.insert(TABLE, fields, { id: _id as never }) }), {});
      expect(verifyRootTokens(driver, 1)).toBe(1);
      expect(() => verifyRootTokens(driver, 2)).toThrow("Expected 2 indexed roots");
      driver.db.exec(`UPDATE "${TABLE}" SET "_token" = ("_token" + 1) % 65536`);
      expect(() => verifyRootTokens(driver, 1)).toThrow("Incorrect stored root token");
      driver.db.exec(`DROP INDEX "${rootTokenIndex(TABLE)}"`);
      expect(() => verifyRootTokens(driver, 1)).toThrow("Missing root token index");
    } finally {
      driver.close();
    }
  });

  it("requires positive sample counts and matching counts on both layouts and repeats", () => {
    const { compact4, classicNative } = runs;
    const withGets = (run: StorageRun, n: number) => ({ ...run, times: { ...run.times, get: { ...run.times.get, n } } });
    const extra = compact4.times.get.n + 1;
    expect(() => summarizeStorage([withGets(compact4, 0), withGets(classicNative, 0)])).toThrow("get samples");
    expect(() => summarizeStorage([compact4, withGets(classicNative, 0)])).toThrow("get samples");
    expect(() => summarizeStorage([compact4, withGets(runs.classicToken, extra)])).toThrow("get samples");
    expect(() => summarizeStorage([compact4, withGets(classicNative, extra)])).toThrow("get samples");
    expect(() => summarizeStorage([compact4, classicNative, withGets(compact4, extra)])).toThrow("get samples");
  });

  it("only classic storage has an index of ids and one of creation times", () => {
    const names = (f: Format) => runs[f].size.indexes.filter((i) => i.tree > 0).map((i) => i.name);
    expect(names("compact3")).toHaveLength(14);
    expect(names("classic").filter((n) => !names("compact3").includes(n)).sort()).toEqual(["by_creation_time", `sqlite_autoindex_${TABLE}_1`]);
  });

  it("sizeOf counts every page of the table and its indexes, and no other table's", () => {
    const driver = createNodeSqliteDriver();
    driver.db.exec(`CREATE TABLE "t" ("_rowid" INTEGER PRIMARY KEY, "_id" TEXT UNIQUE, "_k_a" BLOB); CREATE INDEX "t__a" ON "t" ("_k_a"); CREATE TABLE "other" (x)`);
    for (let i = 0; i < 500; i++) driver.db.prepare(`INSERT INTO "t" VALUES (?, ?, ?)`).run(i, `id${i}`, new Uint8Array(40).fill(i));
    driver.db.exec(`INSERT INTO "other" VALUES (zeroblob(100000))`);
    const s = sizeOf(driver, "t");
    const pages = (sql: string) => Number((driver.db.prepare(sql).get() as { n: number }).n);
    const outside = pages(`SELECT sum(pgsize) AS n FROM dbstat WHERE name IN ('other', 'sqlite_schema')`);
    expect(s.bytes).toBe(pages(`SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()`) - outside);
    expect(s.keyColumnsPerDoc).toBe(40);
    expect(s.docsIn10GB).toBe(Math.floor(10e9 / (s.bytes / 500)));
    driver.close();
  });
});
