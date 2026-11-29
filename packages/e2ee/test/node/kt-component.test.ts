// Key Transparency in `e2eeComponent` over the real engine (`emberTest`, node:sqlite): appends mark entities pending
// and schedule ONE debounced batch per log (the shard's scheduler), batches publish epochs and an STH, proofs are
// served by queries and verify with `verifyWithKt` against an independent witness fed by the log's own submissions;
// the IdP assertion gate of a user `recovery_reset`; the sharded directory's per-user log; the cost in rows; and
// nothing at all (no row, no job) without `config.kt`.
import { anyApi, componentsOf, defineApp, defineSchema, defineShard, defineTable, mutationGeneric, queryGeneric, v, type ApiFromModules } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { witnessHttpHandler } from "../../src/kt/witness.ts";
import { E2ee, e2eeComponent, type E2eeComponentApi } from "../../src/component.ts";
import type { KtProofBundle, KtSubmission } from "../../src/kt/core.ts";
import { verifyOrgWithKt, verifyUserWithKt } from "../../src/kt/verify.ts";
import { generateSigningKeyPair } from "../../src/crypto/index.ts";
import { signingKeyId } from "../../src/sigchain.ts";
import { append, makeOrg, memberKey, pub, signer } from "../chains.ts";
import { idpKeys, ktUser, newWitness, userReset } from "../kt-world.ts";

const ORG = { shard: "org:acme" };
const GLOBAL = { shard: "global:main" };

function makeApp(o: { kt?: boolean; directoryMode?: "replicated" | "sharded"; witnessUrl?: string } = {}) {
  const directoryMode = o.directoryMode ?? "replicated";
  const app = defineApp().use(e2eeComponent, { config: { directoryMode, allowUserRecoveryReset: true, ...(o.kt === false ? {} : { kt: { batchDelayMs: 1000, idpKeys, ...(o.witnessUrl ? { witnessUrl: o.witnessUrl } : {}) } }) } });
  const components = componentsOf(app) as unknown as { e2ee: E2eeComponentApi };
  const e2ee = new E2ee(components.e2ee, { directoryMode, recentAuth: () => true });
  const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }), e2ee_dir: defineShard({ key: v.string() }) }, tables: { plain: defineTable({ x: v.string() }) } });
  const modules = {
    chain: {
      appendOrg: mutationGeneric({ args: { link: v.any() }, handler: (ctx: any, x: any) => e2ee.appendOrgLink(ctx, x.link) }),
      orgLinks: queryGeneric({ args: {}, handler: (ctx: any) => e2ee.orgLinks(ctx) }),
      appendUser: mutationGeneric({ args: { link: v.any() }, handler: (ctx: any, x: any) => e2ee.appendUserLink(ctx, x.link) }),
      appendUserSharded: mutationGeneric({ shard: { e2ee_dir: "userId" }, args: { userId: v.string(), link: v.any() }, handler: (ctx: any, x: any) => e2ee.appendUserLink(ctx, x.link) }),
      userLinks: queryGeneric({ args: { userId: v.string() }, handler: (ctx: any, x: any) => e2ee.userLinks(ctx, x.userId) }),
    },
    kt: {
      orgProof: queryGeneric({ args: { fromSize: v.optional(v.number()) }, handler: (ctx: any, x: any) => e2ee.ktOrgProof(ctx, x.fromSize !== undefined ? { fromSize: x.fromSize } : {}) }),
      userProof: queryGeneric({ args: { userId: v.string(), fromSize: v.optional(v.number()) }, handler: (ctx: any, x: any) => e2ee.ktUserProof(ctx, x.userId, x.fromSize !== undefined ? { fromSize: x.fromSize } : {}) }),
      submission: queryGeneric({ args: { logId: v.string(), fromSize: v.number() }, handler: (ctx: any, x: any) => e2ee.ktSubmission(ctx, x.logId, x.fromSize) }),
    },
  };
  return { app, e2ee, schema, modules, api: anyApi as unknown as ApiFromModules<typeof modules> };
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

async function world(o: Parameters<typeof makeApp>[0] = {}) {
  const w = makeApp(o);
  const t = emberTest({ schema: w.schema, modules: w.modules, app: w.app, replicas, now: 1_800_000_000_000 });
  await t.seedReplica("auth:organization", [{ id: "acme", name: "Acme" }], ORG);
  await t.seedReplica("auth:member", [{ id: "m1", userId: "ana", organizationId: "acme", role: "owner" }, { id: "m2", userId: "bob", organizationId: "acme", role: "member" }], ORG);
  const { witness, clock } = newWitness({ directoryMode: o.directoryMode ?? "replicated" });
  clock.now = t.now();
  return { ...w, t, witness, clock };
}
type W = Awaited<ReturnType<typeof world>>;
const as = (w: W, user: string) => w.t.withIdentity({ subject: user });

/** Relays a log's submissions to the witness until it is caught up (what `kt.submit` does over HTTP). */
async function relay(w: W, logId: string, shard: { shard: string }) {
  w.clock.now = w.t.now();
  for (;;) {
    const size = (await w.witness.highest(logId))?.treeSize ?? 0;
    const sub = (await w.t.query(w.api.kt.submission, { logId, fromSize: size }, shard)) as KtSubmission | null;
    if (!sub) return size;
    await w.witness.submit(sub);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("e2eeComponent: Key Transparency", () => {
  it("appends schedule one debounced batch per log; the batch maps every pending head; a witness admits it; clients verify", async () => {
    const w = await world();
    const ana = ktUser("ana", w.t.now());
    const bob = ktUser("bob", w.t.now());
    for (const u of [ana, bob]) for (const l of u.chain) await as(w, u.id).mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    // Four appends, one batch scheduled for the directory's log.
    expect(w.t.scheduled().filter((j) => j.shard === "global:main").length).toBe(1);
    const { stats } = await w.t.measure(() => w.t.finishScheduled());
    // Two epochs (each user's seq 1, then their head), ~25 rows: far under the DO's write limit.
    expect(stats.rowsWritten).toBeLessThan(80);
    await w.t.syncReplicas();
    const org = makeOrg("acme", ana);
    append(org.chain, "org", "acme", memberKey(bob), [signer(ana.master)]);
    for (const l of org.chain) await as(w, "ana").mutation(w.api.chain.appendOrg, { link: l }, ORG);
    await w.t.finishScheduled();
    expect(await relay(w, "users", GLOBAL)).toBe(2);
    expect(await relay(w, "org:acme", ORG)).toBe(2);

    const bundle = (await w.t.query(w.api.kt.userProof, { userId: "ana" }, GLOBAL)) as KtProofBundle;
    const links = ((await w.t.query(w.api.chain.userLinks, { userId: "ana" }, GLOBAL)) as unknown as { links: never[] }).links;
    const u = await verifyUserWithKt(links, { userId: "ana", verificationMode: "strict" }, { bundle, logId: "users", witness: w.witness, verificationMode: "strict", idpKeys });
    expect(u.ktStatus).toBe("verified");
    expect(u.entry.latestSeq).toBe(2);
    const ob = (await as(w, "bob").query(w.api.kt.orgProof, {}, ORG)) as KtProofBundle;
    const ol = ((await as(w, "bob").query(w.api.chain.orgLinks, {}, ORG)) as unknown as { links: never[] }).links;
    const o = await verifyOrgWithKt(ol, { orgId: "acme" }, { bundle: ob, logId: "org:acme", witness: w.witness, verificationMode: "strict" });
    expect(o.ktStatus).toBe("verified");
    expect(o.entry.latestSeq).toBe(2);

    // The next link waits for the next batch; then it is mapped and the pinned client moves on consistently.
    const more = [...ana.chain];
    append(more, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)]);
    await as(w, "ana").mutation(w.api.chain.appendUser, { link: more[2] }, GLOBAL);
    await w.t.finishScheduled();
    await relay(w, "users", GLOBAL);
    const b2 = (await w.t.query(w.api.kt.userProof, { userId: "ana", fromSize: u.ktPin.sth.treeSize }, GLOBAL)) as KtProofBundle;
    const u2 = await verifyUserWithKt(more, { userId: "ana", pin: u.pin, verificationMode: "strict" }, { bundle: b2, logId: "users", ktPin: u.ktPin, witness: w.witness, verificationMode: "strict" });
    expect(u2.entry.latestSeq).toBe(3);
  });

  it("a user recovery_reset needs a valid IdP assertion on append, and is mapped and witnessed", async () => {
    const w = await world();
    const ana = ktUser("ana", w.t.now());
    for (const l of ana.chain) await as(w, "ana").mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    await w.t.finishScheduled();
    await relay(w, "users", GLOBAL);
    const none = userReset(ana, { assertion: null });
    await expect(as(w, "ana").mutation(w.api.chain.appendUser, { link: none.link }, GLOBAL)).rejects.toMatchObject({ code: "E2eeBadRequest", data: { what: "assertion" } });
    const expired = userReset(ana, { at: w.t.now() - 60 * 60_000 });
    await expect(as(w, "ana").mutation(w.api.chain.appendUser, { link: expired.link }, GLOBAL)).rejects.toMatchObject({ code: "E2eeBadRequest", data: { what: "assertion" } });
    const r = userReset(ana, { at: w.t.now() });
    await as(w, "ana").mutation(w.api.chain.appendUser, { link: r.link }, GLOBAL);
    await w.t.finishScheduled();
    await relay(w, "users", GLOBAL);
    const bundle = (await w.t.query(w.api.kt.userProof, { userId: "ana" }, GLOBAL)) as KtProofBundle;
    const v = await verifyUserWithKt(r.chain, { userId: "ana", verificationMode: "strict", acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(r.master)), verifiedBy: "out-of-band" } }, { bundle, logId: "users", witness: w.witness, verificationMode: "strict", idpKeys });
    expect(v.entry.chainGen).toBe(2);
    expect(v.reset).toBe(true);
  });

  it("the sharded directory: one log per user, in the user's shard", async () => {
    const w = await world({ directoryMode: "sharded" });
    const ana = ktUser("ana", w.t.now());
    const DIR = { shard: "e2ee_dir:ana" };
    for (const l of ana.chain) await as(w, "ana").mutation(w.api.chain.appendUserSharded, { userId: "ana", link: l }, DIR);
    await w.t.finishScheduled();
    expect(await relay(w, "users:ana", DIR)).toBe(2);
    const bundle = (await w.t.query(w.api.kt.userProof, { userId: "ana" }, DIR)) as KtProofBundle;
    const v = await verifyUserWithKt(ana.chain, { userId: "ana", verificationMode: "tofu-alert" }, { bundle, logId: "users:ana", witness: w.witness, verificationMode: "tofu-alert" });
    expect(v.ktStatus).toBe("verified");
  });

  it("a batch over many entities stays within the DO's limits, and continues in another batch", async () => {
    const w = await world();
    const N = 150;
    for (let i = 0; i < N; i++) {
      const u = ktUser(`u${i}`, w.t.now());
      await as(w, u.id).mutation(w.api.chain.appendUser, { link: u.chain[0] }, GLOBAL);
    }
    const first = w.t.scheduled().find((j) => j.shard === "global:main")!;
    const { stats } = await w.t.measure(() => w.t.runScheduled(first.id));
    // 128 entities in the first epoch (KT_LIMITS.updatesPerEpoch), the rest right after: a few thousand rows at most.
    expect(stats.rowsWritten).toBeLessThan(6000);
    await w.t.finishScheduled();
    expect(await relay(w, "users", GLOBAL)).toBe(2);
  });

  it("kt.submit relays every batch to the install's witness (witnessUrl)", async () => {
    const w = await world({ witnessUrl: "https://witness.test/v1" });
    const handler = witnessHttpHandler(w.witness, { base: "/v1", allowAnySubmitter: true });
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => handler(new Request(u, init)));
    const ana = ktUser("ana", w.t.now());
    for (const l of ana.chain) await as(w, "ana").mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    w.clock.now = w.t.now() + 5000;
    await w.t.finishScheduled();
    expect((await w.witness.highest("users"))?.treeSize).toBe(2);
  });

  it("without config.kt: no row, no job", async () => {
    const w = await world({ kt: false });
    const ana = ktUser("ana", w.t.now());
    for (const l of ana.chain) await as(w, "ana").mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    expect(w.t.scheduled().length).toBe(0);
    expect(await w.t.query(w.api.kt.userProof, { userId: "ana" }, GLOBAL)).toBe(null);
    void generateSigningKeyPair;
  });
});
