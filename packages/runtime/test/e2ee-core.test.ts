// `.e2ee()` over real DO SQLite (docs/design/e2ee.md §4, PR 2): the engine over `DoSqlDriver` in a Shard Durable Object
// stores `_e2ee` in its TEXT column (bytes round-trip), `insert(table, doc, { id })` keys a compact row by the given
// id, the guarded FTS5 triggers index documents in clear only (and stay consistent through encrypt / decrypt /
// delete), and a mixed write is refused. Fake envelopes: the server checks structure only.
import { runInDurableObject } from "cloudflare:test";
import { createEngine, defineSchema, defineTable, makeIdMicros, mutationGeneric, queryGeneric, v, type E2eeEnvelope } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { browse } from "../src/admin.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { shardStub } from "./helpers.ts";

const schema = defineSchema({
  tables: {
    notes: defineTable({ mailboxId: v.string(), folder: v.string(), body: v.string() })
      .e2ee({ mode: "optional", scope: { kind: "mailbox", field: "mailboxId" }, fields: ["body"] })
      .searchIndex("search_body", { searchField: "body" })
      .index("by_body", ["body"]),
  },
});
const M = (handler: (ctx: any) => unknown) => mutationGeneric({ handler }) as any;
const Q = (handler: (ctx: any) => unknown) => queryGeneric({ handler }) as any;
const env = (epoch = 0): E2eeEnvelope => ({
  __e2ee: 1,
  alg: "aes-256-gcm",
  scope: "mailbox:mbx_1",
  epoch,
  wk: new Uint8Array(80).fill(7),
  wkm: "scope-aes-gcm",
  iv: new Uint8Array(12).fill(1),
  ct: Uint8Array.from({ length: 64 }, (_, i) => i),
  kc: new Uint8Array(32).fill(9),
});

describe(".e2ee() on DO SQLite", () => {
  it("stores _e2ee, keys a row by a given id, and FTS5 skips encrypted documents", async () => {
    await runInDurableObject(shardStub(`e2ee-core-${crypto.randomUUID()}`), async (_inst, state) => {
      const engine = createEngine({ schema, driver: new DoSqlDriver(state.storage), functions: {} });
      engine.migrate();
      const tx = (h: (ctx: any) => unknown) => engine.runMutation(M(h), {}).value;
      const q = (h: (ctx: any) => unknown) => engine.runQuery(Q(h)).value;
      const search = (text: string) => (q((ctx) => ctx.db.query("notes").withSearchIndex("search_body", (s: any) => s.search("body", text)).collect()) as any[]).map((d) => d._id);

      const plain = tx((ctx) => ctx.db.insert("notes", { mailboxId: "mbx_1", folder: "in", body: "hello world" })) as string;
      // A slot surely free: 1 ms before the plain document (a clock read could land in its µs, then DocumentExists).
      const plainAt = (q((ctx) => ctx.db.get(plain)) as { _creationTime: number })._creationTime;
      const id = makeIdMicros("notes", Math.round(plainAt * 1000) - 1000, Math.random);
      expect(tx((ctx) => ctx.db.insert("notes", { mailboxId: "mbx_1", folder: "in", _e2ee: env() }, { id }))).toBe(id);
      const back = q((ctx) => ctx.db.get(id)) as { _e2ee: E2eeEnvelope; _creationTime: number };
      expect(back._e2ee).toEqual(env());
      expect(back._e2ee.ct).toBeInstanceOf(Uint8Array);
      expect(state.storage.sql.exec(`SELECT "_rowid" AS r, typeof("_e2ee") AS t FROM "notes" WHERE "_id" = ?`, id).one()).toEqual({ r: Math.round(back._creationTime * 1000), t: "text" });

      expect(search("hello")).toEqual([plain]);
      expect(() => tx((ctx) => ctx.db.insert("notes", { mailboxId: "mbx_1", folder: "in", body: "leak", _e2ee: env() }))).toThrow(/plaintext fields not allowed alongside _e2ee/);
      expect(() => tx((ctx) => ctx.db.insert("notes", { mailboxId: "mbx_1", folder: "x" }, { id }))).toThrow(/already exists/);

      // Encrypt in place, decrypt back, delete the encrypted one: the external-content FTS5 index stays consistent.
      tx((ctx) => ctx.db.patch(plain, { _e2ee: env(1), body: undefined }));
      expect(search("hello")).toEqual([]);
      tx((ctx) => ctx.db.replace(plain, { mailboxId: "mbx_1", folder: "in", body: "hello again" }));
      expect(search("again")).toEqual([plain]);
      tx((ctx) => ctx.db.delete(id));
      state.storage.sql.exec(`INSERT INTO "notes__search_body" ("notes__search_body", rank) VALUES ('integrity-check', 1)`);
      expect(state.storage.sql.exec(`SELECT count(*) AS n FROM "notes__search_body_docsize"`).one().n).toBe(1);
      // The sparse index over the encrypted field holds the document in clear only.
      tx((ctx) => ctx.db.insert("notes", { mailboxId: "mbx_1", folder: "in", _e2ee: env() }));
      expect((q((ctx) => ctx.db.query("notes").withIndex("by_body").collect()) as any[]).map((d) => d._id)).toEqual([plain]);
    });
  });

  it("the admin browse's first page includes a compact row at _rowid 0", async () => {
    await runInDurableObject(shardStub(`e2ee-browse-${crypto.randomUUID()}`), async (_inst, state) => {
      // An engine that accepts any past id (maxIdAgeMs): `_creationTime` 0 is µs 0, `_rowid` 0.
      const driver = new DoSqlDriver(state.storage);
      const engine = createEngine({ schema, driver, functions: {}, maxIdAgeMs: Number.MAX_SAFE_INTEGER });
      engine.migrate();
      const zero = makeIdMicros("notes", 0, Math.random);
      engine.runMutation(M((ctx) => ctx.db.insert("notes", { mailboxId: "mbx_1", folder: "in", body: "first" }, { id: zero })), {});
      const later = engine.runMutation(M((ctx) => ctx.db.insert("notes", { mailboxId: "mbx_1", folder: "in", body: "second" })), {}).value;
      const first = browse(driver, schema.manifest, "notes", null, 1) as { ok: true; rows: Array<{ _id: string }>; cursor: string | null };
      expect(first.rows.map((r) => r._id)).toEqual([zero]);
      const next = browse(driver, schema.manifest, "notes", String(first.cursor), 1) as { ok: true; rows: Array<{ _id: string }> };
      expect(next.rows.map((r) => r._id)).toEqual([later]);
    });
  });
});
