// `.e2ee()` in the core (docs/design/e2ee.md §4, PR 2): defineSchema rules, layout/DDL, the engine's write checks
// (required, optional, no mixing of `_e2ee` with fields in clear), `insert(table, doc, { id })`, R2 refcounts of
// encrypted documents, FTS5 / sparse / blind / aggregate / outbox behavior, `mutation({ e2ee })`, migrations and the
// importer. The server never encrypts: envelopes here are structurally valid fakes.

import { describe, expect, test } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import {
  compileSchema,
  createEngine,
  defineSchema,
  defineTable,
  e2eeClientManifest,
  e2eeQueryOverlaps,
  FileStore,
  internalMutationGeneric,
  makeIdMicros,
  mutationGeneric,
  externalClearOnly,
  outboxFetch,
  overlayReader,
  queryGeneric,
  returnTables,
  runLocalMutation,
  seededRandom,
  v,
  type E2eeEnvelope,
  type EmberError,
  type MutationCtx,
  type QueryCtx,
  type SchemaDefinition,
} from "../src/index.ts";
import { planMigration } from "../src/migrate.ts";
import { recountFiles } from "../src/rebuild.ts";
import { MAX_ID_AGE_MS, MAX_ID_SKEW_MS, suppliedIdOutOfWindow } from "../src/ids.ts";

const T0 = 1_700_000_000_000;

/** A structurally valid envelope (the server checks shape and sizes only). */
function env(scope = "mailbox:mbx_1", o: Partial<E2eeEnvelope> = {}): E2eeEnvelope {
  return {
    __e2ee: 1,
    alg: "aes-256-gcm",
    scope,
    epoch: 0,
    wk: new Uint8Array(80).fill(1),
    wkm: "scope-aes-gcm",
    iv: new Uint8Array(12).fill(2),
    ct: new Uint8Array(40).fill(3),
    kc: new Uint8Array(32).fill(4),
    ...o,
  };
}
const BI = "AAAAAAAAAAAAAAAAAAAAAA"; // 16 zero bytes, canonical base64url
const BI2 = "_____________________w";

const message = {
  mailboxId: v.string(),
  folder: v.string(),
  subject: v.string(),
  body: v.string(),
  amount: v.optional(v.number()),
  attachments: v.optional(v.array(v.file())),
};
const scope = { kind: "mailbox", field: "mailboxId" } as const;

const schema = defineSchema({
  tables: {
    sealed: defineTable(message)
      .e2ee({ mode: "required", scope, fields: ["subject", "body", "attachments", "amount"], blindIndexes: { subject: { field: "subject", normalize: "lowercase" } } })
      .index("by_folder", ["folder"])
      .index("by_subject_bi", ["_bi_subject"])
      .aggregate("per_folder", { by: ["folder"] }),
    mixed: defineTable(message)
      .e2ee({ mode: "optional", scope, exclude: ["mailboxId", "folder"] })
      .index("by_subject", ["subject"])
      .index("by_folder", ["folder"])
      .searchIndex("search_body", { searchField: "body", filterFields: ["mailboxId"] })
      .searchIndex("search_folder", { searchField: "folder" })
      .aggregate("per_folder", { by: ["folder"] })
      .aggregate("amounts", { by: ["folder"], sum: ["amount"] }),
    plain: defineTable({ x: v.number() }),
  },
});

function fresh(o: { tableStorage?: "classic" | "compact"; schema?: SchemaDefinition<any, any>; functions?: Record<string, unknown>; schemaValidation?: boolean } = {}) {
  const driver = createNodeSqliteDriver();
  const clock = { t: T0 };
  const engine = createEngine({
    schema: o.schema ?? schema,
    driver,
    now: () => (clock.t += 1),
    random: seededRandom(7),
    storage: { shard: () => "org:acme", gcGraceMs: 1000 },
    ...(o.functions ? { functions: o.functions as never } : {}),
    ...(o.tableStorage ? { tableStorage: o.tableStorage } : {}),
  });
  engine.migrate();
  const tx = <R>(fn: (db: any) => R) => engine.runMutation(mutationGeneric({ handler: (ctx: MutationCtx) => fn(ctx.db) as any }) as any, {}).value as R;
  const run = <R>(fn: (db: any) => R) => engine.runQuery(queryGeneric({ handler: (ctx: QueryCtx) => fn(ctx.db) as any }) as any, {}).value as R;
  const sql = (s: string, ...p: any[]) => driver.exec(s, ...p).rows;
  return { driver, engine, clock, tx, run, sql };
}

/** The error itself (its `data` too). */
const raw = (fn: () => unknown): EmberError => {
  try {
    fn();
  } catch (e) {
    return e as EmberError;
  }
  throw new Error("expected a throw");
};

const err = (fn: () => unknown): { code: string; message: string } => {
  try {
    fn();
  } catch (e) {
    return { code: (e as EmberError).code ?? "Error", message: (e as Error).message };
  }
  throw new Error("expected a throw");
};

// ------------------------------------------------------------------------------------------------ defineSchema

describe("defineSchema with .e2ee()", () => {
  const t = (cfg: unknown, build: (d: any) => any = (d) => d) => () =>
    defineSchema({ tables: { m: build(defineTable(message)).e2ee(cfg as never) }, shards: { mailbox: { key: v.string() } } });
  test.each([
    ["neither fields nor exclude", { mode: "required", scope: "org" }, /exactly one of fields \(opt-in\) or exclude/],
    ["both fields and exclude", { mode: "required", scope: "org", fields: ["body"], exclude: ["folder"] }, /exactly one of/],
    ["an empty field list", { mode: "required", scope: "org", fields: [] }, /encrypts no field/],
    ["exclude listing every field", { mode: "optional", scope: "org", exclude: Object.keys(message) }, /encrypts no field \(exclude lists them all\)/],
    ["an unknown field", { mode: "required", scope: "org", fields: ["nope"] }, /unknown field nope/],
    ["a nested path", { mode: "required", scope: "org", fields: ["body.x"] }, /top-level fields/],
    ["a repeated field", { mode: "required", scope: "org", fields: ["body", "body"] }, /twice/],
    ["a bad mode", { mode: "sometimes", scope: "org", fields: ["body"] }, /"optional" or "required"/],
    ["an encrypted scope field", { mode: "required", scope: { kind: "mailbox", field: "mailboxId" }, fields: ["mailboxId"] }, /scope field mailboxId cannot be encrypted/],
    ["an optional scope field", { mode: "required", scope: { kind: "x", field: "amount" }, fields: ["body"] }, /must be a required top-level field/],
    ["a bad scope", { mode: "required", scope: "team", fields: ["body"] }, /"org", "user" or \{ kind, field \}/],
    ["an unknown option", { mode: "required", scope: "org", fields: ["body"], encrypt: true }, /no option "encrypt"/],
    ["empty wkms", { mode: "required", scope: "org", fields: ["body"], wkms: [] }, /wkms/],
    ["an unknown wkm", { mode: "required", scope: "org", fields: ["body"], wkms: ["rot13"] }, /wkms/],
    ["a blind index over a field in clear", { mode: "optional", scope: "org", fields: ["body"], blindIndexes: { f: { field: "folder" } } }, /must be over an encrypted field/],
    ["a blind index over a non-string field", { mode: "optional", scope: "org", fields: ["amount"], blindIndexes: { a: { field: "amount" } } }, /must hold strings/],
    ["a bad blind index name", { mode: "optional", scope: "org", fields: ["body"], blindIndexes: { "a-b": { field: "body" } } }, /invalid blind index name/],
    ["a bad normalization", { mode: "optional", scope: "org", fields: ["body"], blindIndexes: { b: { field: "body", normalize: "upper" } } }, /normalize/],
  ])("refuses %s", (_name, cfg, re) => expect(t(cfg)).toThrow(re));

  test("refuses an encrypted shard field and .replicated() tables", () => {
    expect(t({ mode: "required", scope: "org", fields: ["mailboxId"] }, (d) => d.shard("mailbox", "mailboxId"))).toThrow(/shard field mailboxId cannot be encrypted/);
    expect(() => defineSchema({ tables: { m: defineTable(message).replicated().e2ee({ mode: "optional", scope: "org", fields: ["body"] }) } })).toThrow(/\.replicated\(\) table cannot use \.e2ee\(\)/);
    expect(() => (defineTable(message).e2ee({ mode: "optional", scope: "org", fields: ["body"] }) as any).e2ee({ mode: "optional", scope: "org", fields: ["body"] })).toThrow(/set twice/);
  });

  test("required: no index of any kind over an encrypted field; equality goes through a blind index", () => {
    const req = { mode: "required", scope: "org", fields: ["subject", "body", "amount"] } as const;
    const mk = (build: (d: any) => any) => () => defineSchema({ tables: { m: build(defineTable(message).e2ee(req)) } });
    expect(mk((d) => d.index("by_subject", ["subject"]))).toThrow(/index by_subject reads encrypted field subject.*blind index/);
    expect(mk((d) => d.index("by_folder_subject", ["folder", "subject"]))).toThrow(/reads encrypted field subject/);
    expect(mk((d) => d.searchIndex("s", { searchField: "body" }))).toThrow(/index s reads encrypted field body/);
    expect(mk((d) => d.searchIndex("s", { searchField: "folder", filterFields: ["subject"] }))).toThrow(/reads encrypted field subject/);
    expect(mk((d) => d.vectorIndex("v", { embed: "body" }))).toThrow(/reads encrypted field body/);
    expect(mk((d) => d.aiSearchIndex("a", { fields: ["folder", "body"] }))).toThrow(/reads encrypted field body/);
    expect(mk((d) => d.aggregate("a", { by: ["subject"] }))).toThrow(/reads encrypted field subject/);
    expect(mk((d) => d.aggregate("a", { by: ["folder"], sum: ["amount"] }))).toThrow(/reads encrypted field amount/);
    // In clear: fine. `_e2ee` is never indexed; `_bi_*` only by .index().
    expect(mk((d) => d.index("by_folder", ["folder"]).aggregate("n", { by: ["folder"] }))).not.toThrow();
    expect(mk((d) => d.index("by_env", ["_e2ee"]))).toThrow(/cannot read _e2ee/);
    const bi = { ...req, blindIndexes: { subject: { field: "subject" } } } as const;
    expect(() => defineSchema({ tables: { m: (defineTable(message).e2ee(bi) as any).searchIndex("s", { searchField: "folder", filterFields: ["_bi_subject"] }) } })).toThrow(/only \.index\(\) reads it|unknown filter field _bi_subject/);
    expect(() => defineSchema({ tables: { m: (defineTable(message).e2ee(bi) as any).aggregate("a", { by: ["_bi_subject"] }) } })).toThrow(/only \.index\(\) reads it/);
    expect(() => defineSchema({ tables: { m: (defineTable(message).e2ee(req) as any).index("by_bi", ["_bi_subject"]) } })).toThrow(/unknown field _bi_subject/);
  });

  test("the manifest: resolved fields in schema order, default wkms, sparse indexes over encrypted fields in optional mode", () => {
    const m = schema.manifest.tables;
    expect(m.sealed!.e2ee).toEqual({
      mode: "required",
      scope: { kind: "mailbox", field: "mailboxId" },
      fields: ["subject", "body", "amount", "attachments"],
      wkms: ["scope-aes-gcm"],
      blindIndexes: { subject: { field: "subject", normalize: "lowercase" } },
    });
    // Opt-out: everything but the excluded fields, a field added later included.
    expect(m.mixed!.e2ee).toEqual({ mode: "optional", scope: { kind: "mailbox", field: "mailboxId" }, fields: ["subject", "body", "amount", "attachments"], exclude: ["mailboxId", "folder"], wkms: ["scope-aes-gcm"] });
    const later = defineSchema({ tables: { m: defineTable({ ...message, cc: v.string() }).e2ee({ mode: "optional", scope, exclude: ["mailboxId", "folder"] }) } });
    expect(later.manifest.tables.m!.e2ee!.fields).toEqual(["subject", "body", "amount", "attachments", "cc"]);
    expect(m.mixed!.indexes.find((i) => i.name === "by_subject")).toMatchObject({ kind: "db", sparse: true });
    expect(m.mixed!.indexes.find((i) => i.name === "by_folder")!.sparse).toBeUndefined();
    expect(m.plain!.e2ee).toBeUndefined();
    const hpke = defineSchema({ tables: { m: defineTable(message).e2ee({ mode: "optional", scope: "user", fields: ["body"], wkms: ["hpke-x25519-mlkem768", "scope-aes-gcm"] }) } });
    expect(hpke.manifest.tables.m!.e2ee!.wkms).toEqual(["scope-aes-gcm", "hpke-x25519-mlkem768"]);
    // `.e2ee()` is part of the hash.
    const without = defineSchema({ tables: { m: defineTable(message) } });
    const withIt = defineSchema({ tables: { m: defineTable(message).e2ee({ mode: "optional", scope, fields: ["body"] }) } });
    expect(withIt.manifest.hash).not.toBe(without.manifest.hash);
  });
});

// ------------------------------------------------------------------------------------------------ layout & DDL

describe("layout and DDL", () => {
  const ddl = compileSchema(schema.manifest, schema.indexKinds, false);
  const create = (t: string) => ddl.find((s) => s.startsWith(`CREATE TABLE "${t}"`))!;

  test("required: no column for the encrypted fields; a dedicated _e2ee TEXT column and the _bi_* columns", () => {
    const sql = create("sealed");
    expect(sql).toContain(`"mailboxId" TEXT, "folder" TEXT, "_e2ee" TEXT, "_bi_subject" TEXT`);
    for (const f of ["subject", "body", "amount"]) expect(sql).not.toContain(`"${f}"`);
    expect(ddl).toContain(`CREATE INDEX "sealed__by_subject_bi" ON "sealed" ("_k_by_subject_bi")`);
  });

  test("optional: the encrypted fields keep their (nullable) columns, a sparse index over them, guarded FTS triggers", () => {
    const sql = create("mixed");
    expect(sql).toContain(`"mailboxId" TEXT, "folder" TEXT, "subject" TEXT, "body" TEXT, "amount" REAL, "_e2ee" TEXT`);
    expect(sql).not.toMatch(/NOT NULL[^,]*"subject"|"subject" TEXT NOT NULL/);
    expect(ddl).toContain(`CREATE INDEX "mixed__by_subject" ON "mixed" ("_k_by_subject") WHERE "_k_by_subject" IS NOT NULL`);
    const trig = (n: string) => ddl.find((s) => s.includes(`TRIGGER "mixed__search_body__${n}"`))!;
    expect(trig("ai")).toMatch(/AFTER INSERT ON "mixed" WHEN new\."_e2ee" IS NULL AND /);
    expect(trig("ad")).toMatch(/AFTER DELETE ON "mixed" WHEN old\."_e2ee" IS NULL AND /);
    expect(trig("au")).toMatch(/AFTER UPDATE OF "body", "_e2ee" ON "mixed"/);
    expect(trig("au")).toContain(`SELECT 'delete', old."_rowid", old."body" WHERE old."_e2ee" IS NULL`);
    expect(trig("au")).toContain(`SELECT new."_rowid", new."body" WHERE new."_e2ee" IS NULL`);
    // A search index over a field in clear covers every document: no guard.
    expect(ddl.find((s) => s.includes(`TRIGGER "mixed__search_folder__ai"`))).not.toContain("_e2ee");
  });

  test("tables without .e2ee() get no _e2ee column", () => {
    expect(create("plain")).not.toContain("_e2ee");
  });
});

// ------------------------------------------------------------------------------------------------ engine writes

describe("engine: required mode", () => {
  test("refuses a document in clear, stores _e2ee, reads it back", () => {
    const e = fresh();
    expect(err(() => e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", folder: "in", subject: "s", body: "b" })))).toEqual({
      code: "ValidationError",
      message: "e2ee: table sealed requires encrypted writes (_e2ee)",
    });
    expect(err(() => e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", folder: "in" }))).message).toMatch(/requires encrypted writes/);
    const id = e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", folder: "in", _e2ee: env() }));
    const doc = e.run((db) => db.get(id));
    expect(doc).toEqual({ _id: id, _creationTime: expect.any(Number), mailboxId: "mbx_1", folder: "in", _e2ee: env() });
    expect(doc._e2ee.ct).toBeInstanceOf(Uint8Array);
    // A dedicated column (tagged JSON), never in `_json`.
    const row = e.sql(`SELECT "_json", "_e2ee" FROM "sealed"`)[0]!;
    expect(row._json).toBe("{}");
    expect(JSON.parse(String(row._e2ee))).toMatchObject({ __e2ee: 1, scope: "mbx_1".replace(/^/, "mailbox:"), ct: { $bytes: expect.any(String) } });
  });

  test.each([
    ["a field in clear beside _e2ee", { subject: "s" }, /plaintext fields not allowed alongside _e2ee \(subject\)/],
    ["null in an encrypted field", { body: null }, /plaintext fields not allowed alongside _e2ee \(body\)/],
    ["a malformed envelope", { _e2ee: { ...env(), iv: new Uint8Array(11) } }, /not a valid E2eeEnvelope v1/],
    ["an unsorted files list", { _e2ee: env("mailbox:mbx_1", { files: ["b", "a"] as never }) }, /not a valid E2eeEnvelope v1/],
    ["a wkm the table does not accept", { _e2ee: env("mailbox:mbx_1", { wkm: "hpke-x25519" }) }, /accepts scope-aes-gcm envelopes, not hpke-x25519/],
    ["another document's scope", { _e2ee: env("mailbox:mbx_2") }, /_e2ee.scope must be mailbox:<mailboxId> \(mailbox:mbx_1\)/],
    ["a bad blind index", { _bi_subject: "short" }, /_bi_subject must be a blind index/],
    ["an undeclared blind index", { _bi_body: BI }, /System field _bi_body cannot be written/],
    ["another system field", { _secret: 1 }, /System field _secret cannot be written/],
  ])("refuses %s", (_n, extra, re) => {
    const e = fresh();
    expect(err(() => e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", folder: "in", _e2ee: env(), ...extra }))).message).toMatch(re);
    expect(e.sql(`SELECT count(*) AS n FROM "sealed"`)[0]!.n).toBe(0);
  });

  test("the fields in clear are still validated", () => {
    const e = fresh();
    expect(err(() => e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", _e2ee: env() }))).message).toMatch(/Document for sealed is invalid: folder/);
    expect(err(() => e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", folder: 3, _e2ee: env() }))).message).toMatch(/folder/);
  });

  test("patch: metadata in clear without re-encrypting; a new _e2ee; never a field in clear, never dropping _e2ee", () => {
    const e = fresh();
    const id = e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", folder: "in", _e2ee: env(), _bi_subject: BI }));
    e.tx((db) => db.patch(id, { folder: "archive" }));
    expect(e.run((db) => db.get(id))).toMatchObject({ folder: "archive", _e2ee: env(), _bi_subject: BI });
    const next = env("mailbox:mbx_1", { epoch: 2 });
    e.tx((db) => db.patch(id, { _e2ee: next, _bi_subject: BI2 }));
    expect(e.run((db) => db.get(id))).toMatchObject({ _e2ee: next, _bi_subject: BI2 });
    expect(err(() => e.tx((db) => db.patch(id, { subject: "leak" }))).message).toMatch(/plaintext fields not allowed alongside _e2ee \(subject\)/);
    expect(err(() => e.tx((db) => db.patch(id, { _e2ee: undefined, subject: "s", body: "b" }))).message).toMatch(/a patch cannot remove _e2ee/);
    expect(err(() => e.tx((db) => db.patch(id, { mailboxId: "mbx_2" }))).message).toMatch(/_e2ee.scope must be mailbox:<mailboxId>/);
    expect(err(() => e.tx((db) => db.increment(id, "amount", 1))).message).toMatch(/plaintext fields not allowed alongside _e2ee \(amount\)/);
    expect(e.run((db) => db.get(id))).toMatchObject({ mailboxId: "mbx_1", folder: "archive", _e2ee: next });
  });

  test("replace: a whole encrypted document; never one in clear", () => {
    const e = fresh();
    const id = e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", folder: "in", _e2ee: env() }));
    expect(err(() => e.tx((db) => db.replace(id, { mailboxId: "mbx_1", folder: "in", subject: "s", body: "b" }))).message).toMatch(/requires encrypted writes/);
    e.tx((db) => db.replace(id, { mailboxId: "mbx_1", folder: "x", _e2ee: env("mailbox:mbx_1", { epoch: 9 }) }));
    expect(e.run((db) => db.get(id))).toEqual({ _id: id, _creationTime: expect.any(Number), mailboxId: "mbx_1", folder: "x", _e2ee: env("mailbox:mbx_1", { epoch: 9 }) });
  });

  test("schemaValidation: false still refuses mixing and malformed envelopes", () => {
    const loose = defineSchema({ tables: { m: defineTable(message).e2ee({ mode: "required", scope, fields: ["body"] }) }, schemaValidation: false });
    const e = fresh({ schema: loose });
    expect(err(() => e.tx((db) => db.insert("m", { mailboxId: "mbx_1", body: "x", _e2ee: env() }))).message).toMatch(/plaintext fields not allowed/);
    expect(err(() => e.tx((db) => db.insert("m", { mailboxId: "mbx_1", _e2ee: { __e2ee: 1 } }))).message).toMatch(/not a valid E2eeEnvelope/);
    expect(err(() => e.tx((db) => db.insert("m", { mailboxId: "mbx_1" }))).message).toMatch(/requires encrypted writes/);
    expect(e.tx((db) => db.insert("m", { mailboxId: 5, _e2ee: env("mailbox:5") }))).toMatch(/^m_/);
  });
});

describe("engine: optional mode", () => {
  const plainDoc = { mailboxId: "mbx_1", folder: "in", subject: "Hello", body: "hello world", amount: 5 };
  const sealedDoc = () => ({ mailboxId: "mbx_1", folder: "in", _e2ee: env() });

  test("documents in clear and encrypted side by side; never mixed", () => {
    const e = fresh();
    const a = e.tx((db) => db.insert("mixed", plainDoc));
    const b = e.tx((db) => db.insert("mixed", sealedDoc()));
    expect(e.run((db) => db.get(a))).toMatchObject(plainDoc);
    expect(e.run((db) => db.get(a))._e2ee).toBeUndefined();
    expect(e.run((db) => db.get(b))).toEqual({ _id: b, _creationTime: expect.any(Number), mailboxId: "mbx_1", folder: "in", _e2ee: env() });
    expect(err(() => e.tx((db) => db.insert("mixed", { ...plainDoc, _e2ee: env() }))).message).toMatch(/plaintext fields not allowed alongside _e2ee \(subject\)/);
    // In clear, the whole schema applies (a required encrypted field is required).
    expect(err(() => e.tx((db) => db.insert("mixed", { mailboxId: "mbx_1", folder: "in", subject: "s" }))).message).toMatch(/Document for mixed is invalid: body/);
  });

  test("patch and replace move a document between clear and encrypted only explicitly", () => {
    const e = fresh();
    const a = e.tx((db) => db.insert("mixed", plainDoc));
    // `_e2ee` alone would leave the fields in clear beside it.
    expect(err(() => e.tx((db) => db.patch(a, { _e2ee: env() }))).message).toMatch(/plaintext fields not allowed alongside _e2ee/);
    e.tx((db) => db.patch(a, { _e2ee: env(), subject: undefined, body: undefined, amount: undefined }));
    expect(e.run((db) => db.get(a))).toEqual({ _id: a, _creationTime: expect.any(Number), mailboxId: "mbx_1", folder: "in", _e2ee: env() });
    expect(err(() => e.tx((db) => db.patch(a, { subject: "back" }))).message).toMatch(/plaintext fields not allowed/);
    expect(err(() => e.tx((db) => db.patch(a, { _e2ee: undefined, ...plainDoc }))).message).toMatch(/a patch cannot remove _e2ee/);
    e.tx((db) => db.patch(a, { folder: "sent" }));
    // Decrypting is a replace with the whole document in clear.
    e.tx((db) => db.replace(a, { ...plainDoc, folder: "sent" }));
    expect(e.run((db) => db.get(a))).toEqual({ _id: a, _creationTime: expect.any(Number), ...plainDoc, folder: "sent" });
    e.tx((db) => db.replace(a, sealedDoc()));
    expect(e.run((db) => db.get(a))._e2ee).toEqual(env());
  });

  test("a sparse index over an encrypted field holds documents in clear only", () => {
    const e = fresh();
    e.tx((db) => db.insert("mixed", plainDoc));
    const b = e.tx((db) => db.insert("mixed", sealedDoc()));
    expect(e.sql(`SELECT "_k_by_subject" AS k FROM "mixed" WHERE "_id" = ?`, b)[0]!.k).toBeNull();
    expect(e.run((db) => db.query("mixed").withIndex("by_subject").collect()).map((d: any) => d.subject)).toEqual(["Hello"]);
    expect(e.run((db) => db.query("mixed").withIndex("by_folder", (q: any) => q.eq("folder", "in")).collect())).toHaveLength(2);
  });

  test("FTS5 indexes the documents in clear and skips the encrypted ones, in the same table", () => {
    const e = fresh();
    const search = (text: string) => e.run((db) => db.query("mixed").withSearchIndex("search_body", (q: any) => q.search("body", text)).collect()).map((d: any) => d._id);
    const ftsRows = () => Number(e.sql(`SELECT count(*) AS n FROM "mixed__search_body_docsize"`)[0]!.n);
    const a = e.tx((db) => db.insert("mixed", plainDoc));
    const b = e.tx((db) => db.insert("mixed", sealedDoc()));
    expect(search("hello")).toEqual([a]);
    expect(ftsRows()).toBe(1);
    // Encrypting the document in clear takes it out; decrypting puts it back; deleting an encrypted one is no 'delete'.
    e.tx((db) => db.patch(a, { _e2ee: env(), subject: undefined, body: undefined, amount: undefined }));
    expect(search("hello")).toEqual([]);
    expect(ftsRows()).toBe(0);
    e.tx((db) => db.replace(a, plainDoc));
    expect(search("hello")).toEqual([a]);
    e.tx((db) => db.delete(b));
    e.tx((db) => db.patch(a, { body: "goodbye" }));
    expect(search("goodbye")).toEqual([a]);
    expect(search("hello")).toEqual([]);
    e.driver.exec(`INSERT INTO "mixed__search_body" ("mixed__search_body", rank) VALUES ('integrity-check', 1)`);
    // A search index over a field in clear (folder) finds both kinds.
    e.tx((db) => db.insert("mixed", sealedDoc()));
    expect(e.run((db) => db.query("mixed").withSearchIndex("search_folder", (q: any) => q.search("folder", "in")).collect())).toHaveLength(2);
  });

  test("aggregates: over fields in clear count every document; over an encrypted field, documents in clear only", () => {
    const e = fresh();
    const a = e.tx((db) => db.insert("mixed", plainDoc));
    e.tx((db) => db.insert("mixed", sealedDoc()));
    const per = () => e.run((db) => db.aggregate("mixed", "per_folder").get(["in"])).count;
    const amounts = () => e.run((db) => db.aggregate("mixed", "amounts").get(["in"]));
    expect(per()).toBe(2);
    expect(amounts()).toMatchObject({ count: 1, sum: { amount: 5 } });
    e.tx((db) => db.patch(a, { _e2ee: env(), subject: undefined, body: undefined, amount: undefined }));
    expect(per()).toBe(2);
    expect(amounts()).toMatchObject({ count: 0 });
    e.tx((db) => db.replace(a, { ...plainDoc, amount: 7 }));
    expect(amounts()).toMatchObject({ count: 1, sum: { amount: 7 } });
  });
});

// ------------------------------------------------------------------------------------------------ blind index

describe("blind indexes", () => {
  test("a _bi_ column is indexable: equality on an encrypted field without the server seeing it", () => {
    const e = fresh();
    const a = e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", folder: "in", _e2ee: env(), _bi_subject: BI }));
    e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", folder: "in", _e2ee: env(), _bi_subject: BI2 }));
    e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", folder: "in", _e2ee: env() }));
    expect(e.run((db) => db.query("sealed").withIndex("by_subject_bi", (q: any) => q.eq("_bi_subject", BI)).collect()).map((d: any) => d._id)).toEqual([a]);
    expect(e.run((db) => db.aggregate("sealed", "per_folder").get(["in"])).count).toBe(3);
  });
});

// ------------------------------------------------------------------------------------------------ insert({ id })

describe("insert(table, doc, { id })", () => {
  for (const tableStorage of ["compact", "classic"] as const) {
    test(`${tableStorage}: a pre-generated id is the document's; its timestamp is _creationTime`, () => {
      const e = fresh({ tableStorage });
      const id = makeIdMicros("sealed", (T0 - 5000) * 1000 + 123, seededRandom(1));
      expect(e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", folder: "in", _e2ee: env() }, { id }))).toBe(id);
      expect(e.run((db) => db.get(id))).toMatchObject({ _id: id, _creationTime: T0 - 5000 + 0.123, folder: "in" });
      // Engine ids keep working (and stay unique) around it.
      const next = e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", folder: "in", _e2ee: env() }));
      expect(next).not.toBe(id);
      expect(e.run((db) => db.query("sealed").collect())).toHaveLength(2);
      // The callback form gets the given id.
      const id2 = makeIdMicros("plain", T0 * 1000, seededRandom(2));
      expect(e.tx((db) => db.insert("plain", (i: string) => ({ x: i === id2 ? 1 : 0 }), { id: id2 }))).toBe(id2);
      expect(e.run((db) => db.get(id2)).x).toBe(1);
    });

    test(`${tableStorage}: never overwrites (DocumentExists), refuses ids of other tables and malformed ones`, () => {
      const e = fresh({ tableStorage });
      const id = makeIdMicros("sealed", T0 * 1000, seededRandom(1));
      e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", folder: "in", _e2ee: env() }, { id }));
      // The exact id: never `slot` (a client must not retry it under another id: at-most-once).
      const exact = raw(() => e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", folder: "other", _e2ee: env() }, { id })));
      expect(exact).toMatchObject({ code: "DocumentExists", data: { table: "sealed", id } });
      expect((exact as unknown as { data: { slot?: boolean } }).data.slot).toBeUndefined();
      expect(e.run((db) => db.get(id)).folder).toBe("in");
      // An existing engine-made id too.
      const made = e.tx((db) => db.insert("plain", { x: 1 }));
      expect(err(() => e.tx((db) => db.insert("plain", { x: 2 }, { id: made })))).toMatchObject({ code: "DocumentExists" });
      expect(err(() => e.tx((db) => db.insert("plain", { x: 2 }, { id })))).toMatchObject({ code: "ValidationError", message: expect.stringMatching(/is not an id of plain/) });
      expect(err(() => e.tx((db) => db.insert("plain", { x: 2 }, { id: "plain_123" })))).toMatchObject({ code: "ValidationError" });
      expect(err(() => e.tx((db) => db.insert("plain", { x: 2 }, { id: 42 as never })))).toMatchObject({ code: "ValidationError" });
      expect(err(() => e.tx((db) => db.insert("plain", { x: 2 }, { id: made, extra: 1 } as never)))).toMatchObject({ code: "ValidationError", message: "insert(): options are { id }" });
      // A ULID whose microsecond digits are out of range (not a compact id).
      expect(err(() => e.tx((db) => db.insert("plain", { x: 2 }, { id: "plain_01ARZ3NDEKZZZZZZZZZZZZZZZZ" }))).message).toMatch(/microsecond timestamp/);
      // Too far in the future.
      const future = makeIdMicros("plain", (T0 + MAX_ID_SKEW_MS + 60_000) * 1000, seededRandom(3));
      expect(err(() => e.tx((db) => db.insert("plain", { x: 2 }, { id: future }))).message).toMatch(/in the future/);
      // A deleted document's id can be inserted again (nothing is overwritten).
      e.tx((db) => db.delete(made));
      expect(e.tx((db) => db.insert("plain", { x: 3 }, { id: made }))).toBe(made);
    });
  }

  test("a callback that takes the id first leaves the insert refused (and nothing of either)", () => {
    const e = fresh();
    const id = makeIdMicros("plain", T0 * 1000, seededRandom(1));
    expect(err(() => e.tx((db) => db.insert("plain", (i: string) => (db.insert("plain", { x: 0 }, { id: i }), { x: 1 }), { id })))).toMatchObject({ code: "DocumentExists" });
    expect(e.sql(`SELECT count(*) AS n FROM "plain"`)[0]!.n).toBe(0);
  });

  test("compact: another id on the same microsecond (row slot) is taken too", () => {
    const e = fresh({ tableStorage: "compact" });
    const a = makeIdMicros("plain", T0 * 1000, seededRandom(1));
    const b = makeIdMicros("plain", T0 * 1000, seededRandom(2));
    expect(a).not.toBe(b);
    e.tx((db) => db.insert("plain", { x: 1 }, { id: a }));
    // Another id in the slot: `slot: true` (the caller's id was never written: a fresh one may be taken).
    expect(raw(() => e.tx((db) => db.insert("plain", { x: 2 }, { id: b })))).toMatchObject({ code: "DocumentExists", data: { table: "plain", id: b, slot: true }, message: expect.stringMatching(/holds the µs of/) });
    // The same id again: the exact match wins, no `slot`.
    expect((raw(() => e.tx((db) => db.insert("plain", { x: 2 }, { id: a }))) as unknown as { data: { slot?: boolean } }).data.slot).toBeUndefined();
  });
});

// ------------------------------------------------------------------------------------------------ files

describe("R2 refcounts of encrypted documents (invariant §2.2.5)", () => {
  const SHA = (c: string) => c.repeat(64);
  function setup() {
    const e = fresh();
    const store = FileStore.ofDriver(e.driver, { shard: () => "org:acme", gcGraceMs: 1000 });
    const file = (c: string) => store.register({ sha256: SHA(c), size: 1, contentType: null, etag: null }, T0).id;
    const refs = (id: string) => store.get(id)?.refcount;
    return { ...e, store, file, refs };
  }
  const sorted = (...ids: string[]) => [...ids].sort();

  test("_e2ee.files is counted on insert, patch, replace and delete, in the write's transaction; GC never takes a live one", () => {
    const e = setup();
    const [a, b, c0, d] = [e.file("a"), e.file("b"), e.file("c"), e.file("d")];
    let c = c0;
    const id = e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", folder: "in", _e2ee: env("mailbox:mbx_1", { files: sorted(a, b) as never }) }));
    expect([e.refs(a), e.refs(b), e.refs(c)]).toEqual([1, 1, 0]);
    // Far past the grace period, the GC takes only the unreferenced ones, never a file of the encrypted document.
    expect(e.store.gcBegin(T0 + 10 * 60_000).map((x) => x.id).sort()).toEqual(sorted(c, d));
    void d;
    c = e.file("e");
    e.tx((db) => db.patch(id, { _e2ee: env("mailbox:mbx_1", { files: sorted(b, c) as never }) }));
    expect([e.refs(a), e.refs(b), e.refs(c)]).toEqual([0, 1, 1]);
    e.tx((db) => db.patch(id, { folder: "kept" })); // metadata only: the files stay
    expect([e.refs(a), e.refs(b), e.refs(c)]).toEqual([0, 1, 1]);
    e.tx((db) => db.replace(id, { mailboxId: "mbx_1", folder: "x", _e2ee: env("mailbox:mbx_1", { files: [a] as never }) }));
    expect([e.refs(a), e.refs(b), e.refs(c)]).toEqual([1, 0, 0]);
    e.tx((db) => db.delete(id));
    expect([e.refs(a), e.refs(b), e.refs(c)]).toEqual([0, 0, 0]);
  });

  test("an unknown file aborts the write; a failed mutation leaves the counts; never negative", () => {
    const e = setup();
    const a = e.file("a");
    expect(err(() => e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", folder: "in", _e2ee: env("mailbox:mbx_1", { files: ["_storage_01ARZ3NDEKTSV4RRFFQ69G5FAV"] as never }) }))).code).toBe("FileNotFound");
    expect(e.sql(`SELECT count(*) AS n FROM "sealed"`)[0]!.n).toBe(0);
    expect(() =>
      e.tx((db) => {
        db.insert("sealed", { mailboxId: "mbx_1", folder: "in", _e2ee: env("mailbox:mbx_1", { files: [a] as never }) });
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(e.refs(a)).toBe(0);
    // Inserted and deleted in one mutation: back to 0, not below.
    e.tx((db) => db.delete(db.insert("sealed", { mailboxId: "mbx_1", folder: "in", _e2ee: env("mailbox:mbx_1", { files: [a] as never }) })));
    expect(e.refs(a)).toBe(0);
  });

  test("a FileNotFound the handler catches leaves no row and no refcount, while its other writes commit", () => {
    const e = setup();
    const a = e.file("a");
    const missing = "_storage_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const id = e.tx((db) => db.insert("mixed", { mailboxId: "mbx_1", folder: "in", subject: "s", body: "b" }));
    e.tx((db) => {
      db.insert("plain", { x: 1 });
      for (const write of [
        () => db.insert("sealed", { mailboxId: "mbx_1", folder: "in", _e2ee: env("mailbox:mbx_1", { files: sorted(a, missing) as never }) }),
        () => db.insert("mixed", { mailboxId: "mbx_1", folder: "in", subject: "s", body: "b", attachments: [a, missing] }),
        () => db.patch(id, { attachments: [a, missing] }),
        () => db.replace(id, { mailboxId: "mbx_1", folder: "in", _e2ee: env("mailbox:mbx_1", { files: sorted(a, missing) as never }) }),
      ]) {
        try {
          write();
          throw new Error("expected FileNotFound");
        } catch (x) {
          expect((x as EmberError).code).toBe("FileNotFound");
        }
      }
    });
    expect(e.sql(`SELECT count(*) AS n FROM "sealed"`)[0]!.n).toBe(0);
    expect(e.sql(`SELECT count(*) AS n FROM "mixed"`)[0]!.n).toBe(1);
    expect(e.run((db) => db.get(id))).toMatchObject({ subject: "s", body: "b" });
    expect(e.run((db) => db.get(id)).attachments).toBeUndefined();
    expect(e.refs(a)).toBe(0);
    expect(e.sql(`SELECT count(*) AS n FROM "plain"`)[0]!.n).toBe(1);
  });

  test("optional mode: files in clear, then sealed in _e2ee.files, then in clear again", () => {
    const e = setup();
    const [a, b] = [e.file("a"), e.file("b")];
    const id = e.tx((db) => db.insert("mixed", { mailboxId: "mbx_1", folder: "in", subject: "s", body: "b", attachments: [a] }));
    expect([e.refs(a), e.refs(b)]).toEqual([1, 0]);
    e.tx((db) => db.replace(id, { mailboxId: "mbx_1", folder: "in", _e2ee: env("mailbox:mbx_1", { files: sorted(a, b) as never }) }));
    expect([e.refs(a), e.refs(b)]).toEqual([1, 1]);
    e.tx((db) => db.replace(id, { mailboxId: "mbx_1", folder: "in", subject: "s", body: "b", attachments: [b] }));
    expect([e.refs(a), e.refs(b)]).toEqual([0, 1]);
  });

  test("counted again after a transaction was saved halfway: files named in the clear and in _e2ee.files, wrong before", () => {
    const e = setup();
    const [a, b, c] = [e.file("a"), e.file("b"), e.file("c")];
    e.tx((db) => {
      db.insert("sealed", { mailboxId: "mbx_1", folder: "in", _e2ee: env("mailbox:mbx_1", { files: sorted(a, b) as never }) });
      db.insert("mixed", { mailboxId: "mbx_1", folder: "in", _e2ee: env("mailbox:mbx_1", { files: [b] as never }) });
      db.insert("mixed", { mailboxId: "mbx_1", folder: "in", subject: "s", body: "b", attachments: [b, a] });
    });
    e.driver.exec(`UPDATE "_files" SET "refcount" = 0, "zero_since" = 1`);
    expect(recountFiles(e.driver, schema.manifest)).toBe(2);
    expect([e.refs(a), e.refs(b), e.refs(c)]).toEqual([2, 3, 0]);
  });

  test("a table without file fields refuses _e2ee.files", () => {
    const s = defineSchema({ tables: { m: defineTable({ k: v.string(), body: v.string() }).e2ee({ mode: "required", scope: "org", fields: ["body"] }) } });
    const e = fresh({ schema: s });
    expect(err(() => e.tx((db) => db.insert("m", { k: "x", _e2ee: env("org:acme", { files: ["f1"] as never }) }))).message).toMatch(/has no file field, so _e2ee.files must be empty/);
    expect(err(() => e.tx((db) => db.insert("m", { k: "x", _e2ee: env("user:u1") }))).message).toMatch(/_e2ee.scope of m must be org:<key>/);
    expect(e.tx((db) => db.insert("m", { k: "x", _e2ee: env("org:acme") }))).toMatch(/^m_/);
  });
});

// ------------------------------------------------------------------------------------------------ outbox

describe("external indexes (outbox)", () => {
  const s = defineSchema({
    tables: {
      notes: defineTable({ team: v.string(), title: v.string(), body: v.string() })
        .e2ee({ mode: "optional", scope: "org", fields: ["body"] })
        .vectorIndex("semantic", { embed: "body", filterFields: ["team"] })
        .vectorIndex("titles", { embed: "title" }),
    },
  });
  const outbox = (e: ReturnType<typeof fresh>, idx: string) => e.sql(`SELECT "doc_id" FROM "_ember_ext_outbox" WHERE "idx" = ? ORDER BY "doc_id"`, idx).map((r) => r.doc_id);

  test("an index reading an encrypted field never enqueues an encrypted document, but one becoming encrypted is enqueued to delete it", () => {
    const e = fresh({ schema: s });
    const sealed = e.tx((db) => db.insert("notes", { team: "a", title: "t", _e2ee: env("org:acme") }));
    expect(outbox(e, "semantic")).toEqual([]);
    // An index over fields in clear covers every document.
    expect(outbox(e, "titles")).toEqual([sealed]);
    e.sql(`DELETE FROM "_ember_ext_outbox"`);
    const plain = e.tx((db) => db.insert("notes", { team: "a", title: "t", body: "secret soon" }));
    expect(outbox(e, "semantic")).toEqual([plain]);
    e.sql(`DELETE FROM "_ember_ext_outbox"`);
    e.tx((db) => db.patch(sealed, { _e2ee: env("org:acme", { epoch: 1 }) }));
    expect(outbox(e, "semantic")).toEqual([]);
    e.tx((db) => db.patch(plain, { _e2ee: env("org:acme"), body: undefined }));
    expect(outbox(e, "semantic")).toEqual([plain]);
    // Delivered as a deletion (no document): nothing of the encrypted one reaches the service.
    const claim = Number(e.sql(`UPDATE "_ember_ext_outbox" SET "sent" = 7 RETURNING "sent"`)[0]!.sent);
    const { items } = outboxFetch(e.driver, s.manifest, s.indexKinds, "notes", "semantic", [plain], claim);
    expect(items).toEqual([{ id: plain, seq: expect.any(Number), doc: null, current: true }]);
  });

  const deliver = (e: ReturnType<typeof fresh>, idx: string) => {
    const ids = outbox(e, idx);
    const claim = Number(e.sql(`UPDATE "_ember_ext_outbox" SET "sent" = 9 WHERE "idx" = ? RETURNING "sent"`, idx)[0]?.sent ?? 9);
    return new Map(outboxFetch(e.driver, s.manifest, s.indexKinds, "notes", idx, ids as string[], claim).items.map((x) => [x.id, x.doc]));
  };

  test("replace from clear to encrypted enqueues the removal; one predicate (externalClearOnly) for enqueue and fetch", () => {
    const e = fresh({ schema: s });
    const id = e.tx((db) => db.insert("notes", { team: "a", title: "t", body: "plain text" }));
    e.sql(`DELETE FROM "_ember_ext_outbox"`);
    e.tx((db) => db.replace(id, { team: "a", title: "t", _e2ee: env("org:acme") }));
    // The index over the encrypted field: a deletion. The one over fields in clear: the document, without `_e2ee`.
    expect(deliver(e, "semantic")).toEqual(new Map([[id, null]]));
    expect(outbox(e, "titles")).toEqual([]);
    e.tx((db) => db.patch(id, { title: "t2" }));
    expect(deliver(e, "titles")).toEqual(new Map([[id, expect.objectContaining({ text: "t2" })]]));
    expect(JSON.stringify([...deliver(e, "titles").values()])).not.toContain("_e2ee");
    expect(externalClearOnly(s.manifest.tables.notes!, s.manifest.tables.notes!.indexes.find((i) => i.name === "semantic")!)).toBe(true);
    expect(externalClearOnly(s.manifest.tables.notes!, s.manifest.tables.notes!.indexes.find((i) => i.name === "titles")!)).toBe(false);
  });

  test("import over a document in clear with an encrypted one: finish() re-sends it, as a deletion (no plaintext left remotely)", () => {
    const e = fresh({ schema: s, tableStorage: "classic" });
    const id = e.tx((db) => db.insert("notes", { team: "a", title: "t", body: "plain text" }));
    const ct = e.run((db) => db.get(id))._creationTime;
    e.sql(`DELETE FROM "_ember_ext_outbox"`);
    e.engine.importer.begin({ tables: ["notes"] } as never);
    expect(e.engine.importer.documents("notes", [{ _id: id, _creationTime: ct, team: "a", title: "t", _e2ee: env("org:acme") }]).written).toBe(1);
    e.engine.importer.finish();
    while (!e.engine.backfillStep().done);
    expect(deliver(e, "semantic")).toEqual(new Map([[id, null]]));
    expect(deliver(e, "titles")).toEqual(new Map([[id, expect.objectContaining({ text: "t" })]]));
  });
});

// ------------------------------------------------------------------------------------------------ mutation({ e2ee })

describe("mutation({ e2ee: { table } })", () => {
  const send = mutationGeneric({
    e2ee: { table: "sealed", id: "id" },
    args: { id: v.id("sealed"), mailboxId: v.string(), folder: v.string(), subject: v.string(), body: v.string() },
    handler: (ctx: any, { id, ...doc }: any) => ctx.db.insert("sealed", doc, { id }),
  } as never);
  const note = mutationGeneric({
    e2ee: { table: "mixed" },
    args: { mailboxId: v.string(), folder: v.string(), subject: v.string(), body: v.string() },
    handler: (ctx: any, args: any) => ctx.db.insert("mixed", args),
  } as never);
  const functions = { m: { send, note, later: mutationGeneric({ handler: (ctx: any) => ctx.scheduler.runAfter(0, "m:send" as never, { id: "x", mailboxId: "mbx_1", folder: "in", subject: "s", body: "b" }) }) } };

  test("required table: arguments sealed in _e2ee only; in clear or mixed they are refused", () => {
    const e = fresh({ functions });
    const id = makeIdMicros("sealed", T0 * 1000, seededRandom(9));
    expect(e.engine.runMutation("m:send", { id, mailboxId: "mbx_1", folder: "in", _e2ee: env(), _bi_subject: BI }).value).toBe(id);
    expect(err(() => e.engine.runMutation("m:send", { id, mailboxId: "mbx_1", folder: "in", subject: "s", body: "b" })).message).toMatch(/e2ee: m:send writes sealed, which requires encrypted writes/);
    expect(err(() => e.engine.runMutation("m:send", { id, mailboxId: "mbx_1", folder: "in", subject: "s", _e2ee: env() })).message).toMatch(/plaintext fields not allowed alongside _e2ee \(subject\)/);
    expect(err(() => e.engine.runMutation("m:send", { id, mailboxId: "mbx_1", folder: "in", _e2ee: { __e2ee: 1 } })).message).toMatch(/not a valid E2eeEnvelope/);
    // Scheduling checks the same way.
    expect(err(() => e.engine.runMutation("m:later", {})).message).toMatch(/requires encrypted writes/);
  });

  test("optional table: either form", () => {
    const e = fresh({ functions });
    expect(e.engine.runMutation("m:note", { mailboxId: "mbx_1", folder: "in", subject: "s", body: "b" }).value).toMatch(/^mixed_/);
    expect(e.engine.runMutation("m:note", { mailboxId: "mbx_1", folder: "in", _e2ee: env() }).value).toMatch(/^mixed_/);
    expect(err(() => e.engine.runMutation("m:note", { mailboxId: "mbx_1", folder: "in", body: "b", _e2ee: env() })).message).toMatch(/plaintext fields not allowed/);
    expect(err(() => e.engine.runMutation("m:note", { mailboxId: "mbx_1", folder: "in" })).message).toMatch(/Invalid arguments for m:note: subject/);
  });

  test("definition checks", () => {
    expect(() => queryGeneric({ e2ee: { table: "sealed" }, handler: () => null } as never)).toThrow(/`e2ee` applies to mutations only/);
    expect(() => mutationGeneric({ e2ee: "sealed", handler: () => null } as never)).toThrow(/e2ee must be \{ table, id\? \}/);
    expect(() => mutationGeneric({ e2ee: { table: "sealed", id: "nope" }, handler: () => null } as never)).toThrow(/e2ee.id must name a required argument/);
    expect(() => internalMutationGeneric({ e2ee: { table: "sealed", id: "x" }, args: { x: v.id("plain") }, handler: () => null } as never)).toThrow(/an id of sealed/);
    const e = fresh({ functions: { m: { bad: mutationGeneric({ e2ee: { table: "plain" }, handler: () => null } as never) } } });
    expect(err(() => e.engine.runMutation("m:bad", {}))).toMatchObject({ code: "InvalidFunction", message: expect.stringMatching(/plain is not a table declared with \.e2ee\(\)/) });
  });
});

// ------------------------------------------------------------------------------------------------ migrations

describe("migrations", () => {
  const base = { mailboxId: v.string(), body: v.string() };
  const v1 = defineSchema({ tables: { m: defineTable(base).searchIndex("s", { searchField: "body" }) } });
  const optional = defineSchema({ tables: { m: defineTable(base).searchIndex("s", { searchField: "body" }).e2ee({ mode: "optional", scope, fields: ["body"] }) } });
  const required = defineSchema({ tables: { m: defineTable(base).e2ee({ mode: "required", scope, fields: ["body"] }) } });

  function boot(s: SchemaDefinition<any, any>) {
    const driver = createNodeSqliteDriver();
    const engine = createEngine({ schema: s, driver, now: () => T0 });
    engine.migrate();
    return { driver, engine };
  }
  const steps = (driver: ReturnType<typeof createNodeSqliteDriver>, s: SchemaDefinition<any, any>) => planMigration(driver, s.manifest, s.indexKinds, { compact: true });

  test("adding .e2ee({ mode: optional }) to a table with data adds _e2ee and re-creates the FTS index", () => {
    const { driver, engine } = boot(v1);
    engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.insert("m", { mailboxId: "mbx_1", body: "hello" }) }) as never, {});
    const plan = steps(driver, optional);
    expect(plan.ok).toBe(true);
    expect(plan.steps).toContainEqual(expect.objectContaining({ op: "addColumn", field: "_e2ee", sql: [`ALTER TABLE "m" ADD COLUMN "_e2ee" TEXT`] }));
    expect(plan.steps).toContainEqual(expect.objectContaining({ op: "createIndex", index: "s" }));
    // Running it keeps the document in clear searchable.
    const e2 = createEngine({ schema: optional, driver, now: () => T0 + 1 });
    e2.migrate();
    while (!e2.backfillStep().done);
    const found = e2.runQuery(queryGeneric({ handler: (ctx: any) => ctx.db.query("m").withSearchIndex("s", (q: any) => q.search("body", "hello")).collect() }) as never, {}).value as any[];
    expect(found).toHaveLength(1);
  });

  test("required over documents in clear is refused with their count; over encrypted documents only, it goes through", () => {
    // `body` optional and a document in clear without it: the only refusal left is the missing `_e2ee`.
    const loose = { mailboxId: v.string(), body: v.optional(v.string()) };
    const opt = defineSchema({ tables: { m: defineTable(loose).e2ee({ mode: "optional", scope, fields: ["body"] }) } });
    const req = defineSchema({ tables: { m: defineTable(loose).e2ee({ mode: "required", scope, fields: ["body"] }) } });
    const { driver, engine } = boot(opt);
    const ins = (doc: object) => engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.insert("m", doc) }) as never, {}).value as string;
    const a = ins({ mailboxId: "mbx_1" });
    ins({ mailboxId: "mbx_1", _e2ee: env() });
    const plan = steps(driver, req);
    expect(plan.ok).toBe(false);
    expect(plan.steps.filter((x) => x.op === "refuse")).toEqual([expect.objectContaining({ field: "_e2ee", reason: expect.stringMatching(/_e2ee becomes required but 1 document\(s\) do not have it/) })]);
    engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.replace(a, { mailboxId: "mbx_1", _e2ee: env() }) }) as never, {});
    expect(steps(driver, req).ok).toBe(true);
  });

  test("optional: a field that becomes encrypted while encrypted documents hold it in clear is refused (invariant at rest)", () => {
    const wide = { mailboxId: v.string(), body: v.string(), tag: v.optional(v.string()) };
    const before = defineSchema({ tables: { m: defineTable(wide).e2ee({ mode: "optional", scope, fields: ["body"] }) } });
    const after = defineSchema({ tables: { m: defineTable(wide).e2ee({ mode: "optional", scope, fields: ["body", "tag"] }) } });
    const { driver, engine } = boot(before);
    const ins = (doc: object) => engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.insert("m", doc) }) as never, {}).value as string;
    ins({ mailboxId: "mbx_1", body: "x", tag: "in clear, doc in clear" });
    expect(steps(driver, after).ok).toBe(true);
    const sealed = ins({ mailboxId: "mbx_1", tag: "in clear beside _e2ee", _e2ee: env() });
    const plan = steps(driver, after);
    expect(plan.ok).toBe(false);
    expect(plan.steps).toContainEqual(expect.objectContaining({ op: "refuse", field: "tag", reason: expect.stringMatching(/tag becomes encrypted but 1 encrypted document\(s\) hold it in clear/) }));
    engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.patch(sealed, { tag: undefined }) }) as never, {});
    expect(steps(driver, after).ok).toBe(true);
  });

  test("an aggregate that starts reading an encrypted field is recounted (documents in clear only)", () => {
    const doc = { mailboxId: v.string(), body: v.optional(v.string()), amount: v.optional(v.number()) };
    const before = defineSchema({ tables: { m: defineTable(doc).e2ee({ mode: "optional", scope, fields: ["body"] }).aggregate("total", { by: ["mailboxId"], sum: ["amount"] }) } });
    const after = defineSchema({ tables: { m: defineTable(doc).e2ee({ mode: "optional", scope, fields: ["body", "amount"] }).aggregate("total", { by: ["mailboxId"], sum: ["amount"] }) } });
    const { driver, engine } = boot(before);
    const ins = (d: object) => engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.insert("m", d) }) as never, {});
    ins({ mailboxId: "mbx_1", amount: 5, body: "x" });
    ins({ mailboxId: "mbx_1", _e2ee: env() });
    const plan = steps(driver, after);
    expect(plan.ok).toBe(true);
    expect(plan.steps).toContainEqual(expect.objectContaining({ op: "createIndex", index: "total", staged: true }));
    const e2 = createEngine({ schema: after, driver, now: () => T0 + 1 });
    e2.migrate();
    while (!e2.backfillStep().done);
    const agg = e2.runQuery(queryGeneric({ handler: (ctx: any) => ctx.db.aggregate("m", "total").get(["mbx_1"]) }) as never, {}).value;
    expect(agg).toMatchObject({ count: 1, sum: { amount: 5 } });
  });

  test("adding .e2ee({ mode: required }) to a table with documents in clear, or removing .e2ee() with encrypted ones, is refused", () => {
    const a = boot(v1);
    a.engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.insert("m", { mailboxId: "mbx_1", body: "x" }) }) as never, {});
    expect(steps(a.driver, required).ok).toBe(false);
    const b = boot(optional);
    b.engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.insert("m", { mailboxId: "mbx_1", _e2ee: env() }) }) as never, {});
    const plan = steps(b.driver, v1);
    expect(plan.ok).toBe(false);
    expect(plan.steps.filter((x) => x.op === "refuse").map((x) => (x as { reason: string }).reason)).toContainEqual(expect.stringMatching(/field _e2ee was removed but documents still have it/));
  });
});

// ------------------------------------------------------------------------------------------------ importer

describe("importer", () => {
  test("imports encrypted documents with the engine's checks", () => {
    const e = fresh();
    e.engine.importer.begin({ tables: ["sealed"] } as never);
    const id = makeIdMicros("sealed", T0 * 1000, seededRandom(4));
    const r = e.engine.importer.documents("sealed", [
      { _id: id, _creationTime: T0, mailboxId: "mbx_1", folder: "in", _e2ee: env() },
      { _id: makeIdMicros("sealed", T0 * 1000 + 1, seededRandom(5)), _creationTime: T0, mailboxId: "mbx_1", folder: "in", subject: "leak", _e2ee: env() },
      { _id: makeIdMicros("sealed", T0 * 1000 + 2, seededRandom(6)), _creationTime: T0, mailboxId: "mbx_1", folder: "in", subject: "s", body: "b" },
    ]);
    expect(r.written).toBe(1);
    expect(r.invalid.map((x) => x.message)).toEqual([expect.stringMatching(/plaintext fields not allowed/), expect.stringMatching(/requires encrypted writes/)]);
    expect(e.run((db) => db.get(id))).toMatchObject({ _e2ee: env() });
  });
});

// ------------------------------------------------------------------------------------------------ review round (PR #193)

describe("insert(table, doc, { id }): the caller picks _creationTime within a window", () => {
  const fixed = (o: { tableStorage?: "classic" | "compact"; maxIdAgeMs?: number } = {}) => {
    const driver = createNodeSqliteDriver();
    const engine = createEngine({ schema, driver, now: () => T0, random: seededRandom(3), ...o });
    engine.migrate();
    return (id: string) => engine.runMutation(mutationGeneric({ handler: (ctx: MutationCtx) => ctx.db.insert("plain" as never, { x: 1 } as never, { id } as never) as any }) as any, {}).value;
  };
  const at = (micros: number, seed = 1) => makeIdMicros("plain", micros, seededRandom(seed));

  test("ms vs µs at the borders: MAX_ID_SKEW_MS ahead and MAX_ID_AGE_MS behind are in, one µs past either is out", () => {
    expect(MAX_ID_AGE_MS).toBe(30 * 24 * 60 * 60 * 1000);
    expect(suppliedIdOutOfWindow((T0 + MAX_ID_SKEW_MS) * 1000, T0)).toBeUndefined();
    expect(suppliedIdOutOfWindow((T0 + MAX_ID_SKEW_MS) * 1000 + 1, T0)).toMatch(/in the future/);
    expect(suppliedIdOutOfWindow((T0 - MAX_ID_AGE_MS) * 1000, T0)).toBeUndefined();
    expect(suppliedIdOutOfWindow((T0 - MAX_ID_AGE_MS) * 1000 - 1, T0)).toMatch(/older than/);
    for (const tableStorage of ["compact", "classic"] as const) {
      const insert = fixed({ tableStorage });
      expect(insert(at((T0 + MAX_ID_SKEW_MS) * 1000, 1))).toMatch(/^plain_/);
      expect(err(() => insert(at((T0 + MAX_ID_SKEW_MS) * 1000 + 1, 2)))).toMatchObject({ code: "ValidationError", message: expect.stringMatching(/in the future/) });
      expect(insert(at((T0 - MAX_ID_AGE_MS) * 1000, 3))).toMatch(/^plain_/);
      expect(err(() => insert(at((T0 - MAX_ID_AGE_MS) * 1000 - 1, 4)))).toMatchObject({ code: "ValidationError", message: expect.stringMatching(/older than/) });
      // An id from 1970 (`_creationTime: 0`) never gets in.
      expect(err(() => insert(at(0, 5))).message).toMatch(/older than/);
    }
  });

  test("compact: a staged index's backfill covers a row at _rowid 0 (a zero-timestamp id, accepted with a large maxIdAgeMs)", () => {
    const tbl = { x: v.number() };
    const v1 = defineSchema({ tables: { plain: defineTable(tbl) } });
    const v2 = defineSchema({ tables: { plain: defineTable(tbl).index("by_x", ["x"]) } });
    const driver = createNodeSqliteDriver();
    const e1 = createEngine({ schema: v1, driver, now: () => T0, maxIdAgeMs: T0 + 1, tableStorage: "compact" });
    e1.migrate();
    const ins = (doc: object, id?: string) => e1.runMutation(mutationGeneric({ handler: (ctx: MutationCtx) => (ctx.db.insert as any)("plain", doc, id ? { id } : undefined) }) as any, {}).value as string;
    const zero = ins({ x: 0 }, at(0));
    ins({ x: 1 });
    expect(driver.exec(`SELECT "_rowid" AS r FROM "plain" ORDER BY "_rowid"`).rows[0]).toEqual({ r: 0 });
    const e2 = createEngine({ schema: v2, driver, now: () => T0 });
    e2.migrate();
    expect(driver.exec(`SELECT "cursor" FROM "_ember_indexes"`).rows).toEqual([{ cursor: -1 }]);
    while (!e2.backfillStep().done);
    const byX = e2.runQuery(queryGeneric({ handler: (ctx: any) => ctx.db.query("plain").withIndex("by_x", (q: any) => q.eq("x", 0)).collect() }) as never, {}).value as Array<{ _id: string }>;
    expect(byX.map((d) => d._id)).toEqual([zero]);
  });

  test("maxIdAgeMs is configurable", () => {
    const insert = fixed({ maxIdAgeMs: 1000 });
    expect(insert(at((T0 - 1000) * 1000, 1))).toMatch(/^plain_/);
    expect(err(() => insert(at((T0 - 1000) * 1000 - 1, 2))).message).toMatch(/older than 1s/);
    expect(() => createEngine({ schema, driver: createNodeSqliteDriver(), maxIdAgeMs: -1 })).toThrow(/maxIdAgeMs/);
  });

  test("compact: after a restart (no cached top) a past id does not hide a later row from the next generated insert", () => {
    const driver = createNodeSqliteDriver();
    const boot = (now: number) => {
      const engine = createEngine({ schema, driver, now: () => now, random: seededRandom(now) });
      engine.migrate();
      return (doc: object, id?: string) => engine.runMutation(mutationGeneric({ handler: (ctx: MutationCtx) => (ctx.db.insert as any)("plain", doc, id ? { id } : undefined) }) as any, {}).value as string;
    };
    // A row 5 ms ahead of the clock (inside MAX_ID_SKEW_MS).
    const ahead = boot(T0)({ x: 1 }, at((T0 + 5) * 1000, 1));
    // A new engine (cache empty): a past id, then an engine id at exactly the µs of the row ahead.
    const insert = boot(T0 + 5);
    insert({ x: 2 }, at((T0 - 1) * 1000, 2));
    const made = insert({ x: 3 });
    expect(made).not.toBe(ahead);
    expect(driver.exec(`SELECT count(*) AS n FROM "plain"`).rows[0]!.n).toBe(3);
  });
});

describe(".e2ee() definitions", () => {
  test("a custom scope field holds a string, a number or an int64; a missing key is refused even without schemaValidation", () => {
    const mk = (shape: any) => () => defineSchema({ tables: { m: defineTable({ owner: shape, body: v.string() }).e2ee({ mode: "optional", scope: { kind: "box", field: "owner" }, fields: ["body"] }) } });
    expect(mk(v.boolean())).toThrow(/scope field owner must hold strings, numbers or int64s, one kind only/);
    expect(mk(v.union(v.string(), v.null()))).toThrow(/scope field owner must hold/);
    // A union of kinds: "1", 1 and 1n are one key (`String()`), so two documents with different values would share it.
    for (const mixed of [v.union(v.string(), v.number()), v.union(v.number(), v.int64()), v.union(v.literal("1"), v.literal(1)), v.union(v.id("m"), v.number())]) {
      expect(mk(mixed)).toThrow(/one kind only .*"1" and 1 would share a scope/);
    }
    expect(mk(v.string())).not.toThrow();
    expect(mk(v.number())).not.toThrow();
    expect(mk(v.int64())).not.toThrow();
    expect(mk(v.union(v.literal("a"), v.literal("b"), v.string()))).not.toThrow();
    expect(mk(v.union(v.literal(1), v.literal(2)))).not.toThrow();
    // Number keys: NaN, ±Infinity and -0 (which `String()` makes "0") are not keys, even with schema validation on.
    const n = mk(v.number())();
    const en = createEngine({ schema: n, driver: createNodeSqliteDriver(), now: () => T0 });
    en.migrate();
    const insN = (doc: object) => () => en.runMutation(mutationGeneric({ handler: (ctx: MutationCtx) => (ctx.db.insert as any)("m", doc) }) as any, {});
    for (const [owner, key] of [[Number.NaN, "NaN"], [Number.POSITIVE_INFINITY, "Infinity"], [Number.NEGATIVE_INFINITY, "-Infinity"], [-0, "0"]] as const) {
      expect(insN({ owner, _e2ee: env(`box:${key}`) }), String(owner)).toThrow(/scope field owner of m must hold a string, a finite number \(not -0\) or a bigint/);
    }
    expect(insN({ owner: 0, _e2ee: env("box:0") })).not.toThrow();
    expect(insN({ owner: 1.5, _e2ee: env("box:1.5") })).not.toThrow();
    const s = mk(v.string())();
    const driver = createNodeSqliteDriver();
    const engine = createEngine({ schema: { ...s, manifest: { ...s.manifest, schemaValidation: false } } as never, driver, now: () => T0 });
    engine.migrate();
    const ins = (doc: object) => () => engine.runMutation(mutationGeneric({ handler: (ctx: MutationCtx) => (ctx.db.insert as any)("m", doc) }) as any, {});
    expect(ins({ _e2ee: env("box:anything") })).toThrow(/scope field owner of m must hold a string, a finite number \(not -0\) or a bigint/);
    expect(ins({ owner: null, _e2ee: env("box:null") })).toThrow(/scope field owner/);
    expect(ins({ owner: "b1", _e2ee: env("box:b2") })).toThrow(/_e2ee.scope must be box:<owner> \(box:b1\)/);
    expect(ins({ owner: "b1", _e2ee: env("box:b1") })).not.toThrow();
  });

  test("blind index names that differ only by case are refused (one SQLite column)", () => {
    const mk = (blindIndexes: object) => () => defineSchema({ tables: { m: defineTable(message).e2ee({ mode: "required", scope: "org", fields: ["subject", "body"], blindIndexes } as never) } });
    expect(mk({ Subject: { field: "subject" }, subject: { field: "body" } })).toThrow(/blind indexes Subject and subject differ only by case/);
    expect(mk({ subject: { field: "subject" }, body: { field: "body" } })).not.toThrow();
  });

  test("a _bi_ field gets its own TEXT column (layout), indexable", () => {
    const ddl = compileSchema(schema.manifest, schema.indexKinds, false).find((x) => x.startsWith(`CREATE TABLE "sealed"`))!;
    expect(ddl).toMatch(/"_bi_subject" TEXT[,)]/);
    expect(ddl).not.toMatch(/"_bi_subject" TEXT NOT NULL/);
  });
});

describe("mutation({ e2ee }) definitions checked against the table", () => {
  test("nothing to seal, or a middleware argument named like an encrypted field, is InvalidFunction before any call runs", () => {
    const noSeal = mutationGeneric({ e2ee: { table: "sealed" }, args: { mailboxId: v.string() }, handler: () => null } as never);
    const withMw = (mutationGeneric as any).use({ args: { subject: v.string() }, handler: (_ctx: unknown, a: { subject: string }) => void a.subject.trim() });
    const viaMw = withMw({ e2ee: { table: "sealed" }, args: { body: v.string(), mailboxId: v.string(), folder: v.string() }, handler: () => null });
    expect(viaMw.e2ee).toEqual({ table: "sealed", middlewareArgs: ["subject"] });
    const e = fresh({ functions: { m: { noSeal, viaMw } } });
    expect(err(() => e.engine.runMutation("m:noSeal", { mailboxId: "mbx_1", _e2ee: env() }))).toMatchObject({ code: "InvalidFunction", message: expect.stringMatching(/no argument is named like an encrypted field/) });
    expect(err(() => e.engine.runMutation("m:viaMw", { mailboxId: "mbx_1", folder: "in", _e2ee: env() }))).toMatchObject({ code: "InvalidFunction", message: expect.stringMatching(/middleware argument \(subject\)/) });
  });

  test("e2ee.id names a v.id(table) argument, never a plain string", () => {
    expect(() => mutationGeneric({ e2ee: { table: "sealed", id: "id" }, args: { id: v.string() }, handler: () => null } as never)).toThrow(/e2ee.id must name a required argument holding an id of sealed/);
    expect(() => mutationGeneric({ e2ee: { table: "sealed", id: "id" }, args: { id: v.id("sealed") }, handler: () => null } as never)).not.toThrow();
  });

  test("an e2ee.id argument that is also an encrypted field is InvalidFunction (engine and runLocalMutation): a sealed call would drop it", () => {
    const s = defineSchema({ tables: { m: defineTable({ mailboxId: v.string(), parent: v.id("m"), body: v.string() }).e2ee({ mode: "required", scope, fields: ["parent", "body"] }) } });
    const bad = mutationGeneric({ e2ee: { table: "m", id: "parent" }, args: { parent: v.id("m"), body: v.string(), mailboxId: v.string() }, handler: () => null } as never);
    const ok = mutationGeneric({ e2ee: { table: "m" }, args: { parent: v.id("m"), body: v.string(), mailboxId: v.string() }, handler: () => null } as never);
    const e = fresh({ schema: s, functions: { f: { bad, ok } } });
    const re = /e2ee\.id \(parent\) is an encrypted field of the table/;
    expect(err(() => e.engine.runMutation("f:bad", { mailboxId: "mbx_1", _e2ee: env() }))).toMatchObject({ code: "InvalidFunction", message: expect.stringMatching(re) });
    expect(e.engine.runMutation("f:ok", { mailboxId: "mbx_1", _e2ee: env() }).value).toBeNull();
    const reader = overlayReader({ scan: () => [], get: () => null } as never, s);
    expect(err(() => runLocalMutation(bad as never, { mailboxId: "mbx_1", _e2ee: env() }, { schema: s, reader, now: T0 }))).toMatchObject({ code: "InvalidFunction", message: expect.stringMatching(re) });
  });
});

describe("planner: .e2ee() changes over encrypted documents are refused with their count (S1)", () => {
  const files = { mailboxId: v.string(), subject: v.string(), body: v.optional(v.string()), attachments: v.optional(v.array(v.file())) };
  const tbl = (doc: object, cfg: object) => defineSchema({ tables: { m: defineTable(doc as never).e2ee(cfg as never) } });
  const base = { mode: "required", scope, fields: ["subject", "body", "attachments"] } as const;
  function boot(s: SchemaDefinition<any, any>) {
    const driver = createNodeSqliteDriver();
    const engine = createEngine({ schema: s, driver, now: () => T0, storage: { shard: () => "org:acme" } });
    engine.migrate();
    const ins = (doc: object) => engine.runMutation(mutationGeneric({ handler: (ctx: MutationCtx) => (ctx.db.insert as any)("m", doc) }) as any, {}).value as string;
    return { driver, ins, store: FileStore.ofDriver(driver, { shard: () => "org:acme" }) };
  }
  const plan = (driver: ReturnType<typeof createNodeSqliteDriver>, s: SchemaDefinition<any, any>) => planMigration(driver, s.manifest, s.indexKinds, { compact: true });
  const refusals = (p: ReturnType<typeof plan>) => p.steps.filter((x) => x.op === "refuse") as Array<{ e2ee?: string; field?: string; reason: string }>;
  const cases: Array<[string, SchemaDefinition<any, any>, SchemaDefinition<any, any>, RegExp, string]> = [
    ["(a) an encrypted field removed from the schema", tbl(files, base), tbl({ mailboxId: files.mailboxId, subject: files.subject, attachments: files.attachments }, { ...base, fields: ["subject", "attachments"] }), /encrypted field body is removed from the schema but 1 encrypted document/, "field"],
    ["(b) a field leaving the encrypted set", tbl(files, base), tbl(files, { ...base, fields: ["subject", "attachments"] }), /field body leaves \.e2ee\(\) \(it would be in clear\) but 1 encrypted document/, "downgrade"],
    ["(d) the scope changing", tbl(files, base), tbl(files, { ...base, scope: "org" }), /\.e2ee\(\{ scope \}\) changes but 1 encrypted document/, "scope"],
    [
      "(d) a mode dropped from wkms",
      tbl(files, { ...base, wkms: ["scope-aes-gcm", "hpke-x25519"] }),
      tbl(files, base),
      /drops hpke-x25519 but 1 encrypted document\(s\) are sealed with it/,
      "wkm",
    ],
  ];
  test.each(cases)("%s", (_name, before, after, re, kind) => {
    const empty = boot(before);
    expect(plan(empty.driver, after).ok).toBe(true);
    const b = boot(before);
    // Documents of another mode / scope than the one dropped do not count.
    const wkm = kind === "wkm" ? "hpke-x25519" : "scope-aes-gcm";
    if (kind === "wkm") {
      // Only the retained mode's documents: nothing to refuse. Beside an HPKE one: the count is the HPKE ones alone.
      const kept = boot(before);
      kept.ins({ mailboxId: "mbx_1", _e2ee: env() });
      expect(plan(kept.driver, after).ok).toBe(true);
      b.ins({ mailboxId: "mbx_1", _e2ee: env() });
    }
    b.ins({ mailboxId: "mbx_1", _e2ee: env("mailbox:mbx_1", { wkm }) });
    const p = plan(b.driver, after);
    expect(p.ok).toBe(false);
    expect(refusals(p)).toContainEqual(expect.objectContaining({ e2ee: kind, reason: expect.stringMatching(re) }));
  });

  // The payload's contract (§7.1): what old envelopes hold must stay valid once decrypted, and old `_bi_*` must match.
  const BI = "A".repeat(22);
  const contract: Array<[string, SchemaDefinition<any, any>, SchemaDefinition<any, any>, RegExp, string, object?]> = [
    ["an encrypted field changing type", tbl(files, base), tbl({ ...files, subject: v.number() }, base), /encrypted field subject changes type .* 1 encrypted document/, "field"],
    ["an encrypted field becoming required", tbl(files, base), tbl({ ...files, body: v.string() }, base), /encrypted field body becomes required .* 1 encrypted document/, "field"],
    [
      "a new required encrypted field (exclude)",
      tbl(files, { mode: "required", scope, exclude: ["mailboxId"] }),
      tbl({ ...files, extra: v.string() }, { mode: "required", scope, exclude: ["mailboxId"] }),
      /field extra becomes a required encrypted field .* 1 encrypted document/,
      "field",
    ],
    ["a field in clear becoming a required encrypted one", tbl({ ...files, tag: v.optional(v.string()) }, base), tbl({ ...files, tag: v.string() }, { ...base, fields: [...base.fields, "tag"] }), /field tag becomes a required encrypted field/, "field"],
    [
      "a blind index changing its normalization",
      tbl(files, { ...base, blindIndexes: { s: { field: "subject" } } }),
      tbl(files, { ...base, blindIndexes: { s: { field: "subject", normalize: "lowercase" } } }),
      /blind index s changes .* 1 document\(s\) hold a _bi_s/,
      "blindIndex",
      { _bi_s: BI },
    ],
    [
      "a blind index changing its field",
      tbl(files, { ...base, blindIndexes: { s: { field: "subject" } } }),
      tbl(files, { ...base, blindIndexes: { s: { field: "body" } } }),
      /blind index s changes .* 1 document\(s\) hold a _bi_s/,
      "blindIndex",
      { _bi_s: BI },
    ],
  ];
  test.each(contract)("the payload's contract: %s is refused with encrypted documents, accepted without", (_name, before, after, re, kind, extra) => {
    expect(plan(boot(before).driver, after).ok).toBe(true);
    const b = boot(before);
    b.ins({ mailboxId: "mbx_1", _e2ee: env(), ...extra });
    const p = plan(b.driver, after);
    expect(p.ok).toBe(false);
    expect(refusals(p)).toContainEqual(expect.objectContaining({ e2ee: kind, reason: expect.stringMatching(re) }));
  });

  test("the payload's contract: a new optional encrypted field, relaxing to optional and widening are accepted with encrypted documents", () => {
    const b = boot(tbl(files, { ...base, blindIndexes: { s: { field: "subject" } } }));
    b.ins({ mailboxId: "mbx_1", _e2ee: env() });
    const ok = (doc: object, cfg: object) => expect(plan(b.driver, tbl(doc, cfg))).toMatchObject({ ok: true });
    ok({ ...files, extra: v.optional(v.string()) }, { ...base, fields: [...base.fields, "extra"], blindIndexes: { s: { field: "subject" } } });
    ok({ ...files, subject: v.optional(v.string()) }, { ...base, blindIndexes: { s: { field: "subject" } } });
    ok({ ...files, body: v.optional(v.union(v.string(), v.number())) }, { ...base, blindIndexes: { s: { field: "subject" } } });
    // A blind index changing with no document holding its column: nothing computed the old way.
    ok(files, { ...base, blindIndexes: { s: { field: "subject", normalize: "lowercase" } } });
  });

  test("(c) the last file field going while an encrypted document references files", () => {
    const before = tbl(files, base);
    const after = tbl({ mailboxId: files.mailboxId, subject: files.subject, body: files.body }, { ...base, fields: ["subject", "body"] });
    const b = boot(before);
    const f = b.store.register({ sha256: "a".repeat(64), size: 1, contentType: null, etag: null }, T0).id;
    b.ins({ mailboxId: "mbx_1", _e2ee: env() });
    // No document with `_e2ee.files`: only the removed field's own refusal (it may be in the payload).
    expect(refusals(plan(b.driver, after)).map((r) => r.e2ee)).toEqual(["field"]);
    b.ins({ mailboxId: "mbx_1", _e2ee: env("mailbox:mbx_1", { files: [f] as never }) });
    expect(refusals(plan(b.driver, after))).toContainEqual(expect.objectContaining({ e2ee: "files", reason: expect.stringMatching(/last file field goes but 1 encrypted document\(s\) reference files/) }));
  });
});

describe("runLocalMutation (offline) matches the engine", () => {
  const EMPTY = { scan: () => [], get: () => null };
  const local = (handler: (ctx: any) => unknown, o: { now?: number; maxIdAgeMs?: number } = {}) => {
    const reader = overlayReader(EMPTY as never, schema);
    return { reader, run: () => runLocalMutation(mutationGeneric({ handler: handler as never }) as never, {}, { schema, reader, now: T0, ...o }) };
  };
  const at = (micros: number, seed = 1) => makeIdMicros("plain", micros, seededRandom(seed));

  test("insert({ id }) takes the engine's window: MAX_ID_SKEW_MS ahead, maxIdAgeMs behind", () => {
    expect(local((ctx) => ctx.db.insert("plain", { x: 1 }, { id: at((T0 + MAX_ID_SKEW_MS) * 1000) })).run().value).toMatch(/^plain_/);
    expect(() => local((ctx) => ctx.db.insert("plain", { x: 1 }, { id: at((T0 + MAX_ID_SKEW_MS) * 1000 + 1) })).run()).toThrow(/in the future/);
    expect(local((ctx) => ctx.db.insert("plain", { x: 1 }, { id: at((T0 - MAX_ID_AGE_MS) * 1000) })).run().value).toMatch(/^plain_/);
    expect(() => local((ctx) => ctx.db.insert("plain", { x: 1 }, { id: at((T0 - MAX_ID_AGE_MS) * 1000 - 1) })).run()).toThrow(/older than/);
    expect(() => local((ctx) => ctx.db.insert("plain", { x: 1 }, { id: at((T0 - 2000) * 1000) }), { maxIdAgeMs: 1000 }).run()).toThrow(/older than 1s/);
  });

  test("maxIdAgeMs is checked as the engine checks it", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, "1000"]) {
      expect(() => local((ctx) => ctx.db.insert("plain", { x: 1 }), { maxIdAgeMs: bad as number }).run()).toThrow(/maxIdAgeMs is a finite number of ms >= 0/);
    }
    expect(local((ctx) => ctx.db.insert("plain", { x: 1 }), { maxIdAgeMs: 0 }).run().value).toMatch(/^plain_/);
  });

  test("insert({ id }): another id in the same µs is DocumentExists (the conservative slot rule), before and after the callback", () => {
    const us = T0 * 1000;
    // Neighbouring µs are free; the same µs under another id is not.
    expect(local((ctx) => [ctx.db.insert("plain", { x: 1 }, { id: at(us, 1) }), ctx.db.insert("plain", { x: 2 }, { id: at(us + 1, 2) }), ctx.db.insert("plain", { x: 3 }, { id: at(us - 1, 3) })]).run().value).toHaveLength(3);
    expect(err(() => local((ctx) => [ctx.db.insert("plain", { x: 1 }, { id: at(us, 1) }), ctx.db.insert("plain", { x: 2 }, { id: at(us, 2) })]).run())).toMatchObject({ code: "DocumentExists", message: expect.stringMatching(/holds the µs of/) });
    // A generated id in that µs (inserted first, at `now`) holds it too.
    expect(err(() => local((ctx) => [ctx.db.insert("plain", { x: 1 }), ctx.db.insert("plain", { x: 2 }, { id: at(us, 2) })]).run()).code).toBe("DocumentExists");
    // The callback takes the slot under another id: re-checked after it, and its own insert is undone.
    const out = local((ctx) => {
      try {
        ctx.db.insert("plain", () => (ctx.db.insert("plain", { x: 7 }, { id: at(us, 9) }), { x: 1 }), { id: at(us, 1) });
      } catch (e) {
        expect((e as EmberError).code).toBe("DocumentExists");
      }
      return null;
    }).run();
    expect(out.changes).toEqual([]);
  });

  test("insert({ id }, callback): a refused parent undoes the callback's writes even when caught; the id is re-checked after it", () => {
    const id = at(T0 * 1000);
    const out = local((ctx) => {
      const kept = ctx.db.insert("plain", { x: 0 });
      try {
        ctx.db.insert("plain", () => (ctx.db.insert("plain", { x: 99 }), ctx.scheduler.runAfter(0, "m:noop", {}), { x: "bad" }), { id });
      } catch {
        // swallowed
      }
      // The callback takes the id itself: DocumentExists, and its own insert is undone with it.
      try {
        ctx.db.insert("plain", (i: string) => (ctx.db.insert("plain", { x: 7 }, { id: i }), { x: 1 }), { id });
      } catch (e) {
        expect((e as EmberError).code).toBe("DocumentExists");
      }
      return kept;
    }).run();
    expect(out.changes.map((c) => c.after?.x)).toEqual([0]);
    expect(out.jobs).toEqual([]);
  });

  test("patch refuses dropping _e2ee; insert and replace never take the patch rule", () => {
    const { run } = local((ctx) => {
      const id = ctx.db.insert("mixed", { mailboxId: "mbx_1", folder: "in", _e2ee: env() });
      expect(() => ctx.db.patch(id, { _e2ee: undefined, subject: "s", body: "b" })).toThrow(/a patch cannot remove _e2ee/);
      // A replace with the whole document in clear decrypts it (`_e2ee: undefined` is just absent there).
      ctx.db.replace(id, { mailboxId: "mbx_1", folder: "in", subject: "s", body: "b", _e2ee: undefined });
      return ctx.db.get(id);
    });
    expect(run().value).toMatchObject({ subject: "s", body: "b" });
  });
});

describe("the client manifest's queries (PR 5 re-check)", () => {
  test("returnTables lists every table of an `_id` union (printed and as a shape)", () => {
    expect(returnTables(undefined, '{ _id: Id<"b"> | Id<"a">; body: string }[]')).toEqual(["a", "b"]);
    expect(returnTables(undefined, '{ _id: Id<"a" | "b">; body: string }')).toEqual(["a", "b"]);
    expect(returnTables(undefined, '{ x: Doc<"c" | "d">; y: Id<"not-an-_id"> }')).toEqual(["c", "d"]);
    expect(returnTables(v.object({ _id: v.union(v.id("a"), v.id("b")) }).shape)).toEqual(["a", "b"]);
  });

  test("a query lists every .e2ee() table it returns when one is required (an optional one is exempt only where listed)", () => {
    const doc = v.object({ body: v.string() }).shape;
    const tables = {
      req: { idPrefix: "r", document: doc, e2ee: { mode: "required", scope: "org", fields: ["body"], wkms: ["scope-aes-gcm"] } },
      opt: { idPrefix: "o", document: doc, e2ee: { mode: "optional", scope: "org", fields: ["body"], wkms: ["scope-aes-gcm"] } },
      plain: { idPrefix: "p", document: doc },
    } as unknown as Parameters<typeof e2eeClientManifest>[0];
    const m = e2eeClientManifest(tables, [], { both: ["req", "opt", "plain"], onlyOpt: ["opt"], onlyReq: ["req"] });
    expect(m.queries).toEqual({ both: ["opt", "req"], onlyReq: ["req"] });
    // PR 6: the query where a forged "req" document cannot be told from an "opt" one in clear (codegen warns).
    expect(e2eeQueryOverlaps(m)).toEqual([{ query: "both", field: "body", optional: "opt", required: "req" }]);
  });

  test("PR 6: a table's blind indexes reach the client manifest (only when declared)", () => {
    const doc = v.object({ email: v.string(), body: v.string() }).shape;
    const tables = {
      a: { idPrefix: "a", document: doc, e2ee: { mode: "required", scope: "org", fields: ["email", "body"], wkms: ["scope-aes-gcm"], blindIndexes: { email: { field: "email", normalize: "email" } } } },
      b: { idPrefix: "b", document: doc, e2ee: { mode: "required", scope: "org", fields: ["email"], wkms: ["scope-aes-gcm"] } },
    } as unknown as Parameters<typeof e2eeClientManifest>[0];
    const m = e2eeClientManifest(tables, []);
    expect(m.tables.a!.blindIndexes).toEqual({ email: { field: "email", normalize: "email" } });
    expect(m.tables.b).not.toHaveProperty("blindIndexes");
    expect(e2eeQueryOverlaps(m)).toEqual([]);
  });
});
