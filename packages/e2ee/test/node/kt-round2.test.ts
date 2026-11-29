// Key Transparency in `e2eeComponent` over the real engine, second security review of PR 9 (liveness): the append
// refuses what the verifier and the witness would (a user's event rules, an org creator's key, a reused `jti`); an
// org's first link waits for the witness to know its creator (`kt.confirmCreator` over `GET /entity`), and is then
// published and admitted; the queue is read in arrival order, a generation's first link first; a shrunken batch
// still maps; the witness's policy is fetched before the first batch; long chains never make a submission read past
// its bound (the probe `subreads`, scaled down).
import { anyApi, componentsOf, defineApp, defineSchema, defineShard, defineTable, mutationGeneric, queryGeneric, v, type ApiFromModules } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { witnessHttpHandler } from "../../src/kt/witness.ts";
import { E2ee, e2eeComponent, type E2eeComponentApi } from "../../src/component.ts";
import { KT_LIMITS, type KtSubmission } from "../../src/kt/core.ts";
import { append, makeOrg, pub, signer } from "../chains.ts";
import { assertionFor, idpKeys, ktInitLink, ktUser, newWitness } from "../kt-world.ts";
import { generateSigningKeyPair } from "../../src/crypto/index.ts";
import { kemPub } from "../chains.ts";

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
      publish: mutationGeneric({ args: { logId: v.string(), shrink: v.optional(v.number()) }, handler: (ctx: any, x: any) => ctx.runMutation(components.e2ee.kt.publish, x) }),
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

/** Relays a log's submissions to the witness until it is caught up, returning the reads of each submission. */
async function relay(w: W, logId: string, shard: { shard: string }) {
  w.clock.now = w.t.now();
  const reads: number[] = [];
  for (;;) {
    const size = (await w.witness.highest(logId))?.treeSize ?? 0;
    const { value, stats } = await w.t.measure(() => w.t.query(w.api.kt.submission, { logId, fromSize: size }, shard));
    const sub = value as KtSubmission | null;
    if (!sub) return { size, reads };
    reads.push(stats.documentsRead);
    await w.witness.submit(sub);
  }
}

const SECRET = "kt-relay-secret-0123456789";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("e2eeComponent: Key Transparency, round 2", () => {
  it("the verifier's user rules on append: a device revoked twice, or never added, or added twice, is refused", async () => {
    const w = await world();
    const ana = ktUser("ana", w.t.now());
    for (const l of ana.chain) await as(w, "ana").mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    const more = [...ana.chain];
    const bad = (event: Parameters<typeof append>[3], signers = [signer(ana.master)]) => {
      const c = [...more];
      append(c, "user", "ana", event, signers);
      return c[c.length - 1]!;
    };
    for (const l of [bad({ type: "revoke_device", deviceId: "never" }), bad({ type: "add_device", deviceId: "ana-phone", signingKey: pub(ana.device) }, [signer(ana.master), signer(ana.device)]), bad({ type: "rotate_user_key", userKey: kemPub(ana.userKey), keyVersion: 5 })])
      await expect(as(w, "ana").mutation(w.api.chain.appendUser, { link: l }, GLOBAL)).rejects.toMatchObject({ code: "E2eeBadRequest", data: { what: "event" } });
    append(more, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)]);
    await as(w, "ana").mutation(w.api.chain.appendUser, { link: more[2] }, GLOBAL);
    append(more, "user", "ana", { type: "revoke_device", deviceId: "ana-phone" }, [signer(ana.master)]);
    await expect(as(w, "ana").mutation(w.api.chain.appendUser, { link: more[3] }, GLOBAL)).rejects.toMatchObject({ code: "E2eeBadRequest", data: { what: "event" } });
    await w.t.finishScheduled();
    expect((await relay(w, "users", GLOBAL)).size).toBeGreaterThan(0);
  });

  it("a reused jti is refused on append (the witness's set is global)", async () => {
    const w = await world();
    const m1 = generateSigningKeyPair("classic");
    const m2 = generateSigningKeyPair("classic");
    const key = kemPub(ktUser("x").userKey);
    const c1: Parameters<typeof append>[0] = [];
    const c2: Parameters<typeof append>[0] = [];
    append(c1, "user", "u1", { type: "init", masterKey: pub(m1), userKey: key, assertion: assertionFor("u1", 1, m1, { jti: "dup", at: w.t.now() }) }, [signer(m1)]);
    append(c2, "user", "u2", { type: "init", masterKey: pub(m2), userKey: key, assertion: assertionFor("u2", 1, m2, { jti: "dup", at: w.t.now() }) }, [signer(m2)]);
    await as(w, "u1").mutation(w.api.chain.appendUser, { link: c1[0] }, GLOBAL);
    await expect(as(w, "u2").mutation(w.api.chain.appendUser, { link: c2[0] }, GLOBAL)).rejects.toMatchObject({ code: "E2eeBadRequest", data: { what: "replay" } });
  });

  it("an org_init naming a creator key that is not the creator's is refused on append (probe creator (c))", async () => {
    const w = await world();
    const ana = ktUser("ana", w.t.now());
    for (const l of ana.chain) await as(w, "ana").mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    await w.t.finishScheduled();
    await w.t.syncReplicas();
    const fake = generateSigningKeyPair("classic");
    const root = generateSigningKeyPair("classic");
    const chain: Parameters<typeof append>[0] = [];
    append(chain, "org", "acme", { type: "org_init", orgId: "acme", orgRootKey: pub(root), creatorUserId: "ana", creatorMasterKey: pub(fake) }, [signer(root), signer(fake)]);
    await expect(as(w, "ana").mutation(w.api.chain.appendOrg, { link: chain[0] }, ORG)).rejects.toMatchObject({ code: "E2eeBadRequest", data: { what: "creator" } });
    const org = makeOrg("acme", ana);
    await as(w, "ana").mutation(w.api.chain.appendOrg, { link: org.chain[0] }, ORG);
  });

  it("with a witness, an org_init waits until the witness confirms its creator, then is published and admitted (probe creator (b))", async () => {
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const handler = witnessHttpHandler(w.witness, { base: "/v1", secret: SECRET });
    vi.stubGlobal("fetch", (u: string, init?: RequestInit) => handler(new Request(u, init)));
    const ana = ktUser("ana", w.t.now());
    for (const l of ana.chain) await as(w, "ana").mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    await w.t.syncReplicas();
    // The org is created in the same window: its batch may run before the directory's relay.
    const org = makeOrg("acme", ana);
    await as(w, "ana").mutation(w.api.chain.appendOrg, { link: org.chain[0] }, ORG);
    const orgJob = w.t.scheduled().find((j) => j.shard === "org:acme" && String((j as { fn?: string }).fn).endsWith("publish"))!;
    w.clock.now = w.t.now() + 5000;
    // The org log's relay first fetches the witness's policy (a batch publishes nothing before: SF3).
    const policyJob = w.t.scheduled().find((j) => j.shard === "org:acme" && String((j as { fn?: string }).fn).endsWith("submit"))!;
    await w.t.runScheduled(policyJob.id);
    await w.t.runScheduled(orgJob.id);
    const waiting = (await w.t.query(w.api.kt.status, { logId: "org:acme" }, ORG)) as { treeSize: number; waiting: { creatorUserId: string }[] };
    expect(waiting).toMatchObject({ treeSize: 0, waiting: [{ creatorUserId: "ana" }] });
    // The directory's batch and relay, then the confirmation (retried with backoff until the witness knows ana).
    for (let i = 0; i < 6; i++) {
      w.clock.now = w.t.now() + 60_000;
      await w.t.advance(30_000);
    }
    expect((await w.witness.highest("users"))?.treeSize).toBe(2);
    expect((await w.witness.highest("org:acme"))?.treeSize).toBe(1);
    expect(((await w.t.query(w.api.kt.status, { logId: "org:acme" }, ORG)) as { waiting: unknown[] }).waiting).toEqual([]);
  });

  it("the witness's policy is fetched before the first batch; the queue is read in arrival order, a generation's first link first", async () => {
    const w = await world({ witnessUrl: "https://witness.test/v1", env: { EMBER_KT_WITNESS_SECRET: SECRET } });
    const ana = ktUser("ana", w.t.now());
    await as(w, "ana").mutation(w.api.chain.appendUser, { link: ana.chain[0] }, GLOBAL);
    const jobs = w.t.scheduled().map((j) => [String((j as { fn?: string }).fn).split(":").pop(), j.args]);
    expect(jobs).toContainEqual(["submit", { logId: "users" }]);
    // Ten users mapped, then ten later links of theirs (prio 1), then a new user's init (prio 0): a batch reading
    // only 8 rows (shrink 6) still takes the init first.
    const b = await world();
    const us = Array.from({ length: 10 }, (_, i) => ktUser(`q${i}`, b.t.now()));
    for (const u of us) await as(b, u.id).mutation(b.api.chain.appendUser, { link: u.chain[0] }, GLOBAL);
    await b.t.finishScheduled();
    for (const u of us) await as(b, u.id).mutation(b.api.chain.appendUser, { link: u.chain[1] }, GLOBAL);
    await as(b, "late").mutation(b.api.chain.appendUser, { link: ktInitLink("late", b.t.now()) }, GLOBAL);
    const r = (await b.t.mutation(b.api.kt.publish, { logId: "users", shrink: 6 }, GLOBAL)) as { epochs: number; more: boolean };
    expect(r.epochs).toBeGreaterThan(0);
    expect(r.more).toBe(true);
    const late = (await b.t.query(b.api.kt.userProof, { userId: "late" }, GLOBAL)) as { entry: { latestSeq: number } | null };
    expect(late.entry?.latestSeq).toBe(1);
  });

  it("a batch at the smallest budget still maps (floor), and a full backlog drains", async () => {
    const w = await world();
    for (let i = 0; i < 600; i++) await as(w, `p${i}`).mutation(w.api.chain.appendUser, { link: ktInitLink(`p${i}`, w.t.now()) }, GLOBAL);
    const r = (await w.t.mutation(w.api.kt.publish, { logId: "users", shrink: 10 }, GLOBAL)) as { epochs: number; more: boolean };
    expect(r.epochs).toBeGreaterThan(0);
    expect(r.more).toBe(true);
    await w.t.finishScheduled();
    expect(((await w.t.query(w.api.kt.status, { logId: "users" }, GLOBAL)) as { pending: number }).pending).toBe(0);
  }, 60_000);

  it("long chains in one window: every submission reads within its bound (probe subreads, scaled down)", async () => {
    const w = await world();
    const L = 700;
    for (const id of ["s1", "s2"]) {
      const u = ktUser(id, w.t.now());
      const d = generateSigningKeyPair("classic");
      while (u.chain.length < L) {
        append(u.chain, "user", id, { type: "add_device", deviceId: `d${u.chain.length}`, signingKey: pub(d) }, [signer(u.master), signer(d)]);
        append(u.chain, "user", id, { type: "revoke_device", deviceId: `d${u.chain.length - 1}` }, [signer(u.master)]);
      }
      // The test clock is frozen between calls: advance it now and then (`_id`s are time-based).
      for (const [i, l] of u.chain.entries()) {
        if (i % 50 === 49) await w.t.advance(1);
        await as(w, id).mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
      }
    }
    await w.t.finishScheduled();
    const { reads } = await relay(w, "users", GLOBAL);
    // Each submission reads the links it carries (at most costPerSubmission) plus its epochs' rows: far from 16k.
    expect(reads.length).toBeGreaterThan(0);
    for (const n of reads) expect(n).toBeLessThan(KT_LIMITS.costPerSubmission + 1500);
    for (const id of ["s1", "s2"]) expect(((await w.t.query(w.api.kt.userProof, { userId: id }, GLOBAL)) as { entry: { latestSeq: number } }).entry.latestSeq).toBeGreaterThanOrEqual(L);
  }, 60_000);
});
