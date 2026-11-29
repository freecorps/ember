// PR 6: blind indexes on the client (contracts.md "Blind indexes no cliente"; requirement deferred by PR 5): `_bi_*`
// computed by the plugin on every seal (under the epoch sealed with) and CHECKED on every decode. A document whose
// present `_bi_*` does not match its own field (decrypted, or in clear) is dropped: the server cannot inject a match.
// Node and workerd.
import type { E2eeClientManifest } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { blindIndexValues } from "../src/blind-index.ts";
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
    const { w, s, e2ee, c } = setup();
    const key = e2ee.keyring.scopeKey(w.ref("org:acme"))!;
    const good = blindIndex(key, "notes", "text", "hello");
    s.mutateDirect(SHARD, "evil:insert", { table: "notes", doc: { _id: "note_01HZZZZZZZZZZZZZZZZZZZZZZA", text: "hello", _bi_text: good } });
    s.mutateDirect(SHARD, "evil:insert", { table: "notes", doc: { _id: "note_01HZZZZZZZZZZZZZZZZZZZZZZB", text: "hello", _bi_text: blindIndex(key, "notes", "text", "other") } });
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
