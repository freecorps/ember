// Key Transparency in `e2eeComponent` over the real engine (`emberTest`, node:sqlite): appends mark entities pending
// and schedule ONE debounced batch per log (the shard's scheduler), batches publish epochs and an STH, proofs are
// served by queries and verify with `verifyWithKt` against an independent witness fed by the log's own submissions;
// the IdP assertion gate of a user `recovery_reset`; the sharded directory's per-user log; the cost in rows; and
// nothing at all (no row, no job) without `config.kt`. Liveness (review of PR 9): what the witness would refuse is
// refused on append; a backlog larger than one batch drains in several, each within the engine's limits; the relay
// retries a witness that was down without waiting for another append, authenticates with the env's secret, and
// reports the witness's refusals and a policy mismatch in `kt.status`.
import { anyApi, componentsOf, defineApp, defineSchema, defineShard, defineTable, mutationGeneric, queryGeneric, v, type ApiFromModules } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { witnessHttpHandler } from "../../src/kt/witness.ts";
import { E2ee, e2eeComponent, type E2eeComponentApi } from "../../src/component.ts";
import type { KtProofBundle, KtSubmission } from "../../src/kt/core.ts";
import { verifyOrgWithKt, verifyUserWithKt } from "../../src/kt/verify.ts";
import { signingKeyId } from "../../src/sigchain.ts";
import { append, kemPub, makeOrg, memberKey, pub, signer } from "../chains.ts";
import { assertionFor, idpKeys, ISSUER, ktInitLink, ktUser, newWitness, userReset } from "../kt-world.ts";
import { generateSigningKeyPair } from "../../src/crypto/index.ts";
import { makeUser } from "../chains.ts";

const ORG = { shard: "org:acme" };
const GLOBAL = { shard: "global:main" };

function makeApp(o: { kt?: boolean; directoryMode?: "replicated" | "sharded"; witnessUrl?: string; ktExtra?: Record<string, unknown>; env?: Record<string, unknown> } = {}) {
  const directoryMode = o.directoryMode ?? "replicated";
  const app = defineApp().use(e2eeComponent, { config: { directoryMode, allowUserRecoveryReset: true, ...(o.kt === false ? {} : { kt: { batchDelayMs: 1000, idpKeys, ...(o.witnessUrl ? { witnessUrl: o.witnessUrl } : {}), ...o.ktExtra } }) } });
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
      status: queryGeneric({ args: { logId: v.string() }, handler: (ctx: any, x: any) => ctx.runQuery(components.e2ee.kt.status, { logId: x.logId }) }),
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
  const t = emberTest({ schema: w.schema, modules: w.modules, app: w.app, replicas, now: 1_800_000_000_000, ...(o.env ? { env: o.env } : {}) });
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
      // The first 10 append both links: two steps each (seq 1, then the head), so they continue in the next epoch.
      for (const l of i < 10 ? u.chain : u.chain.slice(0, 1)) await as(w, u.id).mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    }
    const first = w.t.scheduled().find((j) => j.shard === "global:main")!;
    const { stats } = await w.t.measure(() => w.t.runScheduled(first.id));
    // Within the batch budget: far under the DO's 8k rows written and 16k documents read.
    expect(stats.rowsWritten).toBeLessThan(6000);
    expect(stats.documentsRead).toBeLessThan(8000);
    await w.t.finishScheduled();
    // 150 seq 1s at 128 per epoch, in arrival order (u0…u127, then u128…u149), and the heads of the ten two-step
    // users (u0…u9) in the second epoch with the last 22.
    expect(await relay(w, "users", GLOBAL)).toBe(2);
    expect(((await w.t.query(w.api.kt.userProof, { userId: "u3" }, GLOBAL)) as KtProofBundle).entry?.latestSeq).toBe(2);
    const status = (await w.t.query(w.api.kt.status, { logId: "users" }, GLOBAL)) as { pending: number; blocked: unknown[] };
    expect(status).toMatchObject({ pending: 0, blocked: [] });
  });

  it("B3: more than 1024 pending entities drain over several batches, each within the engine's limits, all mapped", async () => {
    const w = await world();
    const N = 1040;
    for (let i = 0; i < N; i++) await as(w, `p${i}`).mutation(w.api.chain.appendUser, { link: ktInitLink(`p${i}`, w.t.now()) }, GLOBAL);
    let batches = 0;
    for (;;) {
      const job = w.t.scheduled().find((j) => j.shard === "global:main" && String((j as { fn?: string }).fn).endsWith("publish"));
      if (!job) break;
      const { stats } = await w.t.measure(() => w.t.runScheduled(job.id));
      expect(stats.rowsWritten).toBeLessThan(8192 * 0.8);
      expect(stats.documentsRead).toBeLessThan(16384 * 0.6);
      batches++;
      expect(batches).toBeLessThan(40);
    }
    expect(batches).toBeGreaterThan(1);
    const status = (await w.t.query(w.api.kt.status, { logId: "users" }, GLOBAL)) as { pending: number; blocked: unknown[]; treeSize: number };
    expect(status).toMatchObject({ pending: 0, blocked: [] });
    for (const id of ["p0", "p777", `p${N - 1}`]) expect(((await w.t.query(w.api.kt.userProof, { userId: id }, GLOBAL)) as KtProofBundle).entry?.latestSeq).toBe(1);
    // And the witness admits all of it.
    expect(await relay(w, "users", GLOBAL)).toBe(status.treeSize);
  }, 60_000);

  it("kt.submit relays every batch to the install's witness (witnessUrl)", async () => {
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: "kt-relay-secret-0123456789" } });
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
  });

  it("B2: on append, the witness's own rule: an init without assertion, or one expiring before the batch is due, is refused", async () => {
    const w = await world();
    // makeUser: an init with no assertion (requireInitAssertion defaults to true with idpKeys, as on the witness).
    const mallory = makeUser("mallory");
    await expect(as(w, "mallory").mutation(w.api.chain.appendUser, { link: mallory.chain[0] }, GLOBAL)).rejects.toMatchObject({ code: "E2eeBadRequest", data: { what: "assertion" } });
    // Valid now, but not `batchDelayMs + 60 s` from now (when the epoch may be stamped): refused too.
    const bob = ktUser("bob", w.t.now() - 5 * 60_000 + 30_000);
    await expect(as(w, "bob").mutation(w.api.chain.appendUser, { link: bob.chain[0] }, GLOBAL)).rejects.toMatchObject({ code: "E2eeBadRequest", data: { what: "assertion" } });
    // Nothing is pending: the log has nothing it could not publish.
    expect(w.t.scheduled().length).toBe(0);
    // A reset needs IdP keys once config.kt is on: without them it is refused (the witness always wants one).
    const n = await world({ ktExtra: { idpKeys: undefined } });
    const ana = ktUser("ana", n.t.now());
    for (const l of ana.chain) await as(n, "ana").mutation(n.api.chain.appendUser, { link: l }, GLOBAL);
    await expect(as(n, "ana").mutation(n.api.chain.appendUser, { link: userReset(ana, { at: n.t.now() }).link }, GLOBAL)).rejects.toMatchObject({ code: "E2eeBadRequest", data: { what: "assertion" } });
  });

  it("S2: with config.kt, a generation longer than the witness takes is refused on append", async () => {
    const w = await world({ ktExtra: { linksPerGeneration: 3 } });
    const ana = ktUser("ana", w.t.now());
    append(ana.chain, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)]);
    // A valid fourth link (the user rules run first, `checkUserLink`: an invalid one is refused as `event`).
    append(ana.chain, "user", "ana", { type: "rotate_user_key", userKey: kemPub(ana.userKey), keyVersion: 2 }, [signer(ana.master)]);
    for (const l of ana.chain.slice(0, 3)) await as(w, "ana").mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    await expect(as(w, "ana").mutation(w.api.chain.appendUser, { link: ana.chain[3] }, GLOBAL)).rejects.toMatchObject({ code: "E2eeBadRequest", data: { what: "links" } });
    // Byte bound: a witness body of 1 MiB leaves 384 KiB per update; a link over it is refused the same way.
    const small = await world({ ktExtra: { witnessMaxBodyBytes: 1024 * 1024 } });
    const bob = ktUser("bob", small.t.now());
    await as(small, "bob").mutation(small.api.chain.appendUser, { link: bob.chain[0] }, GLOBAL);
    await small.t.finishScheduled();
    expect(await relay(small, "users", GLOBAL)).toBe(1);
  });

  it("a batch that does not run is rescheduled by the next append with a smaller budget", async () => {
    const w = await world();
    const ana = ktUser("ana", w.t.now());
    await as(w, "ana").mutation(w.api.chain.appendUser, { link: ana.chain[0] }, GLOBAL);
    const job = w.t.scheduled()[0]!;
    expect(job.args).toEqual({ logId: "users" });
    // The job never runs (lost); past its due time + 60 s, the next append schedules another, halved.
    await w.t.run((ctx) => (ctx as unknown as { scheduler: { cancel(id: string): void } }).scheduler.cancel(job.id), GLOBAL);
    await w.t.advance(1000 + 61_000);
    const bob = ktUser("bob", w.t.now());
    await as(w, "bob").mutation(w.api.chain.appendUser, { link: bob.chain[0] }, GLOBAL);
    expect(w.t.scheduled().map((j) => j.args)).toEqual([{ logId: "users", shrink: 1 }]);
    await w.t.finishScheduled();
    expect(((await w.t.query(w.api.kt.status, { logId: "users" }, GLOBAL)) as { pending: number }).pending).toBe(0);
  });

  it("the relay: authenticated by the env's secret, retried while the witness is down (no new append needed), refusals in kt.status", async () => {
    const secret = "kt-relay-secret-0123456789";
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: secret } });
    const handler = witnessHttpHandler(w.witness, { base: "/v1", secret });
    let up = false;
    vi.stubGlobal("fetch", async (u: string, init?: RequestInit) => {
      if (!up) throw new TypeError("network down");
      return handler(new Request(u, init));
    });
    const ana = ktUser("ana", w.t.now());
    for (const l of ana.chain) await as(w, "ana").mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    w.clock.now = w.t.now() + 5000;
    await w.t.advance(2000);
    const st = (await w.t.query(w.api.kt.status, { logId: "users" }, GLOBAL)) as { relay: { status: string; retryAt?: number } };
    expect(st.relay.status).toBe("unavailable");
    expect(st.relay.retryAt).toBeGreaterThan(w.t.now());
    expect(await w.witness.highest("users")).toBe(null);
    // The witness comes back: the retry relays it, with no append in between.
    up = true;
    w.clock.now = w.t.now() + 60_000;
    await w.t.advance(60_000);
    expect((await w.witness.highest("users"))?.treeSize).toBe(2);
    expect(((await w.t.query(w.api.kt.status, { logId: "users" }, GLOBAL)) as { relay: { status: string } }).relay.status).toBe("ok");
    // Without the secret, the witness never sees a submission (401: unavailable, retried).
    const anon = await world({ witnessUrl: "https://witness.test/v1" });
    const guarded = witnessHttpHandler(anon.witness, { base: "/v1", secret });
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => guarded(new Request(u, init)));
    const bob = ktUser("bob", anon.t.now());
    await as(anon, "bob").mutation(anon.api.chain.appendUser, { link: bob.chain[0] }, GLOBAL);
    anon.clock.now = anon.t.now() + 5000;
    await anon.t.advance(2000);
    expect(await anon.witness.highest("users")).toBe(null);
    // A missing secret is a configuration problem: shown, and not retried every hour as if the witness were down.
    const anonSt = (await anon.t.query(anon.api.kt.status, { logId: "users" }, GLOBAL)) as { relay: { status: string; reason?: string; retryAt?: number } };
    expect(anonSt.relay).toMatchObject({ status: "config", reason: "secret" });
    expect(anonSt.relay.retryAt).toBeUndefined();
    expect(anon.t.scheduled().filter((j) => String((j as { fn?: string }).fn).endsWith("submit"))).toEqual([]);
  });

  it("S6: kt.submit compares the witness's policy; a mismatch shows in kt.status and what the witness would refuse is refused on append", async () => {
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: "kt-relay-secret-0123456789" } });
    // The witness holds ANOTHER key for the issuer (a rotated IdP key set on one side only).
    const { witness } = newWitness({ idpKeys: { [ISSUER]: pub(generateSigningKeyPair("classic")) } });
    const handler = witnessHttpHandler(witness, { base: "/v1", allowAnySubmitter: true });
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => handler(new Request(u, init)));
    const ana = ktUser("ana", w.t.now());
    await as(w, "ana").mutation(w.api.chain.appendUser, { link: ana.chain[0] }, GLOBAL);
    await w.t.advance(2000);
    const st = (await w.t.query(w.api.kt.status, { logId: "users" }, GLOBAL)) as { treeSize: number; blocked: { entity: string; reason: string }[]; relay: { status: string; code?: string; reason?: string; mismatch?: string } };
    // The batch applies the stricter of the two policies (SF3): ana's assertion, of a key the witness does not hold,
    // blocks ana only, and nothing the witness would refuse is published.
    expect(st.relay).toMatchObject({ status: "config", mismatch: "idpKeys" });
    expect(st.treeSize).toBe(0);
    expect(st.blocked).toMatchObject([{ entity: "ana", reason: "assertion" }]);
    // From now on the install refuses what this witness would refuse, instead of storing it.
    const bob = ktUser("bob", w.t.now());
    await expect(as(w, "bob").mutation(w.api.chain.appendUser, { link: bob.chain[0] }, GLOBAL)).rejects.toMatchObject({ code: "E2eeBadRequest", data: { what: "assertion" } });
    void assertionFor;
  });
});
