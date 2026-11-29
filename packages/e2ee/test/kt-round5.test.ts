// Key Transparency, fifth round of PR 9 (security re-check 4 and CodeRabbit). A step's IdP assertion is charged even
// when it is refused before any link; `extendSigchainPrefix` reports the refused link's POSITION (what the batch
// charges) and keeps the verified prefix before a link it cannot parse; and the checkpoint-size cut is decided by the
// REAL size (the growth bound only picks the links to measure), so replacements the bound counts never place a hold.
// Runs in Node and in workerd.
import { describe, expect, it } from "vitest";
import { generateHpkeKeyPair, generateSigningKeyPair, HPKE_CLASSIC, type SigningKeyPair } from "../src/crypto/index.ts";
import { KT_CHECKPOINT_MAX_BYTES, KT_LIMITS, ktCheckpointBytes, ktCheckpointGrowth, ktCheckStep, ktLinkCost } from "../src/kt/core.ts";
import { extendSigchain, extendSigchainPrefix, parseSigchainLink, type OrgEvent, type SigchainCheckpoint, type SignedLink } from "../src/sigchain.ts";
import { append, makeOrg, makeUser, pub, signer } from "./chains.ts";
import { idpKeys, ktInitLink, ktUser, newLog, T0 } from "./kt-world.ts";

const kem = { kem: "x25519" as const, publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey };
const costOf = (ls: readonly SignedLink[]) => ls.reduce((t, l) => t + ktLinkCost(l), 0);
const head = (ls: readonly SignedLink[]) => {
  const l = parseSigchainLink(ls[ls.length - 1]!, "org");
  return { chainGen: l.chainGen, latestSeq: l.seq, latestSigchainHash: l.hash };
};
const policy = { admission: { idpKeys } };

describe("an assertion refused before the extension is charged (re-check 4)", () => {
  it("400 expired inits with a low costPerBatch: refused over many batches, each within its budget", () => {
    const log = newLog("users");
    const all = Array.from({ length: 400 }, (_, i) => ({ chain: "user" as const, entity: `u${i}` }));
    for (const p of all) log.setLinks("user", p.entity, 1, [ktInitLink(p.entity, T0)]);
    const late = T0 + 365 * 86_400_000;
    let pending: { chain: "user" | "org"; entity: string }[] = all;
    let batches = 0;
    let refused = 0;
    while (pending.length > 0 && batches < 100) {
      const r = log.publish(pending, late, { limits: { ...KT_LIMITS, costPerBatch: 8 } });
      batches++;
      // One cost unit per assertion (a classic issuer key): at most 8 checked per batch.
      expect(r.blocked.length).toBeLessThanOrEqual(8);
      expect(new Set(r.blocked.map((b) => b.reason))).toEqual(new Set(["expired"]));
      refused += r.blocked.length;
      pending = r.pending;
    }
    expect(refused).toBe(400);
    expect(batches).toBe(50);
  });
});

describe("extendSigchainPrefix: the refused link's position (re-check 4, CodeRabbit)", () => {
  const ana = ktUser("ana");
  for (let v = 2; v <= 4; v++) append(ana.chain, "user", "ana", { type: "rotate_user_key", userKey: kem, keyVersion: v }, [signer(ana.master)]);
  const cp = extendSigchain(null, "user", "ana", ana.chain.slice(0, 1));

  it("a repeated seq after valid links: charged by position, not by the seq it declares", () => {
    const links = [ana.chain[1]!, ana.chain[2]!, ana.chain[1]!];
    const r = extendSigchainPrefix(cp, "user", "ana", links, { earlyExit: true });
    expect(r).toMatchObject({ ok: false, failedIndex: 2, failedSeq: 2 });
    expect(!r.ok && r.prefix).toEqual(extendSigchain(cp, "user", "ana", links.slice(0, 2)));
    const v = ktCheckStep(cp, "user", "ana", { chainGen: 1, latestSeq: 1 }, { chainGen: 1, latestSeq: 3, latestSigchainHash: parseSigchainLink(ana.chain[2]!, "user").hash }, links, policy, T0);
    expect(v).toMatchObject({ ok: false, cost: costOf(links) });
  });

  it("an unparseable link: the verified links before it are kept, refused at the seq it should have", () => {
    const junk: SignedLink = { body: new Uint8Array([1, 2, 3]), sigs: [new Uint8Array(64)] };
    for (const n of [0, 1, 2]) {
      const links = [...ana.chain.slice(1, 1 + n), junk];
      const r = extendSigchainPrefix(cp, "user", "ana", links, { earlyExit: true });
      expect(r).toMatchObject({ ok: false, failedIndex: n });
      // A first link that does not parse has no known position (the batch holds the step's first); a later one, hers.
      expect(!r.ok && r.failedSeq).toBe(n === 0 ? undefined : 2 + n);
      // The prefix is exactly `extendSigchain` of the links before it (none: no prefix).
      expect(!r.ok && r.prefix).toEqual(n === 0 ? null : extendSigchain(cp, "user", "ana", links.slice(0, n)));
    }
    // The batch's check: that prefix to map, the hold at the junk link's position, the two links before it charged.
    const links = [...ana.chain.slice(1, 3), junk];
    const next = { chainGen: 1, latestSeq: 4, latestSigchainHash: parseSigchainLink(ana.chain[3]!, "user").hash };
    const v = ktCheckStep(cp, "user", "ana", { chainGen: 1, latestSeq: 1 }, next, links, policy, T0);
    expect(v).toMatchObject({ ok: false, failedSeq: 4, cost: costOf(links) });
    expect(!v.ok && v.prefix?.checkpoint).toEqual(extendSigchain(cp, "user", "ana", links.slice(0, 2)));
  });
});

describe("extendSigchainPrefix: a link refused before an unparseable one reports its own seq (CodeRabbit)", () => {
  it("seq 2 valid, seq 3 with the wrong key version, seq 4 junk: failedIndex 1 and failedSeq 3", () => {
    const bea = ktUser("bea");
    const base = bea.chain.length;
    const cp = extendSigchain(null, "user", "bea", bea.chain);
    const valid = append(bea.chain, "user", "bea", { type: "rotate_user_key", userKey: kem, keyVersion: cp.chain === "user" ? cp.userKeyVersion + 1 : 2 }, [signer(bea.master)]);
    const wrong = append(bea.chain, "user", "bea", { type: "rotate_user_key", userKey: kem, keyVersion: 99 }, [signer(bea.master)]);
    const junk: SignedLink = { body: new Uint8Array([1, 2, 3]), sigs: [new Uint8Array(64)] };
    const r = extendSigchainPrefix(cp, "user", "bea", [valid, wrong, junk], { earlyExit: true });
    // Before the fix the parse pass's seq (that of the junk link, base + 3) went with the refusal of seq base + 2.
    expect(r).toMatchObject({ ok: false, failedIndex: 1, failedSeq: base + 2 });
    expect(!r.ok && r.prefix).toEqual(extendSigchain(cp, "user", "bea", [valid]));
  });
});

describe("the checkpoint-size cut is the real size's (CodeRabbit)", () => {
  // acme near the cap: ~60 scopes of ~24.5 KB (4090 control characters each), and an admin bob.
  const ana = makeUser("ana");
  const hybrid: SigningKeyPair[] = Array.from({ length: 2 }, () => generateSigningKeyPair("pq-hybrid"));
  const classic = generateSigningKeyPair("classic");
  const org = makeOrg("acme", ana);
  const ev = (chain: SignedLink[], e: OrgEvent) => append(chain, "org", "acme", e, [signer(ana.master)]);
  const scope = (chain: SignedLink[], i: number, n = 4090) => ev(chain, { type: "create_scope", scope: `${i}${"\u0001".repeat(n)}`, epoch: 1, publicKey: kem, corporate: false });
  ev(org.chain, { type: "add_admin", userId: "bob", masterKey: pub(classic) });
  let i = 0;
  // Extended one link at a time (each fixture link verified once).
  let grown = extendSigchain(null, "org", "acme", org.chain);
  while (ktCheckpointBytes(grown) < KT_CHECKPOINT_MAX_BYTES - 40_000) grown = extendSigchain(grown, "org", "acme", [scope(org.chain, i++)]);
  const cp = grown;
  const old = { chainGen: 1, latestSeq: cp.seq };
  /** bob's key swapped between hybrid and classic `n` times (the bound counts every hybrid key in full: ~2 KB each). */
  const swaps = (n: number) => {
    const chain = [...org.chain];
    for (let k = 0; k < n; k++) ev(chain, { type: "add_admin", userId: "bob", masterKey: pub(k % 2 === 0 ? hybrid[(k / 2) % 2]! : classic) });
    return chain;
  };
  const sizeAt = (links: readonly SignedLink[]): number => ktCheckpointBytes(extendSigchain(cp, "org", "acme", links));

  it("swaps the bound counts past the cap, then a scope that fits: the whole step is mapped", () => {
    const chain = swaps(40);
    scope(chain, i, 1000);
    const links = chain.slice(cp.seq);
    expect(sizeAt(links)).toBeLessThanOrEqual(KT_CHECKPOINT_MAX_BYTES);
    expect(ktCheckStep(cp, "org", "acme", old, head(chain), links, policy, T0)).toMatchObject({ ok: true });
  });

  it("then scopes that do not fit: held at the first link whose REAL checkpoint passes the cap, never at a swap", () => {
    const chain = swaps(40);
    for (let k = 0; k < 4; k++) scope(chain, i + k);
    const links = chain.slice(cp.seq);
    const v = ktCheckStep(cp, "org", "acme", old, head(chain), links, policy, T0);
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect((v.error as { data?: { reason?: string } }).data?.reason).toBe("limit");
    // The first link whose checkpoint passes the cap, by brute force.
    let first = -1;
    for (let n = 1; n <= links.length && first < 0; n++) if (sizeAt(links.slice(0, n)) > KT_CHECKPOINT_MAX_BYTES) first = n - 1;
    expect(first).toBeGreaterThanOrEqual(40);
    expect(v.failedSeq).toBe(cp.seq + 1 + first);
    expect(v.prefix?.checkpoint).toEqual(extendSigchain(cp, "org", "acme", links.slice(0, first)));
    expect(v.cost).toBe(costOf(links));
  });

  it("the append's bound still covers the real size, with replacements and re-added members discounted", () => {
    const o = makeOrg("acme", ana);
    let cur: SigchainCheckpoint = extendSigchain(null, "org", "acme", o.chain);
    let bound = ktCheckpointGrowth(parseSigchainLink(o.chain[0]!, "org"));
    const tight: number[] = [];
    const step = (e: OrgEvent) => {
      const l = ev(o.chain, e);
      const c = cur.chain === "org" ? cur : null;
      // The append's lookups: the roster the link applies to.
      bound += ktCheckpointGrowth(parseSigchainLink(l, "org"), {
        isMember: (id) => c!.members.some(([m]) => m === id),
        isRemoved: (id) => c!.removed.includes(id),
        adminSuite: (id) => c!.admins.find(([a]) => a === id)?.[1].suite,
      });
      cur = extendSigchain(cur, "org", "acme", [l]);
      const real = ktCheckpointBytes(cur);
      expect(bound).toBeGreaterThanOrEqual(real);
      tight.push(bound - real);
    };
    const m = makeUser("m\u0001");
    const id = (k: number) => `漢\u0003${k}`;
    for (let k = 0; k < 3; k++) {
      step({ type: "add_member_key", userId: id(k), userKey: kem, keyVersion: 1, masterKey: pub(m.master) });
      step({ type: "remove_member", userId: id(k) });
      step({ type: "add_member_key", userId: id(k), userKey: kem, keyVersion: 2, masterKey: pub(m.master) });
      step({ type: "remove_member", userId: id(k) });
      step({ type: "add_member_key", userId: id(k), userKey: kem, keyVersion: 9_007_199_254_740_991, masterKey: pub(m.master) });
    }
    step({ type: "add_admin", userId: "bob", masterKey: pub(classic) });
    for (let k = 0; k < 4; k++) step({ type: "add_admin", userId: "bob", masterKey: pub(k % 2 === 0 ? hybrid[0]! : classic) });
    step({ type: "add_admin", userId: "bob", masterKey: pub(generateSigningKeyPair("classic")) });
    step({ type: "remove_admin", userId: "bob" });
    step({ type: "add_admin", userId: "bob", masterKey: pub(classic) });
    step({ type: "remove_member", userId: "bob" });
    step({ type: "add_member_key", userId: "bob", userKey: kem, keyVersion: 1, masterKey: pub(m.master) });
    step({ type: "rotate_org_epoch", epoch: 1, publicKey: kem });
    step({ type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "strict", adminRecovery: false });
    // Discounted: the admin key replaced by one of the same suite adds nothing.
    expect(Math.min(...tight)).toBeGreaterThanOrEqual(0);
  });
});
