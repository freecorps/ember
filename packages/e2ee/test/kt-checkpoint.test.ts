/**
 * Key Transparency checkpoints (PR 9, docs/design/e2ee.md §10.5): `extendSigchain` verifies only the links after a
 * checkpoint, by the verifiers' own rules. Property: over random user and org chains (valid and invalid links, resets
 * with and without quorum), verifying from scratch (the whole generation, the previous one's head as the pin and, for
 * an org, its links as `previous`) and extending a checkpoint chunk by chunk give the SAME verdict at the same chunk
 * and, when both accept, the same checkpoint.
 */
import { describe, expect, it } from "vitest";
import { generateHpkeKeyPair, generateSigningKeyPair, HPKE_CLASSIC, type SigningKeyPair } from "../src/crypto/index.ts";
import { extendSigchain, linkRef, parseSigchainLink, sigchainCheckpoint, signingKeyId, verifyOrgSigchain, verifyUserSigchain, type OrgEvent, type SigchainCheckpoint, type SignatureKey, type SignedLink } from "../src/sigchain.ts";
import { append, pub, signer } from "./chains.ts";

/** A small deterministic PRNG (mulberry32), so a failure names its seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A few real X25519 keys, reused (the rules compare versions and suites, never these bytes): keeps the test fast.
const KEMS = Array.from({ length: 4 }, () => generateHpkeKeyPair(HPKE_CLASSIC).publicKey);
let kemN = 0;
const x25519 = () => ({ kem: "x25519" as const, publicKey: KEMS[kemN++ % KEMS.length]! });
const keys = Array.from({ length: 6 }, () => generateSigningKeyPair("classic"));

type Gen = { links: SignedLink[] };

/** Random user chain: generations of random events, some invalid (wrong signer, unknown device, wrong version). */
function userChain(r: () => number, id: string): Gen[] {
  const gens: Gen[] = [];
  let master = keys[0]!;
  let version = 1;
  const devices = new Map<string, boolean>();
  const chain: SignedLink[] = [];
  append(chain, "user", id, { type: "init", masterKey: pub(master), userKey: x25519() }, [signer(master)]);
  gens.push({ links: chain });
  let cur = chain;
  const n = 4 + Math.floor(r() * 14);
  for (let i = 0; i < n; i++) {
    const p = r();
    const bad = r() < 0.08;
    if (p < 0.3) {
      const d = keys[1 + Math.floor(r() * 5)]!;
      const dup = devices.size > 0 && r() < 0.15;
      const did = dup ? [...devices.keys()][0]! : `d${i}`;
      append(cur, "user", id, { type: "add_device", deviceId: did, signingKey: pub(d) }, [signer(bad ? d : master), signer(d)]);
      if (!devices.has(did)) devices.set(did, false);
    } else if (p < 0.5) {
      const pick = r();
      const did = pick < 0.15 ? "nope" : ([...devices.keys()][Math.floor(r() * Math.max(1, devices.size))] ?? "nope");
      append(cur, "user", id, { type: "revoke_device", deviceId: did }, [signer(master)]);
      if (devices.has(did)) devices.set(did, true);
    } else if (p < 0.7) {
      const v = bad ? version : version + 1;
      append(cur, "user", id, { type: "rotate_user_key", userKey: x25519(), keyVersion: v }, [signer(master)]);
      version = Math.max(version, v);
    } else if (p < 0.85) {
      // A reset: the next generation, replacing the current head.
      const next = keys[Math.floor(r() * 6)]!;
      const g = gens.length + 1;
      const replaces = linkRef(cur[cur.length - 1]!, "user");
      const links: SignedLink[] = [];
      append(links, "user", id, { type: "recovery_reset", masterKey: pub(next), userKey: x25519(), replaces: bad ? { ...replaces, seq: replaces.seq + 1 } : replaces }, [signer(next)], { chainGen: g, seq: 1, prevHash: null });
      gens.push({ links });
      cur = links;
      master = next;
      version = 1;
      devices.clear();
    } else {
      append(cur, "user", id, { type: "revoke_device", deviceId: "never" }, [signer(bad ? keys[5]! : master)]);
    }
  }
  return gens;
}

type Admin = { id: string; key: SigningKeyPair };

/** Random org chain: members, admins, scopes and epochs, legacy imports, policy switches, resets (quorum or not). */
function orgChain(r: () => number, id: string): Gen[] {
  const users: Admin[] = Array.from({ length: 5 }, (_, i) => ({ id: `u${i}`, key: keys[i]! }));
  let root = keys[5]!;
  const gens: Gen[] = [];
  const chain: SignedLink[] = [];
  append(chain, "org", id, { type: "org_init", orgId: id, orgRootKey: pub(root), creatorUserId: "u0", creatorMasterKey: pub(users[0]!.key) }, [signer(root), signer(users[0]!.key)]);
  gens.push({ links: chain });
  let cur = chain;
  let admins = new Set(["u0"]);
  const versions = new Map<string, number>();
  let epoch = 0;
  const scopes = new Map<string, number>();
  const n = 4 + Math.floor(r() * 16);
  const by = (): SigningKeyPair => (r() < 0.5 ? root : (users.find((u) => u.id === [...admins][Math.floor(r() * admins.size)])?.key ?? root));
  for (let i = 0; i < n; i++) {
    const p = r();
    const bad = r() < 0.06;
    const u = users[Math.floor(r() * users.length)]!;
    let ev: OrgEvent;
    if (p < 0.2) {
      const v = (versions.get(u.id) ?? 0) + (bad ? 0 : 1);
      ev = { type: "add_member_key", userId: u.id, userKey: x25519(), keyVersion: v, masterKey: pub(u.key) };
      versions.set(u.id, Math.max(v, versions.get(u.id) ?? 0));
    } else if (p < 0.3) {
      ev = { type: "add_admin", userId: u.id, masterKey: pub(u.key) };
      admins.add(u.id);
    } else if (p < 0.37) {
      ev = { type: "remove_admin", userId: u.id };
      if (admins.size > 1) admins.delete(u.id);
    } else if (p < 0.43) {
      ev = { type: "remove_member", userId: u.id };
      if (admins.size > 1 || !admins.has(u.id)) {
        versions.delete(u.id);
        admins.delete(u.id);
      }
    } else if (p < 0.53) {
      epoch += bad ? 0 : 1;
      ev = { type: "rotate_org_epoch", epoch: Math.max(1, epoch), publicKey: x25519() };
    } else if (p < 0.63) {
      const s = `s${Math.floor(r() * 3)}`;
      const e = scopes.get(s);
      ev = e === undefined ? { type: "create_scope", scope: s, epoch: 1, publicKey: x25519(), corporate: r() < 0.5 } : { type: "rotate_scope_epoch", scope: s, epoch: e + 1, publicKey: x25519() };
      scopes.set(s, (e ?? 0) + 1);
    } else if (p < 0.7) {
      ev = { type: "legacy_import", table: "t", scope: `s${Math.floor(r() * 3)}`, epoch: 1 + Math.floor(r() * 3), root: new Uint8Array(32) };
    } else if (p < 0.76) {
      ev = { type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: r() < 0.5 ? "strict" : "tofu-alert", adminRecovery: false };
    } else if (p < 0.86) {
      // A reset co-signed by some admins of this generation (a majority or not), by an admin as creator.
      const g = gens.length + 1;
      const creator = users.find((x) => admins.has(x.id)) ?? users[0]!;
      const approvers = users.filter((x) => x.id !== creator.id && admins.has(x.id) && r() < 0.7);
      root = keys[Math.floor(r() * 6)]!;
      const links: SignedLink[] = [];
      const replaces = linkRef(cur[cur.length - 1]!, "org");
      append(links, "org", id, { type: "recovery_reset", orgId: id, orgRootKey: pub(root), creatorUserId: creator.id, creatorMasterKey: pub(creator.key), replaces, approvers: approvers.map((a) => a.id) }, [signer(root), signer(creator.key), ...approvers.map((a) => signer(a.key))], { chainGen: g, seq: 1, prevHash: null });
      gens.push({ links });
      cur = links;
      admins = new Set([creator.id]);
      versions.clear();
      scopes.clear();
      epoch = 0;
      continue;
    } else {
      ev = { type: "add_member_key", userId: "x", userKey: x25519(), keyVersion: 1, masterKey: pub(keys[0]!) };
    }
    append(cur, "org", id, ev, [signer(bad && r() < 0.5 ? keys[4]! : by())]);
  }
  return gens;
}

/** Splits every generation into random chunks (never across generations). */
function chunks(r: () => number, gens: Gen[]): { gen: number; from: number; to: number }[] {
  const out: { gen: number; from: number; to: number }[] = [];
  gens.forEach((g, gi) => {
    let from = 0;
    while (from < g.links.length) {
      const to = Math.min(g.links.length, from + 1 + Math.floor(r() * 4));
      out.push({ gen: gi, from, to });
      from = to;
    }
  });
  return out;
}

const verdict = (f: () => SigchainCheckpoint): SigchainCheckpoint | "refused" => {
  try {
    return f();
  } catch {
    return "refused";
  }
};

describe("Key Transparency checkpoints: from scratch ⇔ incremental", () => {
  it.each([["user"], ["org"]] as const)("%s chains (random, with resets and invalid links)", (chain) => {
    let refusals = 0;
    let resets = 0;
    let acceptedResets = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const r = rng(seed * (chain === "user" ? 7 : 13));
      const gens = chain === "user" ? userChain(r, "ana") : orgChain(r, "acme");
      resets += gens.length - 1;
      let cp: SigchainCheckpoint | null = null;
      let prevHead: SigchainCheckpoint | null = null;
      for (const c of chunks(r, gens)) {
        const g = gens[c.gen]!.links;
        const pinCp = c.gen === 0 ? null : prevHead;
        const scratch = verdict(() => {
          const all = g.slice(0, c.to);
          const reset = c.gen > 0 ? { acceptReset: { chainGen: c.gen + 1, rootKeyId: rootOf(chain, all[0]!), verifiedBy: "out-of-band" as const } } : {};
          const pin = pinCp ? { pin: { chain, entity: pinCp.entity, chainGen: pinCp.chainGen, lastSeq: pinCp.seq, lastHash: pinCp.head, rootKeyId: new Uint8Array(32) } } : {};
          if (chain === "user") return sigchainCheckpoint(verifyUserSigchain(all, { userId: "ana", verificationMode: "strict", ...pin, ...reset }));
          const previous = c.gen > 0 ? { previous: gens[c.gen - 1]!.links } : {};
          const v = verifyOrgSigchain(all, { orgId: "acme", ...pin, ...reset, ...previous });
          return sigchainCheckpoint(v);
        });
        const incremental = verdict(() => extendSigchain(cp, chain, chain === "user" ? "ana" : "acme", g.slice(c.from, c.to), { acceptReset: true }));
        expect(incremental, `seed ${seed} gen ${c.gen + 1} links ${c.from + 1}..${c.to}`).toEqual(scratch);
        if (incremental === "refused") {
          refusals++;
          break;
        }
        if (c.gen > 0 && c.from === 0) acceptedResets++;
        cp = incremental;
        if (c.to === g.length) prevHead = incremental;
      }
    }
    // The generator exercises both outcomes and resets.
    expect(refusals).toBeGreaterThan(5);
    expect(resets).toBeGreaterThan(5);
    expect(acceptedResets).toBeGreaterThan(3);
  });

  it("a checkpoint is plain, deterministic data (survives JSON-like encoding)", () => {
    const gens = userChain(rng(3), "ana");
    const v = verifyUserSigchain(gens[0]!.links.slice(0, 1), { userId: "ana", verificationMode: "strict" });
    const cp = sigchainCheckpoint(v);
    expect(Object.values(cp).some((x) => x instanceof Map || x instanceof Set)).toBe(false);
    expect(sigchainCheckpoint(v)).toEqual(cp);
  });

  it("an org reset is counted against the checkpoint's admins (no quorum: refused unless withoutQuorum)", () => {
    const a = { id: "u0", key: keys[0]! };
    const b = { id: "u1", key: keys[1]! };
    const c = { id: "u2", key: keys[2]! };
    const root = keys[5]!;
    const g1: SignedLink[] = [];
    append(g1, "org", "acme", { type: "org_init", orgId: "acme", orgRootKey: pub(root), creatorUserId: "u0", creatorMasterKey: pub(a.key) }, [signer(root), signer(a.key)]);
    append(g1, "org", "acme", { type: "add_admin", userId: "u1", masterKey: pub(b.key) }, [signer(root)]);
    append(g1, "org", "acme", { type: "add_admin", userId: "u2", masterKey: pub(c.key) }, [signer(root)]);
    const cp = extendSigchain(null, "org", "acme", g1);
    const newRoot = keys[4]!;
    const reset = (creator: typeof a, approvers: (typeof a)[]) => {
      const l: SignedLink[] = [];
      append(l, "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(newRoot), creatorUserId: creator.id, creatorMasterKey: pub(creator.key), replaces: linkRef(g1[2]!, "org"), approvers: approvers.map((x) => x.id) }, [signer(newRoot), signer(creator.key), ...approvers.map((x) => signer(x.key))], { chainGen: 2, seq: 1, prevHash: null });
      return l;
    };
    expect(() => extendSigchain(cp, "org", "acme", reset(a, []), { acceptReset: true })).toThrow(expect.objectContaining({ data: expect.objectContaining({ reason: "quorum" }) }));
    expect(extendSigchain(cp, "org", "acme", reset(a, []), { acceptReset: true, withoutQuorum: true }).chainGen).toBe(2);
    expect(extendSigchain(cp, "org", "acme", reset(a, [b]), { acceptReset: true }).chainGen).toBe(2);
    // A new generation is never taken without the caller's own authorization.
    expect(() => extendSigchain(cp, "org", "acme", reset(a, [b]))).toThrow(expect.objectContaining({ code: "E2eeSigchainReset" }));
  });
});

function rootOf(chain: "user" | "org", link: SignedLink): Uint8Array {
  const e = parseSigchainLink(link, chain).event as { masterKey?: SignatureKey; orgRootKey?: SignatureKey };
  const k = chain === "user" ? e.masterKey : e.orgRootKey;
  return k ? signingKeyId(k) : new Uint8Array(32);
}
