// The second security review of PR 3, server side: `e2eeComponent` over the real engine (`emberTest`). The server
// runs the client verifier's own org rules on every append (SF2: case by case, then a property test over random
// transitions), a reset needs the replaced generation's quorum or the install's veto window (SF3), user chains are
// capped (N-f), a link to another shard spends no access (N-g), and every page boundary keeps every row (Mira,
// CodeRabbit).
import { anyApi, componentsOf, defineApp, defineSchema, defineShard, defineTable, mutationGeneric, queryGeneric, v, type ApiFromModules } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { describe, expect, it } from "vitest";
import { E2ee, e2eeComponent, E2EE_COMPONENT_LIMITS, E2EE_MIN_RESET_DELAY_MS, type E2eeComponentApi, type E2eeConfig } from "../../src/component.ts";
import { generateHpkeKeyPair, generateSigningKeyPair, HPKE_CLASSIC, HPKE_PQ_HYBRID, randomBytes, type SigningKeyPair } from "../../src/crypto/index.ts";
import { createLinkGrant } from "../../src/grants.ts";
import { scopePublicKey, newScopeSecret } from "../../src/keys.ts";
import { linkRef, nextPosition, signingKeyId, signLink, signResetVeto, verifyOrgSigchain, verifyUserSigchain, type KemKey, type OrgEvent, type SignedLink, type UserEvent } from "../../src/sigchain.ts";
import { append, makeOrg, makeUser, memberKey, pub, signer, type TestOrg, type TestUser } from "../chains.ts";

const ORG = { shard: "org:acme" };
const GLOBAL = { shard: "global:main" };

function makeApp(config: NonNullable<E2eeConfig> = {}) {
  const app = defineApp().use(e2eeComponent, { config });
  const components = componentsOf(app) as unknown as { e2ee: E2eeComponentApi };
  const c = components.e2ee;
  const e2ee = new E2ee(c);
  const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: { plain: defineTable({ x: v.string() }) } });
  const modules = {
    chain: {
      appendOrg: mutationGeneric({ args: { link: v.any() }, handler: (ctx: any, x: any) => e2ee.appendOrgLink(ctx, x.link) }),
      veto: mutationGeneric({ args: {}, handler: (ctx: any) => e2ee.vetoOrgReset(ctx) }),
      vetoSigned: mutationGeneric({ args: { veto: v.any() }, handler: (ctx: any, x: any) => e2ee.vetoOrgReset(ctx, x.veto) }),
      pendingReset: queryGeneric({ args: {}, handler: (ctx: any) => e2ee.orgPendingReset(ctx) }),
      orgLinks: queryGeneric({ args: { fromSeq: v.optional(v.number()) }, handler: (ctx: any, x: any) => e2ee.orgLinks(ctx, x.fromSeq ? { fromSeq: x.fromSeq } : {}) }),
      state: queryGeneric({ args: {}, handler: (ctx: any) => ctx.runQuery(c.org.state, { orgId: e2ee.orgId(ctx) }) }),
      appendUser: mutationGeneric({ args: { link: v.any() }, handler: (ctx: any, x: any) => e2ee.appendUserLink(ctx, x.link) }),
      devices: queryGeneric({ args: { userId: v.string(), after: v.optional(v.string()), includeRevoked: v.optional(v.boolean()) }, handler: (ctx: any, x: any) => ctx.runQuery(c.directory.devices, x) }),
    },
    keys: {
      publish: mutationGeneric({ args: { boxes: v.any() }, handler: (ctx: any, x: any) => e2ee.publishKeyboxes(ctx, x.boxes) }),
      mine: queryGeneric({ args: { recipients: v.array(v.string()), after: v.optional(v.any()) }, handler: (ctx: any, x: any) => e2ee.myKeyboxes(ctx, { recipients: x.recipients, ...(x.after ? { after: x.after } : {}) }) }),
    },
    share: {
      link: mutationGeneric({ args: { gid: v.string() }, handler: (ctx: any, x: any) => e2ee.openLink(ctx, { gid: x.gid }) }),
      // Past the helper (which refuses a grant of another shard): what a buggy app function could store.
      rawCreate: mutationGeneric({ args: { grant: v.any(), kc: v.bytes() }, handler: (ctx: any, x: any) => ctx.runMutation(c.grants.create, { ...e2ee.actor(ctx), grant: x.grant, currentKc: x.kc }) }),
      rawLink: mutationGeneric({ args: { gid: v.string(), shard: v.string() }, handler: (ctx: any, x: any) => ctx.runMutation(c.grants.openLink, { orgId: "acme", gid: x.gid, shard: x.shard }) }),
    },
  };
  return { app, schema, modules, api: anyApi as unknown as ApiFromModules<typeof modules> };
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

async function world(config: NonNullable<E2eeConfig> = {}) {
  const w = makeApp(config);
  const t = emberTest({ schema: w.schema, modules: w.modules, app: w.app, replicas, now: Date.now() });
  await t.seedReplica("auth:organization", [{ id: "acme", name: "Acme" }], ORG);
  const roles: Record<string, string> = { ana: "owner", bob: "member", olga: "owner", carl: "admin", dora: "admin" };
  await t.seedReplica("auth:member", Object.entries(roles).map(([userId, role]) => ({ id: `m-${userId}`, userId, organizationId: "acme", role })), ORG);
  const ana = makeUser("ana");
  const org = makeOrg("acme", ana);
  const as = (user: string) => t.withIdentity({ subject: user });
  const appendOrg = (user: string, link: SignedLink) => as(user).mutation(w.api.chain.appendOrg, { link }, ORG) as Promise<{ chainGen: number; seq: number; pendingUntil?: number }>;
  await appendOrg("ana", org.chain[0]!);
  return { ...w, t, ana, org, as, appendOrg };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code + ":" + JSON.stringify((e as { data?: unknown }).data ?? null);
  }
  return "ok";
};
const verifies = (chain: readonly SignedLink[]) => {
  try {
    verifyOrgSigchain(chain, { orgId: "acme" });
    return "ok";
  } catch (e) {
    return (e as { code?: string }).code + ":" + (e as { data?: { reason?: string } }).data?.reason;
  }
};

describe("SF2: the server runs the client verifier's org rules on every append", () => {
  it("every link the reviewer got stored (server OK, client E2eeSigchainInvalid) is refused by both now", async () => {
    const w = await world();
    const { ana, org } = w;
    const bob = makeUser("bob");
    const carl = makeUser("carl");
    const hy = makeUser("hy", "pq-hybrid");
    const take = async (event: OrgEvent, by: SigningKeyPair = ana.master) => {
      const l = append(org.chain, "org", "acme", event, [signer(by)]);
      expect(await code(w.appendOrg("ana", l))).toBe("ok");
    };
    /** The candidate after the chain: the server refuses it with `what`, the client's verifier refuses it too. */
    const refused = async (event: OrgEvent, what: string, by: SigningKeyPair = ana.master) => {
      const candidate = append([...org.chain], "org", "acme", event, [signer(by)]);
      expect(await code(w.appendOrg("ana", candidate)), `${event.type} → ${what}`).toBe(`E2eeBadRequest:{"what":"${what}"}`);
      expect(verifies([...org.chain, candidate])).toMatch(/^E2eeSigchainInvalid:/);
    };
    await take(memberKey(ana));
    await take(memberKey(bob));
    const secret = newScopeSecret();
    await take({ type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(secret, "x25519", { orgId: "acme", chainGen: 1, scope: "org:acme", epoch: 1 }) });

    // add_admin of a user removed by remove_member. Decision: refused until they are a member again (add_member_key),
    // then add_admin is the honest way back (an admin removed only by remove_admin is re-added directly).
    await take({ type: "add_admin", userId: "bob", masterKey: pub(bob.master) });
    await take({ type: "remove_member", userId: "bob" });
    await refused({ type: "add_admin", userId: "bob", masterKey: pub(bob.master) }, "event");
    await take(memberKey(bob));
    await take({ type: "add_admin", userId: "bob", masterKey: pub(bob.master) });
    await take({ type: "add_admin", userId: "carl", masterKey: pub(carl.master) });
    await take({ type: "remove_admin", userId: "carl" });
    await take({ type: "add_admin", userId: "carl", masterKey: pub(carl.master) });
    // remove_member of someone who is no member (nor admin).
    await refused({ type: "remove_member", userId: "zed" }, "event");
    // add_member_key with a version that does not grow.
    await refused(memberKey(bob, 1), "event");
    await take(memberKey(bob, 2));
    // rotate_org_epoch + 2.
    await refused({ type: "rotate_org_epoch", epoch: 3, publicKey: { kem: "x25519", publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey } }, "event");
    // set_policy with adminRecovery and no key; with a module twice.
    const policy = { type: "set_policy" as const, enabled: true, modules: "all" as const, suite: "classic" as const, verificationMode: "tofu-alert" as const, adminRecovery: false };
    await refused({ ...policy, adminRecovery: true }, "event");
    await refused({ ...policy, modules: ["mail", "mail"] }, "event");
    // legacy_import of a scope (or an epoch) the chain never published.
    await refused({ type: "legacy_import", table: "messages", scope: "team:none", epoch: 1, root: randomBytes(32) }, "event");
    await refused({ type: "legacy_import", table: "messages", scope: "org:acme", epoch: 9, root: randomBytes(32) }, "event");
    await take({ type: "legacy_import", table: "messages", scope: "org:acme", epoch: 1, root: randomBytes(32) });
    // The org goes pq-hybrid: set_policy { classic, X25519 recovery key } is refused there, as is a classic signer.
    await take({ type: "add_admin", userId: "hy", masterKey: pub(hy.master) });
    await take({ ...policy, suite: "pq-hybrid" });
    const x25519 = { kem: "x25519" as const, publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey };
    await refused({ ...policy, adminRecovery: true, recoveryKey: x25519 }, "suite", hy.master);
    await refused({ ...policy, suite: "pq-hybrid", verificationMode: "strict" }, "suite", ana.master);
    await take({ ...policy, suite: "pq-hybrid", verificationMode: "strict" }, hy.master);
    // What the server stored is a chain the client verifies.
    const served = (await w.as("bob").query(w.api.chain.orgLinks, {}, ORG)) as { links: SignedLink[] };
    expect(served.links).toHaveLength(org.chain.length);
    expect(verifies(served.links)).toBe("ok");
  });

  it("property: over random transitions, the server takes a link exactly when the client's verifier does", async () => {
    // A seeded PRNG (mulberry32): the same transitions on every run.
    const prng = (seed: number) => () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const ids = ["ana", "u1", "u2", "u3", "zed"];
    const masters = new Map(ids.map((id) => [id, { classic: generateSigningKeyPair("classic"), pq: generateSigningKeyPair("pq-hybrid") }]));
    const kems: KemKey[] = [
      { kem: "x25519", publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey },
      { kem: "x-wing", publicKey: generateHpkeKeyPair(HPKE_PQ_HYBRID).publicKey },
    ];
    let agreed = 0;
    let taken = 0;
    const resets = { taken: 0, refused: 0 };
    for (const seed of [1, 2, 3]) {
      const w = await world();
      const rnd = prng(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
      const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
      // The creator's key in the pool is the one the org was made with.
      masters.get("ana")!.classic = w.ana.master;
      const chain: SignedLink[] = [...w.org.chain];
      const adminKeys = new Map<string, SigningKeyPair>([["ana", w.ana.master]]);
      // The pinned floor: a client that pinned the chain while it was pq-hybrid withholds (never refuses) the classic
      // links a signed downgrade lets in; the server takes them. When it reaches a link (not withheld), its verdict is
      // "refused" exactly when the client's is.
      let floorPin: ReturnType<typeof verifyOrgSigchain>["pin"] | undefined;
      for (let step = 0; step < 45; step++) {
        const verified = verifyOrgSigchain(chain, { orgId: "acme" });
        const state = verified.state;
        if (!floorPin && state.policy.suite === "pq-hybrid") floorPin = verified.pin;
        const epochOf = (scope: string) => state.scopes.get(scope)?.epoch ?? 0;
        const userId = pick(ids);
        const key = (id: string) => masters.get(id)![rnd() < 0.3 ? "pq" : "classic"];
        let newAdmin: SigningKeyPair | undefined;
        const events: (() => OrgEvent)[] = [
          () => ({
            type: "set_policy",
            enabled: rnd() < 0.8,
            modules: rnd() < 0.5 ? "all" : Array.from({ length: int(1, 3) }, () => pick(["a", "b", "c"])),
            suite: rnd() < 0.3 ? "pq-hybrid" : "classic",
            verificationMode: pick(["tofu-alert", "strict"] as const),
            adminRecovery: rnd() < 0.4,
            ...(rnd() < 0.5 ? { recoveryKey: pick(kems) } : {}),
          }),
          // Sometimes with ANOTHER user's key: two admin ids sharing one Master Identity Key (one vote in a reset).
          () => ((newAdmin = rnd() < 0.2 ? key(pick(ids)) : key(userId)), { type: "add_admin", userId, masterKey: pub(newAdmin) }),
          () => ({ type: "remove_admin", userId }),
          () => ({ type: "add_member_key", userId, userKey: pick(kems), keyVersion: int(0, 3), masterKey: pub(key(userId)) }),
          () => ({ type: "remove_member", userId }),
          () => ({ type: "rotate_org_epoch", epoch: Math.max(0, epochOf("org:acme") + int(-1, 2)), publicKey: pick(kems) }),
          () => ({ type: "create_scope", scope: pick(["t0", "t1", "org:acme", ""]), epoch: int(0, 2), corporate: rnd() < 0.5, publicKey: pick(kems) }),
          () => {
            const scope = pick(["t0", "t1", "org:acme"]);
            return { type: "rotate_scope_epoch", scope, epoch: Math.max(0, epochOf(scope) + int(-1, 2)), publicKey: pick(kems) };
          },
          () => ({ type: "legacy_import", table: "m", scope: pick(["t0", "org:acme", "nope"]), epoch: int(0, 3), root: randomBytes(32) }),
        ];
        const event = pick(events)();
        // Mostly an admin of the chain (with the key it was added with), sometimes the root, sometimes an outsider.
        const r = rnd();
        const by = r < 0.8 ? adminKeys.get(pick([...state.admins.keys()]))! : r < 0.9 ? w.org.root : key(pick(ids));
        const pos = nextPosition(linkRef(chain[chain.length - 1]!, "org"));
        // Now and then a second signer (an ordinary org link has exactly one): refused by both.
        const signers = rnd() < 0.06 ? [signer(by), signer(adminKeys.get(pick([...state.admins.keys()]))!)] : [signer(by)];
        const link = signLink({ chain: "org", entity: "acme", ...pos, time: step, event, signers });
        const server = await code(w.appendOrg("ana", link));
        const client = verifies([...chain, link]);
        if (floorPin) {
          let pinned: string;
          try {
            pinned = verifyOrgSigchain([...chain, link], { orgId: "acme", pin: floorPin }).withheldFrom !== undefined ? "withheld" : "ok";
          } catch {
            pinned = "refused";
          }
          // Withheld (the pin's floor hides a later head): neither a take nor a refusal to compare with the client's.
          if (pinned !== "withheld") expect(pinned === "refused", `pinned floor, seed ${seed} step ${step}: ${pinned} vs ${client}`).toBe(client !== "ok");
        }
        const at = `seed ${seed} step ${step} ${event.type}: server ${server}, client ${client}`;
        // Both verdicts explicitly: the client takes it and so does the server, or the client refuses it by a rule
        // and the server refuses it by the shared rule too (`E2eeBadRequest`), never for an unrelated reason.
        if (client === "ok") expect(server, at).toBe("ok");
        else {
          expect(client, at).toMatch(/^E2eeSigchainInvalid:/);
          expect(server, at).toMatch(/^E2eeBadRequest:/);
        }
        agreed++;
        if (server === "ok") {
          taken++;
          chain.push(link);
          if (event.type === "add_admin") adminKeys.set(event.userId, newAdmin!);
        }
      }
      const served = (await w.as("ana").query(w.api.chain.orgLinks, {}, ORG)) as { links: SignedLink[] };
      expect(verifies(served.links)).toBe("ok");
      // Resets against this generation: random approvers (admins, duplicate keys, outsiders, wrong keys, missing
      // signatures), by an owner who may or may not be an admin. The server takes one exactly when the client's
      // verifier, given the replaced generation (`previous`), finds its quorum; the first one taken ends the seed.
      const prev = verifyOrgSigchain(chain, { orgId: "acme" });
      const olga = generateSigningKeyPair("classic");
      for (let attempt = 0; attempt < 12; attempt++) {
        const admins = [...prev.state.admins.keys()];
        const creatorId = rnd() < 0.5 ? "ana" : "olga";
        const creatorKey = creatorId === "ana" ? w.ana.master : olga;
        const approvers = [...new Set(Array.from({ length: int(0, admins.length + 1) }, () => (rnd() < 0.1 ? "zed" : pick(admins))))].filter((a) => a !== creatorId);
        const root2 = generateSigningKeyPair("classic");
        const approverSigners = approvers.map((a) => signer(rnd() < 0.08 || !adminKeys.has(a) ? generateSigningKeyPair("classic") : adminKeys.get(a)!));
        // Sometimes only the root and the creator sign (2 signers for a reset that names approvers).
        const signers = [signer(root2), signer(creatorKey), ...(rnd() < 0.1 ? [] : approverSigners)];
        const reset = signLink({ chain: "org", entity: "acme", chainGen: 2, seq: 1, prevHash: null, time: attempt, event: { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root2), creatorUserId: creatorId, creatorMasterKey: pub(creatorKey), replaces: linkRef(chain[chain.length - 1]!, "org"), approvers }, signers });
        const server = await code(w.appendOrg(creatorId, reset));
        let client = "ok";
        try {
          verifyOrgSigchain([reset], { orgId: "acme", pin: prev.pin, acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(root2)), verifiedBy: "out-of-band" }, previous: chain });
        } catch (e) {
          client = `${(e as { code?: string }).code}:${(e as { data?: { reason?: string } }).data?.reason}`;
        }
        const at = `seed ${seed} reset ${attempt} (${approvers.join(",")} by ${creatorId}): server ${server}, client ${client}`;
        if (client === "ok") expect(server, at).toBe("ok");
        else {
          expect(client, at).toMatch(/^E2eeSigchainInvalid:/);
          expect(server, at).toMatch(/^E2ee(BadRequest|Forbidden):/);
        }
        if (server !== "ok") resets.refused++;
        else {
          resets.taken++;
          break;
        }
      }
    }
    // Both sides were exercised: links taken and links refused, resets taken and refused.
    expect(resets.taken).toBeGreaterThan(0);
    expect(resets.refused).toBeGreaterThan(3);
    expect(agreed).toBe(3 * 45);
    expect(taken).toBeGreaterThan(10);
    expect(agreed - taken).toBeGreaterThan(10);
    // ~4 s alone (each step re-verifies the whole chain, hybrid links included); minutes of headroom under a full
    // `bun run check`, where every workspace runs at once.
  }, 180_000);
});

describe("#195: the pinned pq-hybrid floor, client × server", () => {
  it("after a signed pq-hybrid → classic, the server takes a classic link; a client pinned before withholds it (never refuses it), an unpinned one takes it", async () => {
    const w = await world();
    const hy = makeUser("hy", "pq-hybrid");
    const policy = { type: "set_policy" as const, enabled: true, modules: "all" as const, verificationMode: "tofu-alert" as const, adminRecovery: false };
    expect(await code(w.appendOrg("ana", append(w.org.chain, "org", "acme", { type: "add_admin", userId: "hy", masterKey: pub(hy.master) }, [signer(w.ana.master)])))).toBe("ok");
    expect(await code(w.appendOrg("ana", append(w.org.chain, "org", "acme", { ...policy, suite: "pq-hybrid" }, [signer(w.ana.master)])))).toBe("ok");
    const pin = verifyOrgSigchain(w.org.chain, { orgId: "acme" }).pin;
    // Under pq-hybrid a classic signer is refused by both sides.
    const early = append([...w.org.chain], "org", "acme", memberKey(w.ana), [signer(w.ana.master)]);
    expect(await code(w.appendOrg("ana", early))).toBe('E2eeBadRequest:{"what":"suite"}');
    expect(() => verifyOrgSigchain([...w.org.chain, early], { orgId: "acme", pin })).toThrow(expect.objectContaining({ data: expect.objectContaining({ reason: "suite" }) }));
    expect(await code(w.appendOrg("ana", append(w.org.chain, "org", "acme", { ...policy, suite: "classic" }, [signer(hy.master)])))).toBe("ok");
    const classic = append(w.org.chain, "org", "acme", memberKey(w.ana), [signer(w.ana.master)]);
    expect(await code(w.appendOrg("ana", classic))).toBe("ok");
    expect(verifies(w.org.chain)).toBe("ok");
    const pinned = verifyOrgSigchain(w.org.chain, { orgId: "acme", pin });
    expect(pinned.status).toBe("policyChanged");
    expect(pinned.withheldFrom).toBe(linkRef(classic, "org").seq);
  });
});

describe("#195: user chains, client × server", () => {
  it("property: over random user links, the server's append takes a link exactly when verifyUserSigchain does", async () => {
    const prng = (seed: number) => () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    let taken = 0;
    let refused = 0;
    for (const seed of [11, 12, 13]) {
      const w = await world();
      const rnd = prng(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
      const id = `u${seed}`;
      const u = makeUser(id, rnd() < 0.3 ? "pq-hybrid" : "classic");
      const asU = w.as(id);
      for (const l of u.chain) expect(await code(asU.mutation(w.api.chain.appendUser, { link: l }, GLOBAL))).toBe("ok");
      const chain = [...u.chain];
      let master = u.master;
      const devices = new Map<string, SigningKeyPair>([[`${id}-phone`, u.device]]);
      const kem = (suite: string) => ({ kem: suite === "pq-hybrid" ? ("x-wing" as const) : ("x25519" as const), publicKey: generateHpkeKeyPair(suite === "pq-hybrid" ? HPKE_PQ_HYBRID : HPKE_CLASSIC).publicKey });
      for (let step = 0; step < 30; step++) {
        const st = verifyUserSigchain(chain, { verificationMode: "tofu-alert", userId: id }).state;
        const suite = st.masterKey.suite;
        const deviceIds = [...devices.keys(), "ghost"];
        let next: { key?: SigningKeyPair; device?: [string, SigningKeyPair] } = {};
        const steps: (() => { event: UserEvent; signers: SigningKeyPair[] })[] = [
          () => {
            const d = generateSigningKeyPair(rnd() < 0.2 ? (suite === "pq-hybrid" ? "classic" : "pq-hybrid") : suite);
            const deviceId = rnd() < 0.2 ? pick(deviceIds) : `d${step}`;
            next = { device: [deviceId, d] };
            // Sometimes without the device's proof of possession, or signed by an old device instead of the master.
            const phone = devices.get(`${id}-phone`);
            const signers = rnd() < 0.15 ? [master] : rnd() < 0.1 && phone ? [phone, d] : [master, d];
            return { event: { type: "add_device", deviceId, signingKey: pub(d) }, signers };
          },
          () => ({ event: { type: "revoke_device", deviceId: pick(deviceIds) }, signers: [rnd() < 0.15 ? generateSigningKeyPair(suite) : master] }),
          () => ({ event: { type: "rotate_user_key", userKey: kem(rnd() < 0.2 ? "classic" : suite), keyVersion: st.userKeyVersion + pick([0, 1, 1, 1, 2]) }, signers: [master] }),
          () => {
            const k = generateSigningKeyPair(rnd() < 0.8 ? "pq-hybrid" : "classic");
            next = { key: k };
            return { event: { type: "upgrade_pq", masterKey: pub(k), userKey: kem(rnd() < 0.8 ? "pq-hybrid" : "classic"), keyVersion: st.userKeyVersion + pick([1, 1, 2]) }, signers: rnd() < 0.1 ? [master] : [master, k] };
          },
        ];
        const { event, signers } = pick(steps)();
        const link = signLink({ chain: "user", entity: id, ...nextPosition(linkRef(chain[chain.length - 1]!, "user")), time: step, event, signers: signers.map(signer) });
        const server = await code(asU.mutation(w.api.chain.appendUser, { link }, GLOBAL));
        let client = "ok";
        try {
          verifyUserSigchain([...chain, link], { verificationMode: "tofu-alert", userId: id });
        } catch (e) {
          client = `${(e as { code?: string }).code}:${(e as { data?: { reason?: string } }).data?.reason}`;
        }
        const at = `seed ${seed} step ${step} ${event.type}: server ${server}, client ${client}`;
        if (client === "ok") expect(server, at).toBe("ok");
        else {
          expect(client, at).toMatch(/^E2eeSigchainInvalid:/);
          expect(server, at).toMatch(/^E2eeBadRequest:/);
        }
        if (server === "ok") {
          taken++;
          chain.push(link);
          if (event.type === "upgrade_pq") master = next.key!;
          if (event.type === "add_device") devices.set(next.device![0], next.device![1]);
          if (event.type === "revoke_device") devices.delete(event.deviceId);
        } else refused++;
      }
    }
    expect(taken).toBeGreaterThan(10);
    expect(refused).toBeGreaterThan(10);
  }, 120_000);
});

/** ana (creator), carl and dora as chain admins: a quorum is 2 of 3. */
async function threeAdmins(config: NonNullable<E2eeConfig> = {}) {
  const w = await world(config);
  const carl = makeUser("carl");
  const dora = makeUser("dora");
  for (const u of [carl, dora]) expect(await code(w.appendOrg("ana", append(w.org.chain, "org", "acme", { type: "add_admin", userId: u.id, masterKey: pub(u.master) }, [signer(w.ana.master)])))).toBe("ok");
  const resetBy = (creator: TestUser, approvers: TestUser[], o: { forgeSig?: boolean; root?: SigningKeyPair } = {}) => {
    const root2 = o.root ?? generateSigningKeyPair("classic");
    const head = w.org.chain[w.org.chain.length - 1]!;
    const signers = [signer(root2), signer(creator.master), ...approvers.map((a) => signer(o.forgeSig ? generateSigningKeyPair("classic") : a.master))];
    const link = signLink({ chain: "org", entity: "acme", chainGen: 2, seq: 1, prevHash: null, time: 1, event: { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root2), creatorUserId: creator.id, creatorMasterKey: pub(creator.master), replaces: linkRef(head, "org"), approvers: approvers.map((a) => a.id) }, signers });
    return { link, root2 };
  };
  return { ...w, carl, dora, resetBy };
}

describe("SF3: an org reset needs a strict majority of the replaced generation's admins", () => {
  it("olga, a Better Auth owner without any chain key, cannot reset; with two of three admins she can, and clients verify that quorum", async () => {
    const w = await threeAdmins();
    const olga = makeUser("olga");
    expect(await code(w.appendOrg("olga", w.resetBy(olga, []).link))).toBe('E2eeForbidden:{"reason":"quorum"}');
    expect(await code(w.appendOrg("olga", w.resetBy(olga, [w.carl]).link))).toBe('E2eeForbidden:{"reason":"quorum"}');
    // The creator counts when they are an admin there with the same key: ana alone is 1 of 3.
    expect(await code(w.appendOrg("ana", w.resetBy(w.ana, []).link))).toBe('E2eeForbidden:{"reason":"quorum"}');
    // A named approver who did not sign, or who is no admin, is refused before any quorum.
    expect(await code(w.appendOrg("olga", w.resetBy(olga, [w.carl, w.dora], { forgeSig: true }).link))).toBe('E2eeBadRequest:{"what":"signature"}');
    expect(await code(w.appendOrg("olga", w.resetBy(olga, [w.carl, makeUser("mallory")]).link))).toBe('E2eeBadRequest:{"what":"approvers"}');
    expect((await w.as("ana").query(w.api.chain.state, {}, ORG)).head.chainGen).toBe(1);
    // carl and dora co-sign: 2 of 3, taken.
    const { link, root2 } = w.resetBy(olga, [w.carl, w.dora]);
    expect(await w.appendOrg("olga", link)).toMatchObject({ chainGen: 2, seq: 1 });
    const pin = verifyOrgSigchain(w.org.chain, { orgId: "acme" }).pin;
    const accept = { chainGen: 2, rootKeyId: signingKeyId(pub(root2)), verifiedBy: "user-confirmation" as const };
    expect(verifyOrgSigchain([link], { orgId: "acme", pin, acceptReset: accept, previous: w.org.chain }).state.creatorUserId).toBe("olga");
    // ana + carl (2 of 3) on another server: taken too.
    const v = await threeAdmins();
    expect(await v.appendOrg("ana", v.resetBy(v.ana, [v.carl]).link)).toMatchObject({ chainGen: 2 });
  });

  it("the way out when every key is lost (orgResetWithoutQuorum): held for the veto window, vetoed by a chain admin or any signed link, then taken", async () => {
    const delayMs = E2EE_MIN_RESET_DELAY_MS;
    // A window under the minimum (1 hour), 0 included, leaves the valve off: refused like without it.
    for (const short of [0, E2EE_MIN_RESET_DELAY_MS - 1]) {
      const z = await threeAdmins({ orgResetWithoutQuorum: { delayMs: short } });
      expect(await code(z.appendOrg("olga", z.resetBy(makeUser("olga"), []).link))).toBe('E2eeForbidden:{"reason":"quorum"}');
    }
    // Off by default (above); on, a reset without quorum waits instead.
    const w = await threeAdmins({ orgResetWithoutQuorum: { delayMs } });
    const olga = makeUser("olga");
    const first = w.resetBy(olga, []);
    const held = await w.appendOrg("olga", first.link);
    expect(held.pendingUntil).toBe(w.t.now() + delayMs);
    const state = async () => (await w.as("ana").query(w.api.chain.state, {}, ORG)) as { head: { chainGen: number; seq: number }; pendingReset: { by: string; notBefore: number } | null };
    expect((await state()).pendingReset).toMatchObject({ by: "olga", notBefore: held.pendingUntil });
    expect((await state()).head.chainGen).toBe(1);
    // Appended again too early: still held. Another reset while one waits: a conflict.
    expect((await w.appendOrg("olga", first.link)).pendingUntil).toBe(held.pendingUntil);
    expect(await code(w.appendOrg("olga", w.resetBy(olga, []).link))).toBe('E2eeConflict:{"what":"reset"}');
    // bob is no admin; carl (Better Auth admin and chain admin) vetoes.
    expect(await code(w.as("bob").mutation(w.api.chain.veto, {}, ORG))).toBe('E2eeForbidden:{"reason":"role"}');
    expect(await w.as("carl").mutation(w.api.chain.veto, {}, ORG)).toBe(true);
    expect((await state()).pendingReset).toBeNull();
    // Held again; an admin who still has a key signs any link: the reset is dropped.
    await w.appendOrg("olga", w.resetBy(olga, []).link);
    expect(await code(w.appendOrg("ana", append(w.org.chain, "org", "acme", memberKey(w.ana), [signer(w.ana.master)])))).toBe("ok");
    expect((await state()).pendingReset).toBeNull();
    // Nobody vetoes this time: after the window the same link is taken.
    const last = w.resetBy(olga, []);
    await w.appendOrg("olga", last.link);
    await w.t.advance(delayMs - 1);
    expect((await w.appendOrg("olga", last.link)).pendingUntil).toBeDefined();
    await w.t.advance(1);
    expect(await w.appendOrg("olga", last.link)).toEqual({ chainGen: 2, seq: 1, hash: linkRef(last.link, "org").hash });
    expect((await state()).pendingReset).toBeNull();
    // Clients take it only through acceptReset: with the previous generation, its missing quorum is refused.
    const pin = verifyOrgSigchain(w.org.chain, { orgId: "acme" }).pin;
    const accept = { chainGen: 2, rootKeyId: signingKeyId(pub(last.root2)), verifiedBy: "user-confirmation" as const };
    expect(verifyOrgSigchain([last.link], { orgId: "acme", pin, acceptReset: accept }).chainGen).toBe(2);
    expect(() => verifyOrgSigchain([last.link], { orgId: "acme", pin, acceptReset: accept, previous: w.org.chain })).toThrow(expect.objectContaining({ code: "E2eeSigchainInvalid", data: expect.objectContaining({ reason: "quorum" }) }));
  });
});

describe("#195: the veto window does not depend on Better Auth (signed veto, chain admins cancel)", () => {
  const delayMs = E2EE_MIN_RESET_DELAY_MS;
  type Pending = { orgId: string; chainGen: number; hash: Uint8Array; by: string; notBefore: number } | null;

  it("an owner demotes / removes every chain admin in Better Auth: a SIGNED veto still lands, and the vetoed link is refused for good", async () => {
    const w = await threeAdmins({ orgResetWithoutQuorum: { delayMs } });
    const olga = makeUser("olga");
    const first = w.resetBy(olga, []);
    expect((await w.appendOrg("olga", first.link)).pendingUntil).toBe(w.t.now() + delayMs);
    // Olga (owner) demotes carl and removes dora from the org in Better Auth: the role-gated veto is gone for them.
    await w.t.seedReplica("auth:member", [{ id: "m-carl", userId: "carl", organizationId: "acme", role: "member" }, { id: "m-dora", delete: true }], ORG);
    expect(await code(w.as("carl").mutation(w.api.chain.veto, {}, ORG))).toBe('E2eeForbidden:{"reason":"role"}');
    expect(await code(w.as("dora").mutation(w.api.chain.veto, {}, ORG))).toBe('E2eeForbidden:{"reason":"member"}');
    // A demoted chain admin still reads what to veto (no admin role needed): the held reset's hash and generation.
    const pending = (await w.as("dora").query(w.api.chain.pendingReset, {}, ORG)) as Pending;
    expect(pending).toMatchObject({ orgId: "acme", chainGen: 1, by: "olga" });
    expect(pending!.hash).toEqual(linkRef(first.link, "org").hash);
    const veto = (k: SigningKeyPair, o: { orgId?: string; chainGen?: number; resetHash?: Uint8Array } = {}) =>
      signResetVeto({ orgId: o.orgId ?? "acme", chainGen: o.chainGen ?? 1, resetHash: o.resetHash ?? pending!.hash, time: w.t.now(), signer: signer(k) });
    const vetoAs = (user: string | null, x: unknown) => (user ? w.as(user) : w.t).mutation(w.api.chain.vetoSigned, { veto: x }, ORG);
    // Refused: another org, another reset, another generation, a key the chain does not authorize, a forged signature.
    expect(await code(vetoAs("dora", veto(w.dora.master, { orgId: "globex" })))).toBe('E2eeBadRequest:{"what":"entity"}');
    expect(await code(vetoAs("dora", veto(w.dora.master, { resetHash: randomBytes(32) })))).toBe('E2eeBadRequest:{"what":"linkage"}');
    expect(await code(vetoAs("dora", veto(w.dora.master, { chainGen: 2 })))).toBe('E2eeBadRequest:{"what":"linkage"}');
    expect(await code(vetoAs("olga", veto(olga.master)))).toBe('E2eeBadRequest:{"what":"signature"}');
    expect(await code(vetoAs("bob", veto(makeUser("bob").master)))).toBe('E2eeBadRequest:{"what":"signature"}');
    const forged = veto(w.dora.master);
    forged.sig[0]! ^= 1;
    expect(await code(vetoAs("dora", forged))).toBe('E2eeBadRequest:{"what":"signature"}');
    expect(await code(vetoAs("dora", { body: randomBytes(64), sig: forged.sig }))).toBe('E2eeBadRequest:{"what":"format"}');
    expect(((await w.as("ana").query(w.api.chain.state, {}, ORG)) as { pendingReset: unknown }).pendingReset).not.toBeNull();
    // dora's real veto, relayed by anyone (the signature is the authorization): the reset is dropped.
    expect(await vetoAs(null, veto(w.dora.master))).toBe(true);
    expect(((await w.as("ana").query(w.api.chain.state, {}, ORG)) as { pendingReset: unknown }).pendingReset).toBeNull();
    expect(await w.as("dora").query(w.api.chain.pendingReset, {}, ORG)).toBeNull();
    expect(await vetoAs(null, veto(w.dora.master))).toBe(false);
    // The same reset link again: refused for good, before and after a window would have passed (no fresh window).
    expect(await code(w.appendOrg("olga", first.link))).toBe('E2eeForbidden:{"reason":"vetoed"}');
    await w.t.advance(2 * delayMs);
    expect(await code(w.appendOrg("olga", first.link))).toBe('E2eeForbidden:{"reason":"vetoed"}');
    expect(((await w.as("ana").query(w.api.chain.state, {}, ORG)) as { head: { chainGen: number } }).head.chainGen).toBe(1);
    // The root key vetoes too (an org whose admins lost their keys but kept the root's).
    const second = w.resetBy(olga, []);
    await w.appendOrg("olga", second.link);
    const p2 = (await w.as("carl").query(w.api.chain.pendingReset, {}, ORG)) as Pending;
    expect(await vetoAs("carl", signResetVeto({ orgId: "acme", chainGen: 1, resetHash: p2!.hash, time: 1, signer: signer(w.org.root) }))).toBe(true);
    expect(await code(w.appendOrg("olga", second.link))).toBe('E2eeForbidden:{"reason":"vetoed"}');
  });

  it("a demoted (or removed) chain admin cancels the held reset with a link signed by their own key; nobody else bypasses the role", async () => {
    const w = await threeAdmins({ orgResetWithoutQuorum: { delayMs } });
    const olga = makeUser("olga");
    const held = w.resetBy(olga, []);
    await w.appendOrg("olga", held.link);
    await w.t.seedReplica("auth:member", [{ id: "m-carl", userId: "carl", organizationId: "acme", role: "member" }, { id: "m-dora", delete: true }], ORG);
    const state = async () => (await w.as("ana").query(w.api.chain.state, {}, ORG)) as { head: { seq: number }; pendingReset: unknown };
    const seq0 = (await state()).head.seq;
    const candidate = (by: SigningKeyPair) => append([...w.org.chain], "org", "acme", memberKey(w.carl), [signer(by)]);
    // Not a chain admin (bob, a Better Auth member) and not the relayer's own key (carl relaying ana's link): the
    // Better Auth role applies as before.
    expect(await code(w.appendOrg("bob", candidate(makeUser("bob").master)))).toBe('E2eeForbidden:{"reason":"role"}');
    expect(await code(w.appendOrg("carl", candidate(w.ana.master)))).toBe('E2eeForbidden:{"reason":"role"}');
    // carl's own key, a broken signature: refused by the shared rules (the bypass never skips verification).
    const broken = candidate(w.carl.master);
    broken.sigs[0]![5]! ^= 1;
    expect(await code(w.appendOrg("carl", broken))).toBe('E2eeBadRequest:{"what":"signature"}');
    // Only his OWN member key passes without the role: nothing that changes anyone's authority (policy, admins, other
    // members, epochs) does, even signed by his own chain-admin key (#206 review: the base's role gate stays).
    const sec = newScopeSecret();
    const others: OrgEvent[] = [
      { type: "set_policy", enabled: false, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: true },
      { type: "add_admin", userId: "mallory", masterKey: pub(makeUser("mallory").master) },
      { type: "remove_admin", userId: "ana" },
      memberKey(w.dora),
      { type: "remove_member", userId: "ana" },
      { type: "rotate_org_epoch", epoch: 9, publicKey: scopePublicKey(sec, "x25519", { orgId: "acme", chainGen: 1, scope: "org:acme", epoch: 9 }) },
    ];
    for (const ev of others) expect(await code(w.appendOrg("carl", append([...w.org.chain], "org", "acme", ev, [signer(w.carl.master)]))), ev.type).toBe('E2eeForbidden:{"reason":"role"}');
    expect((await state()).pendingReset).not.toBeNull();
    // carl (demoted) signs with his own key: taken, the held reset is cancelled.
    expect(await w.appendOrg("carl", append(w.org.chain, "org", "acme", memberKey(w.carl), [signer(w.carl.master)]))).toMatchObject({ seq: seq0 + 1 });
    expect((await state()).pendingReset).toBeNull();
    // With no reset held, the role gate is back: carl (member in Better Auth) can no longer append.
    expect(await code(w.appendOrg("carl", candidate(w.carl.master)))).toBe('E2eeForbidden:{"reason":"role"}');
    // dora, removed from the org in Better Auth, cancels the next held reset the same way.
    await w.appendOrg("olga", w.resetBy(olga, []).link);
    expect(await w.appendOrg("dora", append(w.org.chain, "org", "acme", memberKey(w.dora), [signer(w.dora.master)]))).toMatchObject({ seq: seq0 + 2 });
    expect((await state()).pendingReset).toBeNull();
    // A member the chain removed is never re-admitted that way: ana (owner) signs carl's removal, then a reset is held.
    expect(await code(w.appendOrg("ana", append(w.org.chain, "org", "acme", { type: "remove_member", userId: "carl" }, [signer(w.ana.master)])))).toBe("ok");
    await w.appendOrg("olga", w.resetBy(olga, []).link);
    expect(await code(w.appendOrg("carl", append([...w.org.chain], "org", "acme", memberKey(w.carl, 2), [signer(w.carl.master)])))).toBe('E2eeForbidden:{"reason":"role"}');
    expect((await state()).pendingReset).not.toBeNull();
    // What the server stored is a chain the client verifies.
    expect(verifies(w.org.chain)).toBe("ok");
  });
});

describe("#195: the org chain is capped per generation (limits.orgLinks)", () => {
  it("refuses the link past the cap, with or without Key Transparency; a reset opens a new generation", async () => {
    expect(E2EE_COMPONENT_LIMITS.orgLinks).toBe(8192);
    const w = await threeAdmins({ limits: { orgLinks: 4 } });
    // org_init + 2 add_admin = 3 links; the 4th is the last one taken.
    expect(await code(w.appendOrg("ana", append(w.org.chain, "org", "acme", memberKey(w.ana), [signer(w.ana.master)])))).toBe("ok");
    expect(await code(w.appendOrg("ana", append([...w.org.chain], "org", "acme", memberKey(w.carl), [signer(w.ana.master)])))).toBe('E2eeBadRequest:{"what":"links"}');
    // A reset with its quorum starts generation 2 at seq 1.
    const { link } = w.resetBy(w.ana, [w.carl]);
    expect(await w.appendOrg("ana", link)).toMatchObject({ chainGen: 2, seq: 1 });
  });

  it("at the cap, a reset held without quorum is cancelled by the SIGNED veto (a cancelling link would be past the cap)", async () => {
    // org_init + 2 add_admin = 3 links: the generation is full.
    const w = await threeAdmins({ limits: { orgLinks: 3 }, orgResetWithoutQuorum: { delayMs: E2EE_MIN_RESET_DELAY_MS } });
    const olga = makeUser("olga");
    const held = w.resetBy(olga, []);
    expect((await w.appendOrg("olga", held.link)).pendingUntil).toBeDefined();
    // The cap holds for a cancelling link too (else reset + cancel, again and again, would grow the chain past it).
    expect(await code(w.appendOrg("carl", append([...w.org.chain], "org", "acme", memberKey(w.carl), [signer(w.carl.master)])))).toBe('E2eeBadRequest:{"what":"links"}');
    const pending = (await w.as("carl").query(w.api.chain.pendingReset, {}, ORG)) as { hash: Uint8Array } | null;
    expect(pending).not.toBeNull();
    // The veto stores no link: a chain admin's signature cancels the reset whatever the chain's length.
    const veto = signResetVeto({ orgId: "acme", chainGen: 1, resetHash: pending!.hash, time: w.t.now(), signer: signer(w.carl.master) });
    expect(await w.t.mutation(w.api.chain.vetoSigned, { veto }, ORG)).toBe(true);
    expect(((await w.as("ana").query(w.api.chain.state, {}, ORG)) as { pendingReset: unknown }).pendingReset).toBeNull();
    expect(await code(w.appendOrg("olga", held.link))).toBe('E2eeForbidden:{"reason":"vetoed"}');
  });
});

describe("N-f: caps on user chains and link sizes", () => {
  it("limits.userLinks (every generation counted) and limits.linkBody refuse, never truncate", async () => {
    const w = await world({ limits: { userLinks: 3, linkBody: 1024 } });
    const ana = makeUser("ana2");
    const asAna = w.t.withIdentity({ subject: "ana2" });
    for (const l of ana.chain) await asAna.mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    const big = append([...ana.chain], "user", "ana2", { type: "add_device", deviceId: "d", signingKey: pub(generateSigningKeyPair("classic")), name: "x".repeat(2000) }, [signer(ana.master), signer(generateSigningKeyPair("classic"))]);
    expect(await code(asAna.mutation(w.api.chain.appendUser, { link: big }, GLOBAL))).toBe('E2eeBadRequest:{"what":"size"}');
    await asAna.mutation(w.api.chain.appendUser, { link: append(ana.chain, "user", "ana2", { type: "revoke_device", deviceId: "ana2-phone" }, [signer(ana.master)]) }, GLOBAL);
    const fourth = append([...ana.chain], "user", "ana2", { type: "rotate_user_key", userKey: { kem: "x25519", publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey }, keyVersion: 2 }, [signer(ana.master)]);
    expect(await code(asAna.mutation(w.api.chain.appendUser, { link: fourth }, GLOBAL))).toBe('E2eeBadRequest:{"what":"links"}');
    // Org links have the body cap too.
    const policy = append([...w.org.chain], "org", "acme", { type: "set_policy", enabled: true, modules: Array.from({ length: 200 }, (_, i) => `module-${i}`), suite: "classic", verificationMode: "tofu-alert", adminRecovery: false }, [signer(w.ana.master)]);
    expect(await code(w.appendOrg("ana", policy))).toBe('E2eeBadRequest:{"what":"size"}');
    expect(E2EE_COMPONENT_LIMITS).toMatchObject({ userLinks: 4096, linkBody: 16384 });
  });
});

describe("N-g: a link to an item of another shard spends no access", () => {
  it("the shard is checked before the access is counted", async () => {
    const w = await world();
    await w.appendOrg("ana", append(w.org.chain, "org", "acme", memberKey(w.ana), [signer(w.ana.master)]));
    const verifiedOrg = verifyOrgSigchain(w.org.chain, { orgId: "acme" });
    const kc = randomBytes(32);
    const l = await createLinkGrant({ org: "acme", item: { shard: "org:other", table: "messages", docId: "m1" }, kc, dek: randomBytes(32), grantor: { userId: "ana", signer: signer(w.ana.master) }, now: 1, verifiedOrg, maxAccesses: 5 });
    await w.as("ana").mutation(w.api.share.rawCreate, { grant: l.grant, kc }, ORG);
    expect(await code(w.t.mutation(w.api.share.link, { gid: l.gid }, ORG))).toBe('E2eeGrantUnavailable:{"reason":"shard"}');
    expect(await code(w.t.mutation(w.api.share.link, { gid: l.gid }, ORG))).toBe('E2eeGrantUnavailable:{"reason":"shard"}');
    // Served where its item lives, the first access is the first one counted.
    expect(await w.t.mutation(w.api.share.rawLink, { gid: l.gid, shard: "org:other" }, ORG)).toMatchObject({ accesses: 1, maxAccesses: 5 });
  });
});

describe("pages: no row lost or repeated at a boundary", () => {
  it("Mira: keyboxes with N = limit, limit + 1 and 2·limit + 1, alone and across recipients; repeated recipients refused", async () => {
    const w = await world();
    const limit = E2EE_COMPONENT_LIMITS.keyboxesPerPage;
    const max = 2 * limit + 1;
    // The chain announces org:acme epochs 1..max (each keybox's epoch must be one of the current generation).
    const publicKey = { kem: "x25519" as const, publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey };
    await w.appendOrg("ana", append(w.org.chain, "org", "acme", memberKey(w.ana), [signer(w.ana.master)]));
    for (let epoch = 1; epoch <= max; epoch++) await w.appendOrg("ana", append(w.org.chain, "org", "acme", { type: "rotate_org_epoch", epoch, publicKey }, [signer(w.ana.master)]));
    const counts: Record<string, number> = { "org:1": limit, "org:2": limit + 1, "org:3": max };
    for (const [recipient, n] of Object.entries(counts)) {
      const boxes = Array.from({ length: n }, (_, i) => ({ chainGen: 1, scope: "org:acme", epoch: i + 1, recipient, wrapped: Uint8Array.of(i % 256, (i >> 8) % 256) }));
      for (let i = 0; i < boxes.length; i += E2EE_COMPONENT_LIMITS.keyboxesPerPublish) await w.as("ana").mutation(w.api.keys.publish, { boxes: boxes.slice(i, i + E2EE_COMPONENT_LIMITS.keyboxesPerPublish) }, ORG);
    }
    const all = async (recipients: string[]) => {
      const got: string[] = [];
      let after: unknown;
      for (let pages = 0; pages < 20; pages++) {
        const page = (await w.as("bob").query(w.api.keys.mine, { recipients, ...(after ? { after } : {}) }, ORG)) as { boxes: { recipient: string; epoch: number }[]; next: unknown };
        expect(page.boxes.length).toBeLessThanOrEqual(limit);
        got.push(...page.boxes.map((b) => `${b.recipient}#${b.epoch}`));
        if (page.next === null) return got;
        after = page.next;
      }
      throw new Error("pages never end");
    };
    for (const recipients of [["org:1"], ["org:2"], ["org:3"], ["org:1", "org:2"], ["org:2", "org:1", "org:3"]]) {
      const got = await all(recipients);
      const want = recipients.flatMap((r) => Array.from({ length: counts[r]! }, (_, i) => `${r}#${i + 1}`).sort());
      expect(new Set(got).size, recipients.join(",")).toBe(got.length);
      expect([...got].sort(), recipients.join(",")).toEqual([...want].sort());
    }
    expect(await code(w.as("bob").query(w.api.keys.mine, { recipients: ["org:3", "org:3"] }, ORG))).toBe('E2eeBadRequest:{"what":"recipients"}');
  });

  it("CodeRabbit: devices are paged, and active ones are never hidden behind revoked rows", async () => {
    const w = await world();
    const u = makeUser("dev");
    const as = w.t.withIdentity({ subject: "dev" });
    for (const l of u.chain) await as.mutation(w.api.chain.appendUser, { link: l }, GLOBAL);
    const limit = E2EE_COMPONENT_LIMITS.devicesPerPage;
    // `dev-phone` (from makeUser) plus `a000`..: the first `limit` rows in deviceId order are revoked, the last is active.
    for (let i = 0; i < limit; i++) {
      const device = generateSigningKeyPair("classic");
      const id = `a${String(i).padStart(3, "0")}`;
      await as.mutation(w.api.chain.appendUser, { link: append(u.chain, "user", "dev", { type: "add_device", deviceId: id, signingKey: pub(device) }, [signer(u.master), signer(device)]) }, GLOBAL);
      await as.mutation(w.api.chain.appendUser, { link: append(u.chain, "user", "dev", { type: "revoke_device", deviceId: id }, [signer(u.master)]) }, GLOBAL);
    }
    const pages = async (includeRevoked: boolean) => {
      const out: { deviceId: string; revoked: boolean }[] = [];
      let after: string | undefined;
      for (;;) {
        const p = (await w.t.query(w.api.chain.devices, { userId: "dev", ...(after ? { after } : {}), includeRevoked }, GLOBAL)) as { devices: { deviceId: string; revoked: boolean }[]; next: string | null };
        out.push(...p.devices);
        if (p.next === null) return out;
        after = p.next;
      }
    };
    expect((await w.t.query(w.api.chain.devices, { userId: "dev" }, GLOBAL)).devices).toEqual([]);
    expect((await pages(false)).map((d) => d.deviceId)).toEqual(["dev-phone"]);
    expect(await pages(true)).toHaveLength(limit + 1);
  });
});

describe("third round (CodeRabbit): keyboxes name their generation, cursors too; ids within the codec's bound", () => {
  /** Announces `org:acme` epochs `from..to` in the chain `chain` (signed by `by`), as `user`. */
  const announce = async (w: Awaited<ReturnType<typeof threeAdmins>>, user: string, chain: SignedLink[], by: SigningKeyPair, from: number, to: number) => {
    const publicKey = { kem: "x25519" as const, publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey };
    for (let epoch = from; epoch <= to; epoch++) expect(await code(w.appendOrg(user, append(chain, "org", "acme", { type: "rotate_org_epoch", epoch, publicKey }, [signer(by)])))).toBe("ok");
  };
  const boxesFor = (chainGen: number, recipient: string, n: number, tag: number) => Array.from({ length: n }, (_, i) => ({ chainGen, scope: "org:acme", epoch: i + 1, recipient, wrapped: Uint8Array.of(tag, i % 256, (i >> 8) % 256) }));

  it("keys.ts:286 / component.ts:1016: a batch sealed before a reset replaces nothing; a cursor of generation 1 is refused in generation 2; N = limit + 1 after the reset, all served", async () => {
    const w = await threeAdmins();
    const limit = E2EE_COMPONENT_LIMITS.keyboxesPerPage;
    const n = limit + 1;
    const publish = (user: string, boxes: ReturnType<typeof boxesFor>) => w.as(user).mutation(w.api.keys.publish, { boxes }, ORG);
    const page = (after?: unknown) => w.as("bob").query(w.api.keys.mine, { recipients: ["org:1"], ...(after ? { after } : {}) }, ORG) as Promise<{ boxes: { chainGen: number; epoch: number; wrapped: Uint8Array }[]; next: { chainGen: number } | null }>;
    // Generation 1: N boxes, and a first page whose cursor names generation 1.
    await announce(w, "ana", w.org.chain, w.ana.master, 1, n);
    const gen1 = boxesFor(1, "org:1", n, 1);
    await publish("ana", gen1.slice(0, E2EE_COMPONENT_LIMITS.keyboxesPerPublish));
    await publish("ana", gen1.slice(E2EE_COMPONENT_LIMITS.keyboxesPerPublish));
    const first = await page();
    expect(first.boxes).toHaveLength(limit);
    expect(first.boxes.every((b) => b.chainGen === 1)).toBe(true);
    expect(first.next).toMatchObject({ chainGen: 1 });

    // The org resets (olga with carl and dora: 2 of 3); generation 2 announces the same epochs.
    const olga = makeUser("olga");
    const { link } = w.resetBy(olga, [w.carl, w.dora]);
    expect(await w.appendOrg("olga", link)).toMatchObject({ chainGen: 2 });
    const gen2chain: SignedLink[] = [link];
    await announce(w, "olga", gen2chain, olga.master, 1, n);

    // The old cursor: refused, never resumed against generation 2 (which would end early and look complete).
    expect(await code(page(first.next))).toBe('E2eeConflict:{"what":"generation"}');
    // Generation 2's own boxes; then a stale generation-1 batch (sealed before the reset) replaces none of them.
    const gen2 = boxesFor(2, "org:1", n, 2);
    await publish("olga", gen2.slice(0, E2EE_COMPONENT_LIMITS.keyboxesPerPublish));
    await publish("olga", gen2.slice(E2EE_COMPONENT_LIMITS.keyboxesPerPublish));
    expect(await code(publish("olga", gen1.slice(0, 3)))).toBe('E2eeConflict:{"what":"generation"}');
    // A batch mixing generations writes nothing either (not a prefix).
    expect(await code(publish("olga", [{ ...gen2[0]!, wrapped: Uint8Array.of(9, 9, 9) }, gen1[1]!]))).toBe('E2eeConflict:{"what":"generation"}');

    const got: { chainGen: number; epoch: number; wrapped: Uint8Array }[] = [];
    let after: unknown;
    for (let pages = 0; pages < 5; pages++) {
      const p = await page(after);
      got.push(...p.boxes);
      if (p.next === null) break;
      expect(p.next.chainGen).toBe(2);
      after = p.next;
    }
    expect(got).toHaveLength(n);
    expect(got.map((b) => b.epoch)).toEqual(Array.from({ length: n }, (_, i) => i + 1));
    // Every one is generation 2's (tag 2), the stale and the mixed batches replaced nothing.
    expect(got.every((b) => b.chainGen === 2 && b.wrapped[0] === 2)).toBe(true);
  });

  it("codec.ts:111: a user or org id beyond MAX_ID_BYTES is refused by the helper with E2eeBadRequest id, before any link", async () => {
    const w = await world();
    const long = "u".repeat(129);
    const u = makeUser("ok");
    expect(await code(w.t.withIdentity({ subject: long }).mutation(w.api.chain.appendUser, { link: u.chain[0]! }, GLOBAL))).toBe('E2eeBadRequest:{"what":"id"}');
    expect(await code(w.t.withIdentity({ subject: long }).query(w.api.keys.mine, { recipients: [`user:${long}`] }, ORG))).toBe('E2eeBadRequest:{"what":"id"}');
    // At the bound, the helper lets it through (the link itself is then judged as usual).
    const at = "u".repeat(128);
    const master = generateSigningKeyPair("classic");
    const init = signLink({ chain: "user", entity: at, chainGen: 1, seq: 1, prevHash: null, time: 1, event: { type: "init", masterKey: pub(master), userKey: { kem: "x25519", publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey } }, signers: [signer(master)] });
    expect(await code(w.t.withIdentity({ subject: at }).mutation(w.api.chain.appendUser, { link: init }, GLOBAL))).toBe("ok");
  });
});

export type { TestOrg };
