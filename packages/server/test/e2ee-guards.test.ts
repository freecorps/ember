// The deploy guards of `.e2ee()` (docs/design/e2ee.md §7.1, PR 7): "required" -> "optional" over encrypted documents
// is a downgrade (`E2eeDowngradeError`), and the planner's `.e2ee()` refusals are relaxed only by the deploy's
// explicit flags (`PlanOptions.e2eeAllow`: `--allow-e2ee-migration`, `--allow-e2ee-downgrade`), as the matrix of
// `E2EE_RELAXED_BY` says. The engine applies an allowance only to the schema version it was given for.

import { describe, expect, test } from "vitest";
import type { GenericValidator } from "@freecorps/ember-values";
import { createNodeSqliteDriver } from "../src/testing.ts";
import { createEngine, defineSchema, FileStore, defineTable, mutationGeneric, v, type E2eeEnvelope, type MutationCtx, type SchemaDefinition } from "../src/index.ts";
import { E2EE_PLANNER_VERSION, E2EE_RELAXED_BY, formatE2eeAllow, isE2eeArmToken, parseE2eeAllow, planMigration, type E2eeAllow, type MigrationStep } from "../src/migrate.ts";

const T0 = 1_700_000_000_000;
const scope = { kind: "mailbox", field: "mailboxId" } as const;
const env = (o: Partial<E2eeEnvelope> = {}): E2eeEnvelope => ({
  __e2ee: 1,
  alg: "aes-256-gcm",
  scope: "mailbox:mbx_1",
  epoch: 0,
  wk: new Uint8Array(80).fill(1),
  wkm: "scope-aes-gcm",
  iv: new Uint8Array(12).fill(2),
  ct: new Uint8Array(40).fill(3),
  kc: new Uint8Array(32).fill(4),
  ...o,
});

const doc = { mailboxId: v.string(), subject: v.string(), body: v.optional(v.string()), attachments: v.optional(v.array(v.file())) };
const tbl = (d: object, cfg: object | null) => defineSchema({ tables: { m: cfg ? defineTable(d as never).e2ee(cfg as never) : defineTable(d as never) } });
const base = { mode: "required", scope, fields: ["subject", "body", "attachments"] } as const;

function boot(s: SchemaDefinition<any, any>, table = "m") {
  const driver = createNodeSqliteDriver();
  const engine = createEngine({ schema: s, driver, now: () => T0, storage: { shard: () => "org:acme" } });
  engine.migrate();
  const ins = (d: object) => engine.runMutation(mutationGeneric({ handler: (ctx: MutationCtx) => (ctx.db.insert as any)(table, d) }) as any, {}).value as string;
  const file = () => FileStore.ofDriver(driver, { shard: () => "org:acme" }).register({ sha256: "a".repeat(64), size: 1, contentType: null, etag: null }, T0).id;
  return { driver, ins, file };
}
const plan = (driver: ReturnType<typeof createNodeSqliteDriver>, s: SchemaDefinition<any, any>, e2eeAllow?: E2eeAllow) => planMigration(driver, s.manifest, s.indexKinds, { compact: true, ...(e2eeAllow ? { e2eeAllow } : {}) });
/** The same table with its body as a `v.blob()`, and a document whose envelope names the sealed body beside it (slice 5 of #244). */
const bodyDoc = { ...doc, body: v.optional(v.blob()) };
/** Without the table `m`: its rows stay. */
const tbl2 = () => defineSchema({ tables: { other: defineTable({ a: v.string() }) } });
const FID = new Uint8Array(16).fill(7);
const sealedBody = () => {
  const bytes = new Uint8Array(68 + 5 + 16);
  bytes.set(new TextEncoder().encode("EMBERF2\0"));
  bytes.set(FID, 8);
  const view = new DataView(bytes.buffer);
  view.setUint32(24, 1 << 20);
  view.setUint32(32, 5);
  return { mailboxId: "mbx_1", _e2ee: env({ bodies: { body: Buffer.from(FID).toString("base64url") } }), body: bytes };
};
const refusals = (steps: MigrationStep[]) => steps.filter((x) => x.op === "refuse") as Array<Extract<MigrationStep, { op: "refuse" }>>;

describe("E2eeDowngradeError: required -> optional over encrypted documents (§7.1)", () => {
  const before = tbl(doc, base);
  const after = tbl(doc, { ...base, mode: "optional" });

  test("refused with the count; accepted without encrypted documents", () => {
    expect(plan(boot(before).driver, after).ok).toBe(true);
    const b = boot(before);
    b.ins({ mailboxId: "mbx_1", _e2ee: env() });
    b.ins({ mailboxId: "mbx_1", _e2ee: env() });
    const p = plan(b.driver, after);
    expect(p.ok).toBe(false);
    expect(refusals(p.steps)).toEqual([expect.objectContaining({ table: "m", field: "_e2ee", e2ee: "downgrade", reason: expect.stringMatching(/^E2eeDowngradeError: .*"required" -> "optional" but 2 encrypted document\(s\).*--allow-e2ee-downgrade/) })]);
  });

  test("--allow-e2ee-migration does not relax it; --allow-e2ee-downgrade does (kept in the plan as a noop)", () => {
    const b = boot(before);
    b.ins({ mailboxId: "mbx_1", _e2ee: env() });
    expect(plan(b.driver, after, { migration: true }).ok).toBe(false);
    const p = plan(b.driver, after, { downgrade: true });
    expect(p.ok).toBe(true);
    expect(p.steps).toContainEqual(expect.objectContaining({ op: "noop", e2ee: "downgrade", reason: expect.stringMatching(/^allowed by --allow-e2ee-downgrade: E2eeDowngradeError/) }));
    // The optional table's columns for the encrypted fields come with it.
    expect(p.steps).toContainEqual(expect.objectContaining({ op: "addColumn", field: "subject" }));
  });

  // The flag lifts the `.e2ee()` refusal only: what the same deploy does to a field in clear is checked all the same.
  test("--allow-e2ee-downgrade does not hide another change that would lose a file reference: both are told", () => {
    const clear = (note: GenericValidator) => ({ mailboxId: v.string(), subject: v.string(), note: v.optional(note), cover: v.optional(v.file()) });
    const cfg = { mode: "required", scope, fields: ["subject"] } as const;
    const b = boot(tbl(clear(v.string()), cfg));
    const file = b.file();
    b.ins({ mailboxId: "mbx_1", _e2ee: env(), cover: file });
    b.ins({ mailboxId: "mbx_1", _e2ee: env(), note: file });
    const next = tbl(clear(v.union(v.string(), v.file())), { ...cfg, mode: "optional" });
    const refs = expect.objectContaining({ field: "note", reason: expect.stringMatching(/^1 document\(s\) hold text in note that is a v\.file\(\) reference/) });
    const p = plan(b.driver, next, { downgrade: true });
    expect(p.ok).toBe(false);
    expect(refusals(p.steps)).toEqual([refs]);
    expect(refusals(plan(b.driver, next).steps)).toEqual([expect.objectContaining({ e2ee: "downgrade" }), refs]);
  });
});

describe("the flag matrix (E2EE_RELAXED_BY)", () => {
  type Case = [name: string, kind: string, before: SchemaDefinition<any, any>, after: SchemaDefinition<any, any>, row: object | ((file: () => string) => object)];
  const sealed = { mailboxId: "mbx_1", _e2ee: env() };
  const cases: Case[] = [
    // Leaving `.e2ee()` but staying in the document: it would be in clear, a downgrade (not a payload change).
    ["a field leaving the encrypted set", "downgrade", tbl(doc, base), tbl(doc, { ...base, fields: ["subject", "attachments"] }), sealed],
    ["an encrypted field removed from the schema", "field", tbl(doc, base), tbl({ mailboxId: doc.mailboxId, subject: doc.subject, attachments: doc.attachments }, { ...base, fields: ["subject", "attachments"] }), sealed],
    ["an encrypted field changing type", "field", tbl(doc, base), tbl({ ...doc, subject: v.number() }, base), sealed],
    ["the scope changing", "scope", tbl(doc, base), tbl(doc, { ...base, scope: "org" }), sealed],
    ["the last file field going", "files", tbl(doc, base), tbl({ mailboxId: doc.mailboxId, subject: doc.subject, body: doc.body }, { ...base, fields: ["subject", "body"] }), (file: () => string) => ({ mailboxId: "mbx_1", _e2ee: env({ files: [file() as never] }) })],
    ["a blind index changing", "blindIndex", tbl(doc, { ...base, blindIndexes: { s: { field: "subject" } } }), tbl(doc, { ...base, blindIndexes: { s: { field: "subject", normalize: "lowercase" } } }), { ...sealed, _bi_s: "A".repeat(22) }],
    ["a mode dropped from wkms", "wkm", tbl(doc, { ...base, wkms: ["scope-aes-gcm", "hpke-x25519"] }), tbl(doc, base), { mailboxId: "mbx_1", _e2ee: env({ wkm: "hpke-x25519", wk: new Uint8Array(80).fill(9) }) }],
    ["required -> optional", "downgrade", tbl(doc, base), tbl(doc, { ...base, mode: "optional" }), sealed],
    ["optional -> required with documents in clear", "encrypt", tbl(doc, { ...base, mode: "optional" }), tbl(doc, base), { mailboxId: "mbx_1", subject: "in clear" }],
    ["a sealed body's field leaving the encrypted set", "bodies", tbl(bodyDoc, base), tbl(bodyDoc, { ...base, fields: ["subject", "attachments"] }), sealedBody],
    ["a sealed body's field removed from the schema", "bodies", tbl(bodyDoc, base), tbl({ mailboxId: doc.mailboxId, subject: doc.subject, attachments: doc.attachments }, { ...base, fields: ["subject", "attachments"] }), sealedBody],
    ["a sealed body's field becoming a string", "bodies", tbl(bodyDoc, base), tbl(doc, base), sealedBody],
    [".e2ee() removed from a table with a sealed body", "remove", tbl(bodyDoc, { ...base, mode: "optional" }), tbl(bodyDoc, null), sealedBody],
    [".e2ee() removed with encrypted documents", "remove", tbl(doc, { ...base, mode: "optional" }), tbl(doc, null), sealed],
  ];
  const flags: Array<[string, E2eeAllow | undefined]> = [
    ["no flag", undefined],
    ["--allow-e2ee-migration", { migration: true }],
    ["--allow-e2ee-downgrade", { downgrade: true }],
    ["both", { migration: true, downgrade: true }],
  ];

  test.each(cases)("%s (%s)", (_name, kind, before, after, row) => {
    const b = boot(before);
    b.ins(typeof row === "function" ? row(b.file) : row);
    // Without a flag: this refusal (beside the case's others), so each flag is judged on every refusal of the plan.
    const bare = refusals(plan(b.driver, after).steps);
    expect(bare.map((r) => r.e2ee)).toContain(kind);
    for (const [flag, allow] of flags) {
      const p = plan(b.driver, after, allow);
      const flagOf = (r: { e2ee?: string }) => (r.e2ee ? E2EE_RELAXED_BY[r.e2ee as keyof typeof E2EE_RELAXED_BY] : null);
      const isRelaxed = (r: { e2ee?: string }) => !!flagOf(r) && !!allow?.[flagOf(r)!];
      const kept = bare.filter((r) => !isRelaxed(r));
      expect([flag, p.ok]).toEqual([flag, kept.length === 0]);
      // Exactly the refusals no flag relaxes survive, unchanged; when none does, each relaxed one is kept once as a
      // noop naming it (a refused plan lists its refusals only).
      expect(refusals(p.steps)).toEqual(kept);
      const noops = p.steps.filter((x) => x.op === "noop" && x.e2ee) as Array<{ e2ee: string; reason: string }>;
      expect(noops.map((x) => x.e2ee).sort()).toEqual(kept.length ? [] : bare.filter(isRelaxed).map((r) => r.e2ee!).sort());
      for (const x of noops) expect(x.reason).toMatch(new RegExp(`^allowed by --allow-e2ee-${flagOf(x)}: `));
      // No DDL step twice (a relaxed `_e2ee` refusal and the generic field rules never both emit one).
      const ddl = p.steps.filter((x) => "sql" in x).map((x) => JSON.stringify(x));
      expect(new Set(ddl).size).toBe(ddl.length);
    }
  });

  test("`bodies` counts the envelopes that name the field, also of a table that was dropped and added again; without one, the other refusals only", () => {
    const next = tbl(bodyDoc, { ...base, fields: ["subject", "attachments"] });
    const b = boot(tbl(bodyDoc, base));
    b.ins(sealed);
    const kinds = () => refusals(plan(b.driver, next).steps).map((r) => r.e2ee);
    expect(kinds()).toEqual(["downgrade"]);
    b.ins(sealedBody());
    expect(refusals(plan(b.driver, next).steps)[1]).toMatchObject({ field: "body", e2ee: "bodies", reason: expect.stringContaining("1 encrypted document(s) have a sealed body in it") });
    // The engine at boot, too, whatever the deploy allowed.
    const boots = createEngine({ schema: next, driver: b.driver, now: () => T0, e2eeAllow: { migration: true, downgrade: true, version: next.manifest.version } });
    expect(() => boots.migrate()).toThrow(/sealed body/);
    createEngine({ schema: tbl2(), driver: b.driver, now: () => T0 }).migrate();
    expect(kinds()).toEqual(["bodies"]);
  });

  test("the relaxing flag of each refusal; encrypt, remove, scope, files and bodies are never relaxed", () => {
    expect(E2EE_RELAXED_BY).toEqual({ field: "migration", scope: null, files: null, blindIndex: "migration", wkm: "downgrade", downgrade: "downgrade", encrypt: null, remove: null, bodies: null });
  });

  test("the planner names `.e2ee()` refusals at their source: a plain field refusal next to them is never tagged", () => {
    const before = tbl(doc, { ...base, mode: "optional" });
    const after = tbl({ ...doc, extra: v.string() }, base);
    const b = boot(before);
    b.ins({ mailboxId: "mbx_1", subject: "in clear" });
    const r = refusals(plan(b.driver, after, { migration: true, downgrade: true }).steps);
    expect(r).toContainEqual(expect.objectContaining({ field: "_e2ee", e2ee: "encrypt" }));
    expect(r).toContainEqual(expect.objectContaining({ field: "extra" }));
    expect(r.find((x) => x.field === "extra")!.e2ee).toBeUndefined();
  });
});

describe("`.e2ee()` data a previous manifest does not name (two-step bypass of `remove`)", () => {
  const withE2ee = defineSchema({ tables: { m: defineTable(doc as never).e2ee({ ...base, mode: "optional" } as never), other: defineTable({ a: v.string() }) } });
  const dropped = defineSchema({ tables: { other: defineTable({ a: v.string() }) } });
  const plain = defineSchema({ tables: { m: defineTable(doc as never), other: defineTable({ a: v.string() }) } });
  const twoStep = (row: object, first = withE2ee) => {
    const b = boot(first);
    b.ins(row);
    createEngine({ schema: dropped, driver: b.driver, now: () => T0 }).migrate();
    return b;
  };

  test("dropped with keepTable, then added again without .e2ee(): refused (`remove`, never relaxed)", () => {
    // The direct removal is refused...
    const direct = boot(withE2ee);
    direct.ins({ mailboxId: "mbx_1", _e2ee: env() });
    expect(plan(direct.driver, plain).ok).toBe(false);
    // ...and so is the same removal in two deploys: the sealed rows are still in the table.
    const b = twoStep({ mailboxId: "mbx_1", _e2ee: env() });
    for (const allow of [undefined, { migration: true, downgrade: true }]) {
      const p = plan(b.driver, plain, allow);
      expect(p.ok).toBe(false);
      expect(refusals(p.steps)).toContainEqual(expect.objectContaining({ table: "m", field: "_e2ee", e2ee: "remove", reason: expect.stringMatching(/no \.e2ee\(\) but 1 encrypted document/) }));
    }
    expect(() => createEngine({ schema: plain, driver: b.driver, now: () => T0 }).migrate()).toThrow(/encrypted document/);
  });

  test("added again with .e2ee(): a mode or a scope kind its documents are not sealed with is refused", () => {
    const both = defineSchema({ tables: { m: defineTable(doc as never).e2ee({ ...base, mode: "optional", wkms: ["scope-aes-gcm", "hpke-x25519"] } as never), other: defineTable({ a: v.string() }) } });
    const b = twoStep({ mailboxId: "mbx_1", _e2ee: env({ wkm: "hpke-x25519", wk: new Uint8Array(80).fill(9) }) }, both);
    const again = (cfg: object) => defineSchema({ tables: { m: defineTable(doc as never).e2ee(cfg as never), other: defineTable({ a: v.string() }) } });
    expect(refusals(plan(b.driver, again({ ...base, mode: "optional" })).steps)).toContainEqual(expect.objectContaining({ e2ee: "wkm" }));
    expect(refusals(plan(b.driver, again({ ...base, mode: "optional", scope: "org", wkms: ["scope-aes-gcm", "hpke-x25519"] })).steps)).toContainEqual(expect.objectContaining({ e2ee: "scope" }));
    expect(plan(b.driver, again({ ...base, mode: "optional", wkms: ["scope-aes-gcm", "hpke-x25519"] })).ok).toBe(true);
  });

  test("added again with a custom scope on another field: the whole scope is checked, not only its kind", () => {
    const two = { ...doc, otherMailboxId: v.string() };
    const b = twoStep({ mailboxId: "mbx_1", otherMailboxId: "mbx_2", _e2ee: env() }, defineSchema({ tables: { m: defineTable(two as never).e2ee({ ...base, mode: "optional" } as never), other: defineTable({ a: v.string() }) } }));
    const again = (field: string) => defineSchema({ tables: { m: defineTable(two as never).e2ee({ ...base, mode: "optional", scope: { kind: "mailbox", field } } as never), other: defineTable({ a: v.string() }) } });
    // The envelope says `mailbox:mbx_1`; the document's `otherMailboxId` is `mbx_2`: it would never open.
    expect(refusals(plan(b.driver, again("otherMailboxId")).steps)).toContainEqual(expect.objectContaining({ e2ee: "scope" }));
    expect(plan(b.driver, again("mailboxId")).ok).toBe(true);
  });

  test("added again: a numeric scope field compares as the client writes it; file references without a file field are refused", () => {
    const num = { mailboxId: v.number(), subject: v.optional(v.string()), attachments: v.optional(v.array(v.file())) };
    const withNum = defineSchema({ tables: { m: defineTable(num as never).e2ee({ mode: "optional", scope, fields: ["subject", "attachments"] } as never), other: defineTable({ a: v.string() }) } });
    const b = twoStep({ mailboxId: 1, _e2ee: env({ scope: "mailbox:1" }) }, withNum);
    expect(plan(b.driver, withNum).ok).toBe(true);
    const c = boot(withNum);
    c.ins({ mailboxId: 1, _e2ee: env({ scope: "mailbox:1", files: [c.file() as never] }) });
    createEngine({ schema: dropped, driver: c.driver, now: () => T0 }).migrate();
    const noFiles = defineSchema({ tables: { m: defineTable({ mailboxId: v.number(), subject: v.optional(v.string()) } as never).e2ee({ mode: "optional", scope, fields: ["subject"] } as never), other: defineTable({ a: v.string() }) } });
    for (const allow of [undefined, { migration: true, downgrade: true }]) expect(refusals(plan(c.driver, noFiles, allow).steps)).toContainEqual(expect.objectContaining({ e2ee: "files" }));
  });

  test("added again: a numeric scope compares as JavaScript's String(value), beyond 2^53 and for small or inexact floats", () => {
    const num = { mailboxId: v.number(), otherId: v.number(), subject: v.optional(v.string()) };
    const scoped = (field: string) => defineSchema({ tables: { m: defineTable(num as never).e2ee({ mode: "optional", scope: { kind: "mailbox", field }, fields: ["subject"] } as never), other: defineTable({ a: v.string() }) } });
    // Sealed under `otherId` (as the client derives it: `mailbox:${String(value)}`), added again scoped by `mailboxId`.
    for (const x of [1e-7, 0.000001, 0.1 + 0.2, 2 ** 60, 1000000000000000100, 1e20, 1e21, -0.5, 123.456]) {
      const ok = twoStep({ mailboxId: x, otherId: x, _e2ee: env({ scope: `mailbox:${String(x)}` }) }, scoped("otherId"));
      expect(plan(ok.driver, scoped("mailboxId")).ok).toBe(true);
      // Another value's scope is still refused.
      const y = x * 2 + 1;
      const bad = twoStep({ mailboxId: x, otherId: y, _e2ee: env({ scope: `mailbox:${String(y)}` }) }, scoped("otherId"));
      expect(refusals(plan(bad.driver, scoped("mailboxId")).steps)).toContainEqual(expect.objectContaining({ e2ee: "scope", reason: expect.stringMatching(/^1 encrypted/) }));
    }
  });

  test("added again as \"required\": a document of the earlier schema without an envelope is refused (`encrypt`, never relaxed)", () => {
    // The CodeRabbit case: optional table, optional encrypted field, a document with no encrypted field at all.
    const opt = { mailboxId: v.string(), subject: v.optional(v.string()) };
    const optional = defineSchema({ tables: { m: defineTable(opt as never).e2ee({ mode: "optional", scope, fields: ["subject"] } as never), other: defineTable({ a: v.string() }) } });
    const required = defineSchema({ tables: { m: defineTable(opt as never).e2ee({ mode: "required", scope, fields: ["subject"] } as never), other: defineTable({ a: v.string() }) } });
    const b = twoStep({ mailboxId: "mbx_1" }, optional);
    for (const allow of [undefined, { migration: true, downgrade: true }]) {
      const p = plan(b.driver, required, allow);
      expect(p.ok).toBe(false);
      expect(refusals(p.steps)).toContainEqual(expect.objectContaining({ table: "m", field: "_e2ee", e2ee: "encrypt", reason: expect.stringMatching(/1 document\(s\) of an earlier schema have no _e2ee/) }));
    }
    expect(() => createEngine({ schema: required, driver: b.driver, now: () => T0 }).migrate()).toThrow(/have no _e2ee/);
    // Every document sealed: restored as "required" fine.
    const sealedOnly = twoStep({ mailboxId: "mbx_1", _e2ee: env() }, optional);
    expect(plan(sealedOnly.driver, required).ok).toBe(true);
    // As "optional": documents in clear are what "optional" allows.
    expect(plan(b.driver, optional).ok).toBe(true);
  });

  test("a table that never held a sealed document is unaffected", () => {
    const b = twoStep({ mailboxId: "mbx_1", subject: "in clear" });
    expect(plan(b.driver, plain).ok).toBe(true);
  });

  test("an app without .e2ee() plans the same with or without an allowance (no refusal changes, nothing relaxed)", () => {
    const s1 = defineSchema({ tables: { t: defineTable({ a: v.string() }) } });
    const s2 = defineSchema({ tables: { t: defineTable({ a: v.string(), b: v.string() }) } });
    const b = boot(s1 as never, "t");
    b.ins({ a: "x" });
    const without = plan(b.driver, s2 as never);
    expect(plan(b.driver, s2 as never, { migration: true, downgrade: true })).toEqual(without);
    expect(without.ok).toBe(false);
  });
});

describe("EMBER_E2EE_ALLOW: bound to the schema version it was given for", () => {
  test("format / parse round trip; anything malformed is no allowance", () => {
    const v1 = "ab".repeat(32);
    expect(formatE2eeAllow(v1, {})).toBeUndefined();
    expect(parseE2eeAllow(formatE2eeAllow(v1, { downgrade: true }))).toEqual({ version: v1, downgrade: true });
    expect(parseE2eeAllow(formatE2eeAllow(v1, { migration: true, downgrade: true }))).toEqual({ version: v1, migration: true, downgrade: true });
    for (const bad of [undefined, 3, "", "zz:downgrade", `${v1}:`, `${v1}:everything`, `${v1}:downgrade,x`, `${v1}`]) expect(parseE2eeAllow(bad)).toBeUndefined();
    // A version the shard would read as "no flag" is caught where the deploy writes it.
    for (const bad of ["sha256-abc", "AB".repeat(32), "abc"]) expect(() => formatE2eeAllow(bad, { downgrade: true })).toThrow(/not a manifest hash/);
  });

  test("#203: a flag twice is malformed; the arm token binds it to the shards the deploy checked", () => {
    const v1 = "ab".repeat(32);
    const token = "Q2hlY2tlZC1zaGFyZHMtMQ";
    // Each flag at most once (`migration,migration` used to parse as `migration`).
    for (const bad of [`${v1}:migration,migration`, `${v1}:downgrade,downgrade`, `${v1}:migration,downgrade,migration`, `${v1}:migration:`, `${v1}:migration:short`, `${v1}:migration:${"x".repeat(65)}`, `${v1}:migration:${token}:more`, `${v1}:migration:tok/en+tok/en+tok/en+`])
      expect(parseE2eeAllow(bad), bad).toBeUndefined();
    expect(formatE2eeAllow(v1, { migration: true }, token)).toBe(`${v1}:migration:${token}`);
    expect(parseE2eeAllow(formatE2eeAllow(v1, { migration: true, downgrade: true }, token))).toEqual({ version: v1, migration: true, downgrade: true, token });
    // Older CLIs send no token: still bound to the version alone.
    expect(parseE2eeAllow(`${v1}:downgrade`)).toEqual({ version: v1, downgrade: true });
    expect(() => formatE2eeAllow(v1, { downgrade: true }, "bad token")).toThrow(/arm token/);
    expect(isE2eeArmToken(token)).toBe(true);
    expect(E2EE_PLANNER_VERSION).toBeGreaterThanOrEqual(1);
  });

  test("the engine relaxes only while migrating to that version", () => {
    const before = tbl(doc, base);
    const after = tbl(doc, { ...base, mode: "optional" });
    const b = boot(before);
    b.ins({ mailboxId: "mbx_1", _e2ee: env() });
    const other = createEngine({ schema: after, driver: b.driver, now: () => T0, e2eeAllow: { version: "0".repeat(64), downgrade: true } });
    expect(() => other.migrate()).toThrow(/E2eeDowngradeError/);
    const same = createEngine({ schema: after, driver: b.driver, now: () => T0, e2eeAllow: { version: after.manifest.version, downgrade: true } });
    expect(same.migrate().changed).toBe(true);
  });
});
