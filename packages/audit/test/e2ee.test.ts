// E2EE and the audit log (PR 8, docs/design/e2ee.md §9.2 `audit`): over the real engine, `auditTriggers` on an
// `.e2ee()` table never records `_e2ee` (only its summary), nor a blind index, and with `e2eeAuditRedactor` never an
// encrypted field even on a plaintext document of a mixed table, nor an envelope nested in another value.
import { actionGeneric, defineApp, defineSchema, defineTable, defineTriggers, makeIdMicros, mutationGeneric, queryGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { anyComponents } from "@freecorps/ember-server";
import { encodeJson } from "@freecorps/ember-values";
import { emberTest } from "@freecorps/ember-testing";
import { describe, expect, test } from "vitest";
import { Audit, audit, auditDiff, auditTriggers, e2eeAuditRedactor, gunzipNdjson, gzipNdjson, REDACTED, type AuditEntry } from "../src/index.ts";
import { memoryBucket } from "./fakes.ts";

/** An envelope as the server sees one (structure only: the server never decrypts). */
const envelope = (scope: string, seed: number, ctLen = 64) => ({
  __e2ee: 1 as const,
  alg: "aes-256-gcm" as const,
  scope,
  epoch: 3,
  wk: new Uint8Array(80).fill(seed),
  wkm: "scope-aes-gcm" as const,
  iv: new Uint8Array(12).fill(seed),
  ct: new Uint8Array(ctLen).fill(seed),
  kc: new Uint8Array(32).fill(seed),
});

const schema = defineSchema({
  tables: {
    notes: defineTable({ owner: v.string(), title: v.string(), body: v.string() }).e2ee({ mode: "optional", scope: "org", fields: ["title", "body"] }),
    plain: defineTable({ label: v.string(), blob: v.any() }),
  },
});

const triggers = defineTriggers({
  ...auditTriggers(anyComponents.audit, { tables: { notes: true, plain: e2eeAuditRedactor() } }),
});
const redacting = defineTriggers({
  ...auditTriggers(anyComponents.audit, { tables: { notes: e2eeAuditRedactor({ fields: ["title", "body"] }) } }),
});

const log = new Audit(anyComponents.audit);
const modules = {
  notes: {
    sealed: mutationGeneric({ args: { id: v.string(), e: v.any(), bi: v.optional(v.string()) }, handler: (ctx: any, a: any) => ctx.db.insert("notes", { owner: "ana", _e2ee: a.e }, { id: a.id }) }),
    reseal: mutationGeneric({ args: { id: v.string(), e: v.any() }, handler: (ctx: any, a: any) => ctx.db.patch(a.id, { _e2ee: a.e }) }),
    clear: mutationGeneric({ args: {}, handler: (ctx: any) => ctx.db.insert("notes", { owner: "bo", title: "salary review", body: "in clear" }) }),
    remove: mutationGeneric({ args: { id: v.string() }, handler: (ctx: any, a: any) => ctx.db.delete(a.id) }),
  },
  plain: { put: mutationGeneric({ args: { blob: v.any() }, handler: (ctx: any, a: any) => ctx.db.insert("plain", { label: "x", blob: a.blob }) }) },
  read: { list: queryGeneric({ args: {}, handler: (ctx: any) => log.list(ctx, { paginationOpts: { numItems: 100, cursor: null } }) }) },
};

function setup(t = triggers) {
  const ember = emberTest({ schema, modules, app: defineApp().use(audit), triggers: t });
  const rows = async () => ((await ember.query(unsafeRef<"query">("read:list"), {})) as { page: AuditEntry[] }).page.reverse();
  return { ember, rows };
}
const scope = "org:acme";
const newId = (now: number) => makeIdMicros("notes", now * 1000, Math.random);

describe("auditTriggers on an .e2ee() table", () => {
  test("_e2ee is recorded as its summary only (no wk, iv, ct, kc bytes): insert, re-seal, delete", async () => {
    const { ember, rows } = setup();
    const id = newId(ember.now());
    await ember.mutation(unsafeRef<"mutation">("notes:sealed"), { id, e: envelope(scope, 1) });
    await ember.mutation(unsafeRef<"mutation">("notes:reseal"), { id, e: envelope(scope, 2, 80) });
    await ember.mutation(unsafeRef<"mutation">("notes:remove"), { id });
    const r = await rows();
    expect(r.map((x) => x.op)).toEqual(["insert", "update", "delete"]);
    expect(r[0]!.diff).toEqual({ owner: { to: "ana" }, _e2ee: { to: { __e2ee: 1, scope, epoch: 3, wkm: "scope-aes-gcm", bytes: 64, kc: "0101010101010101" } } });
    expect(r[1]!.diff).toEqual({ _e2ee: { from: { __e2ee: 1, scope, epoch: 3, wkm: "scope-aes-gcm", bytes: 64, kc: "0101010101010101" }, to: { __e2ee: 1, scope, epoch: 3, wkm: "scope-aes-gcm", bytes: 80, kc: "0202020202020202" } } });
    // No bytes of the envelope anywhere in the rows.
    const text = encodeJson(r);
    expect(text).not.toContain("$bytes");
  });

  test("an .e2ee() table is redacted by default: the encrypted fields of a plaintext document of a mixed table never land", async () => {
    // Review of PR 8 (S6): `notes: true` (no redactor listed) used to keep "salary review" in the audit history.
    const byDefault = setup();
    await byDefault.ember.mutation(unsafeRef<"mutation">("notes:clear"), {});
    expect((await byDefault.rows())[0]!.diff).toEqual({ owner: { to: "bo" }, title: { to: REDACTED }, body: { to: REDACTED } });
    expect(encodeJson(await byDefault.rows())).not.toContain("salary");
    // A table without .e2ee() is audited as it is.
    expect(auditDiff(null, { label: "salary review" })).toMatchObject({ diff: { label: { to: "salary review" } } });
    const { ember, rows } = setup(redacting);
    await ember.mutation(unsafeRef<"mutation">("notes:clear"), {});
    expect((await rows())[0]!.diff).toEqual({ owner: { to: "bo" }, title: { to: REDACTED }, body: { to: REDACTED } });
    expect(encodeJson(await rows())).not.toContain("salary");
  });

  test("e2eeAuditRedactor summarizes an envelope nested in any value (another table's field)", async () => {
    const { ember, rows } = setup();
    await ember.mutation(unsafeRef<"mutation">("plain:put"), { blob: { sealed: envelope(scope, 7), list: [envelope(scope, 8)] } });
    const d = (await rows())[0]!.diff as Record<string, { to: { sealed: unknown; list: unknown[] } }>;
    expect(d.blob!.to.sealed).toMatchObject({ __e2ee: 1, bytes: 64, kc: "0707070707070707" });
    expect(d.blob!.to.list[0]).toMatchObject({ __e2ee: 1, kc: "0808080808080808" });
    expect(encodeJson(await rows())).not.toContain("$bytes");
  });
});

describe("auditDiff (pure)", () => {
  test("blind indexes are redacted, a malformed _e2ee too", () => {
    const d = auditDiff(null, { _id: "x", _creationTime: 1, _bi_email: "abc", _e2ee: { not: "an envelope" } })!;
    expect(d.diff).toEqual({ _bi_email: { to: REDACTED }, _e2ee: { to: REDACTED } });
  });
});

// #203 (S6 of the PR 8 review): a table that is encrypted (`ember e2ee migrate --direction encrypt --purge-audit`)
// keeps no plaintext of its history: `redactTable` in the shard, `scrubArchives` in R2, `Audit.purgeTable` both.
describe("purge on migration: redactTable / scrubArchives / Audit.purgeTable", () => {
  const DAY = 86_400_000;
  const purgeModules = {
    ...modules,
    hist: {
      // What the log held before the table was encrypted: fields in clear, a blind index, a raw envelope, an event.
      write: mutationGeneric({
        args: { table: v.string(), docId: v.string(), secret: v.string() },
        handler: (ctx: any, a: any) =>
          ctx.runMutation(anyComponents.audit.lib.record, {
            table: a.table,
            docId: a.docId,
            op: "update",
            diff: { title: { from: `${a.secret}-old`, to: a.secret }, folder: { to: "inbox" }, _bi_title: { to: "aaaaaaaaaaaaaaaaaaaaaa" }, _e2ee: { from: envelope(scope, 4), to: envelope(scope, 5) } },
          }),
      }),
    },
    purge: {
      // `purgeTable` without its `settlePending` step: what a caller of `redactTable` / `scrubArchives` alone does (the
      // archive runs' own purge-generation checks are what keep R2 clean then).
      raw: actionGeneric({
        args: { table: v.string(), mode: v.union(v.literal("redact"), v.literal("delete")), archives: v.boolean() },
        handler: async (ctx: any, a: any) => {
          const base = { table: a.table, mode: a.mode, fields: ["title"] };
          for (let cursor: string | null = null, first = true; first || cursor !== null; first = false) {
            const r: any = await ctx.runMutation(anyComponents.audit.lib.redactTable, { ...base, cursor });
            cursor = r.done ? null : r.cursor;
          }
          if (!a.archives) return null;
          for (let cursor: string | null = null, first = true; first || cursor !== null; first = false) {
            const r: any = await ctx.runAction(anyComponents.audit.lib.scrubArchives, { ...base, cursor });
            cursor = r.done ? null : r.cursor;
          }
          return null;
        },
      }),
      run: actionGeneric({
        args: { table: v.string(), mode: v.union(v.literal("redact"), v.literal("delete")), archives: v.boolean(), batchSize: v.optional(v.number()) },
        handler: (ctx: any, a: any) => log.purgeTable(ctx, { table: a.table, mode: a.mode, fields: ["title"], archives: a.archives, ...(a.batchSize ? { batchSize: a.batchSize } : {}) }),
      }),
    },
  };
  function purgeSetup(o: { conditional?: boolean; wrap?: (b: ReturnType<typeof memoryBucket>) => unknown; config?: Record<string, unknown> } = {}) {
    const bucket = memoryBucket({ ...(o.conditional !== undefined ? { conditional: o.conditional } : {}) });
    const ember = emberTest({ schema, modules: purgeModules, app: defineApp().use(audit, { config: { retainDays: 1, ...o.config } }), triggers, env: { EMBER_FILES: o.wrap ? o.wrap(bucket) : bucket } });
    const rows = async () => ((await ember.query(unsafeRef<"query">("read:list"), {})) as { page: AuditEntry[] }).page;
    const internal = (name: string, args: unknown = {}) => (ember as unknown as { _action(n: string, a: unknown, s: string): Promise<unknown> })._action(`@audit/lib:${name}`, args, "global:main");
    const archived = async () => {
      const out: AuditEntry[] = [];
      for (const o of bucket.objects.values()) out.push(...((await gunzipNdjson(o.body)) as AuditEntry[]));
      return out;
    };
    /** The archives in R2, a removed archive's tombstone (empty, `removing`) left out. */
    const live = () => [...bucket.objects.values()].filter((o) => o.customMetadata.removing !== "1");
    return { ember, bucket, rows, internal, archived, live };
  }

  test("redact: in the shard and in R2, the table's fields, blind indexes and envelopes are gone; other tables untouched", async () => {
    const { ember, bucket, rows, internal, archived } = purgeSetup();
    // Old rows (archived), then recent ones (still in the shard).
    for (let i = 0; i < 3; i++) await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: `m${i}`, secret: `SALARY-${i}` });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "other", docId: "o1", secret: "KEEP-OTHER" });
    await ember.advance(2 * DAY);
    expect(await internal("archive")).toMatchObject({ archived: 4, deleted: 4 });
    for (let i = 3; i < 5; i++) await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: `m${i}`, secret: `SALARY-${i}` });
    expect(encodeJson(await rows())).toContain("SALARY-3");
    expect(encodeJson(await archived())).toContain("SALARY-0");

    // One row per batch: the loop takes every batch.
    const r = (await ember.action(unsafeRef<"action">("purge:run"), { table: "mail", mode: "redact", archives: true, batchSize: 1 })) as { rows: { processed: number; redacted: number }; archives: { rewritten: number; rows: number } };
    expect(r.rows).toEqual({ processed: 2, redacted: 2, deleted: 0 });
    expect(r.archives).toMatchObject({ scanned: 1, rewritten: 1, removed: 0, rows: 3 });
    const here = await rows();
    expect(here).toHaveLength(2);
    for (const x of here) {
      // A past envelope (`from`) is a summary too, never left raw.
      expect(x.diff).toEqual({ title: { from: REDACTED, to: REDACTED }, folder: { to: "inbox" }, _bi_title: { to: REDACTED }, _e2ee: { from: expect.objectContaining({ __e2ee: 1, bytes: 64 }), to: expect.objectContaining({ __e2ee: 1, bytes: 64 }) } });
    }
    const all = await archived();
    expect(encodeJson(here) + encodeJson(all.filter((x) => x.table === "mail"))).not.toMatch(/SALARY|\$bytes|aaaaaaaa/);
    // Another table's history is not this purge's.
    expect(encodeJson(all)).toContain("KEEP-OTHER");
    expect(all).toHaveLength(4);
    // The archive's metadata and its batch follow the rewrite (same row count: redacted in place).
    const obj = [...bucket.objects.values()][0]!;
    expect(obj.customMetadata.count).toBe("4");
    const batches = (await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } })) as { page: Array<{ count: number; bytes: number }> };
    expect(batches.page[0]).toMatchObject({ count: 4, bytes: obj.size });
    // Idempotent: a second pass finds nothing to change.
    expect(await ember.action(unsafeRef<"action">("purge:run"), { table: "mail", mode: "redact", archives: true })).toMatchObject({ rows: { redacted: 0 }, archives: { rewritten: 0, rows: 0 } });
  });

  test("delete: the table's rows leave the shard and the archives; an archive left empty is removed with its batch (a tombstone, deleted a day later)", async () => {
    const { ember, bucket, rows, internal, archived, live } = purgeSetup();
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "a", secret: "SALARY-A" });
    await ember.advance(2 * DAY);
    expect(await internal("archive")).toMatchObject({ archived: 1 });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "other", docId: "o", secret: "KEEP-OTHER" });
    await ember.advance(2 * DAY);
    expect(await internal("archive")).toMatchObject({ archived: 1 });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "b", secret: "SALARY-B" });
    expect(bucket.objects.size).toBe(2);
    const r = await ember.action(unsafeRef<"action">("purge:run"), { table: "mail", mode: "delete", archives: true });
    expect(r).toMatchObject({ rows: { processed: 1, deleted: 1 }, archives: { removed: 1, rewritten: 0, rows: 1 } });
    expect(await rows()).toEqual([]);
    // The removed archive is a tombstone (#207): empty, marked, not listed; its batch row gone.
    expect(live()).toHaveLength(1);
    expect(bucket.objects.size).toBe(2);
    expect(encodeJson(await archived())).not.toContain("SALARY");
    expect(encodeJson(await archived())).toContain("KEEP-OTHER");
    const batches = (await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } })) as { page: unknown[] };
    expect(batches.page).toHaveLength(1);
    expect(((await ember.action(unsafeRef<"action">("@audit/lib:archives"), {})) as { objects: unknown[] }).objects).toHaveLength(1);
    // A scrub within a day keeps the tombstone; one past it deletes it.
    await ember.action(unsafeRef<"action">("purge:run"), { table: "mail", mode: "delete", archives: true });
    expect(bucket.objects.size).toBe(2);
    await ember.advance(2 * DAY);
    await ember.action(unsafeRef<"action">("purge:run"), { table: "mail", mode: "delete", archives: true });
    expect(bucket.objects.size).toBe(1);
  });

  test("delete over several pages: an archive removed never shifts a later one out of the next page", async () => {
    const { ember, bucket, internal, archived, live } = purgeSetup();
    // Three archives (one per day): two only of `mail` (removed), the last one mixed (rewritten).
    for (const [i, table] of ["mail", "mail", "other"].entries()) {
      await ember.mutation(unsafeRef<"mutation">("hist:write"), { table, docId: `d${i}`, secret: `SECRET-${i}` });
      if (table === "other") await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "d9", secret: "SECRET-9" });
      await ember.advance(2 * DAY);
      await internal("archive");
    }
    expect(bucket.objects.size).toBe(3);
    let cursor: string | null = null;
    let pages = 0;
    const total = { scanned: 0, removed: 0, rewritten: 0 };
    do {
      const r = (await internal("scrubArchives", { table: "mail", mode: "delete", limit: 1, cursor })) as { scanned: number; removed: number; rewritten: number; cursor: string | null; done: boolean };
      total.scanned += r.scanned;
      total.removed += r.removed;
      total.rewritten += r.rewritten;
      cursor = r.done ? null : r.cursor;
    } while (cursor !== null && ++pages < 10);
    expect(total).toEqual({ scanned: 3, removed: 2, rewritten: 1 });
    expect(live()).toHaveLength(1);
    const left = encodeJson(await archived());
    expect(left).not.toContain("SECRET-0");
    expect(left).not.toContain("SECRET-1");
    expect(left).not.toContain("SECRET-9");
    expect(left).toContain("SECRET-2");
  });

  test("purgeTable refuses a page that is not done without a cursor (never reports a purge it did not finish)", async () => {
    const page = { processed: 0, redacted: 0, deleted: 0, scanned: 0, rewritten: 0, removed: 0, rows: 0, cursor: null, done: false };
    const ctx = { runMutation: async () => page, runAction: async () => page, runQuery: async () => null };
    await expect(log.purgeTable(ctx as never, { table: "mail", mode: "redact" })).rejects.toThrow(/redactTable of mail is not done but returned no cursor/);
    const shardDone = { runMutation: async () => ({ ...page, done: true }), runAction: async () => page, runQuery: async () => null };
    await expect(log.purgeTable(shardDone as never, { table: "mail", mode: "redact", archives: true })).rejects.toThrow(/scrubArchives of mail is not done but returned no cursor/);
    // #207: a page whose cursor does not move (a scrub lease held meanwhile) is tried again a few times, then refused,
    // naming the resume point; one that moves again goes on.
    let calls = 0;
    const stuck = { runMutation: async () => ({ ...page, done: true }), runAction: async (_f: unknown, a: { cursor?: string | null }) => (calls++, a && "cursor" in a ? { ...page, cursor: "after:k1" } : page), runQuery: async () => null };
    await expect(log.purgeTable(stuck as never, { table: "mail", mode: "redact", archives: true })).rejects.toThrow(/scrubArchives of mail did not advance past "after:k1" in 6 calls/);
    expect(calls).toBe(1 + 1 + 6);
    let n = 0;
    const slow = { runMutation: async () => ({ ...page, done: true }), runAction: async (_f: unknown, a: { cursor?: string | null }) => (a && "cursor" in a ? (++n < 4 ? { ...page, cursor: "after:k1" } : { ...page, done: true }) : page), runQuery: async () => null };
    expect(await log.purgeTable(slow as never, { table: "mail", mode: "redact", archives: true })).toMatchObject({ archives: { scanned: 0 } });
    const rowsStuck = { runMutation: async () => ({ ...page, cursor: "c" }), runAction: async () => page, runQuery: async () => null };
    await expect(log.purgeTable(rowsStuck as never, { table: "mail", mode: "redact" })).rejects.toThrow(/redactTable of mail did not advance past "c"/);
  });

  test("#207: a purge between the archive's read of its rows and its put leaves no pre-purge plaintext in R2", async () => {
    let purge: (() => Promise<unknown>) | null = null;
    let raced = 0;
    const { ember, bucket, rows, internal, archived } = purgeSetup({
      wrap: (b) => ({
        ...b,
        head: b.head.bind(b),
        get: b.get.bind(b),
        list: b.list.bind(b),
        delete: b.delete.bind(b),
        // The archive read its rows (in clear) and is about to write them: the whole purge (rows, then archives) runs
        // now, finds no object to scrub, and finishes first.
        put: async (k: string, body: Uint8Array, opts: never) => {
          const p = purge;
          purge = null;
          if (p) {
            raced++;
            await p();
          }
          return b.put(k, body, opts);
        },
      }),
    });
    for (let i = 0; i < 3; i++) await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: `m${i}`, secret: `SALARY-${i}` });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "other", docId: "o1", secret: "KEEP-OTHER" });
    await ember.advance(2 * DAY);
    purge = () => ember.action(unsafeRef<"action">("purge:raw"), { table: "mail", mode: "redact", archives: true });
    const r = (await internal("archive")) as { archived: number; deleted: number; skippedPut: boolean };
    expect(raced).toBe(1);
    // The snapshot written over the purge was replaced by the rows as the purge left them before any row was deleted.
    expect(r).toMatchObject({ archived: 4, deleted: 4, skippedPut: false });
    expect(await rows()).toEqual([]);
    expect(bucket.objects.size).toBe(1);
    const all = await archived();
    expect(all).toHaveLength(4);
    expect(encodeJson(all.filter((x) => x.table === "mail"))).not.toMatch(/SALARY|aaaaaaaa/);
    expect(encodeJson(all)).not.toContain("SALARY");
    expect(encodeJson(all)).toContain("KEEP-OTHER");
    expect([...bucket.objects.values()][0]!.customMetadata.purgeGen).toBe("1");
  });

  test("#207: a resumed archive whose object predates a purge writes it again before deleting the rows", async () => {
    let crash = true;
    const { ember, bucket, rows, internal, archived } = purgeSetup({
      wrap: (b) => ({
        ...b,
        head: b.head.bind(b),
        get: b.get.bind(b),
        list: b.list.bind(b),
        delete: b.delete.bind(b),
        put: async (k: string, body: Uint8Array, opts: never) => {
          const out = await b.put(k, body, opts);
          if (crash) {
            crash = false;
            throw new Error("worker died after the write");
          }
          return out;
        },
      }),
    });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m", secret: "SALARY-R" });
    await ember.advance(2 * DAY);
    await expect(internal("archive")).rejects.toThrow(/died/);
    // The object (in clear) is there, the batch pending; only the shard is purged (`archives: false`).
    expect(encodeJson(await archived())).toContain("SALARY-R");
    await ember.action(unsafeRef<"action">("purge:raw"), { table: "mail", mode: "redact", archives: false });
    expect(await internal("archive")).toMatchObject({ archived: 1, deleted: 1, skippedPut: false });
    expect(await rows()).toEqual([]);
    expect(bucket.objects.size).toBe(1);
    expect(encodeJson(await archived())).not.toContain("SALARY");
  });

  for (const conditional of [true, false]) {
    test(`#207: two purges of different tables over one mixed archive at once: both redactions stay (${conditional ? "conditional put + lease" : "lease alone"})`, async () => {
      const { ember, bucket, internal, archived } = purgeSetup({
        conditional,
        wrap: (b) => ({
          ...b,
          head: b.head.bind(b),
          list: b.list.bind(b),
          put: b.put.bind(b),
          delete: b.delete.bind(b),
          // A slow read: without serialization both purges read the original archive before either writes.
          get: async (k: string) => {
            const o = await b.get(k);
            await new Promise((r) => setTimeout(r, 30));
            return o;
          },
        }),
      });
      await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m", secret: "SALARY-MAIL" });
      await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "other", docId: "o", secret: "SALARY-OTHER" });
      await ember.advance(2 * DAY);
      expect(await internal("archive")).toMatchObject({ archived: 2 });
      expect(bucket.objects.size).toBe(1);
      const [a, b] = await Promise.all([
        internal("scrubArchives", { table: "mail", mode: "redact", fields: ["title"] }),
        internal("scrubArchives", { table: "other", mode: "redact", fields: ["title"] }),
      ]);
      expect([a, b]).toEqual([expect.objectContaining({ rewritten: 1, rows: 1, done: true }), expect.objectContaining({ rewritten: 1, rows: 1, done: true })]);
      const all = await archived();
      expect(all).toHaveLength(2);
      expect(encodeJson(all)).not.toContain("SALARY");
      expect(all.every((x) => (x.diff as { title: unknown }).title !== undefined && encodeJson(x.diff).includes(REDACTED))).toBe(true);
    });
  }

  test("#207: a scrub whose write loses to another writer (a scrub from another shard) reads again: both redactions stay", async () => {
    let other = true;
    const { ember, bucket, internal, archived } = purgeSetup({
      wrap: (b) => ({
        ...b,
        head: b.head.bind(b),
        list: b.list.bind(b),
        put: b.put.bind(b),
        delete: b.delete.bind(b),
        // Right after this scrub read the archive, another shard's scrub (its own lease) redacts `other` in it.
        get: async (k: string) => {
          const o = await b.get(k);
          if (o && other) {
            other = false;
            const rows = ((await gunzipNdjson(await o.arrayBuffer())) as AuditEntry[]).map((r) => (r.table === "other" ? { ...r, diff: { ...r.diff, title: { from: REDACTED, to: REDACTED } } } : r));
            await b.put(k, await gzipNdjson(rows), { customMetadata: { ...o.customMetadata } } as never);
          }
          return o;
        },
      }),
    });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m", secret: "SALARY-MAIL" });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "other", docId: "o", secret: "SALARY-OTHER" });
    await ember.advance(2 * DAY);
    await internal("archive");
    expect(await internal("scrubArchives", { table: "mail", mode: "redact", fields: ["title"] })).toMatchObject({ rewritten: 1, rows: 1 });
    expect(bucket.conflicts).toBe(1);
    expect(encodeJson(await archived())).not.toContain("SALARY");
  });

  test("a bucket without delete: an archive left empty is rewritten empty; app events (no table) cannot be targeted", async () => {
    const { ember, bucket, internal, archived } = purgeSetup();
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "a", secret: "SALARY-A" });
    await ember.advance(2 * DAY);
    await internal("archive");
    (bucket as { delete?: unknown }).delete = undefined;
    expect(await ember.action(unsafeRef<"action">("purge:run"), { table: "mail", mode: "delete", archives: true })).toMatchObject({ archives: { rewritten: 1, removed: 0 } });
    expect(bucket.objects.size).toBe(1);
    expect(await archived()).toEqual([]);
    // Readers take the empty archive as such: its metadata, its batch row (`count: 0`, kept) and `readArchive`.
    const [key, obj] = [...bucket.objects.entries()][0]!;
    expect(obj.customMetadata.count).toBe("0");
    const batches = (await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } })) as { page: Array<{ count: number; bytes: number }> };
    expect(batches.page).toEqual([expect.objectContaining({ count: 0, bytes: obj.size })]);
    expect(await internal("readArchive", { key })).toMatchObject({ total: 0, entries: [], next: null });
    await expect(ember.action(unsafeRef<"action">("purge:run"), { table: "", mode: "delete", archives: false })).rejects.toThrow(/needs a table/);
  });

  test("#207 (CWE-362): a delayed archiveOnce with a pre-purge snapshot never overwrites a post-purge committed archive", async () => {
    let other: (() => Promise<unknown>) | null = null;
    const { ember, bucket, internal, archived } = purgeSetup({
      wrap: (b) => ({
        ...b,
        head: b.head.bind(b),
        get: b.get.bind(b),
        list: b.list.bind(b),
        delete: b.delete.bind(b),
        // Action A read the pre-purge rows and is about to put: meanwhile a purge runs AND Action B archives and commits.
        put: async (k: string, body: Uint8Array, opts: never) => {
          const run = other;
          other = null;
          if (run) await run();
          return b.put(k, body, opts);
        },
      }),
    });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m1", secret: "SALARY-DELAYED" });
    await ember.advance(2 * DAY);
    other = async () => {
      await ember.action(unsafeRef<"action">("purge:run"), { table: "mail", mode: "redact", archives: false });
      await internal("archive");
    };
    const res = (await internal("archive")) as { skippedPut: boolean; deleted: number };
    expect(res).toMatchObject({ skippedPut: true, deleted: 0 });
    expect(bucket.conflicts).toBe(1);
    const all = await archived();
    expect(all).toHaveLength(1);
    expect(encodeJson(all)).not.toContain("SALARY-DELAYED");
  });

  test("#207: 5-attempt exhaustion never deletes another action's committed archive; pending exhaustion wipes its own stale snapshot", async () => {
    // Part 1: Action A exhausts all 5 attempts against purges; right before its exhaustion cleanup runs, Action B
    // archives and commits the batch. Action A's conditional cleanup loses on etag and Action B's committed object stays.
    let n = 0;
    let triggerCommit: (() => Promise<unknown>) | null = null;
    const { ember, bucket, internal, archived } = purgeSetup({
      wrap: (b) => ({
        ...b,
        head: b.head.bind(b),
        get: b.get.bind(b),
        list: b.list.bind(b),
        delete: b.delete.bind(b),
        put: async (k: string, body: Uint8Array, opts: { customMetadata?: Record<string, string> }) => {
          if (opts?.customMetadata?.purgeGen === "-1" && triggerCommit) {
            const fn = triggerCommit;
            triggerCommit = null;
            await fn();
          }
          const out = await b.put(k, body, opts);
          if (out !== null && opts?.customMetadata?.purgeGen !== "-1" && ++n <= 5) {
            // Each time Action A puts, bump the purge generation so its commit returns `stale`.
            await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: `bump${n}`, secret: `S-${n}` });
            await ember.action(unsafeRef<"action">("purge:raw"), { table: "mail", mode: "delete", archives: false });
          }
          return out;
        },
      }),
    });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "other", docId: "o1", secret: "KEEP-COMMITTED" });
    await ember.advance(2 * DAY);
    triggerCommit = () => internal("archive");
    await expect(internal("archive")).rejects.toThrow(/purges kept running/);
    // Action A's exhaustion cleanup lost the conditional put; Action B's committed object is intact.
    expect(bucket.conflicts).toBe(1);
    expect(bucket.objects.size).toBe(1);
    expect(encodeJson(await archived())).toContain("KEEP-COMMITTED");

    // Part 2: When no other action commits, exhaustion atomically wipes its own stale snapshot to an empty placeholder
    // (`purgeGen: "-1"`) so no pre-purge plaintext stays in R2, and the next run archives cleanly.
    let m = 0;
    const w2 = purgeSetup({
      wrap: (b) => ({
        ...b,
        head: b.head.bind(b),
        get: b.get.bind(b),
        list: b.list.bind(b),
        delete: b.delete.bind(b),
        put: async (k: string, body: Uint8Array, opts: { customMetadata?: Record<string, string> }) => {
          const out = await b.put(k, body, opts);
          if (out !== null && opts?.customMetadata?.purgeGen !== "-1" && ++m <= 5) {
            await w2.ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: `b${m}`, secret: `S-${m}` });
            await w2.ember.action(unsafeRef<"action">("purge:raw"), { table: "mail", mode: "redact", archives: false });
          }
          return out;
        },
      }),
    });
    await w2.ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m0", secret: "SECRET-STALE" });
    await w2.ember.advance(2 * DAY);
    await expect(w2.internal("archive")).rejects.toThrow(/purges kept running/);
    expect(encodeJson(await w2.archived())).not.toContain("SECRET-STALE");
    expect([...w2.bucket.objects.values()][0]!.customMetadata.purgeGen).toBe("-1");
    expect(await w2.internal("archive")).toMatchObject({ archived: 1, deleted: 1, skippedPut: false });
    expect(encodeJson(await w2.archived())).not.toContain("SECRET-STALE");
  });

  test("#207: batch count matches actual archived rows when a delete purge removes rows from a pending batch", async () => {
    let purge: (() => Promise<unknown>) | null = null;
    const { ember, bucket, internal } = purgeSetup({
      wrap: (b) => ({
        ...b,
        head: b.head.bind(b),
        get: b.get.bind(b),
        list: b.list.bind(b),
        delete: b.delete.bind(b),
        put: async (k: string, body: Uint8Array, opts: never) => {
          const p = purge;
          purge = null;
          if (p) await p();
          return b.put(k, body, opts);
        },
      }),
    });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m1", secret: "DEL-1" });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m2", secret: "DEL-2" });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "other", docId: "o1", secret: "KEEP-1" });
    await ember.advance(2 * DAY);
    purge = () => ember.action(unsafeRef<"action">("purge:raw"), { table: "mail", mode: "delete", archives: false });
    expect(await internal("archive")).toMatchObject({ archived: 1, deleted: 1 });
    const obj = [...bucket.objects.values()][0]!;
    expect(obj.customMetadata.count).toBe("1");
    const batches = (await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } })) as { page: Array<{ count: number; bytes: number }> };
    expect(batches.page[0]).toMatchObject({ count: 1, bytes: obj.size });
  });

  test("#207 (Mira): scrubOne emptying an archive fences against a concurrent rewrite before deleting", async () => {
    let raced = false;
    const { ember, bucket, internal, archived } = purgeSetup({
      wrap: (b) => ({
        ...b,
        head: b.head.bind(b),
        list: b.list.bind(b),
        put: b.put.bind(b),
        delete: b.delete.bind(b),
        get: async (k: string) => {
          const o = await b.get(k);
          if (o && !raced) {
            raced = true;
            // Concurrent writer rewrites the archive with a surviving `other` row after `scrubOne` read it.
            const rows = (await gunzipNdjson(await o.arrayBuffer())) as AuditEntry[];
            rows.push({ ...rows[0]!, _id: "other_1", table: "other", docId: "o1", diff: { title: { to: "CONCURRENT-KEEP" } } });
            await b.put(k, await gzipNdjson(rows), { customMetadata: { ...o.customMetadata, count: String(rows.length) } });
          }
          return o;
        },
      }),
    });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m1", secret: "DEL-ME" });
    await ember.advance(2 * DAY);
    await internal("archive");
    const r = (await internal("scrubArchives", { table: "mail", mode: "delete", fields: ["title"] })) as { rewritten: number; removed: number; rows: number };
    // Conditional fence failed against the concurrent rewrite, retried, and kept the surviving row instead of deleting the key.
    expect(bucket.conflicts).toBe(1);
    expect(r).toMatchObject({ rewritten: 1, removed: 0, rows: 1 });
    expect(bucket.objects.size).toBe(1);
    // The archive that survived keeps its batch row (removed only once a fence holds: CodeRabbit, #207).
    const batches = (await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } })) as { page: Array<{ count: number; bytes: number }> };
    expect(batches.page).toEqual([expect.objectContaining({ count: 1, bytes: [...bucket.objects.values()][0]!.size })]);
    expect(encodeJson(await archived())).toContain("CONCURRENT-KEEP");
    expect(encodeJson(await archived())).not.toContain("DEL-ME");
  });

  test("#207: a delayed archive never recreates a key a delete purge removed, even when it stops right after its put", async () => {
    let other: (() => Promise<unknown>) | null = null;
    const { ember, bucket, internal, archived, live } = purgeSetup({
      wrap: (b) => ({
        ...b,
        head: b.head.bind(b),
        get: b.get.bind(b),
        list: b.list.bind(b),
        delete: b.delete.bind(b),
        // Action A read the rows (in clear) and saw no object; before its create-only put, Action B archives and
        // commits the batch and a delete purge removes the archive and its batch. A then puts, and dies right after.
        put: async (k: string, body: Uint8Array, opts: never) => {
          const run = other;
          other = null;
          if (!run) return b.put(k, body, opts);
          await run();
          await b.put(k, body, opts);
          throw new Error("worker died after the write");
        },
      }),
    });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m1", secret: "SALARY-RECREATED" });
    await ember.advance(2 * DAY);
    other = async () => {
      expect(await internal("archive")).toMatchObject({ archived: 1, deleted: 1 });
      expect(await ember.action(unsafeRef<"action">("purge:run"), { table: "mail", mode: "delete", archives: true })).toMatchObject({ archives: { removed: 1 } });
      expect(live()).toHaveLength(0);
    };
    await expect(internal("archive")).rejects.toThrow(/died/);
    // The removal left a tombstone: A's create-only put lost (nothing to recover after its death).
    expect(bucket.conflicts).toBe(1);
    expect(live()).toHaveLength(0);
    expect(encodeJson(await archived())).not.toContain("SALARY");
    const batches = (await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } })) as { page: unknown[] };
    expect(batches.page).toEqual([]);
  });

  test("#207: a write that lands for a batch gone is turned back into a tombstone; a cleanup that fails is the run's error", async () => {
    for (const failCleanup of [false, true]) {
      let other: (() => Promise<unknown>) | null = null;
      const { ember, bucket, internal, archived, live } = purgeSetup({
        wrap: (b) => ({
          ...b,
          head: b.head.bind(b),
          get: b.get.bind(b),
          list: b.list.bind(b),
          delete: b.delete.bind(b),
          // As above, and the key is then gone for good (its tombstone deleted): A's create-only put lands.
          put: async (k: string, body: Uint8Array, opts: { customMetadata?: Record<string, string> }) => {
            const run = other;
            other = null;
            if (run) {
              await run();
              b.objects.delete(k);
            }
            if (failCleanup && opts?.customMetadata?.removing === "1" && opts.customMetadata.purgeGen === "-1") throw new Error("R2 cleanup failed");
            return b.put(k, body, opts as never);
          },
        }),
      });
      await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m1", secret: "SALARY-GONE" });
      await ember.advance(2 * DAY);
      other = async () => {
        await internal("archive");
        await ember.action(unsafeRef<"action">("purge:run"), { table: "mail", mode: "delete", archives: true });
      };
      if (failCleanup) {
        await expect(internal("archive")).rejects.toThrow(/cleanup failed/);
        continue;
      }
      expect(await internal("archive")).toMatchObject({ archived: 0, deleted: 0, skippedPut: true });
      expect(live()).toHaveLength(0);
      expect(bucket.objects.size).toBe(1);
      expect(encodeJson(await archived())).not.toContain("SALARY");
    }
  });

  test("#207: a rewrite updates its batch row before the R2 write; a removal removes it once its tombstone holds", async () => {
    const seen: Array<{ op: string; rows: number[] }> = [];
    let ember!: ReturnType<typeof purgeSetup>["ember"];
    const batchCounts = async () => ((await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } })) as { page: Array<{ count: number }> }).page.map((x) => x.count);
    let watch = false;
    const w = purgeSetup({
      wrap: (b) => ({
        ...b,
        head: b.head.bind(b),
        get: b.get.bind(b),
        list: b.list.bind(b),
        // What the batch rows say at the moment R2 is changed.
        put: async (k: string, body: Uint8Array, opts: never) => {
          if (watch && k.startsWith("audit/")) seen.push({ op: "put", rows: await batchCounts() });
          return b.put(k, body, opts);
        },
        delete: async (k: string) => {
          if (watch) seen.push({ op: "delete", rows: await batchCounts() });
          return b.delete(k);
        },
      }),
    });
    ember = w.ember;
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m1", secret: "SALARY-A" });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "other", docId: "o1", secret: "KEEP-A" });
    await ember.advance(2 * DAY);
    await w.internal("archive");
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m2", secret: "SALARY-B" });
    await ember.advance(2 * DAY);
    await w.internal("archive");
    expect(await batchCounts()).toEqual([1, 2]);
    watch = true;
    expect(await ember.action(unsafeRef<"action">("purge:run"), { table: "mail", mode: "delete", archives: true })).toMatchObject({ archives: { rewritten: 1, removed: 1 } });
    // The rewrite (2 → 1 row) found its batch row already updated; the removal removes its row only once its
    // tombstone (the archive emptied) holds, and deletes nothing.
    expect(seen).toEqual([
      { op: "put", rows: [1, 1] },
      { op: "put", rows: [1, 1] },
    ]);
    expect(await batchCounts()).toEqual([1]);
    expect(encodeJson(await w.archived())).not.toContain("SALARY");
  });

  test("#207: a tombstone whose batch row was not removed (the update failed) gets it removed by the next purge", async () => {
    const { ember, bucket, internal, live } = purgeSetup();
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m1", secret: "SALARY-LEFT" }, { shard: "org:acme" });
    await ember.advance(2 * DAY);
    await (ember as unknown as { _action(n: string, a: unknown, s: string): Promise<unknown> })._action("@audit/lib:archive", {}, "org:acme");
    // A tombstone whose removal stopped before its batch row went: as a removal leaves it, the row still there.
    const [key, obj] = [...bucket.objects.entries()][0]!;
    await bucket.put(key, await gzipNdjson([]), { customMetadata: { ...obj.customMetadata, count: "0", removing: "1", removedAt: String(Date.now()) } });
    const batches = async () => ((await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } }, { shard: "org:acme" })) as { page: unknown[] }).page;
    expect(await batches()).toHaveLength(1);
    await internal("scrubArchives", { table: "mail", mode: "delete", fields: ["title"] });
    expect(await batches()).toEqual([]);
    expect(live()).toHaveLength(0);
  });


  test("#207: a purge settles the shard's pending batch, so an archive run that read the rows before it can never publish them after the scrub", async () => {
    let purge: (() => Promise<unknown>) | null = null;
    const { ember, bucket, internal, archived } = purgeSetup({
      wrap: (b) => ({
        ...b,
        head: b.head.bind(b),
        get: b.get.bind(b),
        list: b.list.bind(b),
        delete: b.delete.bind(b),
        // Action A read the rows (in clear) and saw no object; the whole purge (rows, archives) runs and reports done
        // before A's create-only put, and A dies right after that put.
        put: async (k: string, body: Uint8Array, opts: never) => {
          const p = purge;
          purge = null;
          if (!p) return b.put(k, body, opts);
          expect(await p()).toMatchObject({ rows: { redacted: 1 } });
          await b.put(k, body, opts);
          throw new Error("worker died after the write");
        },
      }),
    });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m1", secret: "SALARY-INFLIGHT" });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "other", docId: "o1", secret: "KEEP-INFLIGHT" });
    await ember.advance(2 * DAY);
    purge = () => ember.action(unsafeRef<"action">("purge:run"), { table: "mail", mode: "redact", archives: true });
    await expect(internal("archive")).rejects.toThrow(/died/);
    // The purge archived the batch from the purged rows: A's create-only put lost, nothing in clear in R2.
    expect(bucket.objects.size).toBe(1);
    const all = await archived();
    expect(all).toHaveLength(2);
    expect(encodeJson(all)).not.toContain("SALARY");
    expect(encodeJson(all)).toContain("KEEP-INFLIGHT");
    const batches = (await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } })) as { page: Array<{ state: string }> };
    expect(batches.page).toEqual([expect.objectContaining({ state: "archived" })]);
  });

  test("#207: R2 etags are the MD5 of the bytes (the fake as R2): every archive write still gets its own etag", async () => {
    const b = memoryBucket();
    const rows = [{ table: "mail", docId: "m", op: "log", actor: "a", at: 1 }];
    // The fake gives identical bytes the same etag whatever the metadata, and other bytes another one.
    const bytes = await gzipNdjson(rows);
    const e1 = (await b.put("k", bytes, { customMetadata: { purgeGen: "1" } }))!.etag;
    const e2 = (await b.put("k", bytes, { customMetadata: { purgeGen: "2" } }))!.etag;
    expect(e2).toBe(e1);
    // So a conditional write over an identical rewrite still lands, as on R2.
    expect(await b.put("k", bytes, { onlyIf: { etagMatches: e1 } })).not.toBeNull();
    // `gzipNdjson` writes unique bytes (a nonce in the gzip header's MTIME) for the same rows: their etags differ,
    // and both read back as the same rows.
    const again = await gzipNdjson(rows);
    expect(again).not.toEqual(bytes);
    const e3 = (await b.put("k", again))!.etag;
    expect(e3).not.toBe(e1);
    expect(await b.put("k", bytes, { onlyIf: { etagMatches: e1 } })).toBeNull();
    expect(await gunzipNdjson(again)).toEqual(await gunzipNdjson(bytes));
  });

  test("#207: an archive written before archives named their shard: its batch row is found in the shard that archived it", async () => {
    const { ember, bucket } = purgeSetup({ config: { shardKinds: ["org"] } });
    const internalOn = (shard: string, name: string, args: unknown = {}) =>
      (ember as unknown as { _action(n: string, a: unknown, s: string): Promise<unknown> })._action(`@audit/lib:${name}`, args, shard);
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m1", secret: "S-LEGACY" }, { shard: "org:acme" });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "other", docId: "o1", secret: "KEEP-LEGACY" }, { shard: "org:acme" });
    await ember.advance(2 * DAY);
    await internalOn("org:acme", "archive");
    // As an archive of a release before: its batch id, no shard.
    const [key, obj] = [...bucket.objects.entries()][0]!;
    const { shard: _shard, ...legacy } = obj.customMetadata;
    await bucket.put(key, obj.body, { customMetadata: legacy });
    expect(await internalOn("global:main", "scrubArchives", { table: "mail", mode: "delete", fields: ["title"] })).toMatchObject({ rewritten: 1, rows: 1 });
    const updated = [...bucket.objects.values()][0]!;
    const batches = (await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } }, { shard: "org:acme" })) as { page: Array<{ count: number; bytes: number }> };
    expect(batches.page[0]).toMatchObject({ count: 1, bytes: updated.size });
    // The shard it found is written back: the next scrub goes there directly.
    expect(updated.customMetadata.shard).toBe("org:acme");
  });

  test("#207: an archive that names no shard, its batch in none of the cron's shards: scrubbed, and reported unreconciled (never taken as this shard's)", async () => {
    const { ember, bucket } = purgeSetup();
    const internalOn = (shard: string, name: string, args: unknown = {}) =>
      (ember as unknown as { _action(n: string, a: unknown, s: string): Promise<unknown> })._action(`@audit/lib:${name}`, args, shard);
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m1", secret: "S-LOST" }, { shard: "org:acme" });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "other", docId: "o1", secret: "KEEP-LOST" }, { shard: "org:acme" });
    await ember.advance(2 * DAY);
    await internalOn("org:acme", "archive");
    const [key, obj] = [...bucket.objects.entries()][0]!;
    const { shard: _shard, ...legacy } = obj.customMetadata;
    await bucket.put(key, obj.body, { customMetadata: legacy });
    // No `shardKinds`: org:acme is not among the shards the scrub can search.
    expect(await internalOn("global:main", "scrubArchives", { table: "mail", mode: "delete", fields: ["title"] })).toMatchObject({ rewritten: 1, rows: 1, unreconciled: 1 });
    expect(encodeJson(await gunzipNdjson([...bucket.objects.values()][0]!.body))).not.toContain("S-LOST");
    const batches = (await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } }, { shard: "org:acme" })) as { page: Array<{ count: number }> };
    expect(batches.page[0]).toMatchObject({ count: 2 });
  });

  test("#207: an unreconciled archive is tried again (and reported) by every later scrub until one finds its batch: mixed archives and tombstones", async () => {
    const { ember, bucket } = purgeSetup();
    const internalOn = (shard: string, name: string, args: unknown = {}) =>
      (ember as unknown as { _action(n: string, a: unknown, s: string): Promise<unknown> })._action(`@audit/lib:${name}`, args, shard);
    const batches = async () => ((await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } }, { shard: "org:acme" })) as { page: Array<{ count: number; bytes?: number; key: string }> }).page;
    // Two legacy archives of org:acme (no `shard`): one mixed (rewritten by the purge), one only `mail` (a tombstone).
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m1", secret: "S-MIXED" }, { shard: "org:acme" });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "other", docId: "o1", secret: "KEEP-MIXED" }, { shard: "org:acme" });
    await ember.advance(2 * DAY);
    await internalOn("org:acme", "archive");
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m2", secret: "S-ONLY" }, { shard: "org:acme" });
    await ember.advance(2 * DAY);
    await internalOn("org:acme", "archive");
    for (const [k, o] of [...bucket.objects.entries()]) {
      const { shard: _s, ...legacy } = o.customMetadata;
      await bucket.put(k, o.body, { customMetadata: legacy });
    }
    const scrub = (shard: string) => internalOn(shard, "scrubArchives", { table: "mail", mode: "delete", fields: ["title"] }) as Promise<{ rewritten: number; removed: number; unreconciled: number }>;
    // From global:main (org:acme is not among the shards it can search): scrubbed, both unreconciled.
    expect(await scrub("global:main")).toMatchObject({ rewritten: 1, removed: 1, unreconciled: 2 });
    expect(encodeJson(await Promise.all([...bucket.objects.values()].map((o) => gunzipNdjson(o.body))))).not.toContain("S-");
    expect((await batches()).map((b) => b.count).sort()).toEqual([1, 2]);
    // Again, a day later: nothing left to purge, but both are still unreconciled (reported again; the tombstone kept).
    await ember.advance(2 * DAY);
    expect(await scrub("global:main")).toMatchObject({ rewritten: 0, removed: 0, unreconciled: 2 });
    expect(bucket.objects.size).toBe(2);
    // From org:acme (it holds their batches): reconciled. The mixed one's row follows its object, the tombstone's row
    // goes and the tombstone (older than a day) with it; nothing is reported any more.
    expect(await scrub("org:acme")).toMatchObject({ unreconciled: 0 });
    const left = [...bucket.objects.values()];
    expect(left).toHaveLength(1);
    expect(left[0]!.customMetadata).toMatchObject({ shard: "org:acme" });
    expect(left[0]!.customMetadata.unreconciled).toBeUndefined();
    expect(await batches()).toEqual([expect.objectContaining({ count: 1, bytes: left[0]!.size })]);
    expect(await scrub("global:main")).toMatchObject({ unreconciled: 0 });
  });

  test("#207: an unreconciled tombstone names its shard before its batch row goes: a scrub that stops in between is finished by the next", async () => {
    let failNaming: "before" | "after" | null = null;
    const { ember, bucket } = purgeSetup({
      wrap: (b) => ({
        ...b,
        head: b.head.bind(b),
        get: b.get.bind(b),
        list: b.list.bind(b),
        delete: b.delete.bind(b),
        // The scrub that finds the shard stops at the write that records it on the tombstone, or right after it.
        put: async (k: string, body: Uint8Array, opts: { customMetadata?: Record<string, string> }) => {
          const when = opts?.customMetadata?.removing === "1" && opts.customMetadata.shard ? failNaming : null;
          if (when) failNaming = null;
          if (when === "before") throw new Error("worker died before the tombstone named its shard");
          const out = await b.put(k, body, opts as never);
          if (when === "after") throw new Error("worker died after the tombstone named its shard");
          return out;
        },
      }),
    });
    const internalOn = (shard: string, name: string, args: unknown = {}) =>
      (ember as unknown as { _action(n: string, a: unknown, s: string): Promise<unknown> })._action(`@audit/lib:${name}`, args, shard);
    const batches = async () => ((await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } }, { shard: "org:acme" })) as { page: unknown[] }).page;
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m1", secret: "S-TOMB" }, { shard: "org:acme" });
    await ember.advance(2 * DAY);
    await internalOn("org:acme", "archive");
    const [key, obj] = [...bucket.objects.entries()][0]!;
    const { shard: _s, ...legacy } = obj.customMetadata;
    await bucket.put(key, obj.body, { customMetadata: legacy });
    const scrub = (shard: string) => internalOn(shard, "scrubArchives", { table: "mail", mode: "delete", fields: ["title"] }) as Promise<{ unreconciled: number }>;
    expect(await scrub("global:main")).toMatchObject({ removed: 1, unreconciled: 1 });
    expect(await batches()).toHaveLength(1);
    // Stops at the write naming the shard: the batch row is still there, so the next scrub on org:acme finds it.
    failNaming = "before";
    await expect(scrub("org:acme")).rejects.toThrow(/died before/);
    expect(await batches()).toHaveLength(1);
    // Stops right after it: the tombstone names org:acme now, so even a scrub from global:main goes there and finishes.
    failNaming = "after";
    await expect(scrub("org:acme")).rejects.toThrow(/died after/);
    expect(await batches()).toHaveLength(1);
    expect(await scrub("global:main")).toMatchObject({ unreconciled: 0 });
    expect(await batches()).toEqual([]);
    expect([...bucket.objects.values()][0]!.customMetadata).toMatchObject({ shard: "org:acme", removing: "1" });
    expect([...bucket.objects.values()][0]!.customMetadata.unreconciled).toBeUndefined();
  });

  test("#207: a scrub clearing an unreconciled mark whose write loses to another scrub reads the archive again and reconciles against it", async () => {
    let concurrent: (() => Promise<unknown>) | null = null;
    const { ember, bucket } = purgeSetup({
      config: { shardKinds: ["org"] },
      wrap: (b) => ({
        ...b,
        head: b.head.bind(b),
        get: async (k: string) => {
          const o = await b.get(k);
          if (!k.startsWith("audit/")) return o; // the scrub marks (#261)
          // Right after this scrub read the marked archive, a scrub from another shard purges a row of it.
          const run = concurrent;
          concurrent = null;
          if (o && run) await run();
          return o;
        },
        list: b.list.bind(b),
        put: b.put.bind(b),
        delete: b.delete.bind(b),
      }),
    });
    const internalOn = (shard: string, name: string, args: unknown = {}) =>
      (ember as unknown as { _action(n: string, a: unknown, s: string): Promise<unknown> })._action(`@audit/lib:${name}`, args, shard);
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "other", docId: "o1", secret: "KEEP-1" }, { shard: "org:acme" });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "third", docId: "t1", secret: "GONE-1" }, { shard: "org:acme" });
    await ember.advance(2 * DAY);
    await internalOn("org:acme", "archive");
    // As a scrub of an earlier release left it: marked unreconciled, no shard.
    const [key, obj] = [...bucket.objects.entries()][0]!;
    const { shard: _s, ...legacy } = obj.customMetadata;
    await bucket.put(key, obj.body, { customMetadata: { ...legacy, unreconciled: "1" } });
    concurrent = () => internalOn("global:main", "scrubArchives", { table: "third", mode: "delete", fields: ["title"] });
    // This scrub (a table the archive does not hold) reconciles the mark: its write loses to the concurrent one.
    expect(await internalOn("org:acme", "scrubArchives", { table: "nope", mode: "delete", fields: ["title"] })).toMatchObject({ unreconciled: 0 });
    const live = [...bucket.objects.values()][0]!;
    expect(encodeJson(await gunzipNdjson(live.body))).not.toContain("GONE-1");
    expect(live.customMetadata.unreconciled).toBeUndefined();
    const batches = (await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } }, { shard: "org:acme" })) as { page: Array<{ count: number; bytes: number }> };
    expect(batches.page[0]).toMatchObject({ count: 1, bytes: live.size });
  });

  test("#207: whatever scrubs interleave on an archive, its batch row ends describing the live object (a scrub paused after its retry's read)", async () => {
    const pauses: Array<() => Promise<unknown>> = [];
    const { ember, bucket } = purgeSetup({
      config: { shardKinds: ["org"] },
      wrap: (b) => ({
        ...b,
        head: b.head.bind(b),
        // The scrub on org:acme pauses after each of its reads while a scrub from global:main purges another table.
        get: async (k: string) => {
          const o = await b.get(k);
          if (!k.startsWith("audit/")) return o; // the scrub marks (#261)
          const run = pauses.shift();
          if (o && run) await run();
          return o;
        },
        list: b.list.bind(b),
        put: b.put.bind(b),
        delete: b.delete.bind(b),
      }),
    });
    const internalOn = (shard: string, name: string, args: unknown = {}) =>
      (ember as unknown as { _action(n: string, a: unknown, s: string): Promise<unknown> })._action(`@audit/lib:${name}`, args, shard);
    for (const table of ["other", "third", "fourth"]) await ember.mutation(unsafeRef<"mutation">("hist:write"), { table, docId: `${table}1`, secret: `S-${table}` }, { shard: "org:acme" });
    await ember.advance(2 * DAY);
    await internalOn("org:acme", "archive");
    const [key, obj] = [...bucket.objects.entries()][0]!;
    const { shard: _s, ...legacy } = obj.customMetadata;
    await bucket.put(key, obj.body, { customMetadata: { ...legacy, unreconciled: "1" } });
    const other = (table: string) => async () => {
      const g = pauses.splice(0);
      await internalOn("global:main", "scrubArchives", { table, mode: "delete", fields: ["title"] });
      pauses.push(...g);
    };
    // Paused after its first read: `third` goes (its write to clear the mark loses); paused after its retry's read:
    // `fourth` goes, before its batch update.
    pauses.push(other("third"), other("fourth"));
    expect(await internalOn("org:acme", "scrubArchives", { table: "nope", mode: "delete", fields: ["title"] })).toMatchObject({ unreconciled: 0 });
    const live = [...bucket.objects.values()][0]!;
    expect((await gunzipNdjson(live.body)).length).toBe(1);
    const batches = (await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } }, { shard: "org:acme" })) as { page: Array<{ count: number; bytes: number }> };
    expect(batches.page[0]).toMatchObject({ count: 1, bytes: live.size });
  });

  test("#207: a scrub that stops between its R2 write and its settle (another scrub settled in between) is repaired by the next scrub", async () => {
    let race: (() => Promise<unknown>) | null = null;
    const { ember, bucket } = purgeSetup({
      config: { shardKinds: ["org"] },
      wrap: (b) => ({
        ...b,
        head: b.head.bind(b),
        get: b.get.bind(b),
        list: b.list.bind(b),
        delete: b.delete.bind(b),
        // B updated the batch row for its two-row rewrite and is about to write it: A scrubs (and settles) now; B then
        // writes and dies before its own settle.
        put: async (k: string, body: Uint8Array, opts: { customMetadata?: Record<string, string> }) => {
          const run = opts?.customMetadata?.count === "2" ? race : null;
          if (!run) return b.put(k, body, opts as never);
          race = null;
          await run();
          await b.put(k, body, opts as never);
          throw new Error("worker died after its write, before its settle");
        },
      }),
    });
    const internalOn = (shard: string, name: string, args: unknown = {}) =>
      (ember as unknown as { _action(n: string, a: unknown, s: string): Promise<unknown> })._action(`@audit/lib:${name}`, args, shard);
    const row = async () => ((await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } }, { shard: "org:acme" })) as { page: Array<{ count: number; bytes: number }> }).page[0]!;
    for (const table of ["other", "third", "fourth"]) await ember.mutation(unsafeRef<"mutation">("hist:write"), { table, docId: `${table}1`, secret: `S-${table}` }, { shard: "org:acme" });
    await ember.advance(2 * DAY);
    await internalOn("org:acme", "archive");
    // Marked unreconciled (no shard), so A, scrubbing a table it does not hold, settles the row from what it reads.
    const [key, obj] = [...bucket.objects.entries()][0]!;
    const { shard: _s, ...legacy } = obj.customMetadata;
    await bucket.put(key, obj.body, { customMetadata: { ...legacy, unreconciled: "1" } });
    race = () => internalOn("org:acme", "scrubArchives", { table: "nope", mode: "delete", fields: ["title"] });
    await expect(internalOn("global:main", "scrubArchives", { table: "third", mode: "delete", fields: ["title"] })).rejects.toThrow(/died/);
    const live = () => [...bucket.objects.values()][0]!;
    expect(live().customMetadata.count).toBe("2");
    // A settled the three-row archive over B's row: the row is stale now.
    expect((await row()).count).toBe(3);
    // A later scrub with nothing to purge compares the row with the archive and settles it.
    await internalOn("global:main", "scrubArchives", { table: "nope", mode: "delete", fields: ["title"] });
    expect(await row()).toMatchObject({ count: 2, bytes: live().size });
  });

  test("#207: an archive that names no shard has its shard written before its batch row is touched: a scrub interrupted before its R2 write is repaired by any later visit", async () => {
    let interrupt = false;
    const { ember, bucket } = purgeSetup({
      config: { shardKinds: ["org"] },
      wrap: (b) => ({
        ...b,
        head: b.head.bind(b),
        get: b.get.bind(b),
        list: b.list.bind(b),
        delete: b.delete.bind(b),
        // The scrub updated the batch row for its two-row rewrite and stops before writing the archive.
        put: async (k: string, body: Uint8Array, opts: { customMetadata?: Record<string, string> }) => {
          if (interrupt && opts?.customMetadata?.count === "2") {
            interrupt = false;
            throw new Error("worker died before its R2 write");
          }
          return b.put(k, body, opts as never);
        },
      }),
    });
    const internalOn = (shard: string, name: string, args: unknown = {}) =>
      (ember as unknown as { _action(n: string, a: unknown, s: string): Promise<unknown> })._action(`@audit/lib:${name}`, args, shard);
    const row = async () => ((await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } }, { shard: "org:acme" })) as { page: Array<{ count: number; bytes: number }> }).page[0]!;
    for (const table of ["other", "third", "fourth"]) await ember.mutation(unsafeRef<"mutation">("hist:write"), { table, docId: `${table}1`, secret: `S-${table}` }, { shard: "org:acme" });
    await ember.advance(2 * DAY);
    await internalOn("org:acme", "archive");
    // An archive of an earlier release: a batch id, no shard, no mark.
    const [key, obj] = [...bucket.objects.entries()][0]!;
    const { shard: _s, ...legacy } = obj.customMetadata;
    await bucket.put(key, obj.body, { customMetadata: legacy });
    interrupt = true;
    await expect(internalOn("global:main", "scrubArchives", { table: "third", mode: "delete", fields: ["title"] })).rejects.toThrow(/died/);
    const live = () => [...bucket.objects.values()][0]!;
    expect((await gunzipNdjson(live().body)).length).toBe(3);
    expect(live().customMetadata.shard).toBe("org:acme");
    // A later scrub of an unrelated table compares the row with the archive (it names its shard now) and settles it.
    await internalOn("global:main", "scrubArchives", { table: "nope", mode: "delete", fields: ["title"] });
    expect(await row()).toMatchObject({ count: 3, bytes: live().size });
  });

  test("#207: an archive needing no purge whose shard is out of reach never stops the scrub of the others (reported unreconciled)", async () => {
    const { ember, bucket } = purgeSetup();
    const internalOn = (shard: string, name: string, args: unknown = {}) =>
      (ember as unknown as { _action(n: string, a: unknown, s: string): Promise<unknown> })._action(`@audit/lib:${name}`, args, shard);
    // An archive of org:acme with no `mail` row (first key), then one of global:main with one (second key).
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "other", docId: "o1", secret: "KEEP-AWAY" }, { shard: "org:acme" });
    await ember.advance(2 * DAY);
    await internalOn("org:acme", "archive");
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m1", secret: "S-REACHED" });
    await ember.advance(2 * DAY);
    await internalOn("global:main", "archive");
    expect(bucket.objects.size).toBe(2);
    // org:acme is out of reach: every read of its batch rows fails.
    const driver = (ember.engine("org:acme") as unknown as { driver: { exec(sql: string): unknown } }).driver;
    const table = ((driver.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%batches'`) as { rows: Array<{ name: string }> }).rows[0]!).name;
    driver.exec(`DROP TABLE "${table}"`);
    const r = (await internalOn("global:main", "scrubArchives", { table: "mail", mode: "redact", fields: ["title"] })) as { rewritten: number; unreconciled: number; done: boolean };
    expect(r).toMatchObject({ rewritten: 1, unreconciled: 1, done: true });
    const all = await Promise.all([...bucket.objects.values()].map((o) => gunzipNdjson(o.body)));
    expect(encodeJson(all)).not.toContain("S-REACHED");
    expect(encodeJson(all)).toContain("KEEP-AWAY");
  });

  test("#207: scrubArchives updates the origin shard's batch row via archive shard metadata", async () => {
    const { ember, bucket } = purgeSetup();
    const internalOn = (shard: string, name: string, args: unknown = {}) =>
      (ember as unknown as { _action(n: string, a: unknown, s: string): Promise<unknown> })._action(`@audit/lib:${name}`, args, shard);
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "mail", docId: "m1", secret: "S-ORG" }, { shard: "org:acme" });
    await ember.mutation(unsafeRef<"mutation">("hist:write"), { table: "other", docId: "o1", secret: "KEEP-ORG" }, { shard: "org:acme" });
    await ember.advance(2 * DAY);
    await internalOn("org:acme", "archive");
    const obj = [...bucket.objects.values()][0]!;
    expect(obj.customMetadata.shard).toBe("org:acme");
    // Scrub from a different shard (`global:main`): `org:acme`'s batch row must still be updated!
    expect(await internalOn("global:main", "scrubArchives", { table: "mail", mode: "delete", fields: ["title"] })).toMatchObject({ rewritten: 1, rows: 1 });
    const updatedObj = [...bucket.objects.values()][0]!;
    const batches = (await ember.query(unsafeRef<"query">("@audit/dashboard:batches"), { paginationOpts: { numItems: 10, cursor: null } }, { shard: "org:acme" })) as { page: Array<{ count: number; bytes: number }> };
    expect(batches.page[0]).toMatchObject({ count: 1, bytes: updatedObj.size });
  });
});
