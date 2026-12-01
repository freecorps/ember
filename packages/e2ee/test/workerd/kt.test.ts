/**
 * Key Transparency on workerd with real Durable Objects (docs/design/e2ee.md §10): the e2ee component (installed as
 * `e2eeKt`, `config.kt` on) in the real `Shard` DOs, its batches scheduled by each shard's own alarm, Better Auth's
 * `Auth` DO, and an independent witness in its OWN Durable Object (`Witness`, its own SQLite via
 * `sqlWitnessStorage`), reached only over HTTP (`httpWitness`). Honest clients verify heads with `verifyWithKt`; then
 * the server lies by editing its own SQLite (`runInDurableObject`) and every lie is refused by the witness or the
 * client.
 */
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { describe, expect, it } from "vitest";
import { generateHpkeKeyPair, generateSigningKeyPair, HPKE_CLASSIC } from "../../src/crypto/index.ts";
import type { KtProofBundle, KtSubmission } from "../../src/kt/core.ts";
import { issueIdpAssertion } from "../../src/kt/sth.ts";
import { verifyOrgWithKt, verifyUserWithKt } from "../../src/kt/verify.ts";
import { httpWitness, quorumWitness } from "../../src/kt/witness.ts";
import { verifyWitnessCosig } from "../../src/kt/sth.ts";
import { type SignedLink } from "../../src/sigchain.ts";
import { append, kemPub, makeOrg, memberKey, pub, signer, type TestUser } from "../chains.ts";
import { forgeStep, newLog, ScriptedLog } from "../kt-world.ts";
import { utf8 } from "../../src/crypto/bytes.ts";
import { KT_IDP, KT_IDP_KEYS, KT_ISSUER, KT_WITNESS_KEYS } from "./kt-fixtures.ts";

const BASE = "http://localhost:8787";
const authStub = () => env.AUTH.get(env.AUTH.idFromName("auth")) as unknown as { replicaStatus(): Promise<{ journal: number; targets: { pending: number; snapshot: number; dead: number }[] }> };
const shardStub = (s: string) => env.SHARD.get(env.SHARD.idFromName(s));
const witnessStub = (name = "witness") => env.WITNESS.get(env.WITNESS.idFromName(name));
const witnessOf = (name = "witness") => httpWitness("https://witness.test", { fetch: (u, init) => witnessStub(name).fetch(u, init) });

async function authCall(path: string, o: { token?: string; body?: unknown } = {}) {
  const res = await SELF.fetch(`${BASE}/api/auth${path}`, {
    method: o.body === undefined ? "GET" : "POST",
    headers: { origin: BASE, ...(o.body !== undefined ? { "content-type": "application/json" } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  });
  const json = (await res.json().catch(() => null)) as Record<string, any> | null;
  if (!res.ok) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`);
  return { json: json!, token: res.headers.get("set-auth-token") };
}

let n = 0;
type Account = { id: string; email: string; token: string; jwt: () => Promise<string> };
async function signUp(name: string): Promise<Account> {
  const email = `${name}-kt-${Date.now()}-${n++}@example.test`;
  const r = await authCall("/sign-up/email", { body: { email, password: "correct horse battery staple", name } });
  const token = r.token!;
  return { id: r.json.user.id as string, email, token, jwt: async () => (await authCall("/token", { token })).json.token as string };
}

async function join(owner: Account, orgId: string, user: Account) {
  await authCall("/organization/invite-member", { token: owner.token, body: { email: user.email, role: "member", organizationId: orgId } });
  await runInDurableObject(authStub() as never, (_i, state: DurableObjectState) => void state.storage.sql.exec(`UPDATE "user" SET emailVerified = 1 WHERE id = ?`, user.id));
  const inv = (await authCall("/organization/list-user-invitations", { token: user.token })).json as unknown as Array<{ id: string; organizationId: string }>;
  await authCall("/organization/accept-invitation", { token: user.token, body: { invitationId: inv.find((i) => i.organizationId === orgId)!.id } });
}

async function settle() {
  for (let i = 0; i < 200; i++) {
    await runDurableObjectAlarm(authStub() as never);
    const s = await authStub().replicaStatus();
    if (s.journal === 0 && s.targets.every((t) => t.pending === 0 && t.snapshot === 0 && t.dead === 0)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("replication did not settle");
}

async function call(kind: "query" | "mutation", fn: string, args: Record<string, unknown>, shard: string, who?: Account): Promise<any> {
  const bearer = who === undefined ? undefined : await who.jwt();
  const res = await SELF.fetch(`${BASE}/api/${kind}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(bearer !== undefined ? { authorization: `Bearer ${bearer}` } : {}) },
    body: encodeJson({ fn, args, shard }),
  });
  const body = decodeJson(await res.text()) as { ok: boolean; value?: unknown; error?: { code: string; data?: unknown } };
  if (!body.ok) throw Object.assign(new Error(`${fn}: ${JSON.stringify(body.error)}`), body.error);
  return body.value;
}

const sql = <T = Record<string, unknown>>(shard: string, statement: string, ...params: unknown[]) =>
  runInDurableObject(shardStub(shard), (_i, state) => state.storage.sql.exec(statement, ...(params as never[])).toArray()) as Promise<T[]>;

/** Runs the shard's alarm (its scheduled batch) until the log reaches `size`. */
async function waitForSize(shard: string, logId: string, size: number, who: Account) {
  for (let i = 0; i < 200; i++) {
    await runDurableObjectAlarm(shardStub(shard) as never);
    const sth = (await call("query", "kt:sth", { logId }, shard, who)) as { treeSize: number } | null;
    if (sth && sth.treeSize >= size) return sth.treeSize;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`log ${logId} did not reach ${size}`);
}

/** Relays the log's submissions to the witness (what `kt.submit` does), until it is caught up. */
async function relay(shard: string, logId: string, who: Account, witness = witnessOf()) {
  for (;;) {
    const size = (await witness.highest(logId))?.treeSize ?? 0;
    const sub = (await call("query", "kt:submission", { logId, fromSize: size }, shard, who)) as KtSubmission | null;
    if (!sub) return size;
    await witness.submit(sub);
  }
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const x = e as { code?: string; data?: { reason?: string; what?: string } };
    return [x.code, x.data?.reason ?? x.data?.what].filter(Boolean).join(":");
  }
  throw new Error("expected a refusal");
}

/** A user whose `init` carries the test IdP's assertion, with one device. */
function user(id: string): TestUser {
  const master = generateSigningKeyPair("classic");
  const device = generateSigningKeyPair("classic");
  const u: TestUser = { id, suite: "classic", master, userKey: { kem: "x25519", ...generateHpkeKeyPair(HPKE_CLASSIC) }, device, chain: [] };
  const assertion = issueIdpAssertion({ issuer: KT_ISSUER, chain: "user", entity: id, chainGen: 1, rootKey: pub(master), exp: Date.now() + 10 * 60_000, key: signer(KT_IDP) });
  append(u.chain, "user", id, { type: "init", masterKey: pub(master), userKey: kemPub(u.userKey), assertion }, [signer(master)]);
  append(u.chain, "user", id, { type: "add_device", deviceId: `${id}-phone`, signingKey: pub(device) }, [signer(master), signer(device)]);
  return u;
}

async function world() {
  const [anaA, bobA] = [await signUp("ana"), await signUp("bob")];
  const org = (await authCall("/organization/create", { token: anaA.token, body: { name: "Acme", slug: `acme-kt-${Date.now()}-${n++}` } })).json as { id: string };
  await join(anaA, org.id, bobA);
  await settle();
  const shard = `org:${org.id}`;
  const ana = user(anaA.id);
  const bob = user(bobA.id);
  for (const [u, a] of [[ana, anaA], [bob, bobA]] as const) for (const l of u.chain) await call("mutation", "kt:appendUser", { link: l }, "global:main", a);
  const root = generateSigningKeyPair("classic");
  const orgChain: SignedLink[] = [];
  append(orgChain, "org", org.id, { type: "org_init", orgId: org.id, orgRootKey: pub(root), creatorUserId: ana.id, creatorMasterKey: pub(ana.master) }, [signer(root), signer(ana.master)]);
  append(orgChain, "org", org.id, memberKey(bob), [signer(ana.master)]);
  for (const l of orgChain) await call("mutation", "kt:appendOrg", { link: l }, shard, anaA);
  const logId = `org:${org.id}`;
  return { orgId: org.id, shard, logId, anaA, bobA, ana, bob, root, orgChain };
}

describe("Key Transparency with real Durable Objects and a witness in its own DO", () => {
  it("batches by the shards' alarms, a witness admits them, clients verify (first contact, strict)", async () => {
    const w = await world();
    // Global:main's directory log: each user's seq 1, then their head (2 epochs in one batch).
    expect(await waitForSize("global:main", "users", 2, w.bobA)).toBeGreaterThanOrEqual(2);
    expect(await waitForSize(w.shard, w.logId, 2, w.bobA)).toBe(2);
    // The directory first (the org_init's creator must be known to the witness), then the org.
    await relay("global:main", "users", w.bobA);
    expect(await relay(w.shard, w.logId, w.bobA)).toBe(2);
    const witness = witnessOf();
    const t0 = Date.now();
    const ub = (await call("query", "kt:userProof", { userId: w.ana.id }, "global:main", w.bobA)) as KtProofBundle;
    const ul = ((await call("query", "kt:userLinks", { userId: w.ana.id }, "global:main", w.bobA)) as { links: SignedLink[] }).links;
    const u = await verifyUserWithKt(ul, { userId: w.ana.id, verificationMode: "strict" }, { bundle: ub, logId: "users", witness, verificationMode: "strict", idpKeys: KT_IDP_KEYS });
    expect(u.ktStatus).toBe("verified");
    const ob = (await call("query", "kt:orgProof", {}, w.shard, w.bobA)) as KtProofBundle;
    const ol = ((await call("query", "kt:orgLinks", {}, w.shard, w.bobA)) as { links: SignedLink[] }).links;
    const o = await verifyOrgWithKt(ol, { orgId: w.orgId }, { bundle: ob, logId: w.logId, witness, verificationMode: "strict" });
    expect(o.ktStatus).toBe("verified");
    expect(o.entry.latestSeq).toBe(2);
    console.log(`kt workerd: two first-contact verifications with the witness, ${Date.now() - t0} ms`);
    // The witness's state survives a new stub (its own storage).
    expect((await witnessOf().highest(w.logId))!.treeSize).toBe(2);
  });

  it("the server edits its own SQLite: an inflated entry, a rolled-back log, a forged update proof — all refused", async () => {
    const w = await world();
    await waitForSize("global:main", "users", 2, w.bobA);
    await waitForSize(w.shard, w.logId, 2, w.bobA);
    await relay("global:main", "users", w.bobA);
    await relay(w.shard, w.logId, w.bobA);
    const witness = witnessOf();
    const T = `"e2eeKt$kt_entries"`;
    const verifyOrg = async (links?: SignedLink[]) => {
      const ob = (await call("query", "kt:orgProof", {}, w.shard, w.bobA)) as KtProofBundle;
      const ol = links ?? ((await call("query", "kt:orgLinks", {}, w.shard, w.bobA)) as { links: SignedLink[] }).links;
      return verifyOrgWithKt(ol, { orgId: w.orgId }, { bundle: ob, logId: w.logId, witness, verificationMode: "strict" });
    };

    // (b) The served entry inflated in the database (latestSeq 9 for an authentic head): the map proof refutes it.
    const [row] = await sql<{ latestSeq: number }>(w.shard, `SELECT "latestSeq" FROM ${T}`);
    await sql(w.shard, `UPDATE ${T} SET "latestSeq" = 9`);
    expect(await refusal(verifyOrg())).toBe("KtUnauthenticatedHeadError:proof");
    await sql(w.shard, `UPDATE ${T} SET "latestSeq" = ?`, row!.latestSeq);
    expect((await verifyOrg()).ktStatus).toBe("verified");

    // (a) A new link mapped and witnessed, then the server rolls its log row back to the old STH: superseded.
    const saved = await sql(w.shard, `SELECT * FROM "e2eeKt$kt_log"`);
    const next = [...w.orgChain];
    append(next, "org", w.orgId, { type: "add_admin", userId: w.bob.id, masterKey: pub(w.bob.master) }, [signer(w.ana.master)]);
    await call("mutation", "kt:appendOrg", { link: next[2] }, w.shard, w.anaA);
    await waitForSize(w.shard, w.logId, 3, w.bobA);
    await relay(w.shard, w.logId, w.bobA);
    const cols = Object.keys(saved[0]!).filter((c) => c !== "_id" && c !== "_creationTime");
    await sql(w.shard, `UPDATE "e2eeKt$kt_log" SET ${cols.map((c) => `"${c}" = ?`).join(", ")}`, ...cols.map((c) => saved[0]![c]));
    expect(await refusal(verifyOrg(w.orgChain))).toBe("KtSupersededKeyError:sth");


    // (b/e) A forged update proof in the database: the witness refuses the submission and does not move. A witness
    // of its own (its own DO), so what it holds depends on this case only.
    const fresh = await world();
    const freshWitness = witnessOf("fresh-witness");
    await waitForSize("global:main", "users", 2, fresh.bobA);
    await relay("global:main", "users", fresh.bobA, freshWitness);
    await waitForSize(fresh.shard, fresh.logId, 2, fresh.bobA);
    await sql(fresh.shard, `UPDATE "e2eeKt$kt_updates" SET "proof" = ? WHERE "index" = 1`, new Uint8Array([1, 2, 3]));
    expect(await refusal(relay(fresh.shard, fresh.logId, fresh.bobA, freshWitness))).toBe("KtUnauthenticatedHeadError:proof");
    expect(await freshWitness.highest(fresh.logId)).toBe(null);
    void witness;
  });

  it("a stale witness is a failed comparison; an unreachable one fails closed in strict", async () => {
    const w = await world();
    const other = witnessOf("other-witness");
    await waitForSize("global:main", "users", 2, w.bobA);
    await relay("global:main", "users", w.bobA, other);
    await waitForSize(w.shard, w.logId, 2, w.bobA);
    // This witness has the directory, but the org's log was never relayed to it.
    const ob = (await call("query", "kt:orgProof", {}, w.shard, w.bobA)) as KtProofBundle;
    const ol = ((await call("query", "kt:orgLinks", {}, w.shard, w.bobA)) as { links: SignedLink[] }).links;
    expect(await refusal(verifyOrgWithKt(ol, { orgId: w.orgId }, { bundle: ob, logId: w.logId, witness: other, verificationMode: "tofu-alert" }))).toBe("KtWitnessRequired:stale");
    const down = httpWitness("https://witness.test", { fetch: async () => Promise.reject(new TypeError("network")) });
    expect(await refusal(verifyOrgWithKt(ol, { orgId: w.orgId }, { bundle: ob, logId: w.logId, witness: down, verificationMode: "strict" }))).toBe("KtWitnessRequired:unavailable");
  });

  it("B1: the witness's Durable Object stores an org checkpoint near the cap in its SQLite, and refuses one over it", async () => {
    // 70 scopes of 4090 control characters: ~24.5 KB of the witness's JSON each (the old estimate counted 4 KB, and
    // let the record outgrow a Durable Object's 2 MB row). The batch maps the prefix that fits and blocks the rest.
    const now = Date.now();
    const w = witnessOf("big-witness");
    const ana = user("ana-big");
    const users = newLog("users");
    users.setLinks("user", ana.id, 1, ana.chain);
    users.publish([{ chain: "user", entity: ana.id }], now, { admission: { idpKeys: KT_IDP_KEYS } });
    await w.submit(users.submission(0)!);
    const org = makeOrg("big", ana);
    const kemKey = { kem: "x25519" as const, publicKey: generateHpkeKeyPair(HPKE_CLASSIC).publicKey };
    for (let i = 0; i < 70; i++) append(org.chain, "org", "big", { type: "create_scope", scope: `${i}${"\u0001".repeat(4090)}`, epoch: 1, publicKey: kemKey, corporate: false }, [signer(ana.master)]);
    const orgs = newLog("org:big");
    orgs.setLinks("org", "big", 1, org.chain);
    const r = orgs.publish([{ chain: "org", entity: "big" }], now);
    expect(r.blocked).toMatchObject([{ reason: "size" }]);
    const at = r.blocked[0]!.seq;
    for (let from = 0; from < orgs.state()!.treeSize; ) from = (await w.submit(orgs.submission(from)!)).treeSize;
    expect(utf8(encodeJson(orgs.checkpoint("org", "big")!)).length).toBeGreaterThan(1_500_000);
    expect((await w.entity!("org", "big"))?.seq).toBe(at - 1);
    forgeStep(orgs, "org", "big", orgs.links("org", "big", 1, at, at)[0]!, now + 1);
    expect(await refusal(w.submit(orgs.submission(orgs.state()!.treeSize - 1)!))).toBe("KtUnauthenticatedHeadError:limit");
  });
});


describe("KT phase 2 (#195): a quorum of cosigning witnesses, each in its own Durable Object", () => {
  /** Witness `id` (`w1`..`w3`) with its own key, in the Durable Object `name`; `down` cuts it off. */
  const cosigner = (id: string, name: string, down: Set<string> = new Set()) =>
    httpWitness(`https://witness.test/cosign/${id}`, {
      witnessKey: pub(KT_WITNESS_KEYS[id]!),
      witnessId: id,
      fetch: (u, init) => (down.has(id) ? Promise.reject(new TypeError("network")) : witnessStub(name).fetch(u, init)),
    });

  it("2 of 3 verify the org's head with one witness down; two down fail closed; each answer cosigned by its pinned key", async () => {
    const w = await world();
    await waitForSize("global:main", "users", 2, w.anaA);
    await waitForSize(w.shard, w.logId, 2, w.anaA);
    const tag = `${Date.now()}-${n++}`;
    const ids = ["w1", "w2", "w3"];
    const name = (id: string) => `quorum-${tag}-${id}`;
    // The directory first (each witness checks the org's creator against it), then the org.
    for (const id of ids) {
      await relay("global:main", "users", w.anaA, cosigner(id, name(id)));
      await relay(w.shard, w.logId, w.anaA, cosigner(id, name(id)));
    }
    const h = await cosigner("w1", name("w1")).highestCosigned!(w.logId);
    expect(verifyWitnessCosig(h!.sth, h!.cosig, pub(KT_WITNESS_KEYS.w1!), { witnessId: "w1", now: Date.now(), maxAgeMs: 60_000 })).toBe(true);
    // Its policy is signed too (revision 1 in its own SQLite).
    expect((await cosigner("w2", name("w2")).policy!()).revision).toBe(1);
    const down = new Set<string>();
    const q = quorumWitness(ids.map((id) => ({ id, witness: cosigner(id, name(id), down), key: pub(KT_WITNESS_KEYS[id]!) })), { threshold: 2 });
    const ob = (await call("query", "kt:orgProof", {}, w.shard, w.bobA)) as KtProofBundle;
    const ol = ((await call("query", "kt:orgLinks", {}, w.shard, w.bobA)) as { links: SignedLink[] }).links;
    const verify = () => verifyOrgWithKt(ol, { orgId: w.orgId }, { bundle: ob, logId: w.logId, witness: q, verificationMode: "strict" });
    expect((await verify()).ktStatus).toBe("verified");
    down.add("w3");
    expect((await verify()).ktStatus).toBe("verified");
    down.add("w2");
    expect(await refusal(verify())).toBe("KtWitnessRequired:unavailable");
  });

  it("one Durable Object serving several cosigning ids: each answers under its own id and key, whatever the order", async () => {
    const shared = `shared-${Date.now()}-${n++}`;
    for (const id of ["w2", "w1", "w3", "w2"]) {
      const sp = await cosigner(id, shared).signedPolicy!();
      expect(sp.witnessId).toBe(id);
    }
  });

  it("one witness shown a forked log: the quorum is a split view at once", async () => {
    const now = Date.now();
    const tag = `${now}-${n++}`;
    const name = (id: string) => `split-${tag}-${id}`;
    const a = user(`qa-${tag}`);
    const log = new ScriptedLog("users").setLinks("user", a.id, 1, a.chain).publish([{ chain: "user", entity: a.id }], now, { admission: { idpKeys: KT_IDP_KEYS } });
    const fork = log.fork();
    const b = user(`qb-${tag}`);
    const m = user(`qm-${tag}`);
    log.setLinks("user", b.id, 1, b.chain).publish([{ chain: "user", entity: b.id }], now + 1, { admission: { idpKeys: KT_IDP_KEYS } });
    fork.setLinks("user", m.id, 1, m.chain).publish([{ chain: "user", entity: m.id }], now + 1, { admission: { idpKeys: KT_IDP_KEYS } });
    for (const id of ["w1", "w2"]) await cosigner(id, name(id)).submit(log.log.submission(0)!);
    await cosigner("w3", name("w3")).submit(fork.log.submission(0)!);
    const q = quorumWitness(["w1", "w2", "w3"].map((id) => ({ id, witness: cosigner(id, name(id)), key: pub(KT_WITNESS_KEYS[id]!) })), { threshold: 2 });
    expect(await refusal(q.highest("users"))).toBe("KtSplitViewDetected:equivocation");
  });
});
