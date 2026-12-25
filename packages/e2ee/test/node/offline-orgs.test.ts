// A call made offline in the org acme and stale by the time it is restored, while the same user has another org (globex)
// unlocked, or nobody has unlocked (#788): it waits for its own org.
import type { PendingMutationRecord } from "@freecorps/ember-client";
import { FakeEmberServer, FakeFunctionError } from "@freecorps/ember-client/testing";
import { MemoryBackend, memoryStorage } from "@freecorps/ember-offline";
import { defineSchema, defineTable, v } from "@freecorps/ember-server";
import { expect, it } from "vitest";
import { e2eeClient, type E2eeClient } from "../../src/client-plugin.ts";
import { newScopeSecret, scopePublicKey } from "../../src/keys.ts";
import { e2eeOfflineStorage, e2eeRestoredMutations } from "../../src/offline.ts";
import { client, manifest, SHARD, tick, until, world } from "../client-world.ts";

const schema = defineSchema({ tables: { x: defineTable({ a: v.string() }) } });
type W = ReturnType<typeof world>;
type Table = "messages" | "notes";
const settle = () => tick(50);

/** One call queued in acme under epoch 1; then both orgs are at epoch 2. `messages`: a mailbox that both have; `notes`: the org's scope. */
const make = async (table: Table, o: { given?: boolean; legacy?: boolean } = {}) => {
  const acme = world();
  const globex = world({ user: acme.ana, orgId: "globex" });
  const second = new Map<W, Uint8Array>();
  const scopeOf = (w: W) => (table === "messages" ? "mailbox:mbx_1" : `org:${w === acme ? "acme" : "globex"}`);
  const rotate = (w: W) => {
    const secret = newScopeSecret();
    second.set(w, secret);
    const publicKey = scopePublicKey(secret, "x25519", w.ref(scopeOf(w), 2));
    w.event(table === "messages" ? { type: "rotate_scope_epoch", scope: scopeOf(w), epoch: 2, publicKey } : { type: "rotate_org_epoch", epoch: 2, publicKey });
  };
  const unlock = (e2ee: E2eeClient, w: W) => {
    w.fill(e2ee.keyring);
    if (second.has(w)) e2ee.keyring.addScope(w.ref(scopeOf(w), 2), second.get(w)!, "x25519");
    e2ee.unlock({ userId: "ana", org: w.verify() });
  };
  const backend = new MemoryBackend(schema);
  const first = e2eeClient({ manifest });
  unlock(first, acme);
  const fn = table === "messages" ? "messages:send" : "notes:add";
  const id = o.given ? { id: `${table === "messages" ? "msg" : "note"}_01HZY3Q8W5AB${"C".repeat(14)}` } : {};
  const args = table === "messages" ? { ...id, mailboxId: "mbx_1", folder: "inbox", subject: "s", body: "made in acme" } : { ...id, text: "made in acme" };
  const wire = await first.seal(args, { kind: "mutation", fn, shard: SHARD }).wireArgs;
  const inner = memoryStorage({ schema, backend, queries: {} });
  await inner.load();
  await e2eeOfflineStorage(inner, { e2ee: first }).persistPending.put({ mid: "m1", shard: SHARD, fn, args: wire, createdAt: Date.now() });
  await inner.flush?.();
  const stored = () => [...backend.pending.values()] as (PendingMutationRecord & { e2eeOrg?: string })[];
  expect(stored()[0]!.e2eeOrg).toBe("acme");
  if (o.legacy) backend.pending.set("m1", (({ e2eeOrg: _, ...rest }) => rest)(stored()[0]!) as never);
  rotate(acme);
  rotate(globex);

  const sends: number[] = [];
  const run = (db: { insert(t: string, d: object): unknown }, { id, ...doc }: Record<string, any>) => {
    sends.push(doc._e2ee.epoch);
    if (doc._e2ee.epoch < 2) throw new FakeFunctionError("E2eeStaleEpoch", "stale", { scope: doc._e2ee.scope, epoch: doc._e2ee.epoch, current: 2 });
    return db.insert(table, { _id: id, ...doc });
  };
  const s = new FakeEmberServer({ queries: {}, mutations: { "messages:send": run as never, "notes:add": run as never } });
  const boot = async (w?: W) => {
    const e2ee = e2eeClient({ manifest });
    if (w) unlock(e2ee, w);
    const told: unknown[] = [];
    const onRefused = (r: PendingMutationRecord, e: unknown) => void told.push([r.mid, (e as { code?: string }).code]);
    const storage = e2eeOfflineStorage(memoryStorage({ schema, backend, queries: {} }), { e2ee, onRefused });
    // eslint-disable-next-line prefer-const
    let c: ReturnType<typeof client>;
    c = client(s, [e2ee.plugin], { storage, onRestoredMutationResult: e2eeRestoredMutations({ e2ee, client: () => c as never, storage, onRefused, onResult: (_r, x) => told.push(x.ok) }) });
    await c.ready();
    const to = (next: W) => {
      if (!e2ee.locked) e2ee.lock();
      unlock(e2ee, next);
    };
    return { c, e2ee, told, to };
  };
  const written = () => s.rows(SHARD, table).length;
  /** In acme: sealed again, written once, and nothing is left. */
  const arrives = async (b: Awaited<ReturnType<typeof boot>>) => {
    await until(() => b.told.length === 1);
    await settle();
    expect([b.told, written(), stored(), sends.at(-1)]).toEqual([[true], 1, [], 2]);
    b.c.close();
  };
  return { acme, globex, unlock, sends, boot, stored, written, arrives };
};

for (const table of ["messages", "notes"] as const) {
  it(`${table}: refused while nobody has unlocked, then globex, then acme`, async () => {
    const t = await make(table);
    const b = await t.boot();
    await until(() => t.sends.length === 1);
    await settle();
    b.to(t.globex);
    await settle();
    expect([b.told, t.stored().length, t.sends]).toEqual([[], 1, [1]]);
    b.to(t.acme);
    await t.arrives(b);
  });

  it(`${table}: opened with globex unlocked, then acme; or acme only in a later session`, async () => {
    for (const later of [false, true]) {
      const t = await make(table);
      let b = await t.boot(t.globex);
      await settle();
      expect([b.told, t.stored().length, t.written()]).toEqual([[], 1, 0]);
      if (later) {
        b.c.close();
        b = await t.boot(t.acme);
      } else b.to(t.acme);
      await t.arrives(b);
    }
  });

  it(`${table}: a start in which its org is not unlocked is no attempt: after ten of them it still arrives`, async () => {
    const t = await make(table);
    for (let i = 0; i < 10; i++) {
      const b = await t.boot(i % 2 ? t.globex : undefined);
      await until(() => t.sends.length === i + 1 || i);
      await settle();
      expect([b.told, t.stored().length]).toEqual([[], 1]);
      b.c.close();
    }
    await t.arrives(await t.boot(t.acme));
  });

  it(`${table}: a record from before the org was stored, with an id the app gave: nothing is lost either`, async () => {
    for (const first of ["locked", "globex"] as const) {
      const t = await make(table, { given: true, legacy: true });
      const b = await t.boot(first === "globex" ? t.globex : undefined);
      await settle();
      if (first === "locked") b.to(t.globex);
      await settle();
      expect([b.told, t.stored().length]).toEqual([[], 1]);
      b.to(t.acme);
      await t.arrives(b);
    }
  });
}
