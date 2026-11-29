// `e2eeComponent` over the real engine (`emberTest({ app })`, node:sqlite): Better Auth's organization replicas in
// the org shard, the role checks, the chain position CAS, keyboxes, grants (kc CAS, grantsVersion, revocation, links
// with maxAccesses), pending revocations from `auth:member` triggers, both directory modes, and the cost in rows.
import {
  anyApi,
  componentsOf,
  defineApp,
  defineSchema,
  defineShard,
  defineTable,
  defineTriggers,
  makeIdMicros,
  mutationGeneric,
  queryGeneric,
  v,
  type ApiFromModules,
} from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { describe, expect, it } from "vitest";
import { e2eeAuthTriggers } from "../../src/auth.ts";
import { directoryShard, E2ee, e2eeComponent, type E2eeComponentApi } from "../../src/component.ts";
import { envelopeContext, sealEnvelope, unwrapDek } from "../../src/envelope-crypto.ts";
import { createGrant, createLinkGrant, openLink, openSharedItem, type SignedGrant } from "../../src/grants.ts";
import { deriveScopeKeys, newScopeSecret, openKeybox, scopePublicKey, sealForMembers } from "../../src/keys.ts";
import { collectSigchainPages, linkRef, verifyOrgSigchain, verifyUserSigchain, type SignedLink } from "../../src/sigchain.ts";
import { generateHpkeKeyPair, generateSigningKeyPair, HPKE_CLASSIC } from "../../src/crypto/index.ts";
import { makeOrg, makeUser, memberKey, pub, signer, append, type TestOrg, type TestUser } from "../chains.ts";

const ORG = { shard: "org:acme" };
const GLOBAL = { shard: "global:main" };

let recentAuth = false;

type Extra = { allowUserRecoveryReset?: boolean; adminRoles?: string[] };

function makeApp(directoryMode: "replicated" | "sharded" = "replicated", extra: Extra = {}) {
  const app = defineApp().use(e2eeComponent, { config: { directoryMode, ...extra } });
  const components = componentsOf(app) as unknown as { e2ee: E2eeComponentApi };
  const e2ee = new E2ee(components.e2ee, { directoryMode, recentAuth: () => recentAuth, ...(extra.adminRoles ? { adminRoles: extra.adminRoles } : {}) });
  const schema = defineSchema({
    shards: { org: defineShard({ key: v.string() }), e2ee_dir: defineShard({ key: v.string() }) },
    tables: {
      messages: defineTable({ subject: v.string(), body: v.string() }).e2ee({ mode: "required", scope: "org", fields: ["subject", "body"] }),
      plain: defineTable({ subject: v.string(), body: v.string() }),
    },
  });
  const modules = {
    chain: {
      appendOrg: mutationGeneric({ args: { link: v.any() }, handler: (ctx: any, x: any) => e2ee.appendOrgLink(ctx, x.link) }),
      orgLinks: queryGeneric({ args: { fromSeq: v.optional(v.number()) }, handler: (ctx: any, x: any) => e2ee.orgLinks(ctx, x.fromSeq ? { fromSeq: x.fromSeq } : {}) }),
      scopeKey: queryGeneric({ args: { scope: v.string() }, handler: (ctx: any, x: any) => ctx.runQuery(components.e2ee.org.scopePublicKey, { orgId: e2ee.orgId(ctx), scope: x.scope }) }),
      appendUser: mutationGeneric({ args: { link: v.any() }, handler: (ctx: any, x: any) => e2ee.appendUserLink(ctx, x.link) }),
      appendUserSharded: mutationGeneric({ shard: { e2ee_dir: "userId" }, args: { userId: v.string(), link: v.any() }, handler: (ctx: any, x: any) => e2ee.appendUserLink(ctx, x.link) }),
      userLinks: queryGeneric({ args: { userId: v.string() }, handler: (ctx: any, x: any) => e2ee.userLinks(ctx, x.userId) }),
      pending: queryGeneric({ args: {}, handler: (ctx: any) => e2ee.pendingRevocations(ctx) }),
      state: queryGeneric({ args: {}, handler: (ctx: any) => ctx.runQuery(components.e2ee.org.state, { orgId: e2ee.orgId(ctx) }) }),
    },
    keys: {
      publish: mutationGeneric({ args: { boxes: v.any() }, handler: (ctx: any, x: any) => e2ee.publishKeyboxes(ctx, x.boxes) }),
      mine: queryGeneric({ args: { recipients: v.optional(v.array(v.string())), after: v.optional(v.any()) }, handler: (ctx: any, x: any) => e2ee.myKeyboxes(ctx, { ...(x.recipients ? { recipients: x.recipients } : {}), ...(x.after ? { after: x.after } : {}) }) }),
    },
    msgs: {
      insert: mutationGeneric({ args: { id: v.string(), _e2ee: v.any() }, handler: (ctx: any, x: any) => ctx.db.insert("messages", { _e2ee: x._e2ee }, { id: x.id }) }),
      replace: mutationGeneric({ args: { id: v.string(), _e2ee: v.any() }, handler: (ctx: any, x: any) => ctx.db.replace(x.id, { _e2ee: x._e2ee }) }),
      plain: mutationGeneric({ args: { subject: v.string(), body: v.string() }, handler: (ctx: any, x: any) => ctx.db.insert("plain", x) }),
    },
    share: {
      create: mutationGeneric({ args: { docId: v.string(), grant: v.any() }, handler: (ctx: any, x: any) => e2ee.share(ctx, { table: "messages", docId: x.docId, grant: x.grant }) }),
      item: queryGeneric({ args: { docId: v.string(), target: v.optional(v.string()) }, handler: (ctx: any, x: any) => e2ee.itemWithGrants(ctx, { shard: "org:acme", table: "messages", docId: x.docId, ...(x.target ? { target: x.target } : {}) }) }),
      revoke: mutationGeneric({ args: { gid: v.string() }, handler: (ctx: any, x: any) => e2ee.revokeGrant(ctx, x.gid) }),
      link: mutationGeneric({ args: { gid: v.string() }, handler: (ctx: any, x: any) => e2ee.openLink(ctx, { gid: x.gid }) }),
      forMe: queryGeneric({ args: {}, handler: (ctx: any) => e2ee.grantsFor(ctx).grants }),
      withMe: queryGeneric({ args: { docId: v.string() }, handler: (ctx: any, x: any) => e2ee.sharedWithMe(ctx, { table: "messages", docId: x.docId }) }),
      version: queryGeneric({ args: { docId: v.string() }, handler: (ctx: any, x: any) => ctx.runQuery(components.e2ee.grants.version, { orgId: "acme", item: { shard: "org:acme", table: "messages", docId: x.docId } }) }),
    },
  };
  const triggers = defineTriggers(e2eeAuthTriggers(components.e2ee) as never);
  return { app, components, e2ee, schema, modules, triggers, api: anyApi as unknown as ApiFromModules<typeof modules> };
}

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

type World = ReturnType<typeof makeApp> & { t: ReturnType<typeof emberTest>; ana: TestUser; bob: TestUser; org: TestOrg };

async function world(directoryMode: "replicated" | "sharded" = "replicated", extra: Extra = {}): Promise<World> {
  const w = makeApp(directoryMode, extra);
  const t = emberTest({ schema: w.schema, modules: w.modules, app: w.app, replicas, triggers: w.triggers, now: Date.now() });
  await t.seedReplica("auth:organization", [{ id: "acme", name: "Acme" }], ORG);
  await t.seedReplica("auth:member", [{ id: "m1", userId: "ana", organizationId: "acme", role: "owner" }, { id: "m2", userId: "bob", organizationId: "acme", role: "member" }], ORG);
  const ana = makeUser("ana");
  const bob = makeUser("bob");
  return { ...w, t, ana, bob, org: makeOrg("acme", ana) };
}

const as = (w: World, user: string) => w.t.withIdentity({ subject: user });
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code + ":" + JSON.stringify((e as { data?: unknown }).data ?? null);
  }
  throw new Error("expected an error");
};

/** ana publishes her chain, the org's first links, and keyboxes of epoch 1 for ana and bob. */
async function bootstrap(w: World) {
  for (const u of [w.ana, w.bob]) for (const l of u.chain) await as(w, u.id).mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
  await w.t.syncReplicas();
  append(w.org.chain, "org", "acme", memberKey(w.ana), [signer(w.ana.master)]);
  append(w.org.chain, "org", "acme", memberKey(w.bob), [signer(w.ana.master)]);
  const secret = newScopeSecret();
  append(w.org.chain, "org", "acme", { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(secret, "x25519", { orgId: "acme", chainGen: 1, scope: "org:acme", epoch: 1 }) }, [signer(w.ana.master)]);
  for (const l of w.org.chain) await as(w, "ana").mutation(w.api.chain.appendOrg, { link: l }, ORG);
  const verified = verifyOrgSigchain(w.org.chain, { orgId: "acme" });
  const boxes = await sealForMembers(verified, { scope: "org:acme", epoch: 1, secret });
  await as(w, "ana").mutation(w.api.keys.publish, { boxes }, ORG);
  return { secret, verified };
}

describe("e2eeComponent: org sigchain and roles", () => {
  it("appends need the Better Auth role (owner for org_init) and the next position; anyone else is refused", async () => {
    const w = await world();
    // bob (member) cannot initialize nor administer; anonymous and non-members neither.
    expect(await code(as(w, "bob").mutation(w.api.chain.appendOrg, { link: w.org.chain[0] }, ORG))).toBe('E2eeForbidden:{"reason":"role"}');
    expect(await code(w.t.mutation(w.api.chain.appendOrg, { link: w.org.chain[0] }, ORG))).toBe('E2eeForbidden:{"reason":"identity"}');
    expect(await code(as(w, "mallory").mutation(w.api.chain.appendOrg, { link: w.org.chain[0] }, ORG))).toBe('E2eeForbidden:{"reason":"member"}');
    await as(w, "ana").mutation(w.api.chain.appendOrg, { link: w.org.chain[0] }, ORG);
    // The same position twice (a concurrent append), or a link of another org: refused.
    expect(await code(as(w, "ana").mutation(w.api.chain.appendOrg, { link: w.org.chain[0] }, ORG))).toBe('E2eeConflict:{"what":"head"}');
    const other = makeOrg("globex", w.ana);
    expect(await code(as(w, "ana").mutation(w.api.chain.appendOrg, { link: other.chain[0] }, ORG))).toMatch(/E2eeConflict|E2eeBadRequest/);
    // A malformed link: the sigchain format check.
    expect(await code(as(w, "ana").mutation(w.api.chain.appendOrg, { link: { body: new Uint8Array(3), sigs: [] } }, ORG))).toMatch(/^E2eeSigchainInvalid/);
    // S5: a member promoted to admin in Better Auth (an insider) appends a link the chain does not authorize (bob is
    // no admin in the sigchain): the server checks the signers too and refuses it, so the chain is not frozen.
    await w.t.seedReplica("auth:member", [{ id: "m2", userId: "bob", organizationId: "acme", role: "admin" }], ORG);
    const insider = append([...w.org.chain], "org", "acme", memberKey(w.bob), [signer(w.bob.master)]);
    expect(await code(as(w, "bob").mutation(w.api.chain.appendOrg, { link: insider }, ORG))).toBe('E2eeBadRequest:{"what":"signature"}');
    // The chain admin's next link still lands.
    append(w.org.chain, "org", "acme", memberKey(w.ana), [signer(w.ana.master)]);
    await as(w, "ana").mutation(w.api.chain.appendOrg, { link: w.org.chain[1] }, ORG);
    const served = (await as(w, "ana").query(w.api.chain.orgLinks, {}, ORG)) as { links: SignedLink[] };
    expect(verifyOrgSigchain(served.links, { orgId: "acme" }).state.seq).toBe(2);
    // ...and the insider cannot write keyboxes either: publishing needs an admin of the chain.
    expect(await code(as(w, "bob").mutation(w.api.keys.publish, { boxes: [] }, ORG))).toBe('E2eeForbidden:{"reason":"chain-admin"}');
  });

  it("the server's own reading (state) is for zero-access flows only", async () => {
    const w = await world();
    await bootstrap(w);
    const s = (await as(w, "ana").query(w.api.chain.state, {}, ORG)) as { head: { seq: number }; policy: { enabled: boolean }; scopes: { scope: string; epoch: number }[] };
    expect(s.head.seq).toBe(4);
    expect(s.policy.enabled).toBe(true);
    expect(s.scopes).toEqual([expect.objectContaining({ scope: "org:acme", epoch: 1 })]);
  });
});

describe("e2eeComponent: keyboxes, grants and links", () => {
  it("full flow; cost: 0 extra rows for an encrypted document, 1 row per grant", async () => {
    const w = await world();
    const { secret, verified } = await bootstrap(w);
    // bob: verifies the chain the server serves, opens his keybox against the signed public key.
    const served = (await as(w, "bob").query(w.api.chain.orgLinks, {}, ORG)) as { links: SignedLink[] };
    const bobOrg = verifyOrgSigchain(served.links, { orgId: "acme" });
    const [box] = ((await as(w, "bob").query(w.api.keys.mine, {}, ORG)) as { boxes: { scope: string; epoch: number; recipient: string; wrapped: Uint8Array }[] }).boxes;
    const got = await openKeybox({ orgId: "acme", chainGen: 1, scope: box!.scope, epoch: box!.epoch, kem: "x25519", recipient: { kind: "user", userId: "bob", keyVersion: 1, kem: "x25519" } }, box!.wrapped, { kem: "x25519", secretKey: w.bob.userKey.secretKey }, bobOrg.state.scopes.get("org:acme")!.epochs.get(1)!);
    expect(got).toEqual(secret);
    // bob cannot read ana's keyboxes, nor the recovery ones.
    expect(await code(as(w, "bob").query(w.api.keys.mine, { recipients: ["user:ana"] }, ORG))).toBe('E2eeForbidden:{"reason":"recipient"}');
    expect(await code(as(w, "bob").query(w.api.keys.mine, { recipients: ["recovery"] }, ORG))).toBe('E2eeForbidden:{"reason":"role"}');
    // A keybox for an epoch the chain never announced: refused.
    expect(await code(as(w, "ana").mutation(w.api.keys.publish, { boxes: [{ chainGen: 1, scope: "org:acme", epoch: 9, recipient: "user:bob", wrapped: new Uint8Array(80) }] }, ORG))).toBe('E2eeBadRequest:{"what":"epoch"}');

    // Cost: an encrypted insert writes exactly what the same plaintext insert writes (the DEK is in `_e2ee.wk`).
    const keys = deriveScopeKeys(secret, "x25519", { orgId: "acme", chainGen: 1, scope: "org:acme", epoch: 1 });
    const id = makeIdMicros("messages", Date.now() * 1000, Math.random);
    const doc = { shard: "org:acme", table: "messages", docId: id };
    const envelope = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { subject: "q3", body: "the merger" } });
    const enc = await w.t.measure(() => as(w, "ana").mutation(w.api.msgs.insert, { id, _e2ee: envelope }, ORG));
    const plain = await w.t.measure(() => as(w, "ana").mutation(w.api.msgs.plain, { subject: "q3", body: "the merger" }, ORG));
    expect(enc.stats.rowsWritten).toBe(plain.stats.rowsWritten);
    expect(await as(w, "ana").query(w.api.share.version, { docId: id }, ORG)).toBe(0);

    // Share with bob: 1 row, grantsVersion 1; a second grant: 1 more row, same write cost.
    const dek = await unwrapDek(envelopeContext(doc, envelope), envelope, { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey });
    const toBob = { kind: "user" as const, userId: "bob", keyVersion: 1, userKey: { kem: "x25519" as const, publicKey: w.bob.userKey.publicKey } };
    const g1 = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: toBob, grantor: { userId: "ana", signer: signer(w.ana.device) }, now: Date.now(), verifiedOrg: verified });
    const s1 = await w.t.measure(() => as(w, "ana").mutation(w.api.share.create, { docId: id, grant: g1.grant }, ORG));
    expect(s1.value).toEqual({ gid: g1.gid, grantsVersion: 1 });
    const toAna = { kind: "user" as const, userId: "ana", keyVersion: 1, userKey: { kem: "x25519" as const, publicKey: w.ana.userKey.publicKey } };
    const g2 = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: toAna, grantor: { userId: "ana", signer: signer(w.ana.master) }, now: Date.now(), verifiedOrg: verified });
    const s2 = await w.t.measure(() => as(w, "ana").mutation(w.api.share.create, { docId: id, grant: g2.grant }, ORG));
    expect(s2.value).toEqual({ gid: g2.gid, grantsVersion: 2 });
    expect(s2.stats.rowsWritten).toBe(s1.stats.rowsWritten);
    const item = (await as(w, "bob").query(w.api.share.item, { docId: id }, ORG)) as { grants: unknown[]; grantsVersion: number };
    expect(item.grants).toHaveLength(2);
    expect(item.grantsVersion).toBe(2);
    // Only the grantor stores their grant; the same gid twice is a conflict.
    expect(await code(as(w, "bob").mutation(w.api.share.create, { docId: id, grant: g1.grant }, ORG))).toBe('E2eeForbidden:{"reason":"grantor"}');
    expect(await code(as(w, "ana").mutation(w.api.share.create, { docId: id, grant: g1.grant }, ORG))).toBe('E2eeConflict:{"what":"gid"}');

    // bob opens it: envelope + grant fetched together through the app.
    const anaChain = verifyUserSigchain(((await as(w, "bob").query(w.api.chain.userLinks, { userId: "ana" }, ORG)) as { links: SignedLink[] }).links, { verificationMode: "tofu-alert", userId: "ana" }).state;
    const fetch = async () => {
      const r = (await as(w, "bob").query(w.api.share.item, { docId: id, target: "user:bob" }, ORG)) as { envelope: unknown; grants: { body: Uint8Array; sig: Uint8Array }[] };
      return { doc, envelope: r.envelope, grant: r.grants[0]! as SignedGrant };
    };
    const opened = await openSharedItem({ item: doc, fetch, grantor: anaChain, key: { kind: "user", userId: "bob", keyVersion: 1, kem: "x25519", secretKey: w.bob.userKey.secretKey }, now: Date.now(), verifiedOrg: bobOrg });
    expect(opened.fields).toEqual({ subject: "q3", body: "the merger" });
    expect(((await as(w, "bob").query(w.api.share.forMe, {}, ORG)) as unknown[]).length).toBe(1);

    // Revoke: the server stops serving it at once; grantsVersion goes up; the row stays as a tombstone.
    expect(await as(w, "ana").mutation(w.api.share.revoke, { gid: g1.gid }, ORG)).toBe(3);
    expect(((await as(w, "bob").query(w.api.share.item, { docId: id, target: "user:bob" }, ORG)) as { grants: unknown[] }).grants).toEqual([]);
    expect(((await as(w, "bob").query(w.api.share.forMe, {}, ORG)) as unknown[]).length).toBe(0);
    expect(await as(w, "ana").query(w.api.share.version, { docId: id }, ORG)).toBe(3);
    // Revoking it again writes nothing and answers the item's CURRENT version (not the tombstone's).
    expect(await as(w, "ana").mutation(w.api.share.revoke, { gid: g2.gid }, ORG)).toBe(4);
    expect(await as(w, "ana").mutation(w.api.share.revoke, { gid: g1.gid }, ORG)).toBe(4);
    // bob may not revoke ana's grant (not the grantor, not an admin).
    expect(await code(as(w, "bob").mutation(w.api.share.revoke, { gid: g2.gid }, ORG))).toBe('E2eeForbidden:{"reason":"role"}');
  });

  it("share is a CAS on the item's kc: a grant for a stale envelope is refused", async () => {
    const w = await world();
    const { secret, verified } = await bootstrap(w);
    const keys = deriveScopeKeys(secret, "x25519", { orgId: "acme", chainGen: 1, scope: "org:acme", epoch: 1 });
    const id = makeIdMicros("messages", Date.now() * 1000, Math.random);
    const doc = { shard: "org:acme", table: "messages", docId: id };
    const v1 = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { subject: "a", body: "v1" } });
    await as(w, "ana").mutation(w.api.msgs.insert, { id, _e2ee: v1 }, ORG);
    const dek1 = await unwrapDek(envelopeContext(doc, v1), v1, { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey });
    const toBob = { kind: "user" as const, userId: "bob", keyVersion: 1, userKey: { kem: "x25519" as const, publicKey: w.bob.userKey.publicKey } };
    const stale = await createGrant({ org: "acme", item: doc, kc: v1.kc, dek: dek1, to: toBob, grantor: { userId: "ana", signer: signer(w.ana.master) }, now: Date.now(), verifiedOrg: verified });
    // Someone edits the item (new envelope, new DEK) before the share commits.
    const v2 = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { subject: "a", body: "v2" } });
    await as(w, "ana").mutation(w.api.msgs.replace, { id, _e2ee: v2 }, ORG);
    expect(await code(as(w, "ana").mutation(w.api.share.create, { docId: id, grant: stale.grant }, ORG))).toBe('E2eeConflict:{"what":"kc"}');
    // The client re-reads, unwraps the current DEK, wraps again: accepted.
    const dek2 = await unwrapDek(envelopeContext(doc, v2), v2, { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey });
    const fresh = await createGrant({ org: "acme", item: doc, kc: v2.kc, dek: dek2, to: toBob, grantor: { userId: "ana", signer: signer(w.ana.master) }, now: Date.now(), verifiedOrg: verified });
    expect(await as(w, "ana").mutation(w.api.share.create, { docId: id, grant: fresh.grant }, ORG)).toMatchObject({ grantsVersion: 1 });
  });

  it("links: anonymous fetch with maxAccesses and expiry; the key never reaches the server", async () => {
    const w = await world();
    const { secret, verified } = await bootstrap(w);
    const keys = deriveScopeKeys(secret, "x25519", { orgId: "acme", chainGen: 1, scope: "org:acme", epoch: 1 });
    const id = makeIdMicros("messages", Date.now() * 1000, Math.random);
    const doc = { shard: "org:acme", table: "messages", docId: id };
    const envelope = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { subject: "s", body: "for the auditor" } });
    await as(w, "ana").mutation(w.api.msgs.insert, { id, _e2ee: envelope }, ORG);
    const dek = await unwrapDek(envelopeContext(doc, envelope), envelope, { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey });
    const l = await createLinkGrant({ org: "acme", item: doc, kc: envelope.kc, dek, maxAccesses: 2, grantor: { userId: "ana", signer: signer(w.ana.master) }, now: Date.now(), verifiedOrg: verified });
    const createArgs = { docId: id, grant: l.grant };
    await as(w, "ana").mutation(w.api.share.create, createArgs, ORG);
    // What reached the server holds no byte of the link key.
    const sent = JSON.stringify(createArgs, (_k, x) => (x instanceof Uint8Array ? Array.from(x).join(",") : x));
    expect(sent).not.toContain(Array.from(l.fragmentKey.subarray(0, 12)).join(","));
    // The member read path never serves a link row (it would skip the access count).
    expect(((await as(w, "bob").query(w.api.share.item, { docId: id }, ORG)) as { grants: unknown[] }).grants).toEqual([]);
    for (let i = 0; i < 2; i++) {
      const r = (await w.t.mutation(w.api.share.link, { gid: l.gid }, ORG)) as { grant: SignedGrant; envelope: unknown };
      expect((await openLink({ grant: r.grant, doc, envelope: r.envelope, fragmentKey: l.fragmentKey, now: Date.now() })).fields.body).toBe("for the auditor");
    }
    expect(await code(w.t.mutation(w.api.share.link, { gid: l.gid }, ORG))).toBe('E2eeGrantUnavailable:{"reason":"exhausted"}');
    expect(await code(w.t.mutation(w.api.share.link, { gid: "nope" }, ORG))).toBe('E2eeGrantUnavailable:{"reason":"missing"}');
  });
});

describe("e2eeComponent: Better Auth revocation hooks", () => {
  it("a member removed in Better Auth: pending revocation, no more keyboxes; remove_member resolves it; the new epoch is for active members", async () => {
    const w = await world();
    await bootstrap(w);
    await w.t.seedReplica("auth:member", [{ id: "m2", delete: true }], ORG);
    expect(await as(w, "ana").query(w.api.chain.pending, {}, ORG)).toEqual([expect.objectContaining({ userId: "bob", reason: "removed" })]);
    expect(await code(as(w, "bob").query(w.api.keys.mine, {}, ORG))).toBe('E2eeForbidden:{"reason":"member"}');
    expect(await code(as(w, "bob").query(w.api.chain.pending, {}, ORG))).toBe('E2eeForbidden:{"reason":"member"}');
    // The admin signs the revocation and rotates.
    append(w.org.chain, "org", "acme", { type: "remove_member", userId: "bob" }, [signer(w.ana.master)]);
    const next = newScopeSecret();
    append(w.org.chain, "org", "acme", { type: "rotate_org_epoch", epoch: 2, publicKey: scopePublicKey(next, "x25519", { orgId: "acme", chainGen: 1, scope: "org:acme", epoch: 2 }) }, [signer(w.ana.master)]);
    for (const l of w.org.chain.slice(-2)) await as(w, "ana").mutation(w.api.chain.appendOrg, { link: l }, ORG);
    expect(await as(w, "ana").query(w.api.chain.pending, {}, ORG)).toEqual([]);
    const v = verifyOrgSigchain(((await as(w, "ana").query(w.api.chain.orgLinks, {}, ORG)) as { links: SignedLink[] }).links, { orgId: "acme" });
    const boxes = await sealForMembers(v, { scope: "org:acme", epoch: 2, secret: next });
    expect(boxes.map((b) => b.recipientKey)).toEqual(["user:ana"]);
    await as(w, "ana").mutation(w.api.keys.publish, { boxes }, ORG);
    // An admin of the chain demoted in Better Auth is listed for a remove_admin, which resolves it.
    const carl = makeUser("carl");
    await w.t.seedReplica("auth:member", [{ id: "m3", userId: "carl", organizationId: "acme", role: "admin" }], ORG);
    await as(w, "ana").mutation(w.api.chain.appendOrg, { link: append(w.org.chain, "org", "acme", { type: "add_admin", userId: "carl", masterKey: pub(carl.master) }, [signer(w.ana.master)]) }, ORG);
    await w.t.seedReplica("auth:member", [{ id: "m3", userId: "carl", organizationId: "acme", role: "member" }], ORG);
    expect(await as(w, "ana").query(w.api.chain.pending, {}, ORG)).toEqual([expect.objectContaining({ userId: "carl", reason: "demoted" })]);
    await as(w, "ana").mutation(w.api.chain.appendOrg, { link: append(w.org.chain, "org", "acme", { type: "remove_admin", userId: "carl" }, [signer(w.ana.master)]) }, ORG);
    expect(await as(w, "ana").query(w.api.chain.pending, {}, ORG)).toEqual([]);
  });
});

describe("e2eeComponent: directory", () => {
  it("replicated: written in global:main, read locally in an org shard; read-only elsewhere", async () => {
    const w = await world();
    for (const l of w.ana.chain) await as(w, "ana").mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    // Nobody appends to someone else's chain.
    expect(await code(as(w, "bob").mutation(w.api.chain.appendUser, { link: w.ana.chain[0] }, GLOBAL))).toMatch(/^E2eeBadRequest|^E2eeConflict/);
    await w.t.syncReplicas();
    const local = (await as(w, "bob").query(w.api.chain.userLinks, { userId: "ana" }, ORG)) as { links: SignedLink[] };
    expect(verifyUserSigchain(local.links, { verificationMode: "tofu-alert", userId: "ana" }).state.devices.size).toBe(1);
    // The next link, sent to an org shard: its copy is read-only (only global:main writes the directory).
    const next = append([...w.ana.chain], "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(w.ana.master)]);
    expect(await code(as(w, "ana").mutation(w.api.chain.appendUser, { link: next }, ORG))).toMatch(/^ReadOnlyTable/);
  });

  it("sharded: each user's chain in e2ee_dir:<userId>", async () => {
    const w = await world("sharded");
    const shard = { shard: directoryShard("ana") };
    for (const l of w.ana.chain) await as(w, "ana").mutation(w.api.chain.appendUserSharded, { userId: "ana", link: l }, shard);
    const r = (await as(w, "bob").query(w.api.chain.userLinks, { userId: "ana" }, shard)) as { links: SignedLink[] };
    expect(r.links).toHaveLength(2);
    // Elsewhere there is nothing (no copy). The component's functions declare no shard (an app in the replicated
    // mode need not declare e2ee_dir); the app's wrapper does, as `appendUserSharded` here.
    expect(await as(w, "bob").query(w.api.chain.userLinks, { userId: "ana" }, ORG)).toBeNull();
  });
});

describe("e2eeComponent: PR 3 security review", () => {
  it("S5: a user link must be signed by the directory's current Master Identity Key", async () => {
    const w = await world();
    for (const l of w.ana.chain) await as(w, "ana").mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    // ana's own session appends a device signed only by the device (no Master Identity Key): refused, not stored.
    const ghost = generateSigningKeyPair("classic");
    const forged = append([...w.ana.chain], "user", "ana", { type: "add_device", deviceId: "ghost", signingKey: pub(ghost) }, [signer(generateSigningKeyPair("classic")), signer(ghost)]);
    expect(await code(as(w, "ana").mutation(w.api.chain.appendUser, { link: forged }, GLOBAL))).toBe('E2eeBadRequest:{"what":"signature"}');
    const honest = append(w.ana.chain, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(w.ana.master)]);
    await as(w, "ana").mutation(w.api.chain.appendUser, { link: honest }, GLOBAL);
  });

  it("S6: a user's recovery_reset is off by default, and needs the app's recent re-authentication when on", async () => {
    const reset = (u: TestUser) => {
      const m2 = generateSigningKeyPair("classic");
      const kp = generateHpkeKeyPair(HPKE_CLASSIC);
      const gen2: SignedLink[] = [];
      return append(gen2, "user", u.id, { type: "recovery_reset", masterKey: pub(m2), userKey: { kem: "x25519", publicKey: kp.publicKey }, replaces: linkRef(u.chain[u.chain.length - 1]!, "user") }, [signer(m2)], { chainGen: 2, seq: 1, prevHash: null });
    };
    const off = await world();
    for (const l of off.ana.chain) await as(off, "ana").mutation(off.api.chain.appendUser, { link: l }, GLOBAL);
    recentAuth = true;
    expect(await code(as(off, "ana").mutation(off.api.chain.appendUser, { link: reset(off.ana) }, GLOBAL))).toBe('E2eeForbidden:{"reason":"recovery-reset"}');
    const on = await world("replicated", { allowUserRecoveryReset: true });
    for (const l of on.ana.chain) await as(on, "ana").mutation(on.api.chain.appendUser, { link: l }, GLOBAL);
    recentAuth = false;
    expect(await code(as(on, "ana").mutation(on.api.chain.appendUser, { link: reset(on.ana) }, GLOBAL))).toBe('E2eeForbidden:{"reason":"reauth"}');
    recentAuth = true;
    // A reset must replace the current head exactly; then it lands.
    // The stale reset is valid in every other way (self-signed by the key it declares): only its head is wrong.
    const staleKey = generateSigningKeyPair("classic");
    const stale = append([], "user", "ana", { type: "recovery_reset", masterKey: pub(staleKey), userKey: { kem: "x25519", publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey }, replaces: linkRef(on.ana.chain[0]!, "user") }, [signer(staleKey)], { chainGen: 2, seq: 1, prevHash: null });
    expect(await code(as(on, "ana").mutation(on.api.chain.appendUser, { link: stale }, GLOBAL))).toBe('E2eeConflict:{"what":"head"}');
    expect(await as(on, "ana").mutation(on.api.chain.appendUser, { link: reset(on.ana) }, GLOBAL)).toMatchObject({ chainGen: 2, seq: 1 });
    recentAuth = false;
  });

  it("N2: a chain longer than a page is served in pages that assemble into the whole generation", async () => {
    const w = await world();
    const { secret } = await bootstrap(w);
    void secret;
    // 300 links (> linksPerPage = 256): epoch rotations signed by ana.
    for (let epoch = 2; w.org.chain.length < 300; epoch++) {
      const l = append(w.org.chain, "org", "acme", { type: "rotate_org_epoch", epoch, publicKey: { kem: "x25519", publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey } }, [signer(w.ana.master)]);
      await as(w, "ana").mutation(w.api.chain.appendOrg, { link: l }, ORG);
    }
    const first = (await as(w, "bob").query(w.api.chain.orgLinks, {}, ORG)) as { links: SignedLink[]; next: number | null };
    expect(first.links).toHaveLength(256);
    expect(first.next).toBe(257);
    const all = await collectSigchainPages("org", (fromSeq) => as(w, "bob").query(w.api.chain.orgLinks, { fromSeq }, ORG) as never);
    expect(all!.links).toHaveLength(300);
    expect(verifyOrgSigchain(all!.links, { orgId: "acme" }).state.seq).toBe(300);
  });

  it("N3 / CodeRabbit: a grant for another shard is refused; a scope restarted by a reset resolves to its new epochs; the inter-org read path", async () => {
    const w = await world();
    const { secret, verified } = await bootstrap(w);
    const keys = deriveScopeKeys(secret, "x25519", { orgId: "acme", chainGen: 1, scope: "org:acme", epoch: 1 });
    const id = makeIdMicros("messages", Date.now() * 1000, Math.random);
    const doc = { shard: "org:acme", table: "messages", docId: id };
    const envelope = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { subject: "s", body: "b" } });
    await as(w, "ana").mutation(w.api.msgs.insert, { id, _e2ee: envelope }, ORG);
    const dek = await unwrapDek(envelopeContext(doc, envelope), envelope, { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey });
    const toBob = { kind: "user" as const, userId: "bob", keyVersion: 1, userKey: { kem: "x25519" as const, publicKey: w.bob.userKey.publicKey } };
    const elsewhere = await createGrant({ org: "acme", item: { ...doc, shard: "org:other" }, kc: envelope.kc, dek, to: toBob, grantor: { userId: "ana", signer: signer(w.ana.master) }, now: Date.now(), verifiedOrg: verified });
    expect(await code(as(w, "ana").mutation(w.api.share.create, { docId: id, grant: elsewhere.grant }, ORG))).toBe('E2eeBadRequest:{"what":"item"}');
    // An external user (no member of acme) reads only what was shared with them.
    const carl = makeUser("carl");
    const carlChain = verifyUserSigchain(carl.chain, { verificationMode: "tofu-alert", userId: "carl" });
    const toCarl = { kind: "user" as const, userId: "carl", keyVersion: 1, userKey: { kem: "x25519" as const, publicKey: carl.userKey.publicKey }, external: carlChain, acceptFirstContact: true };
    const gc = await createGrant({ org: "acme", item: doc, kc: envelope.kc, dek, to: toCarl, grantor: { userId: "ana", signer: signer(w.ana.master) }, now: Date.now(), verifiedOrg: verified });
    await as(w, "ana").mutation(w.api.share.create, { docId: id, grant: gc.grant }, ORG);
    expect(await code(as(w, "carl").query(w.api.share.item, { docId: id }, ORG))).toBe('E2eeForbidden:{"reason":"member"}');
    const mine = (await as(w, "carl").query(w.api.share.withMe, { docId: id }, ORG)) as { envelope: unknown; grants: SignedGrant[] };
    expect(mine.grants.map((g) => (g as unknown as { gid: string }).gid)).toEqual([gc.gid]);
    const anaChain = verifyUserSigchain(w.ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).state;
    const opened = await openSharedItem({ item: doc, fetch: async () => ({ doc, envelope: mine.envelope, grant: mine.grants[0]! }), grantor: anaChain, key: { kind: "user", userId: "carl", keyVersion: 1, kem: "x25519", secretKey: carl.userKey.secretKey }, now: Date.now(), verifiedOrg: verified });
    expect(opened.fields.body).toBe("b");
    // An org reset restarts org:acme at epoch 1: the server's lookup answers the new generation's key, not epoch 2 of the old one.
    const e2 = append(w.org.chain, "org", "acme", { type: "rotate_org_epoch", epoch: 2, publicKey: { kem: "x25519", publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey } }, [signer(w.ana.master)]);
    await as(w, "ana").mutation(w.api.chain.appendOrg, { link: e2 }, ORG);
    expect(((await as(w, "ana").query(w.api.chain.scopeKey, { scope: "org:acme" }, ORG)) as { epoch: number }).epoch).toBe(2);
    const root2 = generateSigningKeyPair("classic");
    const gen2: SignedLink[] = [];
    append(gen2, "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root2), creatorUserId: "ana", creatorMasterKey: pub(w.ana.master), replaces: linkRef(e2, "org"), approvers: [] }, [signer(root2), signer(w.ana.master)], { chainGen: 2, seq: 1, prevHash: null });
    const fresh = generateHpkeKeyPair(HPKE_CLASSIC).publicKey;
    append(gen2, "org", "acme", { type: "rotate_org_epoch", epoch: 1, publicKey: { kem: "x25519", publicKey: fresh } }, [signer(w.ana.master)]);
    for (const l of gen2) await as(w, "ana").mutation(w.api.chain.appendOrg, { link: l }, ORG);
    const k = (await as(w, "ana").query(w.api.chain.scopeKey, { scope: "org:acme" }, ORG)) as { epoch: number; publicKey: Uint8Array };
    expect(k.epoch).toBe(1);
    expect(k.publicKey).toEqual(fresh);
  });

  it("Better Auth: the install's admin roles decide a demotion; a member moved to another org is removed; one org row per shard", async () => {
    const w = await world("replicated", { adminRoles: ["owner", "maintainer"] });
    await bootstrap(w);
    await w.t.seedReplica("auth:member", [{ id: "m4", userId: "dora", organizationId: "acme", role: "maintainer" }], ORG);
    await w.t.seedReplica("auth:member", [{ id: "m4", userId: "dora", organizationId: "acme", role: "member" }], ORG);
    // dora was never an admin of the chain: no `remove_admin` could resolve it, so nothing is queued.
    expect(await as(w, "ana").query(w.api.chain.pending, {}, ORG)).toEqual([]);
    // As a chain admin, her demotion (by the install's roles: `maintainer` → `member`) is queued.
    const dora = makeUser("dora");
    await w.t.seedReplica("auth:member", [{ id: "m4", userId: "dora", organizationId: "acme", role: "maintainer" }], ORG);
    await as(w, "ana").mutation(w.api.chain.appendOrg, { link: append(w.org.chain, "org", "acme", { type: "add_admin", userId: "dora", masterKey: pub(dora.master) }, [signer(w.ana.master)]) }, ORG);
    await w.t.seedReplica("auth:member", [{ id: "m4", userId: "dora", organizationId: "acme", role: "member" }], ORG);
    expect(await as(w, "ana").query(w.api.chain.pending, {}, ORG)).toEqual([expect.objectContaining({ userId: "dora", reason: "demoted" })]);
    // bob's member row moves to another organization (an update, not a delete): removed from acme.
    await w.t.seedReplica("auth:member", [{ id: "m2", userId: "bob", organizationId: "globex", role: "member" }], ORG);
    expect(await as(w, "ana").query(w.api.chain.pending, {}, ORG)).toEqual(expect.arrayContaining([expect.objectContaining({ userId: "bob", reason: "removed" })]));
    expect(await code(as(w, "bob").query(w.api.keys.mine, {}, ORG))).toBe('E2eeForbidden:{"reason":"member"}');
    // A second organization row in the shard: the helper refuses to pick one.
    await w.t.seedReplica("auth:organization", [{ id: "globex", name: "Globex" }], ORG);
    expect(await code(as(w, "ana").query(w.api.chain.pending, {}, ORG))).toBe('E2eeForbidden:{"reason":"org"}');
  });
});
