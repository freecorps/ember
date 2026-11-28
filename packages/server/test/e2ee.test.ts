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
  FileStore,
  internalMutationGeneric,
  makeIdMicros,
  mutationGeneric,
  outboxFetch,
  queryGeneric,
  seededRandom,
  v,
  type E2eeEnvelope,
  type EmberError,
  type MutationCtx,
  type QueryCtx,
  type SchemaDefinition,
} from "../src/index.ts";
import { planMigration } from "../src/migrate.ts";
import { MAX_ID_SKEW_MS } from "../src/ids.ts";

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
      expect(err(() => e.tx((db) => db.insert("sealed", { mailboxId: "mbx_1", folder: "other", _e2ee: env() }, { id })))).toMatchObject({ code: "DocumentExists" });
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
    expect(err(() => e.tx((db) => db.insert("plain", { x: 2 }, { id: b })))).toMatchObject({ code: "DocumentExists" });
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
    const { driver, engine } = boot(optional);
    const ins = (doc: object) => engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.insert("m", doc) }) as never, {}).value as string;
    const a = ins({ mailboxId: "mbx_1", body: "hello" });
    ins({ mailboxId: "mbx_1", _e2ee: env() });
    const plan = steps(driver, required);
    expect(plan.ok).toBe(false);
    expect(plan.steps.find((x) => x.op === "refuse")!.reason).toMatch(/_e2ee becomes required but 1 document\(s\) do not have it|field body was removed but documents still have it/);
    engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.replace(a, { mailboxId: "mbx_1", _e2ee: env() }) }) as never, {});
    expect(steps(driver, required).ok).toBe(true);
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
