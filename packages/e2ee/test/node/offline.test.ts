// PR 6 `/offline` (docs/design/e2ee.md §2.2.3, §8.2; requirements deferred by PR 5) over the real offline store
// (`@freecorps/ember-offline` memory backend) and an `EmberClient`:
// - zero plaintext at rest: the store holds envelopes only (values, replicated rows, pending mutations), and the
//   boundary refuses a decrypted document or an encrypted field in clear of a "required" table;
// - the offline tap feeds the Search Indexer (incremental updates at their shard version);
// - a mutation sealed before a scope rotation and restored after a restart is sealed again under the new epoch with
//   the SAME mid (a member), dropped (a removed member: `E2eePolicyRefused { epoch }`, nothing sent), or, restored
//   while locked, refused by the server (`E2eeStaleEpoch`) and sealed again once unlocked.
import { defineSchema, defineTable, v } from "@freecorps/ember-server";
import { encodeJson, type PendingMutationRecord } from "@freecorps/ember-client";
import { FakeEmberServer, FakeFunctionError } from "@freecorps/ember-client/testing";
import { MemoryBackend, memoryStorage } from "@freecorps/ember-offline";
import { describe, expect, it } from "vitest";
import { e2eeClient, type E2eeClient } from "../../src/client-plugin.ts";
import { newScopeSecret, scopePublicKey } from "../../src/keys.ts";
import { e2eeOfflineStorage, e2eeRestoredMutations } from "../../src/offline.ts";
import { searchIndexer } from "../../src/search/indexer.ts";
import { inlineFts } from "../../src/search/memory-fts-worker.ts";
import { api, client, manifest, SHARD, until, world, type Msg } from "../client-world.ts";
import { wasmMemory } from "../search-world.ts";

const schema = defineSchema({
  tables: {
    messages: defineTable({ mailboxId: v.string(), folder: v.string(), subject: v.string(), body: v.string(), attachments: v.optional(v.array(v.file())) }, { idPrefix: "msg" }).e2ee({
      mode: "required",
      scope: { kind: "mailbox", field: "mailboxId" },
      fields: ["subject", "body", "attachments"],
    }),
    notes: defineTable({ text: v.string() }, { idPrefix: "note" }).e2ee({ mode: "optional", scope: "org", fields: ["text"] }),
  },
});

const SECRETS = ["quarterly merger plan", "the vault code is 7319", "salary review for bob"];

/** A server whose `messages:send` refuses an envelope older than the scope's current epoch, as `epochTriggers` does. */
function guardedServer(current: () => number) {
  return new FakeEmberServer({
    queries: { "messages:list": (db, { mailboxId }) => db.where("messages", "mailboxId", mailboxId) },
    mutations: {
      "messages:send": (db, { id, ...doc }) => {
        const env = doc._e2ee as { epoch: number } | undefined;
        if (env && env.epoch < current()) throw new FakeFunctionError("E2eeStaleEpoch", "e2ee: sealed under a superseded epoch");
        return db.insert("messages", { _id: id, ...doc });
      },
    },
  });
}

/** Waits for an async condition. */
async function eventually(cond: () => Promise<boolean>, timeout = 3000): Promise<void> {
  const end = Date.now() + timeout;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("condition not met");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Everything the offline store holds, as it would be written to disk. */
const dump = (b: MemoryBackend) => encodeJson({ meta: [...b.meta], pending: [...b.pending], queries: [...b.queries], log: [...b.log], rows: [...b.rows].map(([s, t]) => [s, [...t].map(([n, r]) => [n, [...r]])]) });

describe("e2eeOfflineStorage: zero plaintext at rest, search feed", () => {
  it("the store holds envelopes only; the indexer gets the updates; the boundary refuses plaintext", async () => {
    const w = world();
    const e2ee = e2eeClient({ manifest });
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const s = guardedServer(() => 1);
    const backend = new MemoryBackend(schema);
    const fts = inlineFts((await wasmMemory()).sql);
    const indexer = searchIndexer({ e2ee, fts, table: "messages", searchField: "body" });
    const inner = memoryStorage({ schema, backend, queries: {} });
    const puts: PendingMutationRecord[] = [];
    const put = inner.persistPending.put.bind(inner.persistPending);
    inner.persistPending.put = (r) => (puts.push(r), put(r));
    const storage = e2eeOfflineStorage(inner, { e2ee, search: [{ indexer, fn: "messages:list" }] });
    const c = client(s, [e2ee.plugin], { storage });
    const seen: Msg[][] = [];
    const off = c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, (r: { status: string; value?: unknown }) => void (r.status === "success" && seen.push(r.value as Msg[])));
    for (const body of SECRETS) await c.mutation(api.messages.send, { mailboxId: "mbx_1", folder: "inbox", subject: body.split(" ")[0]!, body });
    await until(() => seen.at(-1)?.length === 3);
    await eventually(async () => (await fts.stats(indexer.name)).count === 3);
    expect(seen.at(-1)!.map((m) => m.body).sort()).toEqual([...SECRETS].sort());
    // The incremental feed reached the local index, decrypted (the search sees the plaintext, in RAM only).
    expect((await indexer.search("vault")).map((h) => (h.doc as Msg).body)).toEqual(["the vault code is 7319"]);
    // Every pending mutation went to storage sealed, and nothing the store holds has a plaintext byte.
    expect(puts.length).toBe(3);
    expect(puts.every((r) => r.args._e2ee !== undefined && r.args.body === undefined && r.args.subject === undefined)).toBe(true);
    await storage.flush?.();
    const disk = dump(backend);
    expect(disk.length).toBeGreaterThan(1000);
    for (const secret of [...SECRETS, "quarterly", "7319", "salary"]) expect(disk.includes(secret), secret).toBe(false);

    // The boundary: a decrypted document, or an encrypted field in clear of a "required" table, never gets in.
    const decoded = seen.at(-1)![0]!;
    expect(() => storage.applyPatch({ shard: SHARD, fn: "messages:list", args: {}, argsJson: "{}", value: [decoded], version: 99 })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput", data: { what: "offline", reason: "mismatch" } }));
    expect(() => storage.applyPatch({ shard: SHARD, fn: "x:y", args: {}, argsJson: "{}", value: { nested: [{ _id: "msg_01HZZZZZZZZZZZZZZZZZZZZZZZ", body: "forged" }] }, version: 99 })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
    expect(() => storage.persistPending.put({ mid: "m1", shard: SHARD, fn: "messages:send", args: { mailboxId: "mbx_1", body: "in clear" }, createdAt: 0 })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
    // A document in clear of an "optional" table is the server's plaintext, and is stored as it is.
    expect(() => storage.applyPatch({ shard: SHARD, fn: "notes:list", args: {}, argsJson: "{}", value: [{ _id: "note_01HZZZZZZZZZZZZZZZZZZZZZZZ", text: "public" }], version: 100 })).not.toThrow();
    off();
    c.close();
  });

  it("a lock purges the local index fed by the tap", async () => {
    const w = world();
    const e2ee = e2eeClient({ manifest });
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const s = guardedServer(() => 1);
    const mem = await wasmMemory();
    const fts = inlineFts(mem.sql);
    const indexer = searchIndexer({ e2ee, fts, table: "messages", searchField: "body" });
    const storage = e2eeOfflineStorage(memoryStorage({ schema, queries: {} }), { e2ee, search: [{ indexer, fn: "messages:list" }] });
    const c = client(s, [e2ee.plugin], { storage });
    const off = c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, () => {});
    await c.mutation(api.messages.send, { mailboxId: "mbx_1", folder: "inbox", subject: "s", body: SECRETS[1]! });
    await eventually(async () => (await fts.stats(indexer.name)).count === 1);
    expect(Buffer.from(mem.image()).includes(Buffer.from("7319"))).toBe(true);
    e2ee.lock();
    expect((await fts.stats(indexer.name)).count).toBe(0);
    expect(Buffer.from(mem.image()).includes(Buffer.from("7319"))).toBe(false);
    expect(indexer.status()).toMatchObject({ state: "idle", partial: true });
    // Unlocked again: the subscription's last update (kept as the wire value) is indexed again, without a new change.
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    await eventually(async () => (await fts.stats(indexer.name)).count === 1);
    expect((await indexer.search("vault")).length).toBe(1);
    off();
    c.close();
  });

  it("an update received while locked is indexed at the unlock", async () => {
    const w = world();
    const e2ee = e2eeClient({ manifest });
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const s = guardedServer(() => 1);
    const writer = client(s, [e2ee.plugin]);
    await writer.mutation(api.messages.send, { mailboxId: "mbx_1", folder: "inbox", subject: "s", body: SECRETS[0]! });
    writer.close();
    e2ee.lock();
    const fts = inlineFts((await wasmMemory()).sql);
    const indexer = searchIndexer({ e2ee, fts, table: "messages", searchField: "body" });
    const storage = e2eeOfflineStorage(memoryStorage({ schema, queries: {} }), { e2ee, search: [{ indexer, fn: "messages:list" }] });
    const c = client(s, [e2ee.plugin], { storage });
    const off = c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, () => {});
    await new Promise((r) => setTimeout(r, 40));
    expect((await fts.stats(indexer.name)).count).toBe(0);
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    await eventually(async () => (await fts.stats(indexer.name)).count === 1);
    expect((await indexer.search("merger")).length).toBe(1);
    off();
    c.close();
  });
});

describe("mutations sealed before an epoch rotation, restored after a restart", () => {
  /** A sealed `messages:send` stored as the queue of a client that closed before sending it (epoch 1). */
  async function queued(e2ee: E2eeClient, backend: MemoryBackend, body: string) {
    const call = { kind: "mutation", fn: "messages:send", shard: SHARD } as const;
    const m = e2ee.seal({ mailboxId: "mbx_1", folder: "inbox", subject: "s", body }, call);
    const args = await m.wireArgs;
    const record: PendingMutationRecord = { mid: `mid-${body.length}`, shard: SHARD, fn: "messages:send", args, createdAt: Date.now() };
    const storage = memoryStorage({ schema, backend, queries: {} });
    await storage.load();
    await storage.persistPending.put(record);
    await storage.flush?.();
    return record;
  }
  /** The org rotated mailbox:mbx_1 to epoch 2 while the first client was gone. */
  function rotate(w: ReturnType<typeof world>) {
    const sec = newScopeSecret();
    w.event({ type: "rotate_scope_epoch", scope: "mailbox:mbx_1", epoch: 2, publicKey: scopePublicKey(sec, "x25519", w.ref("mailbox:mbx_1", 2)) });
    return sec;
  }

  it("a member: sealed again under the new epoch, same mid, before it is sent", async () => {
    const w = world();
    const first = e2eeClient({ manifest });
    w.fill(first.keyring);
    first.unlock({ userId: "ana", org: w.verify() });
    const backend = new MemoryBackend(schema);
    const record = await queued(first, backend, SECRETS[0]!);
    expect((record.args._e2ee as { epoch: number }).epoch).toBe(1);
    const sec = rotate(w);
    // After the restart: unlocked with the new verification (the epoch-2 key from its keybox).
    const e2ee = e2eeClient({ manifest });
    w.fill(e2ee.keyring);
    e2ee.keyring.addScope(w.ref("mailbox:mbx_1", 2), sec, "x25519");
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const s = guardedServer(() => 2);
    const results: unknown[] = [];
    const c = client(s, [e2ee.plugin], { storage: e2eeOfflineStorage(memoryStorage({ schema, backend, queries: {} }), { e2ee }), onRestoredMutationResult: (_r: unknown, x: unknown) => results.push(x) });
    await until(() => s.rows(SHARD, "messages").length === 1);
    const row = s.rows(SHARD, "messages")[0]!;
    expect((row._e2ee as { epoch: number }).epoch).toBe(2);
    expect(row._id).toBe(record.args.id);
    expect(((await e2ee.decode([row], { kind: "query", fn: "messages:list", shard: SHARD })) as Msg[])[0]!.body).toBe(SECRETS[0]);
    await until(() => results.length === 1);
    expect(results[0]).toMatchObject({ ok: true });
    expect([...backend.pending.keys()]).toEqual([]);
    c.close();
  });

  it("a removed member (no epoch-2 key): dropped and reported, never sent under the old epoch", async () => {
    const w = world();
    const first = e2eeClient({ manifest });
    w.fill(first.keyring);
    first.unlock({ userId: "ana", org: w.verify() });
    const backend = new MemoryBackend(schema);
    const record = await queued(first, backend, SECRETS[1]!);
    rotate(w);
    const e2ee = e2eeClient({ manifest });
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const s = guardedServer(() => 2);
    const refused: Array<[PendingMutationRecord, unknown]> = [];
    const c = client(s, [e2ee.plugin], { storage: e2eeOfflineStorage(memoryStorage({ schema, backend, queries: {} }), { e2ee, onRefused: (r, e) => refused.push([r, e]) }) });
    await c.ready();
    await until(() => refused.length === 1);
    expect(refused[0]![0].mid).toBe(record.mid);
    expect(refused[0]![1]).toMatchObject({ code: "E2eePolicyRefused", data: { reason: "epoch" } });
    await new Promise((r) => setTimeout(r, 30));
    expect(s.rows(SHARD, "messages")).toEqual([]);
    expect([...backend.pending.keys()]).toEqual([]);
    c.close();
  });

  it("restored while locked: the server refuses it (E2eeStaleEpoch), it is sealed again once unlocked", async () => {
    const w = world();
    const first = e2eeClient({ manifest });
    w.fill(first.keyring);
    first.unlock({ userId: "ana", org: w.verify() });
    const backend = new MemoryBackend(schema);
    const record = await queued(first, backend, SECRETS[2]!);
    const sec = rotate(w);
    const e2ee = e2eeClient({ manifest });
    const s = guardedServer(() => 2);
    const results: unknown[] = [];
    // `c` is assigned before any restored result can arrive (it needs a round trip).
    // eslint-disable-next-line prefer-const
    let c: ReturnType<typeof client>;
    c = client(s, [e2ee.plugin], {
      storage: e2eeOfflineStorage(memoryStorage({ schema, backend, queries: {} }), { e2ee }),
      onRestoredMutationResult: e2eeRestoredMutations({ e2ee, client: () => c as never, onResult: (_r, x) => results.push(x) }),
    });
    // Locked at boot: the record goes out as it was stored (epoch 1) and the server's guard refuses it.
    await new Promise((r) => setTimeout(r, 40));
    expect(s.rows(SHARD, "messages")).toEqual([]);
    // The user unlocks (the epoch-2 key is in the keyring): sealed again and sent as a new mutation.
    w.fill(e2ee.keyring);
    e2ee.keyring.addScope(w.ref("mailbox:mbx_1", 2), sec, "x25519");
    e2ee.unlock({ userId: "ana", org: w.verify() });
    await until(() => s.rows(SHARD, "messages").length === 1);
    const row = s.rows(SHARD, "messages")[0]!;
    expect((row._e2ee as { epoch: number }).epoch).toBe(2);
    expect(row._id).toBe(record.args.id);
    await until(() => results.length === 1);
    expect(results[0]).toMatchObject({ ok: true });
    c.close();
  });
});
