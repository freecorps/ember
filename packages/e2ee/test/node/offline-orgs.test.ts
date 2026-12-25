// A call made offline in the org acme and stale by the time it is restored, while the same user has another org (globex)
// unlocked, or nobody has unlocked (#788): it waits for its own org. Then the order of a document's calls, and several tabs.
import type { PendingMutationRecord } from "@freecorps/ember-client";
import { FakeEmberServer, FakeFunctionError } from "@freecorps/ember-client/testing";
import { MemoryBackend, memoryStorage } from "@freecorps/ember-offline";
import { defineSchema, defineTable, v } from "@freecorps/ember-server";
import { expect, it, vi } from "vitest";
import { e2eeClient, type E2eeClient } from "../../src/client-plugin.ts";
import { newScopeSecret, scopePublicKey } from "../../src/keys.ts";
import { e2eeOfflineStorage, e2eeRestoredMutations } from "../../src/offline.ts";
import { makeUser } from "../chains.ts";
import { client, manifest, resetOrg, SHARD, tick, until, world } from "../client-world.ts";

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
  // (Copied, as a disk does: the plugin knows the args it sealed by their identity.)
  backend.pending.set("m1", structuredClone(stored()[0]!) as never);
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

/** Edits of one message made offline in acme (m1, m2, …), whose scope rotated since; tabs (clients) over the same storage. */
type Edit = PendingMutationRecord & { e2eeOrg?: string };
const legacy = ({ e2eeOrg: _, ...r }: Edit): PendingMutationRecord => r;
/** (`epochs`: the scope rotated between the edits as well: edit i is under epoch i.) */
const edits = async (n: number, change: (r: Edit) => PendingMutationRecord = (r) => r, epochs = false) => {
  const acme = world();
  const globex = world({ user: acme.ana, orgId: "globex" });
  const bob = world({ user: makeUser("bob"), orgId: "globex" });
  const current = epochs ? n + 1 : 2;
  const secrets = [acme.secrets.get("mailbox:mbx_1")!];
  const rotate = () => {
    const [secret, epoch] = [newScopeSecret(), secrets.length + 1];
    secrets.push(secret);
    acme.event({ type: "rotate_scope_epoch", scope: "mailbox:mbx_1", epoch, publicKey: scopePublicKey(secret, "x25519", acme.ref("mailbox:mbx_1", epoch)) });
  };
  /** `lost`: without the keys of the scope's first epochs, that many. */
  const unlock = (e2ee: E2eeClient, w: W, lost = 0) => {
    if (w !== acme) w.fill(e2ee.keyring);
    else secrets.forEach((s, i) => void (i < lost ? 0 : e2ee.keyring.addScope(w.ref("mailbox:mbx_1", i + 1), s, "x25519")));
    e2ee.unlock({ userId: w === bob ? "bob" : "ana", org: w.verify() });
  };
  const first = e2eeClient({ manifest });
  unlock(first, acme);
  const backend = new MemoryBackend(schema);
  const id = `msg_01HZY3Q8W5AB${"C".repeat(14)}`;
  for (let i = 1; i <= n; i++) {
    const args = await first.seal({ id, mailboxId: "mbx_1", folder: "inbox", subject: "s", body: `edit ${i}` }, { kind: "mutation", fn: "messages:edit", shard: SHARD }).wireArgs;
    const inner = memoryStorage({ schema, backend, queries: {} });
    await inner.load();
    await e2eeOfflineStorage(inner, { e2ee: first }).persistPending.put({ mid: `m${i}`, shard: SHARD, fn: "messages:edit", args, createdAt: i });
    await inner.flush?.();
    if (!epochs && i < n) continue;
    rotate();
    first.lock();
    unlock(first, acme);
  }
  // (Copied, as a disk does: the plugin knows the args it sealed by their identity.)
  for (const [mid, r] of backend.pending) backend.pending.set(mid, structuredClone(mid === "m1" || change === legacy ? change(r as never) : r) as never);
  const ran: Record<string, any>[] = [];
  const s = new FakeEmberServer({
    queries: {},
    mutations: {
      "messages:edit": ((_db: unknown, doc: Record<string, any>) => {
        if (doc._e2ee.epoch < current) throw new FakeFunctionError("E2eeStaleEpoch", "stale", { scope: doc._e2ee.scope, epoch: doc._e2ee.epoch, current });
        ran.push(doc);
        return null;
      }) as never,
    },
  });
  const boot = async (w?: W, o: { onPut?: (r: PendingMutationRecord, e2ee: E2eeClient) => void; waitForUnlockMs?: number; identity?: string; slow?: boolean; unreadable?: () => boolean; onLoad?: () => void; beforePut?: (r: PendingMutationRecord) => void; beforeRemove?: (mid: string) => void; lost?: number; sealing?: () => Promise<unknown>; onTold?: (mid: string) => void } = {}) => {
    const e2ee = e2eeClient({ manifest });
    const reseal = e2ee.reseal.bind(e2ee);
    e2ee.reseal = async (call, args) => {
      await o.sealing?.();
      return reseal(call, args);
    };
    if (w) unlock(e2ee, w, o.lost);
    const told: unknown[] = [];
    const onRefused = (r: PendingMutationRecord, e: unknown, opened?: { args: Record<string, unknown> }) => {
      const { code, data } = e as { code: string; data?: { reason?: string } };
      told.push(opened ? [r.mid, code, data?.reason, opened.args.body] : [r.mid, code]);
      o.onTold?.(r.mid);
    };
    const inner = memoryStorage({ schema, backend, queries: {} });
    const load = async () => {
      if (o.unreadable?.()) throw new Error("unreadable");
      const on = await inner.persistPending.load();
      if (o.slow) await tick(10);
      o.onLoad?.();
      return on;
    };
    const remove = async (mid: string) => {
      o.beforeRemove?.(mid);
      await inner.persistPending.remove(mid);
    };
    const put = async (r: PendingMutationRecord) => {
      o.beforePut?.(r);
      await inner.persistPending.put(r);
      o.onPut?.(r, e2ee);
    };
    const storage = e2eeOfflineStorage(
      { load: () => inner.load(), applyPatch: (u) => inner.applyPatch(u), runQueryLocally: (q) => inner.runQueryLocally(q), persistPending: { ...inner.persistPending, load, put, remove } },
      { e2ee, onRefused, waitForUnlockMs: o.waitForUnlockMs ?? 0 },
    );
    // eslint-disable-next-line prefer-const
    let c: ReturnType<typeof client>;
    const h = e2eeRestoredMutations({ e2ee, client: () => c as never, storage, onRefused, onResult: (_r, x) => told.push(x.ok) });
    c = client(s, [e2ee.plugin], { storage, onRestoredMutationResult: (r: PendingMutationRecord, x: { ok: true; value: unknown }) => h({ ...r, ...(o.identity && { identity: { subject: o.identity } }) } as PendingMutationRecord, x) });
    const ready = c.ready();
    if (!o.waitForUnlockMs) await ready;
    const to = (next: W | ((e2ee: E2eeClient) => void), lost = 0) => {
      if (!e2ee.locked) e2ee.lock();
      if (typeof next === "function") next(e2ee);
      else unlock(e2ee, next, lost);
    };
    return { c, e2ee, told, to, ready };
  };
  const reader = e2eeClient({ manifest });
  unlock(reader, acme);
  /** The edits that ran, in order. */
  const bodies = async () => {
    const out: unknown[] = [];
    for (const { id: _id, ...doc } of ran) out.push(((await reader.decode([{ _id, ...doc }], { kind: "query", fn: "messages:list", shard: SHARD })) as { body: string }[])[0]!.body);
    return out;
  };
  const left = () => [...backend.pending.keys()].map(String).sort();
  return { acme, globex, bob, boot, bodies, left, ran, backend, s };
};

it("two edits of one message, five starts without their org: both arrive, the newer one last", async () => {
  const t = await edits(2);
  for (const w of [undefined, t.globex, undefined, t.globex, undefined]) {
    const b = await t.boot(w);
    await settle();
    expect([b.told, t.left()]).toEqual([[], ["m1.e2ee1", "m2.e2ee1"]]);
    b.c.close();
  }
  const b = await t.boot(t.acme);
  await until(() => b.told.length === 2);
  await settle();
  expect([b.told, await t.bodies(), t.left()]).toEqual([[true, true], ["edit 1", "edit 2"], []]);
  b.c.close();
});

for (const other of ["globex", "locked", "bob"] as const) {
  it(`two tabs on one storage, one with acme, one ${other === "locked" ? other : `with ${other === "bob" ? "another user" : other}, then acme`}: the call runs once`, async () => {
    const t = await edits(1);
    const b = await t.boot();
    const a = await t.boot(other === "globex" ? t.globex : undefined, other === "bob" ? { identity: "ana" } : {});
    await settle();
    b.to(t.acme);
    await until(() => b.told.length === 1);
    await settle();
    expect([t.ran.length, t.left()]).toEqual([1, []]);
    a.to(other === "bob" ? t.bob : t.acme);
    await settle();
    expect([a.told, b.told, await t.bodies(), t.left()]).toEqual([[], [true], ["edit 1"], []]);
    a.c.close();
    b.c.close();
  });
}

// (Node has Web Locks from 24.5; before that, a small one: one at a time for each name.)
if (!(globalThis.navigator as { locks?: unknown } | undefined)?.locks) {
  const last = new Map<string, Promise<unknown>>();
  const request = (name: string, f: () => Promise<unknown>) => {
    const p = (last.get(name) ?? Promise.resolve()).then(f, f);
    last.set(name, p);
    return p;
  };
  vi.stubGlobal("navigator", { locks: { request } });
}

it("two tabs unlocked with acme at the same moment: the call runs once, and one of them tells", async () => {
  for (let i = 0; i < 5; i++) {
    const t = await edits(1);
    const tabs = [await t.boot(undefined, { slow: true }), await t.boot(undefined, { slow: true })];
    await settle();
    for (const b of tabs) b.to(t.acme);
    await until(() => tabs.some((b) => b.told.length));
    await settle();
    expect([tabs.flatMap((b) => b.told), t.ran.length, t.left()]).toEqual([[true], 1, []]);
    for (const b of tabs) b.c.close();
  }
});

it("the storage cannot be read when the call is parked, or marked: it stays on disk, and the next start sends it", async () => {
  for (const at of ["park", "mark"]) {
    const t = await edits(1);
    let unreadable = false;
    const a = await t.boot(undefined, { unreadable: () => unreadable, onLoad: () => void (unreadable = at === "park") });
    await settle();
    unreadable = true;
    a.to(t.acme);
    await settle();
    expect([a.told, t.ran.length, t.left()]).toEqual([[], 0, [at === "park" ? "m1" : "m1.e2ee1"]]);
    a.c.close();
    const b = await t.boot(t.acme);
    await until(() => b.told.length === 1);
    await settle();
    expect([b.told, await t.bodies(), t.left()]).toEqual([[true], ["edit 1"], []]);
    b.c.close();
  }
});

it("a tab that waits for the unlock before it sends anything does not bring back a call another tab finished", async () => {
  const t = await edits(1);
  const a = await t.boot(undefined, { waitForUnlockMs: 5000 });
  const b = await t.boot(t.acme);
  await until(() => b.told.length === 1);
  await settle();
  a.to(t.acme);
  await a.ready;
  await settle();
  expect([a.told, t.ran.length, t.left()]).toEqual([[], 1, []]);
  a.c.close();
  b.c.close();
});

it("a first edit that nothing opens and that names no org waits on disk; the later edit of its message does not", async () => {
  const t = await edits(2, ({ e2eeOrg: _, ...r }) => {
    const env = r.args._e2ee as { ct: Uint8Array };
    const ct = new Uint8Array(env.ct);
    ct[0]! ^= 1;
    return { ...r, args: { ...r.args, _e2ee: { ...env, ct } } };
  });
  const b = await t.boot();
  await settle();
  b.to(t.acme);
  await until(() => b.told.length === 1);
  await settle();
  expect([b.told, await t.bodies(), t.left()]).toEqual([[true], ["edit 2"], ["m1.e2ee1"]]);
  b.c.close();
});

it("the org is reset while the copy is being marked as in flight: what was sealed under the old chain is not sent", async () => {
  const t = await edits(1);
  const reset = resetOrg(t.acme, ["org:acme", "mailbox:mbx_1"]);
  let marks = 0;
  const b = await t.boot(undefined, {
    onPut: (r, e2ee) => {
      if (!(r as { e2eeSending?: true }).e2eeSending || marks++) return;
      e2ee.lock();
      reset(e2ee);
    },
  });
  await settle();
  b.to(t.acme);
  await until(() => b.told.length === 1);
  await settle();
  // (Refused as if the reset had come first: the new chain has another epoch of the scope, and not the old keys.)
  expect([marks, b.told, t.ran.length, t.left()]).toEqual([1, [["m1", "E2eeStaleEpoch"]], 0, []]);
  b.c.close();
});

for (const other of ["locked", "globex"] as const) {
  it(`a tab that starts with acme seals the parked copy of a tab ${other === "locked" ? other : "with globex"} again, under the same mid: it runs once`, async () => {
    const t = await edits(1);
    const a = await t.boot(other === "globex" ? t.globex : undefined);
    await settle();
    expect(t.left()).toEqual(["m1.e2ee1"]);
    // Its answer is on the way while the first tab unlocks acme.
    t.s.holdMutations(SHARD);
    const b = await t.boot(t.acme);
    await settle();
    a.to(t.acme);
    await settle();
    t.s.releaseMutations(SHARD);
    await until(() => b.told.length === 1);
    await settle();
    expect([a.told, b.told, await t.bodies(), t.left()]).toEqual([[], [true], ["edit 1"], []]);
    a.c.close();
    b.c.close();
  });
}

it("a tab that seals a call again in its load() while another has it: not stored back, nor handed out", async () => {
  const t = await edits(1);
  const a = await t.boot();
  await settle();
  // The first tab marks and sends the copy while the second one is sealing it.
  let loads = 0;
  t.s.holdMutations(SHARD);
  const b = await t.boot(t.acme, {
    onLoad: () => {
      if (!loads++) a.to(t.acme);
    },
    slow: true,
  });
  await settle();
  t.s.releaseMutations(SHARD);
  await until(() => a.told.length + b.told.length === 1);
  await settle();
  expect([t.ran.length, t.left()]).toEqual([1, []]);
  a.c.close();
  b.c.close();
});

it("two edits that name no org, tried in globex first: in acme the older one is still first, however long it takes", async () => {
  const t = await edits(2, legacy);
  const a = await t.boot();
  const reseal = a.e2ee.reseal.bind(a.e2ee);
  let n = 0;
  a.e2ee.reseal = async (call, args) => {
    const first = !n++;
    const out = await reseal(call, args);
    if (first) await tick(40);
    return out;
  };
  await settle();
  a.to(t.globex);
  await settle();
  a.to(t.acme);
  await until(() => a.told.length === 2);
  await settle();
  expect([a.told, await t.bodies(), t.left()]).toEqual([[true, true], ["edit 1", "edit 2"], []]);
  a.c.close();
});

it("an edit that opens only after a later one has gone: given to the app, never written over it (in this session, and in a later one)", async () => {
  for (const start of ["locked", "unlocked"] as const)
    for (const later of [false, true]) {
      const t = await edits(3, legacy, true);
      let a = await t.boot(start === "unlocked" ? t.acme : undefined, { lost: 1 });
      await settle();
      if (start === "locked") a.to(t.acme, 1);
      await until(() => a.told.length === 2);
      await settle();
      expect([a.told, await t.bodies(), t.left()]).toEqual([[true, true], ["edit 2", "edit 3"], ["m1.e2ee1"]]);
      // Its key came late.
      a.told.length = 0;
      if (later) {
        a.c.close();
        a = await t.boot(t.acme);
      } else a.to(t.acme);
      await until(() => a.told.length === 1);
      await settle();
      expect([a.told, await t.bodies(), t.left()]).toEqual([[[later ? "m1.e2ee1" : "m1", "E2eePolicyRefused", "superseded", "edit 1"]], ["edit 2", "edit 3"], []]);
      a.c.close();
    }
});

it("an edit that opens only after a later one has gone, with one between them that was refused: still given to the app, never written over it", async () => {
  for (const start of ["locked", "unlocked"] as const)
    for (const later of [false, true]) {
      // Edit 1 does not name its org; edit 2 does, and cannot be opened: refused.
      const t = await edits(3, (r) => legacy(r), true);
      let a = await t.boot(start === "unlocked" ? t.acme : undefined, { lost: 2 });
      await settle();
      if (start === "locked") a.to(t.acme, 2);
      await until(() => a.told.length === 2);
      await settle();
      expect([a.told, await t.bodies(), t.left()]).toEqual([[["m2", "E2eePolicyRefused"], true], ["edit 3"], ["m1.e2ee1"]]);
      a.told.length = 0;
      if (later) {
        a.c.close();
        a = await t.boot(t.acme);
      } else a.to(t.acme);
      await until(() => a.told.length === 1);
      await settle();
      expect([a.told, await t.bodies(), t.left()]).toEqual([[[later ? "m1.e2ee1" : "m1", "E2eePolicyRefused", "superseded", "edit 1"]], ["edit 3"], []]);
      a.c.close();
    }
});

it("the key of the first edit comes right after the second one was refused: the first goes before the third", async () => {
  const t = await edits(3, (r) => legacy(r), true);
  // (Its seal takes longer than the third one's.)
  let slow = false;
  const sealing = async () => {
    const wait = slow;
    slow = false;
    if (wait) await tick(40);
  };
  const onTold = () => {
    slow = true;
    a.to(t.acme);
  };
  const a = await t.boot(undefined, { onTold, sealing });
  await settle();
  a.to(t.acme, 2);
  await until(() => a.told.length === 3);
  await settle();
  expect([a.told, await t.bodies(), t.left()]).toEqual([[["m2", "E2eePolicyRefused"], true, true], ["edit 1", "edit 3"], []]);
  a.c.close();
});

it("two tabs that start at once with acme unlocked, six edits of one message, uneven seals: sent in order, each once", async () => {
  for (let seed = 1; seed <= 20; seed++) {
    const t = await edits(6);
    let x = seed;
    // (Park-Miller: the same waits for the same seed.)
    const sealing = () => tick((x = (x * 48271) % 2147483647) % 4);
    const tabs = await Promise.all([t.boot(t.acme, { sealing }), t.boot(t.acme, { sealing })]);
    await until(() => t.ran.length >= 6);
    await settle();
    expect([seed, await t.bodies(), t.left()]).toEqual([seed, [1, 2, 3, 4, 5, 6].map((i) => `edit ${i}`), []]);
    for (const b of tabs) b.c.close();
  }
}, 30_000);

for (const now of ["finished", "parked", "sealed again"] as const) {
  it(`the first of two edits is ${now} by another tab while this one seals it: the second ${now === "finished" ? "goes" : "is that tab's too"}`, async () => {
    const t = await edits(2);
    const m1 = t.backend.pending.get("m1")!;
    let n = 0;
    const sealing = async () => {
      if (n++) return;
      t.backend.pending.delete("m1");
      const args = { ...m1.args, _e2ee: { ...(m1.args._e2ee as object), kc: new Uint8Array(32) } };
      if (now === "parked") t.backend.pending.set("m1.e2ee1", { ...m1, mid: "m1.e2ee1", e2eeHeld: true } as never);
      if (now === "sealed again") t.backend.pending.set("m1", { ...m1, args } as never);
    };
    const a = await t.boot(t.acme, { sealing });
    await settle();
    expect(await t.bodies()).toEqual(now === "finished" ? ["edit 2"] : []);
    expect(t.left()).toEqual(now === "finished" ? [] : [now === "parked" ? "m1.e2ee1" : "m1", "m2"]);
    a.c.close();
  });
}

it("the first of two edits cannot be stored back when it is sealed again at the start: the second one waits for it", async () => {
  const t = await edits(2);
  let n = 0;
  const beforePut = (r: PendingMutationRecord) => {
    if (r.mid === "m1" && !n++) throw new Error("quota");
  };
  const a = await t.boot(t.acme, { beforePut });
  await until(() => a.told.length >= 1 && t.ran.length === 2);
  await settle();
  expect([n > 0, await t.bodies(), t.left()]).toEqual([true, ["edit 1", "edit 2"], []]);
  a.c.close();
});

it("the mark cannot be written: sent only once the copy is gone; neither: not sent, and the next start sends it", async () => {
  for (const removes of [true, false]) {
    const t = await edits(1);
    const full = (r: PendingMutationRecord) => {
      if ((r as { e2eeSending?: true }).e2eeSending) throw new Error("quota");
    };
    const a = await t.boot(undefined, {
      beforePut: full,
      beforeRemove: (mid) => {
        if (!removes && mid === "m1.e2ee1") throw new Error("failed");
      },
    });
    await settle();
    a.to(t.acme);
    await settle();
    expect([a.told, t.ran.length, t.left()]).toEqual(removes ? [[true], 1, []] : [[], 0, ["m1.e2ee1"]]);
    a.c.close();
    const b = await t.boot(t.acme);
    await settle();
    expect([await t.bodies(), t.left()]).toEqual([["edit 1"], []]);
    b.c.close();
  }
});

it("two tabs unlocked at once, the storage of one cannot write its mark: the call runs once", async () => {
  for (const first of [0, 1]) {
    const t = await edits(1);
    const beforePut = (r: PendingMutationRecord) => {
      if ((r as { e2eeSending?: true }).e2eeSending) throw new Error("quota");
    };
    const tabs = [await t.boot(undefined, { slow: true, beforePut }), await t.boot(undefined, { slow: true })];
    await settle();
    for (const i of [first, 1 - first]) tabs[i]!.to(t.acme);
    await until(() => tabs.some((b) => b.told.length));
    await settle();
    expect([tabs.flatMap((b) => b.told), t.ran.length, t.left()]).toEqual([[true], 1, []]);
    for (const b of tabs) b.c.close();
  }
});

it("a copy is always parked with a count that a restart knows", async () => {
  const t = await edits(1);
  const m1 = t.backend.pending.get("m1")!;
  t.backend.pending.delete("m1");
  t.backend.pending.set("m1.e2ee0", { ...m1, mid: "m1.e2ee0", e2eeHeld: true } as never);
  const a = await t.boot();
  await settle();
  expect(t.left()).toEqual(["m1.e2ee1"]);
  a.c.close();
});
