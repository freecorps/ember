// Sealed bodies and the offline queue (docs/design/blob-fields.md §10, "Offline"), over the real offline store and the real
// engine: calls queued before a restart, refused ones that are kept for the app, and the order of two edits of one document.
import { type PendingMutationRecord } from "@freecorps/ember-client";
import { MemoryBackend, memoryStorage } from "@freecorps/ember-offline";
import { describe, expect, it } from "vitest";
import { e2eeBlobs, openBody, type E2eeRefusedCall } from "../../src/blobs.ts";
import { e2eeClient, type E2eeClient } from "../../src/client-plugin.ts";
import { generateSigningKeyPair } from "../../src/crypto/index.ts";
import { newScopeSecret, scopePublicKey } from "../../src/keys.ts";
import { e2eeOfflineStorage, e2eeRestoredMutations } from "../../src/offline.ts";
import { linkRef, signLink, signingKeyId, verifyOrgSigchain, type SignedLink } from "../../src/sigchain.ts";
import { append, memberKey, pub, signer } from "../chains.ts";
import { client, SHARD, tick, until, world } from "../client-world.ts";
import { api, blobWorld, encodeJson, manifest, schema, type Page } from "./blobs-world.ts";

const dump = (b: MemoryBackend) => encodeJson({ pending: [...b.pending], queries: [...b.queries], log: [...b.log], rows: [...b.rows].map(([s, t]) => [s, [...t].map(([n, r]) => [n, [...r]])]) });

const jwt = (sub: string) => `x.${Buffer.from(JSON.stringify({ sub, exp: 4_000_000_000 })).toString("base64url")}.y`;
type Told = { mid: string; code: string | undefined; opened?: E2eeRefusedCall };

function offlineWorld() {
  const t = blobWorld();
  const backend = new MemoryBackend(schema);
  /** Epochs of `org:acme` after the first: their secrets. */
  const later: Uint8Array[] = [];
  const unlock = (e2ee: E2eeClient, userId = "ana") => {
    t.w.fill(e2ee.keyring);
    later.forEach((s, i) => e2ee.keyring.addScope(t.w.ref("org:acme", i + 2), s, "x25519"));
    e2ee.unlock({ userId, org: t.w.verify() });
  };
  const rotate = () => {
    const secret = newScopeSecret();
    later.push(secret);
    t.w.event({ type: "rotate_org_epoch", epoch: later.length + 1, publicKey: scopePublicKey(secret, "x25519", t.w.ref("org:acme", later.length + 1)) });
  };
  /** The guard of the component (`epochTriggers`): an envelope of an older epoch is refused. */
  const guard = (more?: (fn: string, args: Record<string, any>) => void) => {
    t.before = (fn, args) => {
      if (args._e2ee && args._e2ee.epoch < later.length + 1) throw Object.assign(new Error("stale"), { code: "E2eeStaleEpoch", data: { scope: "org:acme", epoch: args._e2ee.epoch, current: later.length + 1 } });
      more?.(fn, args);
    };
  };
  let mids = 0;
  /** Queues calls as a page that closed before they went out: `calls` are made one after the other, by `subject`. */
  const queue = async (calls: [fn: string, args: object | ((shown: Record<string, any>[]) => object)][], subject: string | null = "ana") => {
    const e2ee = e2eeClient({ manifest, blobs: e2eeBlobs() });
    unlock(e2ee);
    const inner = memoryStorage({ schema, backend, queries: {} });
    await inner.load();
    const storage = e2eeOfflineStorage(inner, { e2ee });
    const shown: Record<string, any>[] = [];
    const made = calls.map(([fn, args]) => {
      const m = e2ee.seal(typeof args === "function" ? args(shown) as never : (args as never), { kind: "mutation", fn, shard: SHARD });
      shown.push(m.optimisticArgs!);
      return [fn, m] as const;
    });
    const records: PendingMutationRecord[] = [];
    for (const [fn, m] of made) {
      const record: PendingMutationRecord = { mid: `m${++mids}`, shard: SHARD, fn, args: await m.wireArgs, createdAt: Date.now(), ...(subject ? { identity: { subject } } : {}) };
      await storage.persistPending.put(record);
      records.push(record);
    }
    await inner.flush?.();
    e2ee.lock();
    return records;
  };
  /** The page opened again. */
  const boot = async (o: { as?: string | null; signedOut?: true; onRefused?: ((r: PendingMutationRecord) => unknown) | false; helper?: false } = {}) => {
    const blobs = e2eeBlobs();
    const e2ee = e2eeClient({ manifest, blobs });
    if (o.as !== null) unlock(e2ee, o.as);
    const told: Told[] = [];
    const results: [string, string | undefined][] = [];
    const storage = e2eeOfflineStorage(memoryStorage({ schema, backend, queries: {} }), { e2ee });
    const onResult = (r: PendingMutationRecord, x: { ok: boolean; error?: unknown }) => void results.push([r.mid, (x.error as { code?: string } | undefined)?.code]);
    const onRefused = (r: PendingMutationRecord, e: unknown, opened?: E2eeRefusedCall) => {
      told.push({ mid: r.mid, code: (e as { code?: string }).code, ...(opened ? { opened } : {}) });
      return o.onRefused && o.onRefused(r);
    };
    // eslint-disable-next-line prefer-const
    let c: ReturnType<typeof client>;
    c = client(t.s, [e2ee.plugin], {
      storage,
      ...(o.signedOut ? {} : { auth: async () => jwt("ana") }),
      onRestoredMutationResult: o.helper === false ? onResult : e2eeRestoredMutations({ e2ee, client: () => c as never, storage, onResult, ...(o.onRefused === false ? {} : { onRefused }), verifyOrg: async () => t.w.verify() }),
    });
    await c.ready();
    return { c, e2ee, blobs, told, results, storage };
  };
  const pending = () => [...backend.pending.keys()].sort();
  /** Titles that reached a page, in order, with the code of a refusal. */
  const ran = () => t.calls.map(([fn, , code]) => [fn, code]);
  return { ...t, backend, unlock, rotate, guard, queue, boot, pending, ran };
}
const settle = () => tick(60);

/** A page with an old body, and the document of it that a client read. */
async function page(t: ReturnType<typeof offlineWorld>, body: string | null = "old") {
  const u = t.user();
  const id: string = await u.c.mutation(api.pages.add, { title: "first", ...(body === null ? {} : { body }) });
  const doc = await u.get(id);
  const now = async (): Promise<[string, unknown]> => {
    const d = await u.get(id);
    return [d.title, d.body && (await openBody(t.bytes(d.body.id), d.body))];
  };
  return { ...u, id, doc, now };
}

describe("a call restored after a restart, whose body was replaced", () => {
  it("is refused once, kept on disk, and never sent again, also when its body is back; the app discards it", async () => {
    const t = offlineWorld();
    const p = await page(t);
    const [r] = await t.queue([["pages:edit", { id: p.id, title: "offline", body: p.doc.body }]]);
    const back = t.raw(p.id);
    await p.c.mutation(api.pages.edit, { id: p.id, title: "online", body: "new" });
    const one = await t.boot();
    await until(() => one.told.length === 1);
    expect(one.told).toEqual([{ mid: r!.mid, code: "E2eeBodyConflict", opened: { args: { id: p.id, title: "offline" }, keptBodies: ["body"] } }]);
    expect([one.results, t.pending()]).toEqual([[], [r!.mid]]);
    one.c.close();
    // The old body is the document's again (a restore of the shard): the marked call would be taken now.
    t.engine.runMutation("pages:edit", { id: p.id, _e2ee: back._e2ee, body: t.bytes(back.body.id) });
    const sent = t.calls.length;
    // (The server answers a `mid` that it knows without running it: what was sent is in the frames.)
    const muts = () => t.frames.filter((f) => f.includes(`"t":"mut"`)).length;
    const frames = muts();
    expect(frames).toBeGreaterThan(0);
    const two = await t.boot();
    await until(() => two.told.length === 1);
    expect(two.told[0]).toEqual({ mid: r!.mid, code: "E2eeBodyConflict", opened: { args: { id: p.id, title: "offline" }, keptBodies: ["body"] } });
    await settle();
    expect([t.calls.length, muts()]).toEqual([sent, frames]);
    expect(await p.now()).toEqual(["first", "old"]);
    await two.blobs.discardRefused(r!.mid);
    expect(t.pending()).toEqual([]);
    two.c.close();
    const three = await t.boot();
    await settle();
    expect(three.told).toEqual([]);
    three.c.close();
    p.c.close();
  });

  it("a newer edit is not undone: T1 (a title) is refused, T2 (a title and a body) stays, and new content comes back opened", async () => {
    const t = offlineWorld();
    const p = await page(t);
    const calls = await t.queue([
      ["pages:edit", { id: p.id, title: "T1", body: p.doc.body }],
      ["pages:edit", { id: p.id, title: "T2", body: "of T2", maybe: p.doc.maybe ?? null }],
    ]);
    await p.c.mutation(api.pages.edit, { id: p.id, title: "online", body: "new", maybe: "m" });
    const b = await t.boot();
    await until(() => b.told.length === 1 && b.results.length === 1);
    expect([b.told[0]!.mid, b.results]).toEqual([calls[0]!.mid, [[calls[1]!.mid, undefined]]]);
    expect(await p.now()).toEqual(["T2", "of T2"]);
    b.c.close();
    p.c.close();
  });

  it("new content beside a kept body that is gone: the app gets the content back", async () => {
    const t = offlineWorld();
    const u = t.user();
    const id = await u.c.mutation(api.pages.add, { title: "a", body: "old", maybe: "m" });
    const doc = await u.get(id);
    await t.queue([["pages:edit", { id, title: "b", body: doc.body, maybe: new Uint8Array([1, 2, 3]) }]]);
    await u.c.mutation(api.pages.edit, { id, title: "c", body: "new", maybe: doc.maybe });
    const b = await t.boot();
    await until(() => b.told.length === 1);
    expect(b.told[0]!.opened).toEqual({ args: { id, title: "b", maybe: new Uint8Array([1, 2, 3]) }, keptBodies: ["body"] });
    // On disk: no content and no key.
    const disk = dump(t.backend);
    for (const x of [`"b"`, Buffer.from(doc.body.key).toString("base64")]) expect(disk.includes(x)).toBe(false);
    b.c.close();
    u.c.close();
  });

  it("a handler that throws or never settles, and a page that closes before `discardRefused`: told again at the next start", async () => {
    const t = offlineWorld();
    const p = await page(t);
    const [r] = await t.queue([["pages:edit", { id: p.id, title: "offline", body: p.doc.body }]]);
    await p.c.mutation(api.pages.edit, { id: p.id, title: "online", body: "new" });
    for (const onRefused of [() => { throw new Error("app"); }, () => Promise.reject(new Error("app")), () => new Promise(() => {}), undefined]) {
      const b = await t.boot(onRefused ? { onRefused } : {});
      await until(() => b.told.length === 1);
      await settle();
      expect([b.told.length, t.pending()]).toEqual([1, [r!.mid]]);
      b.c.close();
    }
    p.c.close();
  });

  it("an app without `onRefused` hears of it in `onResult`, in the session of the refusal: also of a call that was sealed again first", async () => {
    for (const rotated of [false, true]) {
      const t = offlineWorld();
      const p = await page(t);
      const [r] = await t.queue([["pages:edit", { id: p.id, title: "offline", body: p.doc.body }]]);
      await p.c.mutation(api.pages.edit, { id: p.id, title: "online", body: "new" });
      if (rotated) (t.rotate(), t.guard());
      const mid = rotated ? `${r!.mid}.e2ee1` : r!.mid;
      const b = await t.boot({ onRefused: false, ...(rotated ? { as: null } : {}) });
      if (rotated) {
        await until(() => t.calls.at(-1)![2] === "E2eeStaleEpoch");
        t.unlock(b.e2ee);
      }
      await until(() => b.results.length === 1);
      await settle();
      expect([b.results, t.pending()]).toEqual([[[mid, "E2eeBodyConflict"]], [mid]]);
      b.c.close();
      const next = await t.boot({ onRefused: false });
      await settle();
      expect([next.results, t.pending()]).toEqual([[], [mid]]);
      next.c.close();
      // An app that has one by then gets it.
      const later = await t.boot();
      await until(() => later.told.length === 1);
      expect(later.told[0]!.opened!.args.title).toBe("offline");
      later.c.close();
      p.c.close();
    }
  });

  it("without the helper it is a refused call like any other: `onRestoredMutationResult`, and nothing kept", async () => {
    const t = offlineWorld();
    const p = await page(t);
    const [r] = await t.queue([["pages:edit", { id: p.id, title: "offline", body: p.doc.body }]]);
    await p.c.mutation(api.pages.edit, { id: p.id, title: "online", body: "new" });
    const b = await t.boot({ helper: false });
    await until(() => b.results.length === 1 && t.pending().length === 0);
    expect(b.results).toEqual([[r!.mid, "E2eeBodyConflict"]]);
    b.c.close();
    p.c.close();
  });
});

describe("whose refused call it is", () => {
  const refused = async (o: { subject?: string | null } = {}) => {
    const t = offlineWorld();
    const p = await page(t);
    const [r] = await t.queue([["pages:edit", { id: p.id, title: "offline", body: p.doc.body }]], o.subject === undefined ? "ana" : o.subject);
    await p.c.mutation(api.pages.edit, { id: p.id, title: "online", body: "new" });
    // Refused while nobody has unlocked.
    const b = await t.boot({ as: null, ...(o.subject === null ? { signedOut: true } : {}) });
    await until(() => t.calls.at(-1)![2] === "E2eeBodyConflict");
    await settle();
    return { t, p, r: r!, b };
  };

  it("another user of the org unlocks on the device: not opened, not told, not deleted; its owner gets it", async () => {
    const { t, r, b } = await refused();
    expect([b.told, t.pending()]).toEqual([[], [r.mid]]);
    t.unlock(b.e2ee, "bob");
    await settle();
    expect([b.told, t.pending()]).toEqual([[], [r.mid]]);
    b.e2ee.lock();
    t.unlock(b.e2ee, "ana");
    await until(() => b.told.length === 1);
    expect(b.told[0]!.opened!.args.title).toBe("offline");
    b.c.close();
  });

  it("a record without an identity (sent signed out) is told of, never opened", async () => {
    const { t, r, b } = await refused({ subject: null });
    expect(b.told).toEqual([{ mid: r.mid, code: "E2eeBodyConflict" }]);
    t.unlock(b.e2ee);
    await settle();
    expect([b.told.length, t.pending()]).toEqual([1, [r.mid]]);
    b.c.close();
  });

  it("after a new epoch it opens; with the key gone it stays, without `opened`, and the error says why", async () => {
    const { t, r, b } = await refused();
    b.c.close();
    t.rotate();
    const again = await t.boot();
    await until(() => again.told.length === 1);
    expect(again.told[0]!.opened!.args.title).toBe("offline");
    again.c.close();
    const lost = await t.boot({ as: null });
    lost.e2ee.unlock({ userId: "ana", org: t.w.verify() });
    await until(() => lost.told.length === 1);
    expect([lost.told, t.pending()]).toEqual([[{ mid: r.mid, code: "E2eeKeyMissing" }], [r.mid]]);
    lost.c.close();
  });

  it("a lock while it is being opened: nothing is told until its owner is back", async () => {
    const { t, b } = await refused();
    t.unlock(b.e2ee);
    b.e2ee.lock();
    await settle();
    expect(b.told).toEqual([]);
    t.unlock(b.e2ee);
    await until(() => b.told.length === 1);
    expect(b.told[0]!.opened!.args.title).toBe("offline");
    b.c.close();
  });
});

describe("of which org it is", () => {
  /** The scope of ana's own documents, in the org `w`. */
  const ownScope = (w: ReturnType<typeof world>) => {
    const secret = newScopeSecret();
    w.secrets.set("user:ana", secret);
    w.event({ type: "create_scope", scope: "user:ana", epoch: 1, publicKey: scopePublicKey(secret, "x25519", w.ref("user:ana")), corporate: false });
  };
  /** A call of the user `ana` in the org acme, refused while nobody has unlocked: of a table under her own scope, or a mailbox's. */
  const refused = async (table: "mine" | "boxed", legacy = false) => {
    const t = offlineWorld();
    ownScope(t.w);
    const u = t.user();
    const box = table === "boxed" ? { box: "mbx_1" } : {};
    const id: string = await u.c.mutation(api[table].add, { title: "first", body: "old", ...box });
    const doc = (await u.c.query(api[table].list, {}, { shard: SHARD }))[0]!;
    const [r] = await t.queue([[`${table}:edit`, { id, title: "offline", body: doc.body, ...box }]]);
    await u.c.mutation(api[table].edit, { id, title: "online", body: "new", ...box });
    u.c.close();
    const stored = () => t.backend.pending.get(r!.mid) as unknown as Record<string, unknown>;
    expect(stored().e2eeOrg).toBe("acme");
    if (legacy) t.backend.pending.set(r!.mid, (({ e2eeOrg: _, ...rest }) => rest)(stored() as any) as never);
    const b = await t.boot({ as: null });
    await until(() => stored().e2eeRefused);
    expect([b.told, stored().e2eeOrg]).toEqual([[], legacy ? undefined : "acme"]);
    // Another org of hers, with scopes of the same names.
    const globex = world({ user: t.w.ana, orgId: "globex" });
    ownScope(globex);
    const unlockGlobex = (e2ee: E2eeClient) => {
      globex.fill(e2ee.keyring);
      e2ee.unlock({ userId: "ana", org: globex.verify() });
    };
    return { t, b, r: r!, args: { id, title: "offline", ...box }, unlockGlobex };
  };
  /** The org acme after a reset (generation 2), with the scopes `names` and their new keys. */
  const reset = (t: ReturnType<typeof offlineWorld>, names: string[]) => {
    const [ana, root] = [t.w.ana, generateSigningKeyPair("classic")];
    const chain: SignedLink[] = [
      signLink({ chain: "org", entity: "acme", chainGen: 2, seq: 1, prevHash: null, time: 1, event: { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root), creatorUserId: "ana", creatorMasterKey: pub(ana.master), replaces: linkRef(t.w.org.chain.at(-1)!, "org"), approvers: [] }, signers: [signer(root), signer(ana.master)] }),
    ];
    append(chain, "org", "acme", memberKey(ana), [signer(ana.master)]);
    const keys = names.map((scope) => {
      const [secret, ref] = [newScopeSecret(), { orgId: "acme", chainGen: 2, scope, epoch: 1 }];
      const publicKey = scopePublicKey(secret, "x25519", ref);
      append(chain, "org", "acme", scope === "org:acme" ? { type: "rotate_org_epoch", epoch: 1, publicKey } : { type: "create_scope", scope, epoch: 1, publicKey, corporate: false }, [signer(ana.master)]);
      return [ref, secret] as const;
    });
    const org = verifyOrgSigchain(chain, { orgId: "acme", pin: t.w.verify().pin, previous: t.w.org.chain, acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(root)), verifiedBy: "user-confirmation" } });
    return (e2ee: E2eeClient) => {
      for (const [ref, secret] of keys) e2ee.keyring.addScope(ref, secret, "x25519");
      e2ee.unlock({ userId: "ana", org });
    };
  };

  it("another org of the same user is unlocked first: it waits, in the session of the refusal and in the next; acme gets it opened", async () => {
    for (const table of ["mine", "boxed"] as const) {
      const { t, b, r, args, unlockGlobex } = await refused(table);
      const opened = [{ mid: r.mid, code: "E2eeBodyConflict", opened: { args, keptBodies: ["body"] } }];
      const next = await t.boot({ as: null });
      for (const x of [b, next]) {
        unlockGlobex(x.e2ee);
        await settle();
        expect([x.told, t.pending()]).toEqual([[], [r.mid]]);
        x.e2ee.lock();
        t.unlock(x.e2ee);
        await until(() => x.told.length === 1);
        await settle();
        expect(x.told).toEqual(opened);
        x.c.close();
      }
    }
  });

  it("the org was reset, with or without the scope: the app is told once, without `opened` and with the reason, and can discard it", async () => {
    for (const table of ["mine", "boxed"] as const) {
      // (A new scope of the same name has the epoch, with another key.)
      for (const [code, ...scopes] of [["E2eeKeyMissing", "org:acme"], ["E2eeDecryptFailed", "org:acme", "mailbox:mbx_1", "user:ana"]]) {
        const { t, b, r, unlockGlobex } = await refused(table);
        const unlock = reset(t, scopes);
        const next = await t.boot({ as: null });
        for (const x of [b, next]) {
          unlockGlobex(x.e2ee);
          await settle();
          expect(x.told).toEqual([]);
          x.e2ee.lock();
          unlock(x.e2ee);
          await until(() => x.told.length === 1);
          x.e2ee.lock();
          unlock(x.e2ee);
          await settle();
          expect([x.told, t.pending()]).toEqual([[{ mid: r.mid, code }], [r.mid]]);
        }
        await next.blobs.discardRefused(r.mid);
        expect(t.pending()).toEqual([]);
        for (const x of [b, next]) x.c.close();
      }
    }
  });

  it("a record that does not say its org: every org that is unlocked is tried, and the app is told once one opens it", async () => {
    const { t, b, r, args, unlockGlobex } = await refused("mine", true);
    const next = await t.boot({ as: null });
    for (const x of [b, next]) {
      for (const unlock of [unlockGlobex, reset(t, ["org:acme", "user:ana"])]) {
        unlock(x.e2ee);
        await settle();
        x.e2ee.lock();
      }
      expect([x.told, t.pending()]).toEqual([[], [r.mid]]);
      t.unlock(x.e2ee);
      await until(() => x.told.length === 1);
      expect(x.told).toEqual([{ mid: r.mid, code: "E2eeBodyConflict", opened: { args, keptBodies: ["body"] } }]);
      x.c.close();
    }
  });
});

describe("two edits of one document", () => {
  it("a new body, then a title that keeps it, both restored: both are taken, also after a rotation", async () => {
    for (const rotated of [false, true]) {
      const t = offlineWorld();
      const p = await page(t);
      const [first] = await t.queue([
        ["pages:edit", { id: p.id, title: "first", body: "new body" }],
        ["pages:edit", (shown) => ({ id: p.id, title: "second", body: shown[0]!.body })],
      ]);
      if (rotated) t.rotate();
      t.guard();
      const b = await t.boot();
      await until(() => b.results.length === 2);
      expect(b.results.map(([, code]) => code)).toEqual([undefined, undefined]);
      expect(t.pending()).toEqual([]);
      t.unlock(p.e2ee);
      expect(await p.now()).toEqual(["second", "new body"]);
      // The bytes went as they had been sealed, under whichever envelope.
      expect(t.calls.find(([fn, a]) => fn === "pages:edit" && a.body && a._e2ee.epoch === (rotated ? 2 : 1))![1].body).toEqual(first!.args.body);
      b.c.close();
      p.c.close();
    }
  });

  it("refused as stale while locked: sealed again and sent in the order they were made (#782)", async () => {
    for (const slow of [0, 1, 2]) {
      const t = offlineWorld();
      const p = await page(t, null);
      const titles = ["one", "two", "three", "four"];
      await t.queue(titles.map((title) => ["pages:edit", { id: p.id, title }]));
      t.rotate();
      t.guard();
      const b = await t.boot({ as: null });
      await until(() => t.calls.filter(([, , code]) => code === "E2eeStaleEpoch").length === 4);
      // One of them takes longer to be sealed than the ones after it.
      const reseal = b.e2ee.reseal.bind(b.e2ee);
      let seals = 0;
      b.e2ee.reseal = async (...a) => {
        if (seals++ === slow) await tick(80);
        return reseal(...a);
      };
      t.unlock(b.e2ee);
      await until(() => b.results.length === 4);
      t.unlock(p.e2ee);
      const sent = await Promise.all(t.calls.filter(([fn, , code]) => fn === "pages:edit" && !code).map(async ([, a]) => ((await p.e2ee.unseal({ fn: "pages:edit", shard: SHARD }, a))!.plain as Page).title));
      expect(sent).toEqual(titles);
      expect(await p.now()).toEqual(["four", undefined]);
      b.c.close();
      p.c.close();
    }
  });

  it("the same with a body: the first refused by the app, the second depends on it: both reach the app, the document stays", async () => {
    const t = offlineWorld();
    const p = await page(t);
    const calls = await t.queue([
      ["pages:edit", { id: p.id, title: "first", body: "new body" }],
      ["pages:edit", (shown) => ({ id: p.id, title: "second", body: shown[0]!.body })],
    ]);
    t.rotate();
    t.guard((_fn, args) => {
      if (args.body) throw Object.assign(new Error("no"), { code: "Denied" });
    });
    const b = await t.boot({ as: null });
    await until(() => t.calls.filter(([, , code]) => code === "E2eeStaleEpoch").length === 2);
    t.unlock(b.e2ee);
    await until(() => b.results.length === 1 && b.told.length === 1);
    expect(b.results[0]![1]).toBe("Denied");
    expect(b.told[0]).toMatchObject({ code: "E2eeBodyConflict", opened: { args: { title: "second" }, keptBodies: ["body"] } });
    // The one that was sealed again is kept under its parked mid.
    await until(() => t.pending().length === 1);
    expect(t.pending()).toEqual([`${calls[1]!.mid}.e2ee1`]);
    t.unlock(p.e2ee);
    expect(await p.now()).toEqual(["first", "old"]);
    b.c.close();
    p.c.close();
  });
});

describe("the boundary of the store", () => {
  it("takes the reference beside an envelope and the sealed bytes that it names; refuses a key, content, and other bytes", async () => {
    const t = offlineWorld();
    const p = await page(t);
    const { storage, c } = await t.boot();
    const patch = (value: unknown) => () => storage.applyPatch({ shard: SHARD, fn: "x:y", args: {}, argsJson: "{}", value, version: 1 } as never);
    const refusal = expect.objectContaining({ code: "E2eeInvalidInput", data: { what: "offline", reason: "mismatch" } });
    const doc = t.raw(p.id);
    const { key, fid } = p.doc.body;
    const sealed = t.bytes(doc.body.id);
    expect(patch([doc])).not.toThrow();
    for (const bad of [{ ...doc, body: "old" }, { ...doc, body: sealed }, { ...doc, body: p.doc.body }, { ...doc, body: { html: "old" } }, { ...doc, body: { ...doc.body, text: "old" } }, { ...doc, body: { id: doc.body.id } }, { ...doc, title: "t" }, { ...doc, _e2ee: undefined }, { key, fid }, { a: [{ key, fid, size: 3 }] }, p.doc]) expect(patch(bad)).toThrow(refusal);
    const put = (args: object) => () => storage.persistPending.put({ mid: "x", shard: SHARD, fn: "pages:edit", args: { id: p.id, _e2ee: doc._e2ee, ...args }, createdAt: 0 });
    for (const ok of [{}, { body: sealed }, { maybe: null }]) expect(put(ok)).not.toThrow();
    for (const bad of [{ body: "old" }, { body: sealed.slice(1) }, { maybe: sealed }, { body: null }, { body: { key, fid } }, { status: { key, fid } }]) expect(put(bad)).toThrow(refusal);
    c.close();
    p.c.close();
  });
});
