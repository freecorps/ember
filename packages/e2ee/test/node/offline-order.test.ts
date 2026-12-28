// The order of the calls of one document across a restart, and beside a later one that runs (#793). Edit i of a message is `m<i>` on
// disk and `folder: "e<i>"` in clear, so the server's log shows which one ran. (The files of #782 and #788: offline.test.ts, offline-orgs.test.ts.)
import { composePlugins, type ClientPlugin, type PendingMutationRecord } from "@freecorps/ember-client";
import { FakeEmberServer, FakeFunctionError } from "@freecorps/ember-client/testing";
import { MemoryBackend, memoryStorage } from "@freecorps/ember-offline";
import { defineSchema, defineTable, v } from "@freecorps/ember-server";
import { expect, it } from "vitest";
import { e2eeClient, type E2eeClient } from "../../src/client-plugin.ts";
import { newScopeSecret, scopePublicKey } from "../../src/keys.ts";
import { e2eeOfflineStorage, e2eeRestoredMutations } from "../../src/offline.ts";
import { api, client, manifest, SHARD, tick, until, world } from "../client-world.ts";

const schema = defineSchema({ tables: { x: defineTable({ a: v.string() }) } });
const MSG = `msg_01HZY3Q8W5AB${"C".repeat(14)}`;
const settle = () => tick(50);
type Rec = PendingMutationRecord & { e2eeBefore?: string[]; e2eePassed?: true; e2eeRetry?: { of: string; n: number } };
type Result = { ok: true; value: unknown } | { ok: false; error: unknown };
const args = (i: number) => ({ id: MSG, mailboxId: "mbx_1", folder: `e${i}`, subject: "s", body: `edit ${i}` });
/** What the app is told of a call that a later one replaced (or that went with it). */
const given = (mid: string, i: number, why: string | undefined = "superseded") => [mid, why === "discarded" ? why : "E2eePolicyRefused", why === "discarded" ? undefined : why, `edit ${i}`];

/** Edits of one message made offline, the i-th under `epochs[i - 1]`; the scope is at epoch 2 by now. */
const edits = async (...epochs: (1 | 2)[]) => {
  const acme = world();
  const secrets = [acme.secrets.get("mailbox:mbx_1")!];
  const unlock = (e2ee: E2eeClient) => {
    secrets.forEach((s, i) => e2ee.keyring.addScope(acme.ref("mailbox:mbx_1", i + 1), s, "x25519"));
    e2ee.unlock({ userId: "ana", org: acme.verify() });
  };
  const backend = new MemoryBackend(schema);
  const disk = backend.pending as unknown as Map<string, Rec>;
  const make = async (i: number) => {
    const e2ee = e2eeClient({ manifest });
    unlock(e2ee);
    const wire = await e2ee.seal(args(i), { kind: "mutation", fn: "messages:edit", shard: SHARD }).wireArgs;
    // (A clock that was moved back between the edits: the order is not the time's.)
    return structuredClone({ mid: `m${i}`, shard: SHARD, fn: "messages:edit", args: wire, createdAt: 100 - i, e2eeOrg: "acme" }) as Rec;
  };
  const made: Rec[] = [];
  for (const [i, epoch] of epochs.entries()) if (epoch === 1) made[i] = await make(i + 1);
  let current = 1;
  /** The scope's next epoch: who boots after it has it, and the server refuses the ones before. */
  const rotate = () => {
    const secret = newScopeSecret();
    const epoch = ++current;
    secrets.push(secret);
    acme.event({ type: "rotate_scope_epoch", scope: "mailbox:mbx_1", epoch, publicKey: scopePublicKey(secret, "x25519", acme.ref("mailbox:mbx_1", epoch)) });
  };
  rotate();
  for (const [i, epoch] of epochs.entries()) if (epoch === 2) made[i] = await make(i + 1);
  /** The disk as these records, in this order. */
  const store = (...rs: Rec[]) => {
    disk.clear();
    for (const r of rs) disk.set(r.mid, r);
  };
  store(...made);
  const ran: string[] = [];
  /** Runs before each execution: throws for a refusal. */
  const on: { edit?: (tag: string) => void | "nothing"; stale?: (tag: string) => void; send?: (id: string) => void } = {};
  /** The document's `folder`, and what a mutation does to it. */
  const doc: { is?: string } = {};
  const run = (write: (tag: string, id: string) => void) =>
    ((_db: unknown, a: Record<string, any>) => {
      if (a._e2ee.epoch < current) {
        on.stale?.(a.folder);
        throw new FakeFunctionError("E2eeStaleEpoch", "stale", { scope: a._e2ee.scope, epoch: a._e2ee.epoch, current });
      }
      write(a.folder, a.id);
      return null;
    }) as never;
  const s = new FakeEmberServer({
    queries: {},
    mutations: {
      "messages:send": run((tag, id) => {
        on.send?.(id);
        if (doc.is) throw new FakeFunctionError("DocumentExists", "exists", { id: MSG });
        ran.push((doc.is = tag));
      }),
      "messages:edit": run((tag) => {
        if (on.edit?.(tag) !== "nothing") ran.push((doc.is = tag));
      }),
    },
  });
  const boot = async (open: boolean, o: { has?: true; put?: (r: Rec) => void; load?: () => unknown; send?: () => void; dead?: () => boolean; result?: (r: PendingMutationRecord, x: Result) => Result; plugin?: ClientPlugin } = {}) => {
    const e2ee = e2eeClient({ manifest });
    if (open) unlock(e2ee);
    const told: unknown[] = [];
    const inner = memoryStorage({ schema, backend, queries: {} });
    const p = inner.persistPending;
    // (A tab that is gone writes nothing any more, and its locks are free.)
    const alive = () => {
      if (o.dead?.()) throw new Error("gone");
    };
    const persistPending = {
      ...p,
      load: async () => (await o.load?.(), structuredClone(await p.load())),
      put: async (r: PendingMutationRecord) => {
        alive();
        o.put?.(r);
        await p.put(structuredClone(r));
      },
      remove: async (mid: string) => {
        alive();
        await p.remove(mid);
      },
      ...(o.has && { has: (mids: readonly string[]) => mids.filter((mid) => disk.has(mid)) }),
    };
    const onRefused = (r: PendingMutationRecord, e: unknown, opened?: { args: Record<string, unknown> }) => {
      const { code, data } = e as { code: string; data?: { reason?: string } };
      told.push([r.mid, code, data?.reason, opened?.args.body]);
    };
    const storage = e2eeOfflineStorage({ load: () => inner.load(), applyPatch: (u) => inner.applyPatch(u), runQueryLocally: (q) => inner.runQueryLocally(q), persistPending }, { e2ee, onRefused });
    // eslint-disable-next-line prefer-const
    let c: ReturnType<typeof client>;
    const h = e2eeRestoredMutations({ e2ee, client: () => (o.send?.(), c as never), storage, onRefused, onResult: (r, x) => told.push([r.mid, x.ok]) });
    c = client(s, [o.plugin ? composePlugins(o.plugin, e2ee.plugin) : e2ee.plugin], { storage, onRestoredMutationResult: (r: PendingMutationRecord, x: Result) => h(r, o.result?.(r, x) ?? x) });
    await c.ready();
    const edit = (i: number): Promise<unknown> => (c.mutation as (ref: unknown, a: unknown, o: unknown) => Promise<unknown>).call(c, api.messages.edit, args(i), { shard: SHARD });
    return { c, e2ee, told, storage, edit, open: () => unlock(e2ee) };
  };
  return { boot, ran, doc, disk, left: () => [...disk.keys()], made, make, store, on, s, rotate };
};
/** `r` parked, as made before the calls `before`. */
const parked = (r: Rec, before?: string[], n = 1): Rec => ({ ...r, mid: `${r.mid}.e2ee${n}`, ...(before && { e2eeBefore: before }) });
const sorted = (told: unknown[]) => [...told].sort((a, b) => String(a).localeCompare(String(b)));

for (const start of ["unlocked", "locked", "a later start"] as const) {
  it(`the older edit is stale, the newer one runs; ${start}: only the newer one is written, and the app gets the older one`, async () => {
    const t = await edits(1, 2);
    let b = await t.boot(start === "unlocked");
    await until(() => t.ran.length);
    await settle();
    let mid = "m1";
    if (start !== "unlocked") {
      expect([b.told, t.left(), t.disk.get("m1.e2ee1")!.e2eePassed]).toEqual([[["m2", true]], ["m1.e2ee1"], true]);
      b.told.length = 0;
      if (start === "a later start") {
        b.c.close();
        b = await t.boot(true);
        mid = "m1.e2ee1";
      } else b.open();
    }
    await until(() => b.told.some((x) => (x as unknown[])[0] === mid));
    await settle();
    expect([sorted(b.told), t.ran, t.left()]).toEqual([[given(mid, 1), ...(start === "unlocked" ? [["m2", true]] : [])], ["e2"], []]);
    b.c.close();
  });
}

for (const when of ["before the older one is parked", "after it"] as const)
  for (const open of [true, false]) {
    it(`the tab is gone once the newer edit ran, ${when}, its answer lost; the next start is ${open ? "unlocked" : "locked"}: the older one is not written over it`, async () => {
      const t = await edits(1, 2);
      let dead = false;
      const a = await (async () => {
        if (when === "after it") {
          // (The newer one is held until the older one's copy is stored.)
          t.on.stale = () => t.s.holdMutations(SHARD);
          const a = await t.boot(false, { dead: () => dead });
          await until(() => t.left().includes("m1.e2ee1") && t.left().length === 2);
          expect(t.disk.get("m1.e2ee1")!.e2eeBefore).toEqual(["m2"]);
          dead = true;
          t.s.releaseMutations(SHARD);
          return a;
        }
        t.on.stale = () => void (dead = true);
        return t.boot(false, { dead: () => dead });
      })();
      await until(() => t.ran.length);
      a.c.close();
      await settle();
      expect(t.left()).toEqual(when === "after it" ? ["m2", "m1.e2ee1"] : ["m1", "m2"]);
      delete t.on.stale;
      const b = await t.boot(open);
      await settle();
      if (!open) {
        expect([b.told, t.left()]).toEqual([[["m2", true]], ["m1.e2ee1"]]);
        b.open();
      }
      await until(() => b.told.length === 2);
      await settle();
      expect([sorted(b.told), t.ran, t.left()]).toEqual([[given(when === "after it" ? "m1.e2ee1" : "m1", 1), ["m2", true]], ["e2"], []]);
      b.c.close();
    });
  }

it("the older edit is on disk as its replacement, the newer one as its parked copy: the older one still goes first", async () => {
  const t = await edits(1, 1);
  let dead = false;
  const a = await t.boot(false, { dead: () => dead });
  await until(() => t.left().join() === "m1.e2ee1,m2.e2ee1");
  await settle();
  t.s.holdMutations(SHARD);
  a.open();
  await until(() => t.left().length === 3);
  dead = true;
  a.c.close();
  const last = [...t.disk.values()].at(-1)!;
  expect([last.e2eeRetry?.of, last.e2eeBefore]).toEqual(["m1.e2ee1", ["m2"]]);
  const b = await t.boot(true);
  await settle();
  t.s.releaseMutations(SHARD);
  await until(() => b.told.length === 2);
  await settle();
  expect([t.ran, t.left()]).toEqual([["e1", "e2"], []]);
  b.c.close();
});

for (const open of [true, false]) {
  const name = open ? "unlocked" : "locked, then unlocked";
  /** The older edit was refused, the newer one is with the server. */
  const waiting = async (o: Parameters<Awaited<ReturnType<typeof edits>>["boot"]>[1] = {}) => {
    const t = await edits(1, 2);
    t.on.stale = () => t.s.holdMutations(SHARD);
    const b = await t.boot(open, o);
    await settle();
    if (!open) b.open();
    await settle();
    // Not answered: the older one waits on disk.
    expect([b.told, t.ran, t.left()]).toEqual([[], [], ["m2", "m1.e2ee1"]]);
    return { ...t, b };
  };

  it(`the newer edit is refused for good (${name}): the older one is written`, async () => {
    const { b, ...t } = await waiting();
    t.on.edit = (tag) => {
      if (tag === "e2") throw new FakeFunctionError("Forbidden", "no");
    };
    t.s.releaseMutations(SHARD);
    await until(() => b.told.length === 2);
    await settle();
    expect([b.told, t.ran, t.left()]).toEqual([[["m2", false], ["m1", true]], ["e1"], []]);
    b.c.close();
  });

  it(`the newer edit is discarded by the app (${name}): nor is the older one sent`, async () => {
    const { b, ...t } = await waiting();
    expect(await b.c.discardPending()).toBe(1);
    await until(() => b.told.length === 2);
    await settle();
    expect([sorted(b.told), t.ran, t.left()]).toEqual([[given("m1", 1, "discarded"), ["m2", false]], [], []]);
    b.c.close();
  });

  it(`the newer edit ends without a known outcome (${name}): as if it had run`, async () => {
    const { b, ...t } = await waiting({ result: (r, x) => (r.mid === "m2" ? { ok: false, error: Object.assign(new Error("dropped"), { code: "identity_changed", outcome: "unknown" }) } : x) });
    t.on.edit = (tag) => {
      if (tag === "e2") throw new FakeFunctionError("Forbidden", "no");
    };
    t.s.releaseMutations(SHARD);
    await until(() => b.told.length === 2);
    await settle();
    expect([sorted(b.told), t.ran, t.left()]).toEqual([[given("m1", 1), ["m2", false]], [], []]);
    b.c.close();
  });

  it(`the storage cannot mark the older edit when the newer one ran (${name}): the newer record stays, and the older one is not written`, async () => {
    let full = true;
    const { b, ...t } = await waiting({
      put: (r) => {
        if (full && r.e2eePassed) throw new Error("quota");
      },
    });
    b.e2ee.lock();
    t.s.releaseMutations(SHARD);
    await until(() => b.told.length === 1);
    await settle();
    expect([b.told, t.left()]).toEqual([[["m2", true]], ["m2", "m1.e2ee1"]]);
    b.c.close();
    full = false;
    delete t.on.stale;
    const next = await t.boot(true);
    await until(() => next.told.length === 2);
    await settle();
    expect([sorted(next.told), t.ran, t.left()]).toEqual([[given("m1.e2ee1", 1), ["m2", true]], ["e2"], []]);
    next.c.close();
  });
}

it("both edits are stale, and the org stays locked through three starts: they wait in order, and are written in order", async () => {
  const t = await edits(1, 1);
  for (let i = 0; i < 3; i++) {
    const b = await t.boot(false);
    await settle();
    expect([b.told, t.left()]).toEqual([[], ["m1.e2ee1", "m2.e2ee1"]]);
    b.c.close();
  }
  const b = await t.boot(true);
  await until(() => b.told.length === 2);
  await settle();
  expect([t.ran, t.left()]).toEqual([["e1", "e2"], []]);
  b.c.close();
});

it("three parked copies and a call that is not, in every order a storage may have them: load() gives them as they were made", async () => {
  const t = await edits(1, 1, 1, 1);
  const [m1, m2, m3, m4] = t.made as [Rec, Rec, Rec, Rec];
  const all = [parked(m1, ["m2", "m3", "m4"]), parked(m2, ["m3", "m4"]), parked(m3, ["m4"]), m4];
  const orders = (rs: Rec[]): Rec[][] => (rs.length < 2 ? [rs] : rs.flatMap((r) => orders(rs.filter((x) => x !== r)).map((o) => [r, ...o])));
  for (const order of orders(all)) {
    t.store(...order);
    const e2ee = e2eeClient({ manifest });
    const storage = e2eeOfflineStorage(memoryStorage({ schema, backend: Object.assign(new MemoryBackend(schema), { pending: t.disk }), queries: {} }), { e2ee });
    expect((await storage.persistPending.load()).map((r) => r.mid)).toEqual(["m1.e2ee1", "m2.e2ee1", "m3.e2ee1", "m4"]);
  }
  const b = await t.boot(true);
  await until(() => b.told.length === 4);
  await settle();
  expect([t.ran, t.left()]).toEqual([["e1", "e2", "e3", "e4"], []]);
  b.c.close();
});

it("a copy that is parked a second time keeps its place before the later call", async () => {
  const t = await edits(1, 1);
  const [m1, m2] = t.made as [Rec, Rec];
  // (Not held: it was sent, so the refusal counts, and it is parked under the next number: last on disk.)
  t.store(parked(m1, ["m2"]), m2);
  t.on.stale = (tag) => {
    if (tag === "e1") t.s.holdMutations(SHARD);
  };
  const a = await t.boot(false);
  await settle();
  expect([t.left(), t.disk.get("m1.e2ee2")!.e2eeBefore]).toEqual([["m2", "m1.e2ee2"], ["m2"]]);
  a.c.close();
  delete t.on.stale;
  const b = await t.boot(true);
  await settle();
  t.s.releaseMutations(SHARD);
  await until(() => b.told.length === 2);
  await settle();
  expect([t.ran, t.left()]).toEqual([["e1", "e2"], []]);
  b.c.close();
});

for (const ok of [true, false]) {
  it(`an edit made in this session, right after the unlock, ${ok ? "runs: the restored older one is given to the app" : "is refused: the restored older one is written"}`, async () => {
    const t = await edits(1);
    const b = await t.boot(false);
    await settle();
    t.on.edit = (tag) => {
      if (tag === "e2" && !ok) throw new FakeFunctionError("Forbidden", "no");
    };
    b.open();
    const mine = b.edit(2).then(
      () => true,
      () => false,
    );
    await until(() => b.told.length === 1);
    await settle();
    expect([await mine, b.told, t.ran, t.left()]).toEqual([ok, [ok ? given("m1", 1) : ["m1", true]], [ok ? "e2" : "e1"], []]);
    b.c.close();
  });
}

it("an edit that another tab has on disk: the older one is given to the app, not written after it", async () => {
  const t = await edits(1);
  const b = await t.boot(false);
  await settle();
  const other = { ...(await t.make(2)), mid: "other-1" };
  t.disk.set("other-1", other);
  b.open();
  await until(() => b.told.length === 1);
  await settle();
  expect([b.told, t.ran, t.left()]).toEqual([[given("m1", 1)], [], ["other-1"]]);
  b.c.close();
});

it("a copy that an earlier version parked says nothing of its place: it has the storage's order, and nothing is lost", async () => {
  const t = await edits(1, 1);
  const [m1, m2] = t.made as [Rec, Rec];
  t.store(m2, parked(m1));
  const b = await t.boot(true);
  await until(() => b.told.length === 2);
  await settle();
  expect([[...t.ran].sort(), t.left()]).toEqual([["e1", "e2"], []]);
  b.c.close();
});

/** The first call makes the document, under an id of the plugin's: a restart does not know more of it than this. */
const creates = (r: Rec): Rec => Object.assign(r, { fn: "messages:send", e2eeGenId: { userId: "ana", orgId: "acme", chainGen: 1 } });
for (const open of [true, false])
  for (const missing of ["returns quietly", "throws NotFound"]) {
    it(`a stale create and a later edit, ${open ? "unlocked" : "locked"}, where an edit of a document that is not there ${missing}: the document is written`, async () => {
      const t = await edits(1, 2);
      creates(t.made[0]!);
      t.on.edit = () => {
        if (t.doc.is) return;
        if (missing === "returns quietly") return "nothing";
        throw new FakeFunctionError("NotFound", "no document");
      };
      const b = await t.boot(open);
      await settle();
      if (!open) b.open();
      await until(() => b.told.length === 2);
      await settle();
      // (Locked, the edit came first and found nothing: the document as it was made.)
      expect([t.doc.is, b.told.find((x) => (x as unknown[])[0] === "m1"), t.left()]).toEqual([open ? "e2" : "e1", ["m1", true], []]);
      b.c.close();
    });
  }

/** The tab is gone while a create's replacement, sealed under epoch 2, is with the server; it is on disk under the client's own mid. */
const replaced = async () => {
  const t = await edits(1);
  creates(t.made[0]!);
  let dead = false;
  const a = await t.boot(false, { dead: () => dead });
  await until(() => t.left().join() === "m1.e2ee1");
  await settle();
  t.s.holdMutations(SHARD);
  a.open();
  await until(() => t.left().length === 2);
  await settle();
  dead = true;
  a.c.close();
  await settle();
  const last = [...t.disk.values()].at(-1)!;
  expect([last.e2eeRetry?.of, (last.args._e2ee as { epoch: number }).epoch]).toEqual(["m1.e2ee1", 2]);
  return { ...t, mid: last.mid };
};
for (const open of [true, false])
  for (const missing of ["returns quietly", "throws NotFound"]) {
    it(`a create's replacement did not run before the tab was gone, the scope rotated again, and there is a later edit; ${open ? "unlocked" : "locked"}, an edit of a document that is not there ${missing}: the document is written`, async () => {
      const t = await replaced();
      t.rotate();
      t.s.releaseMutations(SHARD);
      await settle();
      expect([t.ran, t.doc.is]).toEqual([[], undefined]);
      t.disk.set("m2", await t.make(2));
      t.on.edit = () => {
        if (t.doc.is) return;
        if (missing === "returns quietly") return "nothing";
        throw new FakeFunctionError("NotFound", "no document");
      };
      const b = await t.boot(open);
      await settle();
      if (!open) b.open();
      await until(() => b.told.length === 2);
      await settle();
      expect([t.doc.is, b.told.find((x) => (x as unknown[])[0] !== "m2"), t.left()]).toEqual([open ? "e2" : "e1", [t.mid, true], []]);
      b.c.close();
    });
  }

it("a create's replacement is refused for the slot of its id after a restart: it takes a fresh id", async () => {
  const t = await replaced();
  const ids: string[] = [];
  t.on.send = (id) => {
    ids.push(id);
    if (id === MSG) throw new FakeFunctionError("DocumentExists", "another document has this microsecond", { id, slot: true });
  };
  const b = await t.boot(true);
  t.s.releaseMutations(SHARD);
  await until(() => b.told.length === 1);
  await settle();
  expect([b.told, t.ran, t.left(), ids.at(-1) === MSG]).toEqual([[[t.mid, true]], ["e1"], [], false]);
  b.c.close();
});

const copying: ClientPlugin = { name: "copies", mutationArgs: (a) => ({ wireArgs: { ...a } }) };
for (const [later, plugin] of [["runs"], ["is refused"], ["runs", copying]] as const) {
  it(`an edit that is still being sealed when the older one is sent${plugin ? ", through a plugin that copies the args" : ""}, and ${later}: ${later === "runs" ? "the older one does not go after it" : "the older one is written"}`, async () => {
    const t = await edits(1);
    let mine: Promise<boolean> | undefined;
    const b = await t.boot(false, {
      ...(plugin && { plugin }),
      // In the turn of the older one's `mutation()`, right before it.
      send: () => {
        mine ??= b.edit(2).then(
          () => true,
          () => false,
        );
      },
    });
    await settle();
    t.on.edit = (tag) => {
      if (tag === "e2" && later === "is refused") throw new FakeFunctionError("Forbidden", "no");
    };
    b.open();
    await until(() => b.told.length === 1);
    await settle();
    expect([await mine, b.told, t.ran, t.left()]).toEqual(later === "runs" ? [true, [given("m1", 1)], ["e2"], []] : [false, [["m1", true]], ["e1"], []]);
    b.c.close();
  });
}

it("the storage does not take the older edit's copy, and it stays under its own mid: it is not written over the newer one at the next start", async () => {
  const t = await edits(1, 2);
  const a = await t.boot(false, {
    put: (r) => {
      if (r.mid !== "m1") throw new Error("quota");
    },
  });
  await until(() => t.ran.length);
  await settle();
  expect([t.left(), t.disk.get("m1")!.e2eePassed]).toEqual([["m1"], true]);
  a.c.close();
  const b = await t.boot(true);
  await until(() => b.told.length === 1);
  await settle();
  expect([b.told, t.ran, t.left()]).toEqual([[given("m1", 1)], ["e2"], []]);
  b.c.close();
});

it("the client is closed while the newer edit is with the server: that is no end of it, and the older one is not marked as sent", async () => {
  const t = await edits(1, 2);
  t.on.stale = () => t.s.holdMutations(SHARD);
  // (A tab that dies while its copy says so: the next start drops it, since it may have run.)
  let sending = 0;
  const a = await t.boot(true, { put: (r) => void ("e2eeSending" in r && sending++) });
  await settle();
  a.c.close();
  await settle();
  expect([t.left(), sending]).toEqual([["m2", "m1.e2ee1"], 0]);
  delete t.on.stale;
  const b = await t.boot(true);
  await settle();
  t.s.releaseMutations(SHARD);
  await until(() => b.told.length === 2);
  await settle();
  expect([sorted(b.told), t.ran, t.left()]).toEqual([[given("m1.e2ee1", 1), ["m2", true]], ["e2"], []]);
  b.c.close();
});

it("the app reads the queue while another tab's edit is in it: that edit is not one that this client sends, and nothing waits for it", async () => {
  const t = await edits(1);
  const b = await t.boot(false);
  await settle();
  t.disk.set("other-1", { ...(await t.make(2)), mid: "other-1" });
  expect((await b.storage.persistPending.load()).map((r) => r.mid)).toEqual(["m1.e2ee1", "other-1"]);
  b.open();
  await until(() => b.told.length === 1);
  expect([b.told, t.ran, t.left()]).toEqual([[given("m1", 1)], [], ["other-1"]]);
  b.c.close();
});

it("40 edits that are answered together read the queue four times at most, and one that another tab parked is still found", async () => {
  const t = await edits(1);
  const older = t.made[0]!;
  t.store();
  let loads = 0;
  // (A disk takes a while: what is answered meanwhile shares the next read.)
  const b = await t.boot(true, { load: () => (loads++, tick(5)) });
  t.disk.set("m1.e2ee1", parked(older));
  t.s.holdMutations(SHARD);
  const all = Array.from({ length: 40 }, (_, i) => b.edit(i + 2));
  await until(() => t.s.heldMutations(SHARD) === 40);
  await settle();
  loads = 0;
  t.s.releaseMutations(SHARD);
  await Promise.all(all);
  await until(() => t.disk.get("m1.e2ee1")?.e2eePassed);
  await settle();
  // (And whoever marks the copy reads it under its lock.)
  expect([t.left(), t.disk.get("m1.e2ee1")!.e2eePassed]).toEqual([["m1.e2ee1"], true]);
  expect(loads).toBeLessThanOrEqual(4);
  b.c.close();
});

it("a document that this session made: its call reads nothing, since nothing was made before it", async () => {
  const t = await edits(1);
  t.store();
  let loads = 0;
  const b = await t.boot(true, { load: () => loads++ });
  loads = 0;
  const { id: _id, ...fresh } = args(1);
  await (b.c.mutation as (ref: unknown, a: unknown, o: unknown) => Promise<unknown>).call(b.c, api.messages.send, fresh, { shard: SHARD });
  await settle();
  expect([t.ran, t.left(), loads]).toEqual([["e1"], [], 0]);
  b.c.close();
});

it("the newer edit is sent again after a reconnect, and then refused: the older one is written", async () => {
  const t = await edits(1);
  const b = await t.boot(false);
  await settle();
  t.s.holdMutations(SHARD);
  b.open();
  const mine = b.edit(2).then(
    () => true,
    () => false,
  );
  await until(() => t.s.heldMutations(SHARD) === 1);
  t.on.edit = (tag) => {
    if (tag === "e2") throw new FakeFunctionError("Forbidden", "no");
  };
  t.s.closeHolding(SHARD);
  await until(() => t.s.heldMutations(SHARD) === 1);
  t.s.releaseMutations(SHARD);
  await until(() => b.told.length === 1);
  await settle();
  expect([await mine, b.told, t.ran, t.left()]).toEqual([false, [["m1", true]], ["e1"], []]);
  b.c.close();
});

it("another tab settles the newer edit before this one sends anything: the older one is stale, and is given to the app", async () => {
  const t = await edits(1, 2);
  t.s.refuseConnections = 1e6;
  const b = await t.boot(false, { has: true });
  b.open();
  t.store(t.made[0]!);
  t.s.refuseConnections = 0;
  await until(() => b.told.length === 1);
  await settle();
  expect([t.ran, b.told, t.left()]).toEqual([[], [given("m1", 1)], []]);
  b.c.close();
});
