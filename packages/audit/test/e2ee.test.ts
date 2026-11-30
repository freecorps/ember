// E2EE and the audit log (PR 8, docs/design/e2ee.md §9.2 `audit`): over the real engine, `auditTriggers` on an
// `.e2ee()` table never records `_e2ee` (only its summary), nor a blind index, and with `e2eeAuditRedactor` never an
// encrypted field even on a plaintext document of a mixed table, nor an envelope nested in another value.
import { defineApp, defineSchema, defineTable, defineTriggers, makeIdMicros, mutationGeneric, queryGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { anyComponents } from "@freecorps/ember-server";
import { encodeJson } from "@freecorps/ember-values";
import { emberTest } from "@freecorps/ember-testing";
import { describe, expect, test } from "vitest";
import { Audit, audit, auditDiff, auditTriggers, e2eeAuditRedactor, REDACTED, type AuditEntry } from "../src/index.ts";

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
