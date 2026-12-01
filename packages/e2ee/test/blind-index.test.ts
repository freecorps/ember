// PR 6: blind indexes on the client (contracts.md "Client-side blind indexes"; requirement deferred by PR 5): `_bi_*`
// computed by the plugin on every seal (under the epoch sealed with) and CHECKED on every decode. A document whose
// present `_bi_*` does not match its own field (decrypted, or in clear) is dropped: the server cannot inject a match.
// Node and workerd.
import type { E2eeClientManifest } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { blindIndexMatches, blindIndexQuery, blindIndexValues } from "../src/blind-index.ts";
import { e2eeClient } from "../src/client-plugin.ts";
import { blindIndex } from "../src/crypto/blind-index.ts";
import { newScopeSecret, scopePublicKey } from "../src/keys.ts";
import { api, client, manifest as base, server, SHARD, until, world, type Msg } from "./client-world.ts";

const manifest: E2eeClientManifest = {
  ...base,
  tables: {
    ...base.tables,
    messages: { ...base.tables.messages!, blindIndexes: { subject: { field: "subject", normalize: "lowercase" } } },
    notes: { ...base.tables.notes!, blindIndexes: { text: { field: "text", normalize: "exact" } } },
  },
};
const list = { kind: "query", fn: "messages:list", shard: SHARD } as const;

function setup() {
  const w = world();
  const s = server();
  const e2ee = e2eeClient({ manifest });
  w.fill(e2ee.keyring);
  e2ee.unlock({ userId: "ana", org: w.verify() });
  const c = client(s, [e2ee.plugin]);
  const send = (subject: string) => c.mutation(api.messages.send, { mailboxId: "mbx_1", folder: "inbox", subject, body: `body of ${subject}` });
  return { w, s, e2ee, c, send };
}

describe("blind indexes, computed on seal and checked on decode", () => {
  it("seals `_bi_subject` under the scope's epoch and finds it with blindIndexValues", async () => {
    const { s, e2ee, c, send } = setup();
    const id = await send("Fatura Outubro");
    await until(() => s.rows(SHARD, "messages").length === 1);
    const row = s.rows(SHARD, "messages")[0]!;
    // The normalized value's index (lowercase): the same for "FATURA OUTUBRO"; nothing in clear beside it.
    expect(row._bi_subject).toBe(blindIndexValues(e2ee, { table: "messages", name: "subject", value: "FATURA OUTUBRO", scope: "mailbox:mbx_1" })[0]);
    expect(row.subject).toBeUndefined();
    expect(((await e2ee.decode([row], list)) as Msg[]).map((m) => m._id)).toEqual([id]);
    c.close();
  });

  it("drops a document whose `_bi_*` the server swapped (another value's index, a malformed one), keeps the others", async () => {
    const { s, e2ee, c, send } = setup();
    await send("alpha");
    await send("beta");
    await send("gamma");
    await until(() => s.rows(SHARD, "messages").length === 3);
    const rows = s.rows(SHARD, "messages");
    const [a, b, g] = rows.map((r) => r._id as string);
    // The server copies beta's index onto alpha (alpha would "match" a query for beta) and garbles gamma's.
    s.mutateDirect(SHARD, "evil:set", { table: "messages", id: a, fields: { _bi_subject: rows[1]!._bi_subject } });
    s.mutateDirect(SHARD, "evil:set", { table: "messages", id: g, fields: { _bi_subject: "not-a-blind-index" } });
    const out = (await e2ee.decode(s.rows(SHARD, "messages"), list)) as Msg[];
    expect(out.map((m) => m._id)).toEqual([b]);
    // In a paginated value too (dropped from its page), and a field holding one becomes null.
    const page = (await e2ee.decode({ page: s.rows(SHARD, "messages"), isDone: true, one: s.rows(SHARD, "messages")[0] }, list)) as { page: Msg[]; one: Msg | null };
    expect(page.page.map((m) => m._id)).toEqual([b]);
    expect(page.one).toBeNull();
    // Without `_bi_*` (written before the index existed) a document is kept: it is simply not found by the index.
    s.mutateDirect(SHARD, "evil:set", { table: "messages", id: a, fields: { _bi_subject: undefined } });
    expect(((await e2ee.decode(s.rows(SHARD, "messages"), list)) as Msg[]).map((m) => m._id).sort()).toEqual([a, b].sort());
    c.close();
  });

  it("checks a document in clear of an optional table against the scope's epochs", async () => {
    const { s, e2ee, c } = setup();
    const good = blindIndexValues(e2ee, { table: "notes", name: "text", value: "hello" })[0]!;
    s.mutateDirect(SHARD, "evil:insert", { table: "notes", doc: { _id: "note_01HZZZZZZZZZZZZZZZZZZZZZZA", text: "hello", _bi_text: good } });
    s.mutateDirect(SHARD, "evil:insert", { table: "notes", doc: { _id: "note_01HZZZZZZZZZZZZZZZZZZZZZZB", text: "hello", _bi_text: blindIndexValues(e2ee, { table: "notes", name: "text", value: "other" })[0]! } });
    s.mutateDirect(SHARD, "evil:insert", { table: "notes", doc: { _id: "note_01HZZZZZZZZZZZZZZZZZZZZZZC", text: "no index" } });
    const out = (await e2ee.decode(s.rows(SHARD, "notes"), { kind: "query", fn: "notes:list", shard: SHARD })) as { _id: string }[];
    expect(out.map((d) => d._id).sort()).toEqual(["note_01HZZZZZZZZZZZZZZZZZZZZZZA", "note_01HZZZZZZZZZZZZZZZZZZZZZZC"]);
    c.close();
  });

  it("an epoch rotation rotates the index: new seals use the new epoch, old documents still verify, queries ask both", async () => {
    const { w, s, e2ee, c, send } = setup();
    await send("same subject");
    await until(() => s.rows(SHARD, "messages").length === 1);
    const sec = newScopeSecret();
    w.event({ type: "rotate_scope_epoch", scope: "mailbox:mbx_1", epoch: 2, publicKey: scopePublicKey(sec, "x25519", w.ref("mailbox:mbx_1", 2)) });
    e2ee.keyring.addScope(w.ref("mailbox:mbx_1", 2), sec, "x25519");
    await e2ee.verifyOrg(async () => w.verify());
    await send("same subject");
    await until(() => s.rows(SHARD, "messages").length === 2);
    const rows = s.rows(SHARD, "messages");
    expect(rows.map((r) => (r._e2ee as { epoch: number }).epoch)).toEqual([1, 2]);
    const values = blindIndexValues(e2ee, { table: "messages", name: "subject", value: "Same Subject", scope: "mailbox:mbx_1" });
    expect(values).toHaveLength(2);
    expect(values).toEqual([rows[1]!._bi_subject, rows[0]!._bi_subject]);
    expect(((await e2ee.decode(rows, list)) as Msg[]).map((m) => m.subject)).toEqual(["same subject", "same subject"]);
    // The epoch-1 index under an epoch-2 envelope does not verify (sealed with another key).
    s.mutateDirect(SHARD, "evil:set", { table: "messages", id: rows[1]!._id, fields: { _bi_subject: rows[0]!._bi_subject } });
    expect(((await e2ee.decode(s.rows(SHARD, "messages"), list)) as Msg[]).map((m) => m._id)).toEqual([rows[0]!._id]);
    // Locked: nothing to query with.
    e2ee.lock();
    expect(blindIndexValues(e2ee, { table: "messages", name: "subject", value: "x", scope: "mailbox:mbx_1" })).toEqual([]);
    c.close();
  });
});

describe("blind indexes: review of #200 (S6, N1, N2, N8, CodeRabbit)", () => {
  it("S6: blindIndexQuery keeps only true matches of the value asked (P2: a genuine other document, one stripped of its index)", async () => {
    const { s, e2ee, c, send } = setup();
    for (const x of ["alpha", "beta", "gamma"]) await send(x);
    await until(() => s.rows(SHARD, "messages").length === 3);
    const q = { table: "messages", name: "subject", value: "ALPHA", scope: "mailbox:mbx_1" };
    const want = blindIndexValues(e2ee, q);
    const rows = s.rows(SHARD, "messages");
    // The server answers the query for "alpha" with alpha, beta (its own valid index) and gamma (index removed).
    const answer = rows.map((r) => (r.subject === undefined && !want.includes(r._bi_subject as string) && rows.indexOf(r) === 2 ? { ...r, _bi_subject: undefined } : r));
    // Decode alone keeps all three (each consistent with itself): what it does not guarantee.
    expect(((await e2ee.decode(answer, list)) as Msg[]).map((m) => m.subject).sort()).toEqual(["alpha", "beta", "gamma"]);
    const hits = await blindIndexQuery<Msg>(e2ee, q, async (values) => {
      expect(values).toEqual(want);
      return (await e2ee.decode(answer, list)) as Msg[];
    });
    expect(hits.map((m) => m.subject)).toEqual(["alpha"]);
    expect(blindIndexMatches(e2ee, hits[0], q)).toBe(true);
    expect(blindIndexMatches(e2ee, { subject: "beta" }, q)).toBe(false);
    c.close();
  });

  it("N8: the key is per declared index (name and normalization), not per (table, field)", async () => {
    const m: E2eeClientManifest = { ...manifest, tables: { ...manifest.tables, messages: { ...manifest.tables.messages!, blindIndexes: { subject: { field: "subject", normalize: "lowercase" }, subjectExact: { field: "subject", normalize: "exact" }, subjectLower2: { field: "subject", normalize: "lowercase" } } } } };
    const w = world();
    const e2ee = e2eeClient({ manifest: m });
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const v = (name: string) => blindIndexValues(e2ee, { table: "messages", name, value: "abc", scope: "mailbox:mbx_1" })[0];
    expect(new Set([v("subject"), v("subjectExact"), v("subjectLower2")]).size).toBe(3);
    // Not the (table, field) primitive's value either.
    expect(v("subject")).not.toBe(blindIndex(e2ee.keyring.scopeKey(w.ref("mailbox:mbx_1"))!, "messages", "subject", "abc", "lowercase"));
  });

  it("N1: while locked, a document in clear with a valid `_bi_*` is kept (no epoch to check against); unlocked, still checked", async () => {
    const { s, e2ee, c } = setup();
    const good = blindIndexValues(e2ee, { table: "notes", name: "text", value: "hello" })[0]!;
    const doc = { _id: "note_01HZZZZZZZZZZZZZZZZZZZZZZA", text: "hello", _bi_text: good };
    const bad = { _id: "note_01HZZZZZZZZZZZZZZZZZZZZZZB", text: "hello", _bi_text: blindIndexValues(e2ee, { table: "notes", name: "text", value: "x" })[0]! };
    const notes = { kind: "query", fn: "notes:list", shard: SHARD } as const;
    expect(((await e2ee.decode([doc, bad], notes)) as { _id: string }[]).map((d) => d._id)).toEqual([doc._id]);
    e2ee.lock();
    expect(((await e2ee.decode([{ ...doc }], notes)) as { _id: string }[]).map((d) => d._id)).toEqual([doc._id]);
    c.close();
    void s;
  });

  it("N2: each index key is derived once per session (not per document) and derived again after a lock", async () => {
    const { w, s, e2ee, c, send } = setup();
    for (let i = 0; i < 5; i++) await send(`subject ${i}`);
    await until(() => s.rows(SHARD, "messages").length === 5);
    let calls = 0;
    const real = e2ee.keyring.scopeKey.bind(e2ee.keyring);
    e2ee.keyring.scopeKey = (ref) => (calls++, real(ref));
    for (let i = 0; i < 3; i++) await e2ee.decode(s.rows(SHARD, "messages").map((r) => ({ ...r })), list);
    // The 5 documents were sealed by this client (cached keys): no derivation at all; at most one per (scope, epoch).
    expect(calls).toBeLessThanOrEqual(1);
    e2ee.lock();
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    calls = 0;
    await e2ee.decode(s.rows(SHARD, "messages").map((r) => ({ ...r })), list);
    expect(calls).toBe(1);
    c.close();
  });

  it("every held epoch is looked at (CodeRabbit): epoch 1 still found and verified when the current one is 70", async () => {
    const { w, e2ee, c } = setup();
    const before = blindIndexValues(e2ee, { table: "notes", name: "text", value: "hello" });
    for (let e = 2; e <= 70; e++) {
      const sec = newScopeSecret();
      w.event({ type: "rotate_org_epoch", epoch: e, publicKey: scopePublicKey(sec, "x25519", w.ref("org:acme", e)) });
      if (e === 70) e2ee.keyring.addScope(w.ref("org:acme", e), sec, "x25519");
    }
    await e2ee.verifyOrg(async () => w.verify());
    const values = blindIndexValues(e2ee, { table: "notes", name: "text", value: "hello" });
    expect(values).toHaveLength(2);
    expect(values[1]).toBe(before[0]);
    const doc = { _id: "note_01HZZZZZZZZZZZZZZZZZZZZZZA", text: "hello", _bi_text: before[0] };
    expect(((await e2ee.decode([doc], { kind: "query", fn: "notes:list", shard: SHARD })) as unknown[]).length).toBe(1);
    c.close();
  });

  it("a document whose indexed field a patch removed (the old `_bi_*` stayed) is kept, and is no match (CodeRabbit)", async () => {
    const { s, e2ee, c } = setup();
    const stale = blindIndexValues(e2ee, { table: "notes", name: "text", value: "hello" })[0]!;
    const doc = { _id: "note_01HZZZZZZZZZZZZZZZZZZZZZZA", _bi_text: stale };
    const out = (await e2ee.decode([doc], { kind: "query", fn: "notes:list", shard: SHARD })) as unknown[];
    expect(out).toHaveLength(1);
    expect(blindIndexMatches(e2ee, out[0], { table: "notes", name: "text", value: "hello" })).toBe(false);
    c.close();
    void s;
  });
});

describe("blind indexes: fix round 2 (re-check N-e)", () => {
  it("blindIndexQuery keeps only documents of the table and scope queried, not another's with the same value", async () => {
    const { s, e2ee, c } = setup();
    await c.mutation(api.messages.send, { mailboxId: "mbx_1", folder: "inbox", subject: "alpha", body: "mine" });
    await c.mutation(api.messages.send, { mailboxId: "mbx_2", folder: "inbox", subject: "alpha", body: "another mailbox" });
    await until(() => s.rows(SHARD, "messages").length === 2);
    const q = { table: "messages", name: "subject", value: "alpha", scope: "mailbox:mbx_1" };
    const decoded = (await e2ee.decode(s.rows(SHARD, "messages"), list)) as Msg[];
    // A note in clear whose `subject`-named field carries the value: another table.
    const notes = { kind: "query", fn: "notes:list", shard: SHARD } as const;
    const [note] = (await e2ee.decode([{ _id: "note_01HZZZZZZZZZZZZZZZZZZZZZZA", text: "x", subject: "alpha" }], notes)) as unknown[];
    // Each one is a match of the value alone.
    for (const d of [...decoded, note]) expect(blindIndexMatches(e2ee, d, q)).toBe(true);
    const hits = await blindIndexQuery<Msg>(e2ee, q, async () => [...decoded, note]);
    expect(hits.map((m) => m.body)).toEqual(["mine"]);
    // A plain object (not handed out by the plugin): no meta, not kept.
    expect(await blindIndexQuery(e2ee, q, async () => [{ _id: decoded[0]!._id, subject: "alpha", mailboxId: "mbx_1" }])).toEqual([]);
    c.close();
  });
});
