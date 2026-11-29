// PR 6 done criterion, Node half (the Chromium half is test/browser/search.browser.test.ts): a MIXED table, 50% of its
// documents in clear and 50% encrypted, part of them outside the local window, on the real engine (node:sqlite, the
// server's `.searchIndex()` FTS5 with the `_e2ee IS NULL` guards) and the real local index (sqlite-wasm FTS5):
// - the hybrid search returns 100% of the matches of both sides, without duplicates;
// - snippet / highlight are the same whichever side found a document (and for an encrypted twin of a clear one);
// - the server never returns an encrypted document, and a server hit that does not match is refused.
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { createEngine, defineSchema, defineTable, mutationGeneric, queryGeneric, v } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { describe, expect, it } from "vitest";
import { hybridSearch } from "../../src/search/hybrid-search.ts";
import { searchIndexer } from "../../src/search/indexer.ts";
import { inlineFts } from "../../src/search/memory-fts-worker.ts";
import { BASE, setup, SHARD, wasmMemory, type Doc } from "../search-world.ts";

const schema = defineSchema({
  tables: {
    docs: defineTable({ folder: v.string(), title: v.string(), body: v.string() })
      .e2ee({ mode: "optional", scope: "org", fields: ["title", "body"] })
      .searchIndex("by_body", { searchField: "body", filterFields: ["folder"] }),
  },
});

const FILLER = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua";
const bodyOf = (i: number) => `${FILLER} ${i % 3 === 0 ? "fatura" : "recibo"} ${i % 5 === 0 ? "outubro" : "maio"} ${FILLER} item${i}`;
const N = 120;
const WINDOW = 30;

async function world() {
  const s = setup();
  const driver = createNodeSqliteDriver();
  const engine = createEngine({ schema, driver, now: () => BASE + 100_000, storage: { shard: () => SHARD } });
  engine.migrate();
  let version = 0;
  const tx = (fn: (db: any) => unknown) => {
    version++;
    return engine.runMutation(mutationGeneric({ handler: (ctx: any) => fn(ctx.db) as never }) as never, {}).value;
  };
  // The wire: what the client receives is the stored document through Ember's JSON codec.
  const query = <T>(fn: (db: any) => T): T => decodeJson(encodeJson(engine.runQuery(queryGeneric({ handler: (ctx: any) => fn(ctx.db) as never }) as never, {}).value)) as T;
  const plain = new Map<number, { title: string; body: string }>();
  for (let i = 1; i <= N; i++) {
    const fields = { title: `t${i}`, body: bodyOf(i) };
    plain.set(i, fields);
    const r = await s.row(i, fields, { sealed: i % 2 === 0, folder: i % 4 < 2 ? "inbox" : "archive" });
    const { _id, _creationTime: _ct, ...doc } = r;
    tx((db) => db.insert("docs", doc, { id: _id }));
  }
  // Twins: the same text, one encrypted, one in clear (both in the window).
  const twin = { title: "twin", body: `${FILLER} fatura gemea ${FILLER}` };
  for (const [i, sealed] of [[N + 1, true], [N + 2, false]] as const) {
    const { _id, _creationTime: _ct, ...doc } = await s.row(i, twin, { sealed, folder: "inbox" });
    tx((db) => db.insert("docs", doc, { id: _id }));
  }
  const all = () => query((db) => db.query("docs").order("desc").collect()) as Doc[];
  /** The server's `.searchIndex()` (an app query over withSearchIndex). */
  const serverSearch = (text: string, folder?: string, limit = 1024) =>
    query((db) =>
      db
        .query("docs")
        .withSearchIndex("by_body", (q: any) => (folder ? q.search("body", text).eq("folder", folder) : q.search("body", text)))
        .take(limit),
    ) as Doc[];
  return { ...s, engine, all, serverSearch, version: () => version, plain };
}

async function indexed() {
  const w = await world();
  const mem = await wasmMemory();
  const fts = inlineFts(mem.sql);
  const indexer = searchIndexer({ e2ee: w.e2ee, fts, table: "docs", searchField: "body", filterFields: ["folder"] });
  // The local window: the WINDOW most recent documents of a subscription (mixed), as the offline adapter's tap hands
  // them over (the wire value at its shard version).
  const recent = w.all().slice(0, WINDOW);
  await indexer.trackUpdate({ shard: SHARD, fn: "docs:recent", argsJson: "{}", value: recent, version: w.version() });
  // The backfill: every ENCRYPTED document of the scope, newest first, 16 per page (each page at its shard version).
  const sealed = w.all().filter((d) => d._e2ee);
  const status = await indexer.backfill(async (cursor) => {
    const from = cursor === null ? 0 : Number(cursor);
    const docs = sealed.slice(from, from + 16);
    return { docs, version: w.version(), shard: SHARD, fn: "docs:sealedPage", cursor: from + 16 >= sealed.length ? null : String(from + 16), total: sealed.length };
  });
  const search = hybridSearch({ indexer, server: async ({ text, filters, limit }) => w.e2ee.decode(w.serverSearch(text, filters.folder as string | undefined, limit), { kind: "query", fn: "docs:search", shard: SHARD }) as unknown[] });
  return { ...w, mem, fts, indexer, search, status, recent, sealed };
}

describe("hybrid search over a mixed table (Node, real server FTS5 + sqlite-wasm FTS5)", () => {
  it("returns every match of both sides once, with the same snippet and highlight", async () => {
    const w = await indexed();
    expect(w.status).toMatchObject({ state: "ready", partial: false, totalCount: N / 2 + 1 });
    expect(w.indexer.status().indexedCount).toBe(N / 2 + 1 + w.recent.filter((d) => !d._e2ee).length);
    const ids = new Map(w.all().map((d) => [d._id, d]));

    const r = await w.search.search("fatura", { limit: 500 });
    // Every matching document, sealed or not, in the window or not.
    const want = new Set<string>();
    for (let i = 1; i <= N; i++) if (i % 3 === 0) want.add(w.all().find((d) => d._creationTime === BASE + i)!._id);
    for (const d of w.all()) if (d._creationTime > BASE + N) want.add(d._id);
    expect(ids.size).toBe(N + 2);
    const got = r.hits.map((h) => h.id);
    expect(new Set(got).size).toBe(got.length);
    expect(new Set(got)).toEqual(want);
    expect(r.refused).toBe(0);

    // Who found what: sealed documents only locally, clear ones outside the window only on the server, clear ones in
    // the window on both (deduplicated).
    const inWindow = new Set(w.recent.map((d) => d._id));
    let both = 0;
    let serverOnly = 0;
    let localOnly = 0;
    for (const h of r.hits) {
      const stored = ids.get(h.id)!;
      if (stored._e2ee) {
        expect(h.sources).toEqual(["local"]);
        expect(h.encrypted).toBe(true);
        localOnly++;
      } else if (inWindow.has(h.id)) {
        expect(h.sources).toEqual(["local", "server"]);
        both++;
      } else {
        expect(h.sources).toEqual(["server"]);
        serverOnly++;
      }
      // The plaintext of every hit is the document's own.
      expect(h.doc).toMatchObject({ body: expect.stringContaining("fatura") });
      expect(h.highlight.filter((p) => p.match).map((p) => p.text.toLowerCase())).toContain("fatura");
    }
    expect(localOnly).toBeGreaterThan(0);
    expect(both).toBeGreaterThan(0);
    expect(serverOnly).toBeGreaterThan(0);

    // The encrypted twin and the clear twin: the same snippet and highlight.
    const twins = r.hits.filter((h) => (h.doc as Doc).title === "twin");
    expect(twins.map((h) => h.encrypted).sort()).toEqual([false, true]);
    expect(twins[0]!.snippet).toEqual(twins[1]!.snippet);
    expect(twins[0]!.highlight).toEqual(twins[1]!.highlight);
    expect(twins[0]!.snippet.before || twins[0]!.snippet.after).toBe(true);

    // A clear document found on both sides: the snippet the local index gives is the server's.
    const localOnlySearch = hybridSearch({ indexer: w.indexer });
    const serverOnlySearch = hybridSearch({ indexer: searchIndexer({ e2ee: w.e2ee, fts: inlineFts((await wasmMemory()).sql), table: "docs", searchField: "body", filterFields: ["folder"], name: "empty" }), server: async (q) => w.e2ee.decode(w.serverSearch(q.text, undefined, q.limit), { kind: "query", fn: "docs:search", shard: SHARD }) as unknown[] });
    const sample = r.hits.find((h) => h.sources.length === 2)!;
    const a = (await localOnlySearch.search("fatura", { limit: 500 })).hits.find((h) => h.id === sample.id)!;
    const b = (await serverOnlySearch.search("fatura", { limit: 500 })).hits.find((h) => h.id === sample.id)!;
    expect(a.snippet).toEqual(b.snippet);
    expect(a.highlight).toEqual(b.highlight);
    expect(a.snippet).toEqual(sample.snippet);
  });

  it("the server's FTS5 never returns an encrypted document; filters and multi-term queries hold on both sides", async () => {
    const w = await indexed();
    const fromServer = w.serverSearch("fatura");
    expect(fromServer.length).toBeGreaterThan(0);
    expect(fromServer.every((d) => d._e2ee === undefined && typeof d.body === "string")).toBe(true);

    const r = await w.search.search("fatura outubro", { filters: { folder: "archive" }, limit: 500 });
    const want = new Set<string>();
    for (let i = 1; i <= N; i++) if ((i % 3 === 0 || i % 5 === 0) && i % 4 >= 2) want.add(w.all().find((d) => d._creationTime === BASE + i)!._id);
    expect(new Set(r.hits.map((h) => h.id))).toEqual(want);
    expect(r.hits.every((h) => (h.doc as Doc).folder === "archive")).toBe(true);
    expect(r.hits.some((h) => h.encrypted) && r.hits.some((h) => !h.encrypted)).toBe(true);
    // The fused order is deterministic (the same query twice, the same ranking).
    expect((await w.search.search("fatura outubro", { filters: { folder: "archive" }, limit: 500 })).hits.map((h) => h.id)).toEqual(r.hits.map((h) => h.id));
  });

  it("refuses server hits that do not match the query (a server injecting results)", async () => {
    const w = await indexed();
    const injected = w.all().filter((d) => !d._e2ee).slice(0, 5);
    const liar = hybridSearch({
      indexer: w.indexer,
      server: async () => w.e2ee.decode(injected, { kind: "query", fn: "docs:search", shard: SHARD }) as unknown[],
    });
    const r = await liar.search("outubro", { limit: 500 });
    // Exactly the injected documents that do not contain the term (known from the data, not from the result).
    const wrong = injected.filter((d) => !/\boutubro\b/.test(d.body as string));
    expect(wrong.length).toBeGreaterThan(0);
    expect(r.refused).toBe(wrong.length);
    for (const d of wrong) expect(r.hits.some((h) => h.id === d._id)).toBe(false);
    for (const h of r.hits) expect((h.doc as Doc).body).toContain("outubro");
  });
});
