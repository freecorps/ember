// The deploy guards of `.e2ee()` (docs/design/e2ee.md §7.1, PR 7): "required" -> "optional" over encrypted documents
// is a downgrade (`E2eeDowngradeError`), and the planner's `.e2ee()` refusals are relaxed only by the deploy's
// explicit flags (`PlanOptions.e2eeAllow`: `--allow-e2ee-migration`, `--allow-e2ee-downgrade`), as the matrix of
// `E2EE_RELAXED_BY` says. The engine applies an allowance only to the schema version it was given for.

import { describe, expect, test } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import { createEngine, defineSchema, FileStore, defineTable, mutationGeneric, v, type E2eeEnvelope, type MutationCtx, type SchemaDefinition } from "../src/index.ts";
import { E2EE_RELAXED_BY, formatE2eeAllow, parseE2eeAllow, planMigration, type E2eeAllow, type MigrationStep } from "../src/migrate.ts";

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
});

describe("the flag matrix (E2EE_RELAXED_BY)", () => {
  type Case = [name: string, kind: string, before: SchemaDefinition<any, any>, after: SchemaDefinition<any, any>, row: object | ((file: () => string) => object)];
  const sealed = { mailboxId: "mbx_1", _e2ee: env() };
  const cases: Case[] = [
    ["a field leaving the encrypted set", "field", tbl(doc, base), tbl(doc, { ...base, fields: ["subject", "attachments"] }), sealed],
    ["an encrypted field changing type", "field", tbl(doc, base), tbl({ ...doc, subject: v.number() }, base), sealed],
    ["the scope changing", "scope", tbl(doc, base), tbl(doc, { ...base, scope: "org" }), sealed],
    ["the last file field going", "files", tbl(doc, base), tbl({ mailboxId: doc.mailboxId, subject: doc.subject, body: doc.body }, { ...base, fields: ["subject", "body"] }), (file: () => string) => ({ mailboxId: "mbx_1", _e2ee: env({ files: [file() as never] }) })],
    ["a blind index changing", "blindIndex", tbl(doc, { ...base, blindIndexes: { s: { field: "subject" } } }), tbl(doc, { ...base, blindIndexes: { s: { field: "subject", normalize: "lowercase" } } }), { ...sealed, _bi_s: "A".repeat(22) }],
    ["a mode dropped from wkms", "wkm", tbl(doc, { ...base, wkms: ["scope-aes-gcm", "hpke-x25519"] }), tbl(doc, base), { mailboxId: "mbx_1", _e2ee: env({ wkm: "hpke-x25519", wk: new Uint8Array(80).fill(9) }) }],
    ["required -> optional", "downgrade", tbl(doc, base), tbl(doc, { ...base, mode: "optional" }), sealed],
    ["optional -> required with documents in clear", "encrypt", tbl(doc, { ...base, mode: "optional" }), tbl(doc, base), { mailboxId: "mbx_1", subject: "in clear" }],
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
    for (const [flag, allow] of flags) {
      const p = plan(b.driver, after, allow);
      const by = E2EE_RELAXED_BY[kind as keyof typeof E2EE_RELAXED_BY];
      const relaxed = !!by && !!allow?.[by];
      expect([flag, p.ok]).toEqual([flag, relaxed]);
      if (relaxed) expect(p.steps).toContainEqual(expect.objectContaining({ op: "noop", e2ee: kind }));
      else expect(refusals(p.steps)).toContainEqual(expect.objectContaining({ e2ee: kind }));
    }
  });

  test("the relaxing flag of each refusal; encrypt and remove are never relaxed", () => {
    expect(E2EE_RELAXED_BY).toEqual({ field: "migration", scope: "migration", files: "migration", blindIndex: "migration", wkm: "downgrade", downgrade: "downgrade", encrypt: null, remove: null });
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
