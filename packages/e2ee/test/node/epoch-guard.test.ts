// PR 6, requirement deferred by PR 5 (CodeRabbit on #199): the SERVER refuses a write sealed under an epoch older than
// its scope's current one (`E2ee.epochTriggers`, in the write's own transaction, over `e2eeComponent`'s state), with
// a typed error the client can act on (`E2eeStaleEpoch { scope, epoch, current }`). Real engine (`emberTest`).
import { anyApi, componentsOf, defineApp, defineSchema, defineShard, defineTable, defineTriggers, fromAuth, makeIdMicros, mutationGeneric, queryGeneric, v, type ApiFromModules } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { describe, expect, it } from "vitest";
import { e2eeAuthTriggers } from "../../src/auth.ts";
import { E2ee, e2eeComponent, type E2eeComponentApi } from "../../src/component.ts";
import { randomBytes } from "../../src/crypto/index.ts";
import { aesGcmEncrypt } from "../../src/crypto/aes.ts";
import { encodeAad } from "../../src/crypto/aad.ts";
import { utf8 } from "../../src/crypto/bytes.ts";
import { hkdfExpand, hkdfExtract } from "../../src/crypto/hkdf.ts";
import { openEnvelope, sealEnvelope, unwrapDek, wrapDek } from "../../src/envelope-crypto.ts";
import { encodeJsonStable } from "@freecorps/ember-values";
import { newScopeSecret, scopePublicKey } from "../../src/keys.ts";
import { makeOrg, makeUser, memberKey, signer, append } from "../chains.ts";

// Compact storage keeps one document per µs: a random µs within the same ms collides about once in 1,000 draws
// (`DocumentExists { slot: true }`), so ids made in this file take distinct µs from a counter.
let microSeq = 0;
const nextMicro = () => microSeq++ % 1000;

const ORG = { shard: "org:acme" };
const GLOBAL = { shard: "global:main" };
const replicas = [
  { name: "auth:organization", source: "auth", idType: "string" as const, fields: [{ name: "name", type: "string" as const, optional: false }], indexes: [] },
  {
    name: "auth:member",
    source: "auth",
    idType: "string" as const,
    fields: [
      { name: "userId", type: "string" as const, optional: false },
      { name: "organizationId", type: "string" as const, optional: false },
      { name: "role", type: "string" as const, optional: false },
    ],
    indexes: [{ name: "by_userId", fields: ["userId"] }],
  },
];

const open = { org: fromAuth("org", { operator: { claim: "platformRole", in: ["support"] } }) } as const;

async function setup(o: { appTrigger?: (ctx: unknown, change: { operation: string }) => void } = {}) {
  const app = defineApp().use(e2eeComponent, { config: {} });
  const components = componentsOf(app) as unknown as { e2ee: E2eeComponentApi };
  const e2ee = new E2ee(components.e2ee);
  const schema = defineSchema({
    shards: { org: defineShard({ key: v.string() }) },
    tables: { messages: defineTable({ folder: v.string(), subject: v.string(), body: v.string() }).e2ee({ mode: "required", scope: "org", fields: ["subject", "body"] }) },
  });
  const modules = {
    chain: {
      appendOrg: mutationGeneric({ args: { link: v.any() }, handler: (ctx: any, x: any) => e2ee.appendOrgLink(ctx, x.link) }),
      appendUser: mutationGeneric({ args: { link: v.any() }, handler: (ctx: any, x: any) => e2ee.appendUserLink(ctx, x.link) }),
    },
    msgs: {
      insert: mutationGeneric({ args: { id: v.string(), folder: v.string(), _e2ee: v.any() }, handler: (ctx: any, x: any) => ctx.db.insert("messages", { folder: x.folder, _e2ee: x._e2ee }, { id: x.id }) }),
      move: mutationGeneric({ args: { id: v.string(), folder: v.string() }, handler: (ctx: any, x: any) => ctx.db.patch(x.id, { folder: x.folder }) }),
      reseal: mutationGeneric({ args: { id: v.string(), _e2ee: v.any() }, handler: (ctx: any, x: any) => ctx.db.patch(x.id, { _e2ee: x._e2ee }) }),
      count: queryGeneric({ args: {}, handler: (ctx: any) => ctx.db.query("messages").collect().length }),
    },
    /** Open to an operator of the platform (docs/design/operator-routing.md). */
    staff: {
      messages: queryGeneric({ shard: open, handler: (ctx: any) => ctx.db.query("messages").collect() }),
      keyboxes: queryGeneric({ shard: open, handler: (ctx: any) => e2ee.myKeyboxes(ctx) }),
      insert: mutationGeneric({ shard: open, args: { doc: v.any() }, handler: (ctx: any, x: any) => ctx.db.insert("messages", x.doc) }),
    },
  };
  // The composable form: every `.e2ee()` table of the schema guarded, the app's own triggers kept (after the guard).
  const triggers = defineTriggers(e2ee.epochTriggers(schema, { ...e2eeAuthTriggers(components.e2ee), ...(o.appTrigger ? { messages: o.appTrigger } : {}) }) as never);
  const api = anyApi as unknown as ApiFromModules<typeof modules>;
  const t = emberTest({ schema, modules, app, replicas, triggers, now: Date.now() });
  await t.seedReplica("auth:organization", [{ id: "acme", name: "Acme" }], ORG);
  await t.seedReplica("auth:member", [{ id: "m1", userId: "ana", organizationId: "acme", role: "owner" }, { id: "m2", userId: "bob", organizationId: "acme", role: "member" }], ORG);
  const ana = makeUser("ana");
  const bob = makeUser("bob");
  const org = makeOrg("acme", ana);
  const as = (u: string) => t.withIdentity({ subject: u });
  for (const u of [ana, bob]) for (const l of u.chain) await as(u.id).mutation(api.chain.appendUser, { link: l }, GLOBAL);
  await t.syncReplicas();
  append(org.chain, "org", "acme", memberKey(ana), [signer(ana.master)]);
  append(org.chain, "org", "acme", memberKey(bob), [signer(ana.master)]);
  const rotate = async (epoch: number) => {
    const s = newScopeSecret();
    const l = append(org.chain, "org", "acme", { type: "rotate_org_epoch", epoch, publicKey: scopePublicKey(s, "x25519", { orgId: "acme", chainGen: 1, scope: "org:acme", epoch }) }, [signer(ana.master)]);
    return l;
  };
  await rotate(1);
  for (const l of org.chain) await as("ana").mutation(api.chain.appendOrg, { link: l }, ORG);
  const envelope = (docId: string, epoch: number) => sealEnvelope({ doc: { shard: "org:acme", table: "messages", docId }, scope: "org:acme", epoch, key: { wkm: "scope-aes-gcm", scopeKey: randomBytes(32) }, fields: { subject: "s", body: "b" } });
  const newId = () => makeIdMicros("messages", t.now() * 1000 + nextMicro(), Math.random);
  return { t, api, as, org, ana, rotate, envelope, newId, e2ee, schema };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return { code: (e as { code?: string }).code, data: (e as { data?: unknown }).data };
  }
  return null;
};

describe("E2ee.epochTriggers: the server refuses a superseded epoch", () => {
  it("insert and new envelopes under an old epoch are refused (typed, nothing written); clear metadata patches pass", async () => {
    const w = await setup();
    const ana = w.as("ana");
    const before = w.newId();
    expect(await ana.mutation(w.api.msgs.insert, { id: before, folder: "inbox", _e2ee: await w.envelope(before, 1) }, ORG)).toBe(before);

    // The scope rotates (a member removed).
    append(w.org.chain, "org", "acme", { type: "remove_member", userId: "bob" }, [signer(w.ana.master)]);
    await w.rotate(2);
    for (const l of w.org.chain.slice(-2)) await ana.mutation(w.api.chain.appendOrg, { link: l }, ORG);

    // A write sealed before the rotation (queued offline, restored after a restart) or by the removed member.
    const late = w.newId();
    expect(await code(ana.mutation(w.api.msgs.insert, { id: late, folder: "inbox", _e2ee: await w.envelope(late, 1) }, ORG))).toEqual({ code: "E2eeStaleEpoch", data: { scope: "org:acme", epoch: 1, current: 2 } });
    expect(await ana.query(w.api.msgs.count, {}, ORG)).toBe(1);
    // A new envelope for an existing document under the old epoch: refused too.
    expect(await code(ana.mutation(w.api.msgs.reseal, { id: before, _e2ee: await w.envelope(before, 1) }, ORG))).toMatchObject({ code: "E2eeStaleEpoch" });
    // Moving the old document (clear metadata, the same envelope) still works: it was sealed when epoch 1 was current.
    await ana.mutation(w.api.msgs.move, { id: before, folder: "archive" }, ORG);
    // Under the current epoch: accepted.
    expect(await ana.mutation(w.api.msgs.insert, { id: late, folder: "inbox", _e2ee: await w.envelope(late, 2) }, ORG)).toBe(late);
    await ana.mutation(w.api.msgs.reseal, { id: before, _e2ee: await w.envelope(before, 2) }, ORG);
    expect(await ana.query(w.api.msgs.count, {}, ORG)).toBe(2);
  });
});

describe("an operator of the platform (fromAuth's operator)", () => {
  it("gets envelopes and no key: reading is what the server can do, and they have no keybox", async () => {
    const w = await setup();
    const id = w.newId();
    const envelope = await w.envelope(id, 1);
    await w.as("ana").mutation(w.api.msgs.insert, { id, folder: "inbox", _e2ee: envelope }, ORG);
    const oz = w.t.withIdentity({ subject: "oz", claims: { platformRole: "support" } });
    const [doc, ...more] = (await oz.query(w.api.staff.messages, {}, ORG)) as Record<string, unknown>[];
    expect(more).toEqual([]);
    expect(Object.keys(doc!).sort()).toEqual(["_creationTime", "_e2ee", "_id", "folder"]);
    expect(doc!._e2ee).toEqual(envelope);
    await expect(oz.query(w.api.staff.keyboxes, {}, ORG)).rejects.toMatchObject({ code: "E2eeForbidden" });
    // Nor can they put a plaintext row among the encrypted ones.
    await expect(oz.mutation(w.api.staff.insert, { doc: { folder: "inbox", subject: "s", body: "b" } }, ORG)).rejects.toThrow();
  });
});

describe("E2ee.epochTriggers: what counts as the same envelope, and composing", () => {
  it("B1: a removed member rewriting the payload under the old epoch's DEK and IV (same iv and kc, new ct, wk wrapped again) is refused", async () => {
    const w = await setup();
    const ana = w.as("ana");
    const K1 = randomBytes(32);
    const id = w.newId();
    const doc = { shard: "org:acme", table: "messages", docId: id };
    const e1 = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: new Uint8Array(K1) }, fields: { subject: "hi", body: "original" } });
    await ana.mutation(w.api.msgs.insert, { id, folder: "inbox", _e2ee: e1 }, ORG);
    append(w.org.chain, "org", "acme", { type: "remove_member", userId: "bob" }, [signer(w.ana.master)]);
    await w.rotate(2);
    for (const l of w.org.chain.slice(-2)) await ana.mutation(w.api.chain.appendOrg, { link: l }, ORG);

    // The forgery: what a holder of K1 can build. It opens (a member would read it) and only `ct` / `wk` changed.
    const ctx = { ...doc, scope: "org:acme", epoch: 1, wkm: "scope-aes-gcm" as const, files: [] as string[] };
    const dek = await unwrapDek(ctx, e1, { wkm: "scope-aes-gcm", scopeKey: new Uint8Array(K1) } as never);
    const encKey = hkdfExpand(hkdfExtract(undefined, dek), utf8("ember-e2ee:v1:payload-key"), 32);
    const ct = await aesGcmEncrypt(encKey, e1.iv, utf8(encodeJsonStable({ subject: "hi", body: "FORGED" })), encodeAad(ctx));
    const wk = await wrapDek(ctx, { iv: e1.iv, ct, kc: e1.kc }, dek, { wkm: "scope-aes-gcm", scopeKey: new Uint8Array(K1) } as never);
    const forged = { ...e1, ct, wk };
    expect((await openEnvelope({ doc, envelope: forged, key: () => ({ wkm: "scope-aes-gcm", scopeKey: new Uint8Array(K1) }) as never, expect: { scope: "org:acme" } })).fields.body).toBe("FORGED");
    expect(await code(ana.mutation(w.api.msgs.reseal, { id, _e2ee: forged }, ORG))).toEqual({ code: "E2eeStaleEpoch", data: { scope: "org:acme", epoch: 1, current: 2 } });
    // Each field alone makes another envelope: `wk` only, `files` only.
    expect(await code(ana.mutation(w.api.msgs.reseal, { id, _e2ee: { ...e1, wk } }, ORG))).toMatchObject({ code: "E2eeStaleEpoch" });
    // The stored one, byte for byte (a copy, not the same object): a metadata patch, still accepted.
    await ana.mutation(w.api.msgs.reseal, { id, _e2ee: { ...e1, iv: new Uint8Array(e1.iv), kc: new Uint8Array(e1.kc), ct: new Uint8Array(e1.ct), wk: new Uint8Array(e1.wk) } }, ORG);
    await ana.mutation(w.api.msgs.move, { id, folder: "archive" }, ORG);
  });

  it("S7: merged with the app's triggers (guard first, the app's kept), every .e2ee() table of a schema, the guard marked for codegen", async () => {
    const seen: string[] = [];
    const w = await setup({ appTrigger: (_ctx, change) => void seen.push(change.operation) });
    const ana = w.as("ana");
    const a = w.newId();
    await ana.mutation(w.api.msgs.insert, { id: a, folder: "inbox", _e2ee: await w.envelope(a, 1) }, ORG);
    expect(seen).toEqual(["insert"]);
    append(w.org.chain, "org", "acme", { type: "remove_member", userId: "bob" }, [signer(w.ana.master)]);
    await w.rotate(2);
    for (const l of w.org.chain.slice(-2)) await ana.mutation(w.api.chain.appendOrg, { link: l }, ORG);
    const b = w.newId();
    expect(await code(ana.mutation(w.api.msgs.insert, { id: b, folder: "inbox", _e2ee: await w.envelope(b, 1) }, ORG))).toMatchObject({ code: "E2eeStaleEpoch" });
    // Refused by the guard before the app's trigger ran.
    expect(seen).toEqual(["insert"]);

    const t = w.e2ee.epochTriggers(w.schema, { messages: [() => {}], other: () => {} });
    expect(Object.keys(t).sort()).toEqual(["messages", "other"]);
    expect(t.messages).toHaveLength(2);
    const [g] = t.messages!;
    expect((g as unknown as Record<symbol, unknown>)[Symbol.for("ember.e2ee.epochGuard")]).toBe(true);
    expect(t.other).toHaveLength(1);
    expect(w.e2ee.epochTriggers(["messages"]).messages).toHaveLength(1);
  });
});

describe("E2ee.epochTriggers: a user-scoped table", () => {
  it("re-check R1: epochTriggers(schema) leaves a user-scoped .e2ee() table writable in a shard with no org", async () => {
    const app = defineApp().use(e2eeComponent, { config: {} });
    const components = componentsOf(app) as unknown as { e2ee: E2eeComponentApi };
    const e2ee = new E2ee(components.e2ee);
    const schema = defineSchema({
      shards: { user: defineShard({ key: v.string() }) },
      tables: { diary: defineTable({ text: v.string() }).e2ee({ mode: "required", scope: "user", fields: ["text"] }) },
    });
    // The schema form skips it; an explicit list naming it passes too (a `user:` scope has no epochs to check).
    for (const tables of [schema, ["diary"] as const]) {
      const modules = {
        d: { insert: mutationGeneric({ args: { id: v.string(), _e2ee: v.any() }, handler: (ctx: any, x: any) => ctx.db.insert("diary", { _e2ee: x._e2ee }, { id: x.id }) }) },
      };
      const t = emberTest({ schema, modules, app, replicas, triggers: defineTriggers(e2ee.epochTriggers(tables as never) as never), now: Date.now() });
      const id = makeIdMicros("diary", t.now() * 1000, Math.random);
      const env = await sealEnvelope({ doc: { shard: "user:ana", table: "diary", docId: id }, scope: "user:ana", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: randomBytes(32) }, fields: { text: "dear diary" } });
      const api = anyApi as unknown as ApiFromModules<typeof modules>;
      await expect(t.withIdentity({ subject: "ana" }).mutation(api.d.insert, { id, _e2ee: env }, { shard: "user:ana" })).resolves.toBeDefined();
    }
  });
});

describe("E2ee.epochTriggers: fix round 2 (CodeRabbit)", () => {
  it("component.ts:1499: an org-table envelope naming a scope this org's chain does not publish is refused, at any epoch; a first write is not", async () => {
    const w = await setup();
    const ana = w.as("ana");
    append(w.org.chain, "org", "acme", { type: "remove_member", userId: "bob" }, [signer(w.ana.master)]);
    await w.rotate(2);
    for (const l of w.org.chain.slice(-2)) await ana.mutation(w.api.chain.appendOrg, { link: l }, ORG);
    // The server's format check takes any `org:<key>`: another org's scope, or one never created, at the old epoch.
    for (const scope of ["org:other", "org:acme2"]) {
      const id = w.newId();
      const env = await sealEnvelope({ doc: { shard: "org:acme", table: "messages", docId: id }, scope, epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: randomBytes(32) }, fields: { subject: "s", body: "b" } });
      expect(await code(ana.mutation(w.api.msgs.insert, { id, folder: "inbox", _e2ee: env }, ORG))).toEqual({ code: "E2eeBadRequest", data: { what: "scope" } });
    }
    expect(await ana.query(w.api.msgs.count, {}, ORG)).toBe(0);
    // This org's scope at its current epoch: the legitimate write.
    const ok = w.newId();
    expect(await ana.mutation(w.api.msgs.insert, { id: ok, folder: "inbox", _e2ee: await w.envelope(ok, 2) }, ORG)).toBe(ok);
  });

  it("Mira: an `_e2ee` with no string scope or no numeric epoch is refused, not let through unchecked", () => {
    const g = new E2ee((componentsOf(defineApp().use(e2eeComponent, { config: {} })) as unknown as { e2ee: E2eeComponentApi }).e2ee).epochGuard() as unknown as (ctx: unknown, change: unknown) => void;
    for (const env of [{ scope: "org:acme" }, { scope: "org:acme", epoch: "1" }, { epoch: 1 }]) {
      expect(() => g({}, { operation: "insert", newDoc: { _e2ee: env }, oldDoc: null })).toThrow(expect.objectContaining({ code: "E2eeBadRequest", data: { what: "envelope" } }));
    }
    // A document without `_e2ee` (in clear) is not the guard's.
    expect(() => g({}, { operation: "insert", newDoc: { folder: "x" }, oldDoc: null })).not.toThrow();
  });

  it("component.ts:1531: table names that are Object.prototype keys compose like any other (own keys only)", () => {
    const app = defineApp().use(e2eeComponent, { config: {} });
    const g = new E2ee((componentsOf(app) as unknown as { e2ee: E2eeComponentApi }).e2ee);
    const mine = () => {};
    const t = g.epochTriggers(["constructor", "toString", "__proto__"], { toString: mine });
    expect(t.constructor).toHaveLength(1);
    expect(t.toString).toHaveLength(2);
    expect(t.toString[1]).toBe(mine);
    expect(Object.keys(t).sort()).toEqual(["__proto__", "constructor", "toString"]);
  });
});
