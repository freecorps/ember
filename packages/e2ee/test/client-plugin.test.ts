/**
 * The E2EE client plugin (PR 5, docs/design/e2ee.md §8.3 and §11.2 PR 5) on a real `EmberClient` against a fake
 * server: the app reads and writes plaintext, the wire and storage hold envelopes. Node and workerd.
 *   - toggle on/off (policy) without reloading code, mixed tables;
 *   - optimistic updates in plaintext, nothing plaintext stored nor sent;
 *   - `paginate()` and `rowdiff` decoded, unchanged rows from the cache;
 *   - adversarial: a changed `ct` or `_e2ee.files` with the same `(docId, iv)` never comes from the cache and fails GCM;
 *   - `lock()`: (i) nothing decrypted before is served after it, a new unlock is needed; (ii) a decryption in flight
 *     across a `lock()` is dropped and not cached; the same for a seal;
 *   - `expect` from the schema: a `wkm` or scope swapped by the server is refused;
 *   - provenance: `member` only with a KT result started after the envelope was seen and absence proofs; zero-access
 *     and grants never `member`.
 */
import { describe, expect, it, vi } from "vitest";
import { idMicros, suppliedIdOutOfWindow } from "@freecorps/ember-server";
import { MemoryPendingStorage, watchPaginatedQuery, type PendingMutationRecord, type QuerySnapshot } from "@freecorps/ember-client";
import { FakeEmberServer, FakeFunctionError } from "@freecorps/ember-client/testing";
import { e2eeClient, e2eeMeta, legacyImportDigest, legacyImportProof, legacyImportTree, type E2eeClient, type E2eeVerifiedOrg } from "../src/client-plugin.ts";
import { sealEnvelope, unwrapDek } from "../src/envelope-crypto.ts";
import { sealToPublicKey } from "../src/seal.ts";
import { deriveScopeKeys } from "../src/keys.ts";
import { createGrant } from "../src/grants.ts";
import { isE2eeEnvelope } from "../src/envelope.ts";
import { api, client, FILE_A, FILE_B, gatedProvider, manifest, server, SHARD, tick, until, world, type Msg, type Note } from "./client-world.ts";
import { rejectsWith } from "./helpers.ts";
import { signer } from "./chains.ts";
import { verifyUserSigchain } from "../src/sigchain.ts";

function collect<T>() {
  const seen: QuerySnapshot<T>[] = [];
  return { seen, cb: (s: QuerySnapshot<T>) => seen.push(s), last: () => seen[seen.length - 1] };
}

/** An unlocked E2EE client for `ana` in `acme`, on a client of `s`. */
function setup(o: { w?: ReturnType<typeof world>; provider?: ReturnType<typeof gatedProvider>; storage?: MemoryPendingStorage; org?: (w: ReturnType<typeof world>) => E2eeVerifiedOrg; legacyProofs?: Parameters<typeof e2eeClient>[0]["legacyProofs"]; maxKtAgeMs?: number; now?: () => number } = {}) {
  const w = o.w ?? world();
  const s = server();
  const e2ee = e2eeClient({ manifest, ...(o.provider ? { provider: o.provider.provider } : {}), ...(o.legacyProofs ? { legacyProofs: o.legacyProofs } : {}), ...(o.maxKtAgeMs !== undefined ? { maxKtAgeMs: o.maxKtAgeMs } : {}), ...(o.now ? { now: o.now } : {}) });
  w.fill(e2ee.keyring);
  e2ee.unlock({ userId: "ana", org: o.org ? o.org(w) : w.verify() });
  const c = client(s, [e2ee.plugin], o.storage ? { storage: o.storage } : {});
  return { w, s, e2ee, c };
}

const send = (c: ReturnType<typeof client>, subject: string, extra: Record<string, unknown> = {}) =>
  c.mutation(api.messages.send, { mailboxId: "mbx_1", folder: "inbox", subject, body: `body of ${subject}`, ...extra });

describe("e2ee client plugin: reading and writing", () => {
  it("seals mutations and opens results: the server, the wire and storage only see envelopes", async () => {
    const storage = new MemoryPendingStorage();
    const stored: PendingMutationRecord[] = [];
    const put = storage.put.bind(storage);
    storage.put = (r) => (stored.push(structuredClone(r)), put(r));
    const { s, c, e2ee } = setup({ storage });
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    await until(() => a.last()?.status === "success");
    const id = await send(c, "Quarterly numbers", { attachments: [FILE_B, FILE_A] });
    const row = s.rows(SHARD, "messages")[0]!;
    expect(row._id).toBe(id);
    expect(id).toMatch(/^msg_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(Object.keys(row).sort()).toEqual(["_e2ee", "_id", "folder", "mailboxId"]);
    expect(isE2eeEnvelope(row._e2ee)).toBe(true);
    // FileIds stay in clear for the refcount, canonical, and bound in the AAD.
    expect((row._e2ee as { files: string[] }).files).toEqual([FILE_A, FILE_B]);
    expect(JSON.stringify(stored)).not.toContain("Quarterly");
    expect(stored[0]!.args._e2ee).toBeDefined();
    await until(() => a.last()?.value?.length === 1);
    const shown = a.last()!.value![0]!;
    expect(shown).toMatchObject({ _id: id, mailboxId: "mbx_1", folder: "inbox", subject: "Quarterly numbers", body: "body of Quarterly numbers", attachments: [FILE_B, FILE_A] });
    expect("_e2ee" in shown).toBe(false);
    expect(e2eeMeta(shown)).toMatchObject({ encrypted: true, mode: "e2ee", table: "messages", scope: "mailbox:mbx_1", epoch: 1, wkm: "scope-aes-gcm", verified: false });
    // One-shot queries too.
    const once = await c.query(api.messages.list, { mailboxId: "mbx_1" });
    expect(once[0]!.subject).toBe("Quarterly numbers");
    expect(e2ee.locked).toBe(false);
    c.close();
  });

  it("toggles E2EE on and off by the verified policy (no code reload), mixed documents read alike", async () => {
    const w = world();
    const s = server();
    const e2ee = e2eeClient({ manifest });
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const c = client(s, [e2ee.plugin]);
    const a = collect<Note[]>();
    c.subscribe(api.notes.list, {}, {}, a.cb);
    await c.mutation(api.notes.add, { text: "sealed note" });
    // The org turns E2EE off (signed). Applying a weakening needs the user's confirmation.
    w.event({ type: "set_policy", enabled: false, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false });
    const off = w.verify();
    await rejectsWith(() => e2ee.setOrg(off), "E2eePolicyRefused", { reason: "downgrade" });
    expect(e2ee.getState().policy?.enabled).toBe(true);
    await c.mutation(api.notes.add, { text: "still sealed" });
    e2ee.setOrg(off, { confirmed: true });
    await c.mutation(api.notes.add, { text: "in clear" });
    const rows = s.rows(SHARD, "notes");
    expect(rows.map((r) => (r._e2ee ? "sealed" : r.text))).toEqual(["sealed", "sealed", "in clear"]);
    await until(() => a.last()?.value?.length === 3);
    expect(a.last()!.value!.map((n) => n.text)).toEqual(["sealed note", "still sealed", "in clear"]);
    expect(a.last()!.value!.map((n) => e2eeMeta(n)?.mode)).toEqual(["e2ee", "e2ee", "plaintext"]);
    // And on again: the stronger policy applies at once.
    w.event({ type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false });
    e2ee.setOrg(w.verify());
    await c.mutation(api.notes.add, { text: "sealed again" });
    expect(s.rows(SHARD, "notes")[3]!._e2ee).toBeDefined();
    // A required table is sealed whatever the policy says.
    e2ee.setOrg(off, { confirmed: true });
    await send(c, "required");
    expect(s.rows(SHARD, "messages")[0]!._e2ee).toBeDefined();
    c.close();
  });

  it("generates ids in the engine's format (µs 0..999) and never reuses a row slot in a burst (insert with { id } takes them)", async () => {
    // PR 10 (examples/e2ee): ~2% of the ids had random µs characters >= 1000, refused by the engine's own-id insert.
    const w = world();
    const s = server();
    const e2ee = e2eeClient({ manifest });
    w.fill(e2ee.keyring);
    w.event({ type: "set_policy", enabled: false, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false });
    e2ee.unlock({ userId: "ana", org: w.verify() });
    e2ee.setOrg(w.verify(), { confirmed: true });
    const c = client(s, [e2ee.plugin]);
    const ids = await Promise.all(Array.from({ length: 400 }, (_, i) => c.mutation(api.notes.add, { text: `n${i}` })));
    expect(new Set(ids).size).toBe(400);
    expect(ids.filter((id) => idMicros(id) === undefined)).toEqual([]);
    // A burst in the same millisecond never reuses a row slot (the engine keys rows by their µs): strictly increasing.
    const slots = ids.map((id) => idMicros(id)!);
    expect(slots.every((x, i) => i === 0 || x > slots[i - 1]!)).toBe(true);
    c.close();
  });

  describe("document ids it generates (PR 10 review: S1, S2, N4, N5)", () => {
    /** A plugin unlocked on an org that leaves notes in clear (`sealed`: one that seals them), with its own clock. */
    const plugin = (now: () => number, o: { sealed?: boolean } = {}) => {
      const w = world();
      const e2ee = e2eeClient({ manifest, now });
      w.fill(e2ee.keyring);
      if (!o.sealed) w.event({ type: "set_policy", enabled: false, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false });
      e2ee.unlock({ userId: "ana", org: w.verify() });
      if (!o.sealed) e2ee.setOrg(w.verify(), { confirmed: true });
      const id = () => (e2ee.plugin.mutationArgs!({ text: "x" }, { kind: "mutation", fn: "notes:add", shard: SHARD }) as { wireArgs: { id: string } }).wireArgs.id;
      return { w, e2ee, id };
    };
    /** The engine's rule on a fake server: one row per µs slot of a table (compact storage), else `DocumentExists`. */
    const slotServer = (o: { refuse?: (id: string) => boolean } = {}) => {
      const tried: string[] = [];
      const s = new FakeEmberServer({
        queries: { "notes:list": (db) => db.all("notes") },
        mutations: {
          "notes:add": (db, { id, ...doc }) => {
            tried.push(id);
            const taken = db.all<{ _id: string }>("notes").some((r) => idMicros(r._id) === idMicros(id));
            if (taken || o.refuse?.(id)) throw new FakeFunctionError("DocumentExists", `insert(): ${id} already exists in notes`);
            return db.insert("notes", { _id: id, ...doc });
          },
          // An org member writing with ids it chose (an app that lets the caller pass `id`).
          "notes:put": (db, { id, ...doc }) => db.insert("notes", { _id: id, ...doc }),
        },
      });
      const wire = () => s.history.flatMap((ws) => ws.sent).flatMap((m) => (m !== "ping" && m.t === "mut" ? [m.args as Record<string, unknown>] : []));
      return { s, tried, wire };
    };

    it("a new millisecond starts at a random µs in 1..999 (never 0, where the server's own ids of a millisecond go)", () => {
      let t = 1_800_000_000_000;
      const { id } = plugin(() => (t += 1));
      const us = Array.from({ length: 3000 }, () => idMicros(id())! % 1000);
      expect(Math.min(...us)).toBeGreaterThanOrEqual(1);
      expect(Math.max(...us)).toBeLessThanOrEqual(999);
      // Spread over the whole range (was 0..499): a pair of clients in one millisecond collides ~1 in 1,000.
      expect(us.filter((u) => u >= 500).length).toBeGreaterThan(1000);
    });

    it("a burst past µs 999 goes on in the next millisecond at a random µs, not at 0 (N5)", () => {
      const t0 = 1_800_000_000_000;
      const { id } = plugin(() => t0);
      const slots = Array.from({ length: 2500 }, () => idMicros(id())!);
      expect(slots.every((x, i) => i === 0 || x > slots[i - 1]!)).toBe(true);
      // Each millisecond the burst enters starts past µs 0.
      const starts = slots.filter((x, i) => i > 0 && Math.floor(x / 1000) !== Math.floor(slots[i - 1]! / 1000));
      expect(starts.length).toBeGreaterThan(0);
      expect(starts.every((x) => x % 1000 !== 0)).toBe(true);
      expect(suppliedIdOutOfWindow(slots.at(-1)!, t0)).toBeUndefined();
    });

    it("a clock that ran ahead and was corrected (NTP) starts again from the clock: the engine accepts the next id (S2)", () => {
      const real = 1_800_000_000_000;
      let now = real + 2 * 60 * 60_000;
      const { id } = plugin(() => now);
      id();
      now = real;
      const next = idMicros(id())!;
      expect(Math.floor(next / 1000)).toBe(real);
      expect(suppliedIdOutOfWindow(next, real)).toBeUndefined();
      // A small step back (< 1 s) keeps going after the last slot instead: never a slot of its own reused.
      const a = idMicros(id())!;
      now -= 500;
      expect(idMicros(id())!).toBeGreaterThan(a);
    });

    it("an injected clock has slots of its own: another client's clock does not move its ids (N4)", () => {
      const t0 = 1_800_000_000_000;
      const a = plugin(() => t0);
      for (let i = 0; i < 5; i++) a.id();
      const b = plugin(() => t0 - 500);
      // Not after a's last slot (it would be with one slot per realm): b's own clock.
      expect(Math.floor(idMicros(b.id())! / 1000)).toBe(t0 - 500);
    });

    it("DocumentExists on an id it generated: sealed again under a fresh id, and the write succeeds (S1)", async () => {
      let first: string | undefined;
      const { s, tried, wire: sent } = slotServer({ refuse: (id) => (first ??= id) === id });
      const { e2ee } = plugin(Date.now, { sealed: true });
      const c = client(s, [e2ee.plugin]);
      const id = await c.mutation(api.notes.add, { text: "collides once" });
      const wire = sent();
      expect(tried).toHaveLength(2);
      expect(tried[0]).toBe(first);
      expect(id).toBe(tried[1]);
      expect(id).not.toBe(first);
      // A fresh seal (the envelope binds the id in its AAD), and the stored row opens under its own id.
      expect(wire.map((a) => a.id)).toEqual(tried);
      expect((wire[0]!._e2ee as { iv: string }).iv).not.toBe((wire[1]!._e2ee as { iv: string }).iv);
      expect(JSON.stringify(wire)).not.toContain("collides once");
      const shown = await c.query(api.notes.list, {});
      expect(shown.map((n) => [n._id, n.text])).toEqual([[id, "collides once"]]);
      c.close();
    });

    it("the next µs slots taken on purpose by another member: every write of the burst still lands (S1)", async () => {
      const t0 = Date.now();
      const { s, tried } = slotServer();
      const { e2ee } = plugin(() => t0, { sealed: true });
      const c = client(s, [e2ee.plugin]);
      const written = [await c.mutation(api.notes.add, { text: "n0" })];
      // n0 starts at a random µs in 1–999, and past µs 999 the next id moves to a random µs of the next millisecond,
      // where no squatter below would sit. Write on until the five slots after the last id stay in its millisecond.
      while (idMicros(written.at(-1)!)! % 1000 > 994) written.push(await c.mutation(api.notes.add, { text: `w${written.length}` }));
      const firstId = written.at(-1)!;
      // The attacker sees that id and fills the slots a burst would take next (µs+1 .. µs+5 of the same millisecond).
      const us = idMicros(firstId)!;
      const ahead = (k: number) => {
        const m = us + k;
        const ms = Math.floor(m / 1000);
        let ts = "";
        for (let i = 0, t = ms; i < 10; i++, t = Math.floor(t / 32)) ts = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[t % 32] + ts;
        const u = m % 1000;
        return `note_${ts}${"0123456789ABCDEFGHJKMNPQRSTVWXYZ"[u >> 5]}${"0123456789ABCDEFGHJKMNPQRSTVWXYZ"[u & 31]}${"Z".repeat(14)}`;
      };
      for (let k = 1; k <= 5; k++) s.mutateDirect(SHARD, "notes:put", { id: ahead(k), text: "squatter" });
      const ids = await Promise.all([1, 2, 3].map((i) => c.mutation(api.notes.add, { text: `n${i}` })));
      expect(new Set(ids).size).toBe(3);
      expect(tried.length).toBeGreaterThan(written.length + 3);
      const texts = (await c.query(api.notes.list, {})).filter((n) => n.text !== "squatter" && !n.text.startsWith("w")).map((n) => n.text);
      expect(texts.sort()).toEqual(["n0", "n1", "n2", "n3"]);
      c.close();
    });

    it("an id the app gave is never replaced, and a slot refused every time gives up after 3 retries", async () => {
      const { s, tried } = slotServer({ refuse: () => true });
      const { e2ee } = plugin(Date.now, { sealed: true });
      const c = client(s, [e2ee.plugin]);
      const given = "note_01JZZZZZZZ00ZZZZZZZZZZZZZZ";
      await expect(c.mutation(api.notes.add, { id: given, text: "mine" })).rejects.toMatchObject({ code: "DocumentExists" });
      expect(tried).toEqual([given]);
      tried.length = 0;
      await expect(c.mutation(api.notes.add, { text: "never fits" })).rejects.toMatchObject({ code: "DocumentExists" });
      expect(tried).toHaveLength(4);
      expect(new Set(tried).size).toBe(4);
      c.close();
    });

    it("a note in clear (the policy allows it) is retried under a fresh id too; a call queued while offline as well", async () => {
      let first: string | undefined;
      const { s, tried } = slotServer({ refuse: (id) => (first ??= id) === id });
      const { e2ee } = plugin(Date.now);
      // No connection yet: the call waits in the queue, then goes once one opens.
      s.refuseConnections = Infinity;
      const c = client(s, [e2ee.plugin]);
      const p = c.mutation(api.notes.add, { text: "in clear, offline" });
      await tick();
      expect(tried).toEqual([]);
      s.refuseConnections = 0;
      const id = await p;
      expect(tried).toHaveLength(2);
      expect(id).toBe(tried[1]);
      expect((await c.query(api.notes.list, {})).map((n) => n.text)).toEqual(["in clear, offline"]);
      c.close();
    });

    it("locked before the retry: the call rejects with E2eeLocked (the fields are not kept to seal them again)", async () => {
      const { e2ee } = plugin(Date.now, { sealed: true });
      const { s } = slotServer({ refuse: () => (e2ee.lock(), true) });
      const c = client(s, [e2ee.plugin]);
      await expect(c.mutation(api.notes.add, { text: "locked meanwhile" })).rejects.toMatchObject({ code: "E2eeLocked" });
      c.close();
    });
  });

  it("runs optimistic updates in plaintext; the echo of its own write decodes at once (no flicker)", async () => {
    const { s, c } = setup();
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    await until(() => a.last()?.status === "success");
    const seenArgs: Record<string, unknown>[] = [];
    const p = c.mutation(
      api.messages.send,
      { mailboxId: "mbx_1", folder: "inbox", subject: "optimistic", body: "hi" },
      {
        optimisticUpdate: (store, args) => {
          seenArgs.push(args);
          store.updateQuery(api.messages.list, { mailboxId: "mbx_1" }, (cur) => [...cur, { ...(args as Msg), _id: (args as { id: string }).id }]);
        },
      },
    );
    // At once, in plaintext, with the id the envelope will bind.
    expect(a.last()!.optimistic).toBe(true);
    expect(a.last()!.value![0]!.subject).toBe("optimistic");
    const id = await p;
    expect(seenArgs.every((x) => x.subject === "optimistic" && x.id === id && x._e2ee === undefined)).toBe(true);
    await until(() => a.last()?.optimistic === false);
    // Every snapshot from the optimistic one on shows the row: the confirmed value decoded synchronously.
    const from = a.seen.findIndex((x) => x.optimistic);
    expect(a.seen.slice(from).every((x) => x.value?.[0]?.subject === "optimistic")).toBe(true);
    expect(s.rows(SHARD, "messages")[0]!.subject).toBeUndefined();
    c.close();
  });

  it("paginate() and rowdiff: pages decoded, a patch re-opens only the changed row", async () => {
    const gp = gatedProvider();
    const { w, s, c } = setup({ provider: gp });
    const writer = setup({ w });
    for (let i = 0; i < 30; i++) await send(writer.c, `m${String(i).padStart(2, "0")}`);
    // The writer's rows, on the reader's server.
    for (const r of writer.s.rows(SHARD, "messages")) s.mutateDirect(SHARD, "evil:insert", { table: "messages", doc: r });
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    await until(() => a.last()?.value?.length === 30);
    const opened = gp.decrypts;
    const h = watchPaginatedQuery<Msg>(c, api.messages.page, { mailboxId: "mbx_1" }, { initialNumItems: 10 });
    const off = h.subscribe(() => {});
    await until(() => h.getSnapshot().results.length === 10);
    h.loadMore(10);
    await until(() => h.getSnapshot().results.length === 20);
    expect(h.getSnapshot().results.map((m) => m.subject)).toEqual(Array.from({ length: 20 }, (_, i) => `m${String(i).padStart(2, "0")}`));
    // Pages hold the same envelopes: all from the cache.
    expect(gp.decrypts).toBe(opened);
    // A metadata-only patch (folder): no decryption at all; the edited row object is new, the others kept.
    const before = a.last()!.value!;
    const target = before[7]!;
    s.mutateDirect(SHARD, "messages:move", { id: target._id, folder: "archive" });
    await until(() => a.last()!.value![7]!.folder === "archive");
    expect(gp.decrypts).toBe(opened);
    expect(a.last()!.value![6]).toBe(before[6]);
    // Re-sealed content: exactly one open (2 AES-GCM decryptions: the wrap and the payload).
    await writer.c.mutation(api.messages.edit, { id: target._id, mailboxId: "mbx_1", folder: "archive", subject: "edited", body: "new body" });
    const edited = writer.s.rows(SHARD, "messages").find((r) => r._id === target._id)!;
    s.mutateDirect(SHARD, "evil:set", { table: "messages", id: target._id, fields: { _e2ee: edited._e2ee } });
    await until(() => a.last()!.value![7]!.subject === "edited");
    expect(gp.decrypts).toBe(opened + 2);
    await until(() => h.getSnapshot().results[7]?.subject === "edited");
    off();
    c.close();
    writer.c.close();
  });
});

describe("e2ee client plugin: adversarial server", () => {
  it("a changed ct or _e2ee.files with the same (docId, iv) never comes from the cache and fails GCM", async () => {
    const { s, c, e2ee } = setup();
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    const id = await send(c, "secret subject", { attachments: [FILE_A] });
    await until(() => a.last()?.value?.[0]?.subject === "secret subject");
    const env = s.rows(SHARD, "messages")[0]!._e2ee as Record<string, Uint8Array | string[]>;
    const ct = new Uint8Array(env.ct as Uint8Array);
    ct[5]! ^= 1;
    s.mutateDirect(SHARD, "evil:set", { table: "messages", id, fields: { _e2ee: { ...env, ct } } });
    await until(() => a.last()?.status === "error");
    expect(a.last()!.error).toMatchObject({ code: "E2eeDecryptFailed" });
    expect(a.last()!.value).toBeUndefined();
    // Back to the original: a hit again.
    s.mutateDirect(SHARD, "evil:set", { table: "messages", id, fields: { _e2ee: env } });
    await until(() => a.last()?.status === "success");
    // Another file list (canonical, same iv): the AAD differs, GCM fails.
    s.mutateDirect(SHARD, "evil:set", { table: "messages", id, fields: { _e2ee: { ...env, files: ["file_z"] } } });
    await until(() => a.last()?.status === "error");
    expect(a.last()!.error).toMatchObject({ code: "E2eeDecryptFailed" });
    // Files dropped altogether.
    const { files: _f, ...noFiles } = env;
    s.mutateDirect(SHARD, "evil:set", { table: "messages", id, fields: { _e2ee: noFiles } });
    await until(() => a.last()?.status === "error" && a.seen.filter((x) => x.status === "error").length >= 3);
    expect(a.last()!.error).toMatchObject({ code: "E2eeDecryptFailed" });
    // The envelope moved to another document: refused too (docId in the AAD).
    const call = { kind: "query" as const, fn: "messages:list", shard: SHARD };
    const moved = [{ _id: "msg_01JD0000000000000000000009", mailboxId: "mbx_1", folder: "inbox", _e2ee: env }];
    await rejectsWith(Promise.resolve().then(() => e2ee.decode(moved, call)), "E2eeDecryptFailed");
    c.close();
  });

  it("expect comes from the schema and the session: a swapped wkm or scope is refused", async () => {
    const { w, s, c, e2ee } = setup();
    const call = { kind: "query" as const, fn: "messages:list", shard: SHARD };
    const docId = "msg_01JD0000000000000000000001";
    const orgPub = deriveScopeKeys(w.secrets.get("org:acme")!, "x25519", w.ref("org:acme")).publicKey;
    const mbxPub = deriveScopeKeys(w.secrets.get("mailbox:mbx_1")!, "x25519", w.ref("mailbox:mbx_1")).publicKey;
    // A zero-access envelope (anyone with the PUBLIC key, the server too) in a table that accepts scope-aes-gcm only.
    const zeroAccess = await sealToPublicKey({ doc: { shard: SHARD, table: "messages", docId }, scope: "mailbox:mbx_1", epoch: 1, wkm: "hpke-x25519", publicKey: mbxPub, fields: { subject: "forged", body: "by the server" } });
    await rejectsWith(Promise.resolve().then(() => e2ee.decode([{ _id: docId, mailboxId: "mbx_1", folder: "inbox", _e2ee: zeroAccess }], call)), "E2eeInvalidEnvelope", { reason: "wkm" });
    // Sealed for another scope the user also holds: refused for this document's scope (mailboxId says mbx_1).
    const k2 = deriveScopeKeys(w.secrets.get("mailbox:mbx_2")!, "x25519", w.ref("mailbox:mbx_2")).scopeKey;
    const other = await sealEnvelope({ doc: { shard: SHARD, table: "messages", docId }, scope: "mailbox:mbx_2", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: k2 }, fields: { subject: "x", body: "y" } });
    await rejectsWith(Promise.resolve().then(() => e2ee.decode([{ _id: docId, mailboxId: "mbx_1", folder: "inbox", _e2ee: other }], call)), "E2eeInvalidEnvelope", { reason: "scope" });
    // The server moves a real document to another mailbox (the clear scope field): refused, not re-scoped.
    const id = await send(c, "mine");
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_2" }, {}, a.cb);
    s.mutateDirect(SHARD, "evil:set", { table: "messages", id, fields: { mailboxId: "mbx_2" } });
    await until(() => a.last()?.status === "error");
    expect(a.last()!.error).toMatchObject({ code: "E2eeInvalidEnvelope", data: { reason: "scope" } });
    // An org-scope table that opts into zero-access opens it, and says so.
    const inb = await sealToPublicKey({ doc: { shard: SHARD, table: "inbound", docId: "inb_01JD0000000000000000000001" }, scope: "org:acme", epoch: 1, wkm: "hpke-x25519", publicKey: orgPub, fields: { body: "from the internet" } });
    const out = (await e2ee.decode([{ _id: "inb_01JD0000000000000000000001", _e2ee: inb }], { ...call, fn: "inbound:list" })) as { body: string }[];
    expect(out[0]!.body).toBe("from the internet");
    expect(e2eeMeta(out[0])).toMatchObject({ mode: "zero-access", provenance: "zero-access", verified: false });
    c.close();
  });
});

describe("e2ee client plugin: forged plaintext and identity switches", () => {
  it("a document of a required table with an encrypted field in clear is refused (never shown as plaintext)", async () => {
    const { s, c } = setup();
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    s.mutateDirect(SHARD, "evil:insert", { table: "messages", doc: { _id: "msg_01JD0000000000000000000007", mailboxId: "mbx_1", folder: "inbox", subject: "forged by the server" } });
    await until(() => a.last()?.status === "error");
    expect(a.last()!.error).toMatchObject({ code: "E2eeInvalidEnvelope", data: { reason: "shape" } });
    c.close();
  });

  it("unlocking another identity purges what the previous one decrypted (unlockGeneration + 1)", async () => {
    const { w, c, e2ee } = setup();
    await send(c, "ana's");
    const wire = await c.query(api.messages.list, { mailboxId: "mbx_1" });
    expect(wire[0]!.subject).toBe("ana's");
    const gen = e2ee.generation;
    // Same keyring (the app filled it), another user: nothing decrypted for ana is reused.
    e2ee.unlock({ userId: "bob", org: w.verify() });
    expect(e2ee.generation).toBe(gen + 1);
    e2ee.unlock({ userId: "bob", org: w.verify() });
    expect(e2ee.generation).toBe(gen + 1);
    c.close();
  });
});

describe("e2ee client plugin: lock()", () => {
  it("(i) nothing decrypted before lock() is served after it; a new unlock (with keys) is needed", async () => {
    const { w, s, c, e2ee } = setup();
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    await send(c, "before lock");
    await until(() => a.last()?.value?.[0]?.subject === "before lock");
    const wire = await (async () => {
      const raw = client(s);
      const v = await raw.query(api.messages.list, { mailboxId: "mbx_1" });
      raw.close();
      return v;
    })();
    const call = { kind: "query" as const, fn: "messages:list", shard: SHARD };
    expect((e2ee.decode(wire, call) as Msg[])[0]!.subject).toBe("before lock");
    const gen = e2ee.generation;
    e2ee.lock();
    expect(e2ee.generation).toBe(gen + 1);
    expect(e2ee.keyring.size).toBe(0);
    // Synchronously: the subscription shows no plaintext any more.
    expect(a.last()!.status).toBe("error");
    expect(a.last()!.error).toMatchObject({ code: "E2eeLocked", data: { reason: "locked" } });
    expect(a.last()!.value).toBeUndefined();
    // The same wire value: refused, not served from a cache.
    await rejectsWith(Promise.resolve().then(() => e2ee.decode(wire, call)), "E2eeLocked");
    await rejectsWith(() => send(c, "while locked"), "E2eeLocked");
    // Unlocking without the keys back: no key.
    e2ee.unlock({ userId: "ana", org: w.verify() });
    await until(() => a.last()?.status === "error" && (a.last()!.error as { code?: string }).code === "E2eeKeyMissing");
    // With the keys: decoded again.
    e2ee.lock();
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    await until(() => a.last()?.value?.[0]?.subject === "before lock");
    c.close();
  });

  it("(ii) a decryption in flight across lock() is dropped atomically: not returned, not cached", async () => {
    const gp = gatedProvider();
    const { w, s, e2ee } = setup({ provider: gp });
    const writer = setup({ w });
    await send(writer.c, "in flight");
    const wire = writer.s.rows(SHARD, "messages");
    const call = { kind: "query" as const, fn: "messages:list", shard: SHARD };
    gp.hold();
    const p = e2ee.decode(wire, call) as Promise<Msg[]>;
    await until(() => gp.waiting > 0);
    e2ee.lock();
    gp.release();
    await rejectsWith(p, "E2eeLocked", { reason: "cancelled" });
    // Nothing was cached: after a new unlock the same envelope is opened again.
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const before = gp.decrypts;
    const again = await (e2ee.decode(wire, call) as Promise<Msg[]>);
    expect(again[0]!.subject).toBe("in flight");
    expect(gp.decrypts).toBeGreaterThan(before);
    void s;
    writer.c.close();
  });

  it("a seal in flight across lock() rejects the mutation: nothing sent, nothing cached", async () => {
    const gp = gatedProvider();
    const { s, c, e2ee } = setup({ provider: gp });
    // The seal (aesGcmEncrypt) held: lock() lands while it is in flight.
    gp.hold({ seals: true });
    const p = send(c, "never sent");
    await until(() => gp.waiting > 0);
    e2ee.lock();
    gp.release();
    await rejectsWith(p, "E2eeLocked", { reason: "cancelled" });
    await tick(20);
    expect(s.rows(SHARD, "messages")).toEqual([]);
    expect(c.connectionState().pendingMutations).toBe(0);
    c.close();
  });

  it("sign-out and an expiry for nobody lock (keys and cache gone)", async () => {
    const b64 = (x: object) => btoa(JSON.stringify(x)).replace(/=+$/, "");
    const jwt = (sub: string) => `${b64({ alg: "none" })}.${b64({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
    const w = world();
    const e2ee = e2eeClient({ manifest });
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    const s = server();
    const c = client(s, [e2ee.plugin], { auth: () => jwt("ana") });
    await c.ready();
    c.setAuth(undefined);
    expect(e2ee.locked).toBe(true);
    expect(e2ee.keyring.size).toBe(0);
    const reasons: string[] = [];
    e2ee.onLock((r) => reasons.push(r));
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
    e2ee.plugin.session!("authExpired");
    expect(e2ee.locked).toBe(true);
    expect(reasons).toEqual(["authExpired"]);
    c.close();
  });
});

describe("e2ee client plugin: provenance", () => {
  const ktOf = (w: ReturnType<typeof world>, o: { status?: "verified" | "no-witness"; timestamp?: number } = {}): E2eeVerifiedOrg => {
    const v = w.verify();
    return { ...v, ktStatus: o.status ?? "verified", entry: { chainGen: 1, latestSeq: v.state.seq, latestSigchainHash: v.state.head, entryTimestamp: 1, genTimestamp: 1 }, timestamp: o.timestamp ?? Date.now() };
  };

  it("member only with a witnessed KT result STARTED after the envelope was seen", async () => {
    const { w, c, e2ee } = setup({ org: (w) => ktOf(w) });
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    await send(c, "provenance");
    await until(() => a.last()?.value?.length === 1);
    // The unlock's KT result is older than the envelope: not proof of anything about it.
    expect(e2eeMeta(a.last()!.value![0])).toMatchObject({ provenance: "legacy-import", verified: false });
    // A verification that started BEFORE a new envelope arrived does not cover it either.
    let release!: (v: E2eeVerifiedOrg) => void;
    const pending = e2ee.verifyOrg(() => new Promise((r) => (release = r)));
    await send(c, "arrived during the verification");
    await until(() => a.last()?.value?.length === 2);
    release(ktOf(w));
    await pending;
    await until(() => e2eeMeta(a.last()!.value![0])?.provenance === "member");
    expect(e2eeMeta(a.last()!.value![1])?.provenance).toBe("legacy-import");
    // A fresh one covers both.
    await e2ee.verifyOrg(async () => ktOf(w));
    await until(() => a.last()!.value!.every((m) => e2eeMeta(m)?.verified));
    // Without the witness's confirmation: never member.
    await e2ee.verifyOrg(async () => ktOf(w, { status: "no-witness" }));
    await until(() => a.last()!.value!.every((m) => e2eeMeta(m)?.provenance === "legacy-import"));
    c.close();
  });

  it("an age bound on KtResult.timestamp", async () => {
    let now = Date.now();
    const { w, c, e2ee } = setup({ maxKtAgeMs: 60_000, now: () => now });
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    await send(c, "x");
    await until(() => a.last()?.value?.length === 1);
    await e2ee.verifyOrg(async () => ktOf(w, { timestamp: now - 120_000 }));
    await tick(5);
    expect(e2eeMeta(a.last()!.value![0])?.provenance).toBe("legacy-import");
    await e2ee.verifyOrg(async () => ktOf(w, { timestamp: now }));
    await until(() => e2eeMeta(a.last()!.value![0])?.provenance === "member");
    // Past the bound: the next decode (a refresh) no longer counts it.
    now += 10 * 60_000;
    await e2ee.verifyOrg(async () => ({ ...w.verify() }));
    await until(() => e2eeMeta(a.last()!.value![0])?.provenance === "legacy-import");
    expect(e2eeMeta(a.last()!.value![0])?.verified).toBe(false);
    c.close();
  });

  it("a maxKtAgeMs past setTimeout's cap: the timer is armed again for the rest, never leaving `member` past the bound (CodeRabbit)", async () => {
    let now = Date.now();
    const DAY = 86_400_000;
    const { w, c, e2ee } = setup({ maxKtAgeMs: 30 * DAY, now: () => now });
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    await send(c, "x");
    await until(() => a.last()?.value?.length === 1);
    // Only the long KT timer is captured (the client's own timers run as usual).
    const armed: Array<() => void> = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((f: () => void, ms?: number, ...r: unknown[]) => {
      if ((ms ?? 0) > DAY) {
        armed.push(f);
        return 0 as unknown as ReturnType<typeof setTimeout>;
      }
      return real(f, ms, ...(r as []));
    }) as typeof setTimeout);
    try {
      await e2ee.verifyOrg(async () => ktOf(w, { timestamp: now }));
      await until(() => e2eeMeta(a.last()!.value![0])?.provenance === "member");
      expect(armed).toHaveLength(1);
      // The capped delay (~24.9 days) ends before the 30-day bound: armed again, still member.
      now += 2 ** 31 - 1;
      armed.shift()!();
      expect(armed).toHaveLength(1);
      await tick(5);
      expect(e2eeMeta(a.last()!.value![0])?.provenance).toBe("member");
      // Past the bound: decoded again, no longer member.
      now += 6 * DAY;
      armed.shift()!();
      await until(() => e2eeMeta(a.last()!.value![0])?.provenance === "legacy-import");
    } finally {
      spy.mockRestore();
    }
    c.close();
  });

  it("with legacy_import roots of the (table, scope): member only with valid absence proofs", async () => {
    // A batch the runner sealed (other documents), signed into the chain.
    const legacyPairs = [1, 2, 3].map((i) => ({ docId: `msg_LEGACY${i}`, digest: new Uint8Array(32).fill(i) }));
    const batch = legacyImportTree(legacyPairs);
    let mode: "absent" | "forged" | "none" = "absent";
    const asked: string[] = [];
    const { w, s, c, e2ee } = setup({
      legacyProofs: async (q) => {
        asked.push(q.docId);
        if (mode === "none") return null;
        if (mode === "forged") return [{ kind: "absence", size: 3 }];
        return [legacyImportProof(batch, { docId: q.docId, digest: q.digest })];
      },
    });
    w.event({ type: "legacy_import", table: "messages", scope: "mailbox:mbx_1", epoch: 1, root: batch.root });
    e2ee.setOrg(w.verify());
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    await send(c, "after the migration");
    await until(() => a.last()?.value?.length === 1);
    await e2ee.verifyOrg(async () => ktOf(w));
    await until(() => e2eeMeta(a.last()!.value![0])?.provenance === "member");
    expect(asked.length).toBe(1);
    // A forged proof (no neighbours) or none at all: fail-closed.
    for (const m of ["forged", "none"] as const) {
      mode = m;
      await e2ee.verifyOrg(async () => ktOf(w));
      await tick(5);
      expect(e2eeMeta(a.last()!.value![0])?.provenance).toBe("legacy-import");
    }
    // A document the batch DID seal: inclusion, so legacy-import whatever (through the client's own path).
    mode = "absent";
    const row = s.rows(SHARD, "messages")[0]!;
    const pair = { docId: row._id as string, digest: legacyImportDigest(row._e2ee as never) };
    const included = legacyImportTree([...legacyPairs, pair]);
    expect(legacyImportProof(included, pair).kind).toBe("inclusion");
    w.event({ type: "legacy_import", table: "messages", scope: "mailbox:mbx_1", epoch: 1, root: included.root });
    const proofsFor = (q: { docId: string; digest: Uint8Array }) => [legacyImportProof(batch, q), legacyImportProof(included, q)];
    const e3 = e2eeClient({ manifest, legacyProofs: async (q) => proofsFor(q) });
    w.fill(e3.keyring);
    e3.unlock({ userId: "ana", org: w.verify() });
    const c3 = client(s, [e3.plugin]);
    const b = collect<Msg[]>();
    c3.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, b.cb);
    await until(() => b.last()?.value?.length === 1);
    await e3.verifyOrg(async () => ktOf(w));
    await tick(20);
    expect(e2eeMeta(b.last()!.value![0])).toMatchObject({ provenance: "legacy-import", verified: false });
    c3.close();
    c.close();
  });

  it("a grant opens with provenance `grant`, never member", async () => {
    const { w, s, c, e2ee } = setup({ org: (w) => ktOf(w) });
    const id = await send(c, "shared");
    const row = s.rows(SHARD, "messages")[0]!;
    const docCtx = { shard: SHARD, table: "messages", docId: id };
    const scopeKey = deriveScopeKeys(w.secrets.get("mailbox:mbx_1")!, "x25519", w.ref("mailbox:mbx_1")).scopeKey;
    const dek = await unwrapDek({ ...docCtx, scope: "mailbox:mbx_1", epoch: 1, wkm: "scope-aes-gcm" }, row._e2ee as never, { wkm: "scope-aes-gcm", scopeKey });
    const org = w.verify();
    const g = await createGrant({ org: "acme", item: docCtx, kc: (row._e2ee as { kc: Uint8Array }).kc, dek, to: { kind: "scope", scope: "org:acme", epoch: 1, scopeKey: deriveScopeKeys(w.secrets.get("org:acme")!, "x25519", w.ref("org:acme")).scopeKey }, grantor: { userId: "ana", signer: signer(w.ana.master) }, now: Date.now(), verifiedOrg: org });
    const input: Parameters<typeof e2ee.openShared>[1] = {
      item: docCtx,
      grantor: verifyUserSigchain(w.ana.chain, { userId: "ana", verificationMode: "tofu-alert" }).state,
      key: { kind: "scope", scope: "org:acme", epoch: 1, scopeKey: deriveScopeKeys(w.secrets.get("org:acme")!, "x25519", w.ref("org:acme")).scopeKey },
      verifiedOrg: org,
      now: Date.now(),
      fetch: async () => ({ doc: docCtx, envelope: row._e2ee, grant: g.grant }),
    };
    const out = await e2ee.openShared<Msg>(row, input);
    expect(out).toMatchObject({ _id: id, folder: "inbox", subject: "shared" });
    expect(e2eeMeta(out)).toMatchObject({ provenance: "grant", verified: false });
    // The document's clear part, checked as a normal read's.
    for (const [f, x] of [["attachments", "in clear"], ["body", "in clear"], ["body", null], ["_id", "messages_other"]] as const) await rejectsWith(() => e2ee.openShared({ ...row, [f]: x }, input), "E2eeInvalidEnvelope", { reason: "shape" });
    for (const x of ["mbx_2", null]) await rejectsWith(() => e2ee.openShared({ ...row, mailboxId: x }, input), "E2eeInvalidEnvelope", { reason: "scope" });
    // A query may leave them out of what it returns.
    const { _id: _, mailboxId: _m, ...part } = row;
    expect(await e2ee.openShared<Msg>(part, input)).toMatchObject({ subject: "shared" });
    // What is handed out is what was checked, whatever the caller's object becomes meanwhile.
    const mine: Record<string, unknown> = { ...row };
    const p = e2ee.openShared<Msg>(mine, input);
    mine.attachments = ["later"];
    expect(await p).not.toHaveProperty("attachments");
    for (const table of ["elsewhere", "constructor", "__proto__"]) await rejectsWith(() => e2ee.openShared(row, { ...input, item: { ...docCtx, table } }), "E2eeInvalidInput", { what: "manifest" });
    c.close();
  });
});

describe("e2ee client plugin: share", () => {
  it("share() wraps the DEK of a shown document for a target, without re-encrypting it", async () => {
    const { w, s, c, e2ee } = setup();
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    const id = await send(c, "to share");
    await until(() => a.last()?.value?.length === 1);
    const orgKey = deriveScopeKeys(w.secrets.get("org:acme")!, "x25519", w.ref("org:acme")).scopeKey;
    const g = await e2ee.share(a.last()!.value![0], { to: { kind: "scope", scope: "org:acme", epoch: 1, scopeKey: orgKey }, signer: signer(w.ana.master) });
    expect(g).toMatchObject({ table: "messages", docId: id });
    expect(g.grant.body).toBeInstanceOf(Uint8Array);
    expect(s.rows(SHARD, "messages")).toHaveLength(1);
    await rejectsWith(() => e2ee.share({ subject: "not ours" }, { to: { kind: "scope", scope: "org:acme", epoch: 1, scopeKey: orgKey }, signer: signer(w.ana.master) }), "E2eeInvalidInput");
    c.close();
  });
});

/** Keeps the type import used (the client of `setup` is an `E2eeClient` consumer). */
export type _Client = E2eeClient;
