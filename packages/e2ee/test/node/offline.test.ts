// PR 6 `/offline` (docs/design/e2ee.md §2.2.3, §8.2; requirements deferred by PR 5) over the real offline store
// (`@freecorps/ember-offline` memory backend) and an `EmberClient`:
// - zero plaintext at rest: the store holds envelopes only (values, replicated rows, pending mutations), and the
//   boundary refuses a decrypted document or an encrypted field in clear of a "required" table;
// - the offline tap feeds the Search Indexer (incremental updates at their shard version);
// - a mutation sealed before a scope rotation and restored after a restart is sealed again under the new epoch with
//   the SAME mid (a member), dropped (a removed member: `E2eePolicyRefused { epoch }`, nothing sent), or, restored
//   while locked, refused by the server (`E2eeStaleEpoch`) and sealed again once unlocked.
import { defineSchema, defineTable, v } from "@freecorps/ember-server";
import { unsafeRef, encodeJson, type PendingMutationRecord, type PendingStorage, type StorageAdapter } from "@freecorps/ember-client";
import { FakeEmberServer, FakeFunctionError } from "@freecorps/ember-client/testing";
import { MemoryBackend, memoryStorage } from "@freecorps/ember-offline";
import { describe, expect, it, vi } from "vitest";
import { e2eeClient, type E2eeClient } from "../../src/client-plugin.ts";
import { newScopeSecret, scopePublicKey } from "../../src/keys.ts";
import { e2eeOfflineStorage, e2eeRestoredMutations } from "../../src/offline.ts";
import { searchIndexer } from "../../src/search/indexer.ts";
import { inlineFts } from "../../src/search/memory-fts-worker.ts";
import { api, client, manifest, SHARD, until, world, type Msg, resetOrg } from "../client-world.ts";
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
function guardedServer(current: () => number, calls: number[] = []) {
  return new FakeEmberServer({
    verify: (t) => ({ subject: t.startsWith("user:") ? t.slice(5) : (JSON.parse(atob(t.split(".")[1]!)) as { sub: string }).sub }),
    queries: { "messages:list": (db, { mailboxId }) => db.where("messages", "mailboxId", mailboxId) },
    mutations: {
      "messages:send": (db, { id, ...doc }) => {
        const env = doc._e2ee as { epoch: number } | undefined;
        // Every envelope epoch the server saw (refused or not).
        if (env) calls.push(env.epoch);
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
    // A secret word counts as leaked only as a token of its own: the dump also holds millisecond timestamps and base64
    // ciphertext, where "7319" turns up by chance (CI on #273 failed that way). Neighbours from the digit/base64/base64url
    // alphabets therefore do not count as a leak; any other neighbour (space, quote, punctuation) does.
    const leaks = (needle: string, text = disk) => new RegExp(`(?<![A-Za-z0-9+/_-])${needle}(?![A-Za-z0-9+/_-])`).test(text);
    for (const secret of SECRETS) expect(disk.includes(secret), secret).toBe(false);
    for (const word of ["quarterly", "7319", "salary"]) expect(leaks(word), word).toBe(false);
    // The check itself: a token in clear is caught, the same digits inside a timestamp or a base64 run are not.
    expect([`{"b":"code 7319"}`, `{"t":17650519373190}`, `{"c":"ab7319Zx"}`].map((s) => leaks("7319", s))).toEqual([true, false, false]);

    // The boundary: a decrypted document, or an encrypted field in clear of a "required" table, never gets in.
    const decoded = seen.at(-1)![0]!;
    expect(() => storage.applyPatch({ shard: SHARD, fn: "messages:list", args: {}, argsJson: "{}", value: [decoded], version: 99 })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput", data: { what: "offline", reason: "mismatch" } }));
    expect(() => storage.applyPatch({ shard: SHARD, fn: "x:y", args: {}, argsJson: "{}", value: { nested: [{ _id: "msg_01HZZZZZZZZZZZZZZZZZZZZZZZ", body: "forged" }] }, version: 99 })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
    expect(() => storage.persistPending.put({ mid: "m1", shard: SHARD, fn: "messages:send", args: { mailboxId: "mbx_1", body: "in clear" }, createdAt: 0 })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
    // PR 8: an encrypted file's reference (its File DEK) copied out of a decrypted document, under any field name or
    // in an object without `_id`, in a value or in a pending mutation's args.
    const ref = { v: 1, id: "_storage_01HZZZZZZZZZZZZZZZZZZZZZZZ", key: new Uint8Array(32).fill(7), fid: new Uint8Array(16), chunk: 1 << 20, size: 10, sha256: "0".repeat(64), name: "contrato.pdf" };
    expect(() => storage.applyPatch({ shard: SHARD, fn: "x:y", args: {}, argsJson: "{}", value: { cache: [{ attachment: ref }] }, version: 101 })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput", data: { what: "offline", reason: "mismatch" } }));
    expect(() => storage.applyPatch({ shard: SHARD, fn: "x:y", args: {}, argsJson: "{}", value: { ...ref, key: { $bytes: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc" } }, version: 102 })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
    expect(() => storage.persistPending.put({ mid: "m2", shard: SHARD, fn: "notes:add", args: { text: "x", file: ref }, createdAt: 0 })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput" }));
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
  async function queued(e2ee: E2eeClient, backend: MemoryBackend, body: string, identity?: PendingMutationRecord["identity"]) {
    const call = { kind: "mutation", fn: "messages:send", shard: SHARD } as const;
    const m = e2ee.seal({ mailboxId: "mbx_1", folder: "inbox", subject: "s", body }, call);
    const args = await m.wireArgs;
    const record: PendingMutationRecord = { mid: `mid-${body.length}`, shard: SHARD, fn: "messages:send", args, createdAt: Date.now(), ...(identity && { identity }) };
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
    const calls: number[] = [];
    const s = guardedServer(() => 2, calls);
    const results: unknown[] = [];
    const storage = e2eeOfflineStorage(memoryStorage({ schema, backend, queries: {} }), { e2ee });
    // `c` is assigned before any restored result can arrive (it needs a round trip).
    // eslint-disable-next-line prefer-const
    let c: ReturnType<typeof client>;
    c = client(s, [e2ee.plugin], {
      storage,
      onRestoredMutationResult: e2eeRestoredMutations({ e2ee, client: () => c as never, storage, onResult: (_r, x) => results.push(x) }),
    });
    // Locked at boot: the record goes out as it was stored (epoch 1) and the server's guard refuses it.
    await until(() => calls.length === 1);
    expect(calls).toEqual([1]);
    expect(s.rows(SHARD, "messages")).toEqual([]);
    // Parked durably while it waits for the unlock: the refused record replaced on disk by its copy (same args).
    await until(() => [...backend.pending.keys()].join() === `${record.mid}.e2ee1`);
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
    expect(calls).toEqual([1, 2]);
    // The parked copy is gone once the new record was stored, and the new one once it ran.
    await until(() => backend.pending.size === 0);
    c.close();
  });

  it.each([false, true])("restored while locked, unlocked before the socket opens: refused as stale, sealed again, and it runs once (a storage of several tabs: %s)", async (tabs) => {
    const w = world();
    const first = e2eeClient({ manifest });
    w.fill(first.keyring);
    first.unlock({ userId: "ana", org: w.verify() });
    const backend = new MemoryBackend(schema);
    await queued(first, backend, SECRETS[2]!, { subject: "ana" });
    const sec = rotate(w);
    const e2ee = e2eeClient({ manifest });
    const s = guardedServer(() => 2);
    s.refuseConnections = 1e6;
    const results: unknown[] = [];
    const inner = memoryStorage({ schema, backend, queries: {} });
    const { persistPending } = inner;
    const load = vi.spyOn(persistPending, "load");
    if (tabs) persistPending.has = (mids) => mids.filter((mid) => backend.pending.has(mid));
    const storage = e2eeOfflineStorage(inner, { e2ee });
    // eslint-disable-next-line prefer-const
    let c: ReturnType<typeof client>;
    // (Signed in as who called it: a record with no identity goes another way.)
    const auth = () => `h.${btoa(JSON.stringify({ sub: "ana", exp: 4e9 })).replace(/=+$/, "")}.s`;
    c = client(s, [e2ee.plugin], { auth, storage, onRestoredMutationResult: e2eeRestoredMutations({ e2ee, client: () => c as never, storage, onResult: (_r, x) => results.push(x) }) });
    await c.ready();
    w.fill(e2ee.keyring);
    e2ee.keyring.addScope(w.ref("mailbox:mbx_1", 2), sec, "x25519");
    e2ee.unlock({ userId: "ana", org: w.verify() });
    await new Promise((r) => setTimeout(r, 20));
    expect(load).toHaveBeenCalledTimes(1);
    s.refuseConnections = 0;
    await until(() => results.length === 1);
    expect(results[0]).toMatchObject({ ok: true });
    expect(s.rows(SHARD, "messages").map((r) => (r._e2ee as { epoch: number }).epoch)).toEqual([2]);
    await until(() => backend.pending.size === 0);
    c.close();
  });

  it("resealed at load but the store of it fails: the record kept as it was on disk (never lost, never handed out unstored)", async () => {
    const w = world();
    const first = e2eeClient({ manifest });
    w.fill(first.keyring);
    first.unlock({ userId: "ana", org: w.verify() });
    const backend = new MemoryBackend(schema);
    const record = await queued(first, backend, SECRETS[1]!);
    const sec = rotate(w);
    const e2ee = e2eeClient({ manifest });
    w.fill(e2ee.keyring);
    e2ee.keyring.addScope(w.ref("mailbox:mbx_1", 2), sec, "x25519");
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const inner = memoryStorage({ schema, backend, queries: {} });
    await inner.load();
    const pp = inner.persistPending;
    const refused: unknown[] = [];
    const storage = e2eeOfflineStorage({ ...inner, persistPending: { ...pp, load: () => pp.load(), put: async () => Promise.reject(new Error("quota")), remove: (m: string) => pp.remove(m) } } as never, { e2ee, onRefused: (_r, e) => refused.push(e) });
    const out = await storage.persistPending.load();
    expect(out).toHaveLength(1);
    expect(out[0]!.args).toBe(record.args);
    expect([...backend.pending.keys()]).toEqual([record.mid]);
    expect(refused).toEqual([]);
  });

  it("S2: refused while locked, then a restart before any unlock: the parked copy is restored and sent then", async () => {
    const w = world();
    const first = e2eeClient({ manifest });
    w.fill(first.keyring);
    first.unlock({ userId: "ana", org: w.verify() });
    const backend = new MemoryBackend(schema);
    const record = await queued(first, backend, SECRETS[0]!);
    const sec = rotate(w);
    const calls: number[] = [];
    const s = guardedServer(() => 2, calls);
    {
      const e2ee = e2eeClient({ manifest });
      const storage = e2eeOfflineStorage(memoryStorage({ schema, backend, queries: {} }), { e2ee });
      // eslint-disable-next-line prefer-const
      let c: ReturnType<typeof client>;
      c = client(s, [e2ee.plugin], { storage, onRestoredMutationResult: e2eeRestoredMutations({ e2ee, client: () => c as never, storage }) });
      await until(() => calls.length === 1);
      await until(() => [...backend.pending.keys()].join() === `${record.mid}.e2ee1`);
      // The app closes while still locked: the wait for an unlock lived only in memory.
      c.close();
    }
    // The next boot: unlocked this time, the parked copy is revalidated, sealed again and sent.
    const e2ee = e2eeClient({ manifest });
    w.fill(e2ee.keyring);
    e2ee.keyring.addScope(w.ref("mailbox:mbx_1", 2), sec, "x25519");
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const storage = e2eeOfflineStorage(memoryStorage({ schema, backend, queries: {} }), { e2ee });
    const c = client(s, [e2ee.plugin], { storage });
    await until(() => s.rows(SHARD, "messages").length === 1);
    expect((s.rows(SHARD, "messages")[0]!._e2ee as { epoch: number }).epoch).toBe(2);
    expect(s.rows(SHARD, "messages")[0]!._id).toBe(record.args.id);
    expect(calls).toEqual([1, 2]);
    await until(() => backend.pending.size === 0);
    c.close();
  });
});

describe("e2eeRestoredMutations: identity, a lagging verification, a storage that fails", () => {
  /** A sealed `messages:send` of `user` (epoch 1), the org rotated to epoch 2 since. */
  async function refusedSetup() {
    const w = world();
    const e2ee = e2eeClient({ manifest });
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const args = await e2ee.seal({ mailboxId: "mbx_1", folder: "inbox", subject: "s", body: "ana's secret" }, { kind: "mutation", fn: "messages:send", shard: SHARD }).wireArgs;
    const record: PendingMutationRecord = { mid: "m1", shard: SHARD, fn: "messages:send", args, createdAt: Date.now(), identity: { subject: "ana" } };
    e2ee.lock("signOut");
    const sec = newScopeSecret();
    w.event({ type: "rotate_scope_epoch", scope: "mailbox:mbx_1", epoch: 2, publicKey: scopePublicKey(sec, "x25519", w.ref("mailbox:mbx_1", 2)) });
    const backend = new MemoryBackend(schema);
    const inner = memoryStorage({ schema, backend, queries: {} });
    await inner.load();
    await inner.persistPending.put(record);
    const storage = e2eeOfflineStorage(inner, { e2ee });
    const sent: { as: string | null; epoch: number }[] = [];
    const refused: unknown[] = [];
    const fake = {
      mutation: async (_r: never, a: never) => {
        const args = a as Record<string, unknown>;
        // What the client does with a new mutation: stores it (through the wrapper), then sends it.
        await storage.persistPending.put({ mid: "new-1", shard: SHARD, fn: "messages:send", args, createdAt: Date.now() });
        sent.push({ as: e2ee.getState().userId, epoch: (args._e2ee as { epoch: number }).epoch });
        // Settled, then removed (the client settles the caller and removes the record in a later turn).
        void Promise.resolve().then(() => storage.persistPending.remove("new-1"));
        return null;
      },
    };
    const unlockAs = (userId: string) => {
      w.fill(e2ee.keyring);
      e2ee.keyring.addScope(w.ref("mailbox:mbx_1", 2), sec, "x25519");
      e2ee.unlock({ userId, org: w.verify() });
    };
    return { w, e2ee, record, storage, inner, backend, sent, refused, fake, unlockAs, sec };
  }
  /** What the client does on the refusal: hands it over, then removes the refused record. */
  function refuse(h: ReturnType<typeof e2eeRestoredMutations>, x: Awaited<ReturnType<typeof refusedSetup>>, data?: unknown) {
    h(x.record, { ok: false, error: { code: "E2eeStaleEpoch", ...(data ? { data } : {}) } });
    void Promise.resolve().then(() => x.storage.persistPending.remove(x.record.mid));
  }

  it("S1: Ana's record refused while locked is never sent once BOB unlocks (onRefused, identity)", async () => {
    const x = await refusedSetup();
    const h = e2eeRestoredMutations({ e2ee: x.e2ee, client: () => x.fake, storage: x.storage, onRefused: (_r, e) => x.refused.push(e) });
    refuse(h, x);
    await until(() => [...x.backend.pending.keys()].join() === "m1.e2ee1");
    x.unlockAs("bob");
    await until(() => x.refused.length === 1);
    expect(x.refused[0]).toMatchObject({ code: "E2eePolicyRefused", data: { reason: "identity" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(x.sent).toEqual([]);
    expect(x.backend.pending.size).toBe(0);
  });

  it("the same user unlocks: sealed again and sent as her; the parked copy goes once the new record is stored", async () => {
    const x = await refusedSetup();
    const h = e2eeRestoredMutations({ e2ee: x.e2ee, client: () => x.fake, storage: x.storage, onRefused: (_r, e) => x.refused.push(e) });
    refuse(h, x);
    await until(() => [...x.backend.pending.keys()].join() === "m1.e2ee1");
    x.unlockAs("ana");
    await until(() => x.sent.length === 1);
    expect(x.sent).toEqual([{ as: "ana", epoch: 2 }]);
    await until(() => x.backend.pending.size === 0);
    expect(x.refused).toEqual([]);
  });

  it("the server's epoch is newer than the client's: the org is verified again first (else onRefused, not sealed under the stale epoch)", async () => {
    const x = await refusedSetup();
    // The server says 3; the client's verification says 2.
    const sec3 = newScopeSecret();
    const h0 = e2eeRestoredMutations({ e2ee: x.e2ee, client: () => x.fake, storage: x.storage, onRefused: (_r, e) => x.refused.push(e) });
    refuse(h0, x, { scope: "mailbox:mbx_1", epoch: 1, current: 3 });
    x.unlockAs("ana");
    await until(() => x.refused.length === 1);
    expect(x.refused[0]).toMatchObject({ code: "E2eeStaleEpoch" });
    expect(x.sent).toEqual([]);
    await until(() => x.backend.pending.size === 0);

    // With `verifyOrg`: the newer chain is fetched and the record sealed under epoch 3.
    const y = await refusedSetup();
    const h = e2eeRestoredMutations({
      e2ee: y.e2ee,
      client: () => y.fake,
      storage: y.storage,
      onRefused: (_r, e) => y.refused.push(e),
      verifyOrg: async () => {
        y.w.event({ type: "rotate_scope_epoch", scope: "mailbox:mbx_1", epoch: 3, publicKey: scopePublicKey(sec3, "x25519", y.w.ref("mailbox:mbx_1", 3)) });
        y.e2ee.keyring.addScope(y.w.ref("mailbox:mbx_1", 3), sec3, "x25519");
        return y.w.verify();
      },
    });
    refuse(h, y, { scope: "mailbox:mbx_1", epoch: 1, current: 3 });
    y.unlockAs("ana");
    await until(() => y.sent.length === 1);
    expect(y.sent).toEqual([{ as: "ana", epoch: 3 }]);
    expect(y.refused).toEqual([]);
  });

  it("refused again after it was sealed again: onRefused, nothing left queued", async () => {
    const x = await refusedSetup();
    const stale = { mutation: async () => Promise.reject(Object.assign(new Error("stale"), { code: "E2eeStaleEpoch" })) };
    const h = e2eeRestoredMutations({ e2ee: x.e2ee, client: () => stale, storage: x.storage, onRefused: (_r, e) => x.refused.push(e) });
    refuse(h, x);
    x.unlockAs("ana");
    await until(() => x.refused.length === 1);
    expect(x.refused[0]).toMatchObject({ code: "E2eeStaleEpoch" });
    await until(() => x.backend.pending.size === 0);
    // Parked MAX_RETRIES times across restarts: given up.
    const y = await refusedSetup();
    const h2 = e2eeRestoredMutations({ e2ee: y.e2ee, client: () => y.fake, storage: y.storage, onRefused: (_r, e) => y.refused.push(e) });
    h2({ ...y.record, mid: "m1.e2ee3" }, { ok: false, error: { code: "E2eeStaleEpoch" } });
    expect(y.refused).toHaveLength(1);
  });

  it("the park itself fails: the refused record stays on disk (its removal held), and goes once the new one is sent", async () => {
    const x = await refusedSetup();
    const real = (x as { backend: MemoryBackend }).backend;
    const inner = memoryStorage({ schema, backend: real, queries: {} }).persistPending;
    // A storage whose next put fails (quota): the parked copy is not stored.
    const failing = e2eeOfflineStorage(
      {
        ...memoryStorage({ schema, backend: real, queries: {} }),
        persistPending: { ...inner, put: async (r: PendingMutationRecord) => (r.mid === "m1.e2ee1" ? Promise.reject(new Error("quota")) : inner.put(r)), remove: (m: string) => inner.remove(m) },
      } as never,
      { e2ee: x.e2ee },
    );
    // The client stores its new mutation through the storage it was given (`failing` here).
    const viaFailing = {
      mutation: async (_r: never, a: never) => {
        await failing.persistPending.put({ mid: "new-1", shard: SHARD, fn: "messages:send", args: a as Record<string, unknown>, createdAt: Date.now() });
        x.sent.push({ as: x.e2ee.getState().userId, epoch: ((a as Record<string, unknown>)._e2ee as { epoch: number }).epoch });
        void Promise.resolve().then(() => failing.persistPending.remove("new-1"));
        return null;
      },
    };
    const h = e2eeRestoredMutations({ e2ee: x.e2ee, client: () => viaFailing, storage: failing, onRefused: (_r, e) => x.refused.push(e) });
    h(x.record, { ok: false, error: { code: "E2eeStaleEpoch" } });
    void Promise.resolve().then(() => failing.persistPending.remove(x.record.mid));
    await new Promise((r) => setTimeout(r, 20));
    expect([...real.pending.keys()]).toEqual(["m1"]);
    x.unlockAs("ana");
    await until(() => x.sent.length === 1);
    await until(() => real.pending.size === 0);
  });
});

describe("e2eeOfflineStorage: the boundary on the way back (CodeRabbit / Mira)", () => {
  it("a pending record with plaintext on disk is removed and never handed out; a local value with plaintext is not shown", async () => {
    const w = world();
    const e2ee = e2eeClient({ manifest });
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const backend = new MemoryBackend(schema);
    const inner = memoryStorage({ schema, backend, queries: {} });
    await inner.load();
    // Written by a build without the wrapper: a required table's field in clear in a queued mutation.
    await inner.persistPending.put({ mid: "plain", shard: SHARD, fn: "messages:send", args: { id: "msg_01HZZZZZZZZZZZZZZZZZZZZZZA", mailboxId: "mbx_1", folder: "inbox", subject: "s", body: "in clear" }, createdAt: 1 });
    const refused: unknown[] = [];
    const storage = e2eeOfflineStorage(inner, { e2ee, onRefused: (_r, e) => refused.push(e) });
    expect(await storage.persistPending.load()).toEqual([]);
    expect(refused).toHaveLength(1);
    expect(backend.pending.size).toBe(0);
    // A local value that carries an encrypted field of a required table in clear: no local value.
    const fakeInner = { ...inner, runQueryLocally: () => ({ value: [{ _id: "msg_01HZZZZZZZZZZZZZZZZZZZZZZA", body: "in clear" }], source: "local" as const }) };
    const st2 = e2eeOfflineStorage(fakeInner as never, { e2ee });
    expect(st2.runQueryLocally({ fn: "messages:list", args: {}, shard: SHARD } as never)).toBeUndefined();
  });
});

describe("fix round 2 (security re-check N-a, N-b, N-f; CodeRabbit)", () => {
  /** A sealed `messages:send` of Ana (epoch 1) on disk, the scope rotated to epoch 2 since; Ana locked. */
  async function staleOnDisk() {
    const w = world();
    const e2ee = e2eeClient({ manifest });
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const args = await e2ee.seal({ mailboxId: "mbx_1", folder: "inbox", subject: "s", body: "ana's secret" }, { kind: "mutation", fn: "messages:send", shard: SHARD }).wireArgs;
    const record: PendingMutationRecord = { mid: "m1", shard: SHARD, fn: "messages:send", args, createdAt: Date.now(), identity: { subject: "ana" } };
    e2ee.lock("signOut");
    const sec = newScopeSecret();
    w.event({ type: "rotate_scope_epoch", scope: "mailbox:mbx_1", epoch: 2, publicKey: scopePublicKey(sec, "x25519", w.ref("mailbox:mbx_1", 2)) });
    const backend = new MemoryBackend(schema);
    const inner = memoryStorage({ schema, backend, queries: {} });
    await inner.load();
    await inner.persistPending.put(record);
    const unlockAs = (userId: string, withEpoch2 = true) => {
      w.fill(e2ee.keyring);
      if (withEpoch2) e2ee.keyring.addScope(w.ref("mailbox:mbx_1", 2), sec, "x25519");
      e2ee.unlock({ userId, org: w.verify() });
    };
    return { w, e2ee, record, backend, inner, unlockAs, sec };
  }
  /** A client stand-in: stores the new mutation through `storage`, then answers with `answer(n)` (n: its call count). */
  function fakeClient(storage: StorageAdapter, answer: (n: number) => unknown, opts: { store?: boolean } = {}) {
    const calls: number[] = [];
    let mids = 0;
    return {
      calls,
      mutation: async (_r: never, a: never) => {
        const args = a as Record<string, unknown>;
        const n = calls.push((args._e2ee as { epoch: number }).epoch);
        if (opts.store === false) throw Object.assign(new Error("client closed"), { code: "closed" });
        const mid = `new-${++mids}`;
        await storage.persistPending.put({ mid, shard: SHARD, fn: "messages:send", args, createdAt: Date.now() });
        const out = answer(n);
        void Promise.resolve().then(() => storage.persistPending.remove(mid));
        if (out instanceof Error) throw out;
        return out;
      },
    };
  }
  const staleErr = () => Object.assign(new Error("stale"), { code: "E2eeStaleEpoch" });

  it("CodeRabbit (client-plugin.ts:1096): a replacement refused as stale in this session is sealed and sent again, not given up", async () => {
    const x = await staleOnDisk();
    const storage = e2eeOfflineStorage(x.inner, { e2ee: x.e2ee });
    const refused: unknown[] = [];
    const results: unknown[] = [];
    // The first resend waited behind other mutations and the scope moved meanwhile: refused once, then accepted.
    const c = fakeClient(storage, (n) => (n === 1 ? staleErr() : "ok"));
    const h = e2eeRestoredMutations({ e2ee: x.e2ee, client: () => c, storage, onRefused: (_r, e) => refused.push(e), onResult: (_r, r) => results.push(r) });
    h(x.record, { ok: false, error: staleErr() });
    void Promise.resolve().then(() => storage.persistPending.remove(x.record.mid));
    x.unlockAs("ana");
    await until(() => results.length === 1);
    expect(results[0]).toEqual({ ok: true, value: "ok" });
    expect(c.calls).toEqual([2, 2]);
    expect(refused).toEqual([]);
    await until(() => x.backend.pending.size === 0);
  });

  it("N-b: the cap counts refusals of the logical mutation, carried across the resend (the link's n) and in this session", async () => {
    const x = await staleOnDisk();
    const storage = e2eeOfflineStorage(x.inner, { e2ee: x.e2ee });
    const refused: unknown[] = [];
    // A replacement restored after a restart, already refused 3 times: given up at once (not parked under its own mid).
    const h = e2eeRestoredMutations({ e2ee: x.e2ee, client: () => fakeClient(storage, () => "ok"), storage, onRefused: (_r, e) => refused.push(e) });
    h({ ...x.record, mid: "sess-9", e2eeRetry: { of: "m1.e2ee1", n: 3 } } as PendingMutationRecord, { ok: false, error: staleErr() });
    expect(refused).toHaveLength(1);
    // Refused once before: parked under the logical base with the next count.
    // (On disk, as whatever a restart sends again.)
    const seven = { ...x.record, mid: "sess-7", e2eeRetry: { of: "m1.e2ee1", n: 1 } } as PendingMutationRecord;
    await x.inner.persistPending.put(seven);
    h(seven, { ok: false, error: staleErr() });
    await until(() => x.backend.pending.has("m1.e2ee2"));
    expect((x.backend.pending.get("m1.e2ee2") as { e2eeRetry?: unknown }).e2eeRetry).toBeUndefined();
    // In this session: always stale.
    const y = await staleOnDisk();
    const st2 = e2eeOfflineStorage(y.inner, { e2ee: y.e2ee });
    const always = fakeClient(st2, () => staleErr());
    const refused2: unknown[] = [];
    const h2 = e2eeRestoredMutations({ e2ee: y.e2ee, client: () => always, storage: st2, onRefused: (_r, e) => refused2.push(e) });
    h2(y.record, { ok: false, error: staleErr() });
    void Promise.resolve().then(() => st2.persistPending.remove(y.record.mid));
    y.unlockAs("ana");
    await until(() => refused2.length === 1);
    // The restored refusal, then MAX_RETRIES (3) resends refused in this session: given up, not forever.
    expect(always.calls).toHaveLength(3);
    await until(() => y.backend.pending.size === 0);
  });

  it("CodeRabbit (offline.ts:366): a resend the client rejects before storing it keeps the parked copy for the next start", async () => {
    const x = await staleOnDisk();
    const storage = e2eeOfflineStorage(x.inner, { e2ee: x.e2ee });
    const results: unknown[] = [];
    const c = fakeClient(storage, () => "ok", { store: false });
    const h = e2eeRestoredMutations({ e2ee: x.e2ee, client: () => c, storage, onResult: (_r, r) => results.push(r) });
    h(x.record, { ok: false, error: staleErr() });
    void Promise.resolve().then(() => storage.persistPending.remove(x.record.mid));
    await until(() => [...x.backend.pending.keys()].join() === "m1.e2ee1");
    x.unlockAs("ana");
    await until(() => results.length === 1);
    expect(results[0]).toMatchObject({ ok: false, error: { code: "closed" } });
    await new Promise((r) => setTimeout(r, 20));
    expect([...x.backend.pending.keys()]).toEqual(["m1.e2ee1"]);
  });

  it("N-a (CodeRabbit offline.ts:364): a restart that finds the replacement and its parked copy drops the parked copy (and an older replacement)", async () => {
    const x = await staleOnDisk();
    await x.inner.persistPending.remove("m1");
    const P = { ...x.record, mid: "m1.e2ee1" };
    await x.inner.persistPending.put(P);
    await x.inner.persistPending.put({ ...x.record, mid: "s1-1", e2eeRetry: { of: "m1.e2ee1", n: 1 } } as PendingMutationRecord);
    await x.inner.persistPending.put({ ...x.record, mid: "s1-2", e2eeRetry: { of: "m1.e2ee1", n: 2 } } as PendingMutationRecord);
    await x.inner.persistPending.put({ ...x.record, mid: "other" });
    x.unlockAs("ana");
    const storage = e2eeOfflineStorage(memoryStorage({ schema, backend: x.backend, queries: {} }), { e2ee: x.e2ee });
    const out = await storage.persistPending.load();
    expect(out.map((r) => r.mid)).toEqual(["s1-2", "other"]);
    await until(() => [...x.backend.pending.keys()].sort().join() === "other,s1-2");
    // A parked copy marked in flight whose replacement never reached the disk: dropped and reported (it may have run).
    await x.inner.persistPending.put({ ...x.record, mid: "m2.e2ee1", e2eeSending: true } as PendingMutationRecord);
    const refused: unknown[] = [];
    const st2 = e2eeOfflineStorage(memoryStorage({ schema, backend: x.backend, queries: {} }), { e2ee: x.e2ee, onRefused: (_r, e) => refused.push(e) });
    expect((await st2.persistPending.load()).map((r) => r.mid)).toEqual(["s1-2", "other"]);
    expect(refused).toMatchObject([{ code: "E2eePolicyRefused", data: { reason: "replay" } }]);
    await until(() => !x.backend.pending.has("m2.e2ee1"));
  });

  it("N-a (probe P14): the app dies while the resealed mutation runs on the server; the restart runs it once, never the parked copy too", async () => {
    const w = world();
    const first = e2eeClient({ manifest });
    w.fill(first.keyring);
    first.unlock({ userId: "ana", org: w.verify() });
    const backend = new MemoryBackend(schema);
    const args = await first.seal({ mailboxId: "mbx_1", folder: "inbox", subject: "s", body: "x" }, { kind: "mutation", fn: "messages:send", shard: SHARD }).wireArgs;
    {
      const st = memoryStorage({ schema, backend, queries: {} });
      await st.load();
      await st.persistPending.put({ mid: "mid-1", shard: SHARD, fn: "messages:send", args, createdAt: Date.now() });
      await st.flush?.();
    }
    const sec = newScopeSecret();
    w.event({ type: "rotate_scope_epoch", scope: "mailbox:mbx_1", epoch: 2, publicKey: scopePublicKey(sec, "x25519", w.ref("mailbox:mbx_1", 2)) });
    const applied: string[] = [];
    let crash = true;
    // What is on disk when the app dies (the process gone: nothing after this point is written).
    let disk: Map<string, PendingMutationRecord> | undefined;
    // eslint-disable-next-line prefer-const
    let c: ReturnType<typeof client>;
    const s = new FakeEmberServer({
      queries: {},
      mutations: {
        // Not idempotent by document (a counter): a second execution is visible.
        "messages:send": (db, { id, ...doc }) => {
          if ((doc._e2ee as { epoch: number }).epoch < 2) throw new FakeFunctionError("E2eeStaleEpoch", "stale");
          applied.push(String(id));
          if (crash) {
            crash = false;
            // The app dies while this runs: the answer never reaches it.
            disk = new Map(backend.pending);
            c.close();
          }
          return db.insert("messages", { _id: `${String(id)}#${applied.length}`, ...doc });
        },
      },
    });
    const e2ee = e2eeClient({ manifest });
    const storage = e2eeOfflineStorage(memoryStorage({ schema, backend, queries: {} }), { e2ee });
    c = client(s, [e2ee.plugin], { storage, onRestoredMutationResult: e2eeRestoredMutations({ e2ee, client: () => c as never, storage }) });
    await until(() => [...backend.pending.keys()].join() === "mid-1.e2ee1");
    w.fill(e2ee.keyring);
    e2ee.keyring.addScope(w.ref("mailbox:mbx_1", 2), sec, "x25519");
    e2ee.unlock({ userId: "ana", org: w.verify() });
    await until(() => applied.length === 1);
    await new Promise((r) => setTimeout(r, 30));
    backend.pending.clear();
    for (const [k, r] of disk!) backend.pending.set(k, r);
    // The parked copy was marked in flight before the send (the client's store of the replacement may not have landed).
    expect(disk!.get("mid-1.e2ee1")).toMatchObject({ e2eeSending: true });
    for (const [k, r] of disk!) if (k !== "mid-1.e2ee1") expect(r).toMatchObject({ e2eeRetry: { of: "mid-1.e2ee1", n: 1 } });
    // Restart, unlocked as Ana.
    const e2 = e2eeClient({ manifest });
    w.fill(e2.keyring);
    e2.keyring.addScope(w.ref("mailbox:mbx_1", 2), sec, "x25519");
    e2.unlock({ userId: "ana", org: w.verify() });
    const refused: unknown[] = [];
    const st2 = e2eeOfflineStorage(memoryStorage({ schema, backend, queries: {} }), { e2ee: e2, onRefused: (_r, e) => refused.push(e) });
    // eslint-disable-next-line prefer-const
    let c2: ReturnType<typeof client>;
    c2 = client(s, [e2.plugin], { storage: st2, onRestoredMutationResult: e2eeRestoredMutations({ e2ee: e2, client: () => c2 as never, storage: st2 }) });
    await until(() => backend.pending.size === 0);
    await new Promise((r) => setTimeout(r, 50));
    expect(applied).toHaveLength(1);
    // The replacement was not on disk yet: the marked copy is reported (it may have run), never sent again.
    if (disk!.size === 1) expect(refused).toMatchObject([{ code: "E2eePolicyRefused", data: { reason: "replay" } }]);
    else expect(refused).toEqual([]);
    c2.close();
  });

  it("N-f (CodeRabbit offline.ts:150): another user's stale record is left alone at load (not resealed, not dropped)", async () => {
    const x = await staleOnDisk();
    // Bob unlocks on the shared device (no epoch-2 key of Ana's mailbox): Ana's record stays for Ana.
    x.unlockAs("bob", false);
    const refused: unknown[] = [];
    const storage = e2eeOfflineStorage(x.inner, { e2ee: x.e2ee, onRefused: (_r, e) => refused.push(e) });
    const out = await storage.persistPending.load();
    expect(out).toHaveLength(1);
    expect(out[0]!.args).toBe(x.record.args);
    expect(refused).toEqual([]);
    expect([...x.backend.pending.keys()]).toEqual(["m1"]);
  });

  it("CodeRabbit (offline.ts:143): the owner is read for each record (another user unlocked during the first one's store)", async () => {
    const x = await staleOnDisk();
    const second = { ...x.record, mid: "m2" };
    await x.inner.persistPending.put(second);
    x.unlockAs("ana");
    const pp = x.inner.persistPending;
    let switched = false;
    const storage = e2eeOfflineStorage(
      {
        ...x.inner,
        persistPending: {
          ...pp,
          load: () => pp.load(),
          remove: (m: string) => pp.remove(m),
          put: async (r: PendingMutationRecord) => {
            await pp.put(r);
            // Ana's first record resealed and stored: the device locks, Bob unlocks.
            if (!switched) {
              switched = true;
              x.e2ee.lock();
              x.unlockAs("bob");
            }
          },
        },
      } as never,
      { e2ee: x.e2ee },
    );
    const out = await storage.persistPending.load();
    expect(out.map((r) => r.mid)).toEqual(["m1", "m2"]);
    // The second (Ana's) left exactly as it was: not resealed under Bob's session.
    expect(out[1]!.args).toBe(second.args);
    expect((out[0]!.args._e2ee as { epoch: number }).epoch).toBe(2);
  });

  it("CodeRabbit (offline.ts:214, :329): a cleanup that throws synchronously neither stops the load nor hides a refusal", async () => {
    const x = await staleOnDisk();
    const pp = x.inner.persistPending;
    await pp.put({ mid: "plain", shard: SHARD, fn: "messages:send", args: { id: "msg_01HZZZZZZZZZZZZZZZZZZZZZZA", mailboxId: "mbx_1", folder: "inbox", subject: "s", body: "in clear" }, createdAt: 0 });
    const throwing: PendingStorage = {
      getClientId: () => pp.getClientId(),
      setClientId: (id) => pp.setClientId(id),
      load: async () => [...(await pp.load())].sort((a, b) => a.createdAt - b.createdAt),
      put: (r) => pp.put(r),
      remove: () => {
        throw new Error("disk gone");
      },
    };
    const refused: unknown[] = [];
    const storage = e2eeOfflineStorage({ ...x.inner, persistPending: throwing } as never, { e2ee: x.e2ee, onRefused: (_r, e) => refused.push(e) });
    const out = await storage.persistPending.load();
    expect(out.map((r) => r.mid)).toEqual(["m1"]);
    expect(refused).toHaveLength(1);
    // The handler over a plain PendingStorage whose remove throws: Bob unlocks, Ana's record is refused all the same.
    const refused2: unknown[] = [];
    const h = e2eeRestoredMutations({ e2ee: x.e2ee, client: () => ({ mutation: async () => null }), storage: throwing, onRefused: (_r, e) => refused2.push(e) });
    h(x.record, { ok: false, error: staleErr() });
    x.unlockAs("bob");
    await until(() => refused2.length === 1);
    expect(refused2[0]).toMatchObject({ code: "E2eePolicyRefused", data: { reason: "identity" } });
  });
});

describe("#203: a restored mutation whose µs slot was taken (DocumentExists { slot: true })", () => {
  /**
   * The engine's rule on a fake server: the exact id → `DocumentExists { table, id }`; another id in its µs slot →
   * `{ slot: true }`. With `current`, then the epoch guard (`epochTriggers`): an older envelope → `E2eeStaleEpoch`.
   */
  function slotServer(sends: { table: string; id: string; sealed: boolean; epoch?: number }[] = [], current?: () => number) {
    const slotOf = (x: string) => x.slice(x.indexOf("_") + 1, x.indexOf("_") + 13);
    const insert = (table: string) => (db: { all(t: string): unknown[]; insert(t: string, d: Record<string, unknown>): unknown }, { id, ...doc }: Record<string, unknown>) => {
      const env = doc._e2ee as { scope: string; epoch: number } | undefined;
      sends.push({ table, id: id as string, sealed: env !== undefined, ...(env ? { epoch: env.epoch } : {}) });
      const rows = db.all(table) as { _id: string }[];
      if (rows.some((r) => r._id === id)) throw new FakeFunctionError("DocumentExists", `insert(): ${String(id)} already exists in ${table}`, { table, id });
      if (rows.some((r) => slotOf(r._id) === slotOf(id as string))) throw new FakeFunctionError("DocumentExists", `insert(): another document of ${table} holds the µs of ${String(id)}`, { table, id, slot: true });
      if (current && env && env.epoch < current()) throw new FakeFunctionError("E2eeStaleEpoch", "e2ee: sealed under a superseded epoch", { scope: env.scope, epoch: env.epoch, current: current() });
      return db.insert(table, { _id: id, ...doc });
    };
    const s = new FakeEmberServer({
      queries: { "messages:list": (db, { mailboxId }) => db.where("messages", "mailboxId", mailboxId), "notes:list": (db) => db.all("notes") },
      mutations: {
        "messages:send": insert("messages") as never,
        "notes:add": insert("notes") as never,
        "seed:insert": (db, { table, doc }) => db.insert(table as string, doc as Record<string, unknown>),
      },
    });
    return { s, sends, slotOf };
  }

  /** A call sealed by `e2ee` (a GENERATED id) and queued through the wrapper, as a client that closed before sending it. */
  async function queuedVia(e2ee: E2eeClient, backend: MemoryBackend, fn: "messages:send" | "notes:add", args: Record<string, unknown>) {
    const wire = await e2ee.seal(args, { kind: "mutation", fn, shard: SHARD }).wireArgs;
    const record: PendingMutationRecord = { mid: `q-${fn}`, shard: SHARD, fn, args: wire, createdAt: Date.now() };
    const inner = memoryStorage({ schema, backend, queries: {} });
    await inner.load();
    await e2eeOfflineStorage(inner, { e2ee }).persistPending.put(record);
    await inner.flush?.();
    return record;
  }

  /** The restart: a new plugin unlocked as `org`, a client over the same backend with the handler. */
  function restart(o: { backend: MemoryBackend; server: FakeEmberServer; org: ReturnType<typeof world>; verifyOrg?: (e2ee: E2eeClient) => Promise<ReturnType<ReturnType<typeof world>["verify"]>> }) {
    const e2ee = e2eeClient({ manifest });
    o.org.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: o.org.verify() });
    const storage = e2eeOfflineStorage(memoryStorage({ schema, backend: o.backend, queries: {} }), { e2ee });
    const results: unknown[] = [];
    const refused: unknown[] = [];
    const verifyOrg = o.verifyOrg;
    // eslint-disable-next-line prefer-const
    let c: ReturnType<typeof client>;
    c = client(o.server, [e2ee.plugin], {
      storage,
      onRestoredMutationResult: e2eeRestoredMutations({
        e2ee,
        client: () => c as never,
        storage,
        ...(verifyOrg ? { verifyOrg: () => verifyOrg(e2ee) } : {}),
        onResult: (_r, x) => results.push(x),
        onRefused: (_r, e) => refused.push(e),
      }),
    });
    return { e2ee, c, results, refused };
  }

  it("the generated id's identity is kept with the pending record; another document in its µs slot: sealed again under a FRESH id and written", async () => {
    const w = world();
    const first = e2eeClient({ manifest });
    w.fill(first.keyring);
    first.unlock({ userId: "ana", org: w.verify() });
    const backend = new MemoryBackend(schema);
    const record = await queuedVia(first, backend, "messages:send", { mailboxId: "mbx_1", folder: "inbox", subject: "s", body: SECRETS[0]! });
    const stored = [...backend.pending.values()][0] as { e2eeGenId?: unknown };
    expect(stored.e2eeGenId).toEqual({ userId: "ana", orgId: "acme", chainGen: 1 });
    expect(dump(backend)).not.toContain(SECRETS[0]);
    // Meanwhile another member's document took the same µs of the table (same ms and µs, other random characters).
    const { s, sends, slotOf } = slotServer();
    const oldId = record.args.id as string;
    const blocker = `${oldId.slice(0, oldId.indexOf("_") + 13)}${"0".repeat(14)}`;
    s.mutateDirect(SHARD, "seed:insert", { table: "messages", doc: { _id: blocker, mailboxId: "mbx_1", folder: "inbox" } });
    const r = restart({ backend, server: s, org: w });
    await until(() => r.results.length === 1);
    expect(r.results[0]).toMatchObject({ ok: true });
    expect(r.refused).toEqual([]);
    const mine = s.rows(SHARD, "messages").find((x) => x._id !== blocker)!;
    expect(mine._id).not.toBe(oldId);
    expect(slotOf(mine._id as string)).not.toBe(slotOf(oldId));
    expect(((await r.e2ee.decode([mine], { kind: "query", fn: "messages:list", shard: SHARD })) as Msg[])[0]!.body).toBe(SECRETS[0]);
    expect(sends.map((x) => x.id)).toEqual([oldId, mine._id]);
    await until(() => backend.pending.size === 0);
    r.c.close();
  });

  it.each([false, true, "reset"] as const)("checks the replacement origin after the in-flight mark (org changed: %s)", async (change) => {
    const switchOrg = change === true;
    const w = world();
    const reset = change === "reset" ? resetOrg(w, ["org:acme", "mailbox:mbx_1"]) : undefined;
    const next = switchOrg ? world({ user: w.ana, orgId: "globex" }) : w;
    let switched = false;
    const e2ee = e2eeClient({ manifest });
    const unlock = (org: typeof w) => {
      org.fill(e2ee.keyring);
      e2ee.unlock({ userId: "ana", org: org.verify() });
    };
    unlock(w);
    const backend = new MemoryBackend(schema);
    const record = await queuedVia(e2ee, backend, "messages:send", { mailboxId: "mbx_1", folder: "inbox", subject: "s", body: SECRETS[0]! });
    const inner = memoryStorage({ schema, backend, queries: {} });
    await inner.load();
    const pending = inner.persistPending;
    const storage = e2eeOfflineStorage({
      load: () => inner.load(),
      applyPatch: (update) => inner.applyPatch(update),
      runQueryLocally: (req) => inner.runQueryLocally(req),
      persistPending: {
        ...pending,
        async put(r) {
          await pending.put(r);
          if ((r as { e2eeSending?: boolean }).e2eeSending && !switched) {
            e2ee.lock();
            if (!reset) return unlock(next);
            switched = true;
            reset(e2ee);
          }
        },
      },
    }, { e2ee });
    const refused: unknown[] = [];
    const results: unknown[] = [];
    let sent = 0;
    const handler = e2eeRestoredMutations({
      e2ee, storage,
      client: () => ({
        async mutation(_fn, args) {
          sent++;
          await storage.persistPending.put({ ...record, mid: "replacement", args });
        },
      }),
      onRefused: (_r, e) => refused.push(e),
      onResult: (_r, result) => results.push(result),
    });
    handler(backend.pending.get(record.mid)!, { ok: false, error: { code: "DocumentExists", data: { slot: true, id: record.args.id } } });
    await storage.persistPending.remove(record.mid);
    if (switchOrg) {
      // Another org: what was sealed is not sent, and nothing is sealed again, until its own org is back (#788).
      const fresh = vi.spyOn(e2ee, "resealFreshId");
      await until(() => e2ee.getState().orgId === "globex");
      await new Promise((r) => setTimeout(r, 30));
      expect([sent, refused, results, [...backend.pending.keys()]]).toEqual([0, [], [], [`${record.mid}.e2ee1`]]);
      const before = fresh.mock.calls.length;
      await new Promise((r) => setTimeout(r, 30));
      expect(fresh.mock.calls.length).toBe(before);
      switched = true;
      e2ee.lock();
      unlock(w);
    }
    await until(() => refused.length + results.length === 1);
    // The org's chain was reset: a fresh id of the old one is not sent.
    if (reset) return expect([sent, refused, results, backend.pending.size]).toMatchObject([0, [{ code: "E2eePolicyRefused", data: { reason: "identity" } }], [], 0]);
    expect([...backend.pending.keys()]).toEqual(["replacement"]);
    expect([sent, refused]).toEqual([1, []]);
    expect(results).toMatchObject([{ ok: true }]);
    expect((backend.pending.get("replacement") as { e2eeOrg?: string }).e2eeOrg).toBe("acme");
  });

  it("the EXACT id exists (the mutation may have run, its dedup expired): never retried under another id", async () => {
    const w = world();
    const first = e2eeClient({ manifest });
    w.fill(first.keyring);
    first.unlock({ userId: "ana", org: w.verify() });
    const backend = new MemoryBackend(schema);
    const record = await queuedVia(first, backend, "messages:send", { mailboxId: "mbx_1", folder: "inbox", subject: "s", body: SECRETS[1]! });
    const { s, sends } = slotServer();
    s.mutateDirect(SHARD, "seed:insert", { table: "messages", doc: { _id: record.args.id, mailboxId: "mbx_1", folder: "inbox", _e2ee: record.args._e2ee } });
    const r = restart({ backend, server: s, org: w });
    await until(() => r.results.length === 1);
    expect(r.results[0]).toMatchObject({ ok: false, error: { code: "DocumentExists" } });
    await new Promise((x) => setTimeout(x, 30));
    expect(sends).toHaveLength(1);
    expect(s.rows(SHARD, "messages")).toHaveLength(1);
    await until(() => backend.pending.size === 0);
    r.c.close();
  });

  it("an app-given id taken in its slot is not replaced (no e2eeGenId); another org unlocked by then: it waits for its own, nothing sealed under the other's scope", async () => {
    const w = world();
    const first = e2eeClient({ manifest });
    w.fill(first.keyring);
    first.unlock({ userId: "ana", org: w.verify() });
    const backend = new MemoryBackend(schema);
    // The app's own id: kept as is, its slot refusal goes to onResult.
    const given = `msg_${"01HZY3Q8W5"}${"AB"}${"C".repeat(14)}`;
    const wire = await first.seal({ id: given, mailboxId: "mbx_1", folder: "inbox", subject: "s", body: "given" }, { kind: "mutation", fn: "messages:send", shard: SHARD }).wireArgs;
    expect(first.generatedOrigin(wire)).toBeUndefined();
    const { s, sends } = slotServer();
    s.mutateDirect(SHARD, "seed:insert", { table: "messages", doc: { _id: `msg_01HZY3Q8W5AB${"D".repeat(14)}`, mailboxId: "mbx_1" } });
    {
      const inner = memoryStorage({ schema, backend, queries: {} });
      await inner.load();
      await e2eeOfflineStorage(inner, { e2ee: first }).persistPending.put({ mid: "given", shard: SHARD, fn: "messages:send", args: wire, createdAt: Date.now() });
      await inner.flush?.();
    }
    expect(([...backend.pending.values()][0] as { e2eeGenId?: unknown }).e2eeGenId).toBeUndefined();
    const r = restart({ backend, server: s, org: w });
    await until(() => r.results.length === 1);
    expect(r.results[0]).toMatchObject({ ok: false, error: { code: "DocumentExists", data: { slot: true } } });
    expect(sends).toHaveLength(1);
    r.c.close();

    // A generated id, restored while ANOTHER org (globex) is unlocked: its fields are never sealed under globex.
    const backend2 = new MemoryBackend(schema);
    const record = await queuedVia(first, backend2, "messages:send", { mailboxId: "mbx_1", folder: "inbox", subject: "s", body: SECRETS[2]! });
    const srv = slotServer();
    const oldId = record.args.id as string;
    srv.s.mutateDirect(SHARD, "seed:insert", { table: "messages", doc: { _id: `${oldId.slice(0, oldId.indexOf("_") + 13)}${"0".repeat(14)}`, mailboxId: "mbx_1" } });
    const r2 = restart({ backend: backend2, server: srv.s, org: world({ user: w.ana, orgId: "globex" }) });
    const [seal, fresh] = [vi.spyOn(r2.e2ee, "seal"), vi.spyOn(r2.e2ee, "resealFreshId")];
    await until(() => srv.sends.length === 1);
    await new Promise((x) => setTimeout(x, 30));
    expect([seal.mock.calls.length, fresh.mock.calls.length, srv.sends.length, r2.refused, backend2.pending.size]).toEqual([0, 0, 1, [], 1]);
    // Its own org (#788): under a fresh id, once.
    r2.e2ee.lock();
    w.fill(r2.e2ee.keyring);
    r2.e2ee.unlock({ userId: "ana", org: w.verify() });
    await until(() => r2.results.length === 1);
    expect(r2.results[0]).toMatchObject({ ok: true });
    expect([srv.sends.length, r2.refused]).toEqual([2, []]);
    const written = srv.s.rows(SHARD, "messages").find((x) => x._e2ee)!;
    expect(((await r2.e2ee.decode([written], { kind: "query", fn: "messages:list", shard: SHARD })) as Msg[])[0]!.body).toBe(SECRETS[2]);
    await until(() => backend2.pending.size === 0);
    r2.c.close();
  });

  it("a generated id, its own org unlocked in another chain generation, or another user unlocked (in either org): refused (identity), nothing sealed or sent", async () => {
    const w = world();
    const globex = world({ user: w.ana, orgId: "globex" });
    const as = (userId: string, org: ReturnType<typeof world>) => (e2ee: E2eeClient) => {
      org.fill(e2ee.keyring);
      e2ee.unlock({ userId, org: org.verify() });
    };
    for (const next of [resetOrg(w, ["org:acme", "mailbox:mbx_1"]), as("bob", w), as("bob", globex)]) {
      const first = e2eeClient({ manifest });
      as("ana", w)(first);
      const backend = new MemoryBackend(schema);
      const record = await queuedVia(first, backend, "messages:send", { mailboxId: "mbx_1", folder: "inbox", subject: "s", body: SECRETS[2]! });
      const { s, sends } = slotServer();
      const id = record.args.id as string;
      s.mutateDirect(SHARD, "seed:insert", { table: "messages", doc: { _id: `${id.slice(0, id.indexOf("_") + 13)}${"0".repeat(14)}`, mailboxId: "mbx_1" } });
      // Refused with globex unlocked: it waits. Then the one that must not seal it.
      const r = restart({ backend, server: s, org: globex });
      const seal = vi.spyOn(r.e2ee, "seal");
      await until(() => sends.length === 1);
      await new Promise((x) => setTimeout(x, 30));
      expect([r.refused, backend.pending.size]).toEqual([[], 1]);
      r.e2ee.lock();
      next(r.e2ee);
      await until(() => r.refused.length === 1);
      expect(r.refused[0]).toMatchObject({ code: "E2eePolicyRefused", data: { reason: "identity" } });
      await new Promise((x) => setTimeout(x, 30));
      expect([seal.mock.calls.length, sends.length, r.results, backend.pending.size]).toEqual([0, 1, [], 0]);
      r.c.close();
    }
  });

  it("a call queued IN CLEAR (an optional table the policy allowed in clear) with a generated id: its slot taken, written in clear under a fresh id, the parked copy dropped", async () => {
    const w = world();
    // Only "mail" is encrypted: notes go in clear.
    w.event({ type: "set_policy", enabled: true, modules: ["mail"], suite: "classic", verificationMode: "tofu-alert", adminRecovery: false });
    const first = e2eeClient({ manifest });
    w.fill(first.keyring);
    first.unlock({ userId: "ana", org: w.verify() });
    const backend = new MemoryBackend(schema);
    const record = await queuedVia(first, backend, "notes:add", { text: "in clear" });
    expect(record.args._e2ee).toBeUndefined();
    expect(([...backend.pending.values()][0] as { e2eeGenId?: unknown }).e2eeGenId).toEqual({ userId: "ana", orgId: "acme", chainGen: 1 });
    const { s, sends, slotOf } = slotServer();
    const oldId = record.args.id as string;
    s.mutateDirect(SHARD, "seed:insert", { table: "notes", doc: { _id: `${oldId.slice(0, oldId.indexOf("_") + 13)}${"0".repeat(14)}`, text: "other" } });
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => void unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const r = restart({ backend, server: s, org: w });
      await until(() => r.results.length === 1);
      expect(r.results[0]).toMatchObject({ ok: true });
      expect(r.refused).toEqual([]);
      expect(sends.map((x) => x.sealed)).toEqual([false, false]);
      const mine = s.rows(SHARD, "notes").find((x) => x._id === sends[1]!.id)!;
      expect(mine._id).not.toBe(oldId);
      expect(slotOf(mine._id as string)).not.toBe(slotOf(oldId));
      expect(mine.text).toBe("in clear");
      // Answered: nothing left to run on the next start (no second execution of the parked copy).
      await until(() => backend.pending.size === 0);
      r.c.close();
      const again = restart({ backend, server: s, org: w });
      await new Promise((x) => setTimeout(x, 30));
      expect(sends).toHaveLength(2);
      again.c.close();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("its fresh id refused as stale (the scope rotated meanwhile): the org verified again, then sealed under the new epoch", async () => {
    const w = world();
    const first = e2eeClient({ manifest });
    w.fill(first.keyring);
    first.unlock({ userId: "ana", org: w.verify() });
    const backend = new MemoryBackend(schema);
    const record = await queuedVia(first, backend, "messages:send", { mailboxId: "mbx_1", folder: "inbox", subject: "s", body: SECRETS[1]! });
    // The server already holds epoch 2 of mbx_1; the restarted client still verifies epoch 1 until `verifyOrg`.
    const sends: { table: string; id: string; sealed: boolean; epoch?: number }[] = [];
    const { s } = slotServer(sends, () => 2);
    const oldId = record.args.id as string;
    s.mutateDirect(SHARD, "seed:insert", { table: "messages", doc: { _id: `${oldId.slice(0, oldId.indexOf("_") + 13)}${"0".repeat(14)}`, mailboxId: "mbx_1", folder: "inbox" } });
    const sec2 = newScopeSecret();
    let verified = 0;
    const r = restart({
      backend,
      server: s,
      org: w,
      verifyOrg: async (e2ee) => {
        if (verified++ === 0) w.event({ type: "rotate_scope_epoch", scope: "mailbox:mbx_1", epoch: 2, publicKey: scopePublicKey(sec2, "x25519", w.ref("mailbox:mbx_1", 2)) });
        e2ee.keyring.addScope(w.ref("mailbox:mbx_1", 2), sec2, "x25519");
        return w.verify();
      },
    });
    await until(() => r.results.length + r.refused.length === 1);
    expect(r.refused).toEqual([]);
    expect(r.results[0]).toMatchObject({ ok: true });
    expect(verified).toBe(1);
    // The old id (its slot taken), a fresh id under epoch 1 (stale), another fresh id under epoch 2 (written).
    expect(sends.map((x) => [x.id === oldId, x.epoch])).toEqual([[true, 1], [false, 1], [false, 2]]);
    expect(sends[2]!.id).not.toBe(sends[1]!.id);
    const mine = s.rows(SHARD, "messages").find((x) => x._id === sends[2]!.id)!;
    expect(((await r.e2ee.decode([mine], { kind: "query", fn: "messages:list", shard: SHARD })) as Msg[])[0]!.body).toBe(SECRETS[1]);
    await until(() => backend.pending.size === 0);
    r.c.close();
  });

  it("its replacement is never retried by the plugin itself: a second slot refusal goes back to the handler, whose parked copy owns the retry", async () => {
    const w = world();
    const first = e2eeClient({ manifest });
    w.fill(first.keyring);
    first.unlock({ userId: "ana", org: w.verify() });
    const call = { fn: "messages:send", shard: SHARD };
    const wire = await first.seal({ mailboxId: "mbx_1", folder: "inbox", subject: "s", body: "x" }, { kind: "mutation", ...call }).wireArgs;
    const origin = first.generatedOrigin(wire)!;
    const slotErr = (id: unknown) => Object.assign(new Error("slot"), { code: "DocumentExists", data: { table: "messages", id, slot: true } });
    // A call of this session: the plugin retries it under a fresh id itself.
    expect(await first.plugin.retry!({ ...call, args: wire }, slotErr(wire.id))).toBeDefined();
    // The restored handler's replacement: still of a generated id (its origin), but the plugin leaves its retry alone.
    const replacement = await first.resealFreshId(call, wire, origin);
    expect(first.generatedOrigin(replacement)).toEqual(origin);
    expect(first.plugin.retry!({ ...call, args: replacement }, slotErr(replacement.id))).toBeUndefined();

    // End to end: the old id and the first fresh id both find their µs slot taken; the handler seals a third id.
    const backend = new MemoryBackend(schema);
    const record = await queuedVia(first, backend, "messages:send", { mailboxId: "mbx_1", folder: "inbox", subject: "s", body: SECRETS[2]! });
    const sends: string[] = [];
    const s = new FakeEmberServer({
      queries: { "messages:list": (db, { mailboxId }) => db.where("messages", "mailboxId", mailboxId) },
      mutations: {
        "messages:send": (db, { id, ...doc }) => {
          sends.push(id as string);
          if (sends.length <= 2) throw new FakeFunctionError("DocumentExists", "another document holds that µs", { table: "messages", id, slot: true });
          return db.insert("messages", { _id: id, ...doc });
        },
      },
    });
    const r = restart({ backend, server: s, org: w });
    await until(() => r.results.length + r.refused.length === 1);
    expect(r.results[0]).toMatchObject({ ok: true });
    expect(sends).toHaveLength(3);
    expect(sends[0]).toBe(record.args.id);
    expect(new Set(sends).size).toBe(3);
    expect(s.rows(SHARD, "messages").map((x) => x._id)).toEqual([sends[2]]);
    await until(() => backend.pending.size === 0);
    r.c.close();
  });

  it("the app itself sends what `resealFreshId` and `reseal` gave: stored with the identity of its generated id, and refused under another org", async () => {
    const w = world();
    // Only "mail" is encrypted: notes go in clear.
    w.event({ type: "set_policy", enabled: true, modules: ["mail"], suite: "classic", verificationMode: "tofu-alert", adminRecovery: false });
    const e2ee = e2eeClient({ manifest });
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const { s, sends } = slotServer();
    const inner = memoryStorage({ schema, backend: new MemoryBackend(schema), queries: {} });
    const stored: Record<string, unknown>[] = [];
    const put = inner.persistPending.put.bind(inner.persistPending);
    inner.persistPending.put = (r) => (stored.push(r as never), put(r));
    const c = client(s, [e2ee.plugin], { storage: e2eeOfflineStorage(inner, { e2ee }) });
    const send = (fn: string, args: Record<string, unknown>) => c.mutation(unsafeRef<"mutation">(fn), args, { shard: SHARD });
    const call = { fn: "messages:send", shard: SHARD };
    const seal = async (fn: string, args: Record<string, unknown>) => e2ee.seal(args, { kind: "mutation", fn, shard: SHARD }).wireArgs;
    const message = { mailboxId: "mbx_1", folder: "inbox", subject: "s", body: SECRETS[0]! };
    const wire = await seal("messages:send", message);
    const fresh = await e2ee.resealFreshId(call, wire, e2ee.generatedOrigin(wire)!);
    // (Its epoch is the current one: the same args.)
    const same = await e2ee.reseal(call, await seal("messages:send", message));
    await send("messages:send", fresh);
    await send("messages:send", same);
    const mine = { userId: "ana", orgId: "acme", chainGen: 1 };
    expect(stored.map((r) => [(r.args as { id: string }).id, r.e2eeGenId])).toEqual([[fresh.id, mine], [same.id, mine]]);

    const note = await seal("notes:add", { text: "in clear" });
    const again = await e2ee.resealFreshId({ fn: "notes:add", shard: SHARD }, note, e2ee.generatedOrigin(note)!);
    expect(again._e2ee).toBeUndefined();
    const other = world({ user: w.ana, orgId: "globex" });
    other.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: other.verify() });
    await expect(send("notes:add", again)).rejects.toMatchObject({ code: "E2eeLocked" });
    expect(sends.map((x) => x.table)).toEqual(["messages", "messages"]);
    c.close();
  });

  it("a crash after the parked copy was stored, before the refused record was removed: one logical mutation, one document", async () => {
    const w = world();
    const first = e2eeClient({ manifest });
    w.fill(first.keyring);
    first.unlock({ userId: "ana", org: w.verify() });
    const backend = new MemoryBackend(schema);
    const record = await queuedVia(first, backend, "messages:send", { mailboxId: "mbx_1", folder: "inbox", subject: "s", body: SECRETS[0]! });
    // On disk: the refused record AND its parked copy (same args), as that crash leaves them.
    const stored = backend.pending.get(record.mid)!;
    backend.pending.set(`${record.mid}.e2ee1`, { ...stored, mid: `${record.mid}.e2ee1` });
    const { s, sends } = slotServer();
    const oldId = record.args.id as string;
    const blocker = `${oldId.slice(0, oldId.indexOf("_") + 13)}${"0".repeat(14)}`;
    s.mutateDirect(SHARD, "seed:insert", { table: "messages", doc: { _id: blocker, mailboxId: "mbx_1", folder: "inbox" } });
    const r = restart({ backend, server: s, org: w });
    await until(() => r.results.length + r.refused.length >= 1);
    await until(() => backend.pending.size === 0);
    await new Promise((x) => setTimeout(x, 30));
    expect(r.refused).toEqual([]);
    expect(r.results).toMatchObject([{ ok: true }]);
    expect(s.rows(SHARD, "messages").filter((x) => x._id !== blocker)).toHaveLength(1);
    expect(sends.map((x) => x.id === oldId)).toEqual([true, false]);
    r.c.close();
  });

  it("anti-downgrade: the org relaxed its policy since (notes may go in clear now): the retry under a fresh id stays SEALED", async () => {
    const w = world();
    const first = e2eeClient({ manifest });
    w.fill(first.keyring);
    first.unlock({ userId: "ana", org: w.verify() });
    const backend = new MemoryBackend(schema);
    const record = await queuedVia(first, backend, "notes:add", { text: SECRETS[0]! });
    expect(record.args._e2ee).toBeDefined();
    // Signed since: only "mail" is encrypted (notes in clear for new writes).
    w.event({ type: "set_policy", enabled: true, modules: ["mail"], suite: "classic", verificationMode: "tofu-alert", adminRecovery: false });
    const { s, sends } = slotServer();
    const oldId = record.args.id as string;
    s.mutateDirect(SHARD, "seed:insert", { table: "notes", doc: { _id: `${oldId.slice(0, oldId.indexOf("_") + 13)}${"0".repeat(14)}`, text: "other" } });
    const r = restart({ backend, server: s, org: w });
    await until(() => r.results.length === 1);
    expect(r.results[0]).toMatchObject({ ok: true });
    // The restored record itself (sealed under the old policy), then its retry under a fresh id: both sealed.
    expect(sends.map((x) => [x.id === oldId, x.sealed])).toEqual([[true, true], [false, true]]);
    const mine = s.rows(SHARD, "notes").find((x) => x._id === sends[1]!.id)!;
    expect(mine._e2ee).toBeDefined();
    expect(mine.text).toBeUndefined();
    expect(JSON.stringify(s.rows(SHARD, "notes"))).not.toContain(SECRETS[0]);
    // A new note now goes in clear (the relaxed policy applies to new writes only).
    await r.c.mutation(api.notes.add, { text: "public" });
    expect(s.rows(SHARD, "notes").some((x) => x.text === "public" && x._e2ee === undefined)).toBe(true);
    r.c.close();
  });
});
