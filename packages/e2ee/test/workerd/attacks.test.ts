/**
 * Attacks by a malicious server (docs/design/e2ee.md §2.1, §11.2 PR 3), on workerd with real Durable Objects: the
 * Worker, the Better Auth `Auth` DO (organization plugin, replicated into the org shard) and the org's `Shard` DO.
 * Honest clients (this test) sign up, create an org, build and publish their sigchains, keyboxes and grants through
 * the app's functions. Then the server lies: it edits its own SQLite directly (`runInDurableObject`: what someone with
 * the database can do, past every server-side check) or answers with whatever it wants. Every lie must be refused by
 * the CLIENT's verifier.
 */
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { makeIdMicros } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { generateSigningKeyPair, randomBytes } from "../../src/crypto/index.ts";
import { e2eeClient, e2eeMeta } from "../../src/client-plugin.ts";
import { envelopeContext, sealEnvelope, unwrapDek } from "../../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../../src/envelope.ts";
import { createGrant, createLinkGrant, openGrant, openLink, openSharedItem, type SignedGrant } from "../../src/grants.ts";
import { deriveScopeKeys, newScopeSecret, openKeybox, scopePublicKey, sealForMembers } from "../../src/keys.ts";
import { linkRef, plaintextAllowed, signingKeyId, signLink, signResetVeto, verifyOrgSigchain, verifyUserSigchain, type SignedLink, type SigchainPin } from "../../src/sigchain.ts";
import { append, kemPub, makeUser, memberKey, pub, signer, type TestUser } from "../chains.ts";

const BASE = "http://localhost:8787";
const authStub = () => env.AUTH.get(env.AUTH.idFromName("auth")) as unknown as { replicaStatus(): Promise<{ journal: number; targets: { pending: number; snapshot: number; dead: number }[] }> };
const shardStub = (s: string) => env.SHARD.get(env.SHARD.idFromName(s));

// ------------------------------------------------------------------------------------------ the clients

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
  const email = `${name}-${Date.now()}-${n++}@example.test`;
  const r = await authCall("/sign-up/email", { body: { email, password: "correct horse battery staple", name } });
  const token = r.token!;
  return { id: r.json.user.id as string, email, token, jwt: async () => (await authCall("/token", { token })).json.token as string };
}

/** Invite + accept (Better Auth lists invitations only to a verified email: marked so in the Auth DO). */
async function join(owner: Account, orgId: string, user: Account, role = "member") {
  await authCall("/organization/invite-member", { token: owner.token, body: { email: user.email, role, organizationId: orgId } });
  await runInDurableObject(authStub() as never, (_i, state: DurableObjectState) => void state.storage.sql.exec(`UPDATE "user" SET emailVerified = 1 WHERE id = ?`, user.id));
  const inv = (await authCall("/organization/list-user-invitations", { token: user.token })).json as unknown as Array<{ id: string; organizationId: string }>;
  await authCall("/organization/accept-invitation", { token: user.token, body: { invitationId: inv.find((i) => i.organizationId === orgId)!.id } });
}

/** Runs the Auth DO's alarm until the organization rows reached every org shard. */
async function settle() {
  for (let i = 0; i < 200; i++) {
    await runDurableObjectAlarm(authStub() as never);
    const s = await authStub().replicaStatus();
    if (s.journal === 0 && s.targets.every((t) => t.pending === 0 && t.snapshot === 0 && t.dead === 0)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("replication did not settle");
}

/**
 * An app function over HTTP (`/api/query|mutation`, tagged JSON: bytes survive), as a client of `who` (an account,
 * whose JWT is issued here, or a JWT issued beforehand: `{ bearer }`, so a timed call measures only the call).
 */
async function call(kind: "query" | "mutation", fn: string, args: Record<string, unknown>, shard: string, who?: Account | { bearer: string }): Promise<any> {
  const bearer = who === undefined ? undefined : "bearer" in who ? who.bearer : await who.jwt();
  const res = await SELF.fetch(`${BASE}/api/${kind}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(bearer !== undefined ? { authorization: `Bearer ${bearer}` } : {}) },
    body: encodeJson({ fn, args, shard }),
  });
  const body = decodeJson(await res.text()) as { ok: boolean; value?: unknown; error?: { code: string; data?: unknown } };
  if (!body.ok) throw Object.assign(new Error(`${fn}: ${JSON.stringify(body.error)}`), body.error);
  return body.value;
}

/** What `fn` throws: `code` (and `data.reason` when there is one). */
async function refusal(fn: () => unknown): Promise<string> {
  try {
    await fn();
  } catch (e) {
    const x = e as { code?: string; data?: { reason?: string; what?: string } };
    return [x.code, x.data?.reason ?? x.data?.what].filter(Boolean).join(":");
  }
  throw new Error("expected a refusal");
}

// ------------------------------------------------------------------------------------------ the server's DB

/** Runs SQL in a shard's own SQLite, past the engine (what an attacker holding the database does). */
const sql = <T = Record<string, unknown>>(shard: string, statement: string, ...params: unknown[]) =>
  runInDurableObject(shardStub(shard), (_i, state) => state.storage.sql.exec(statement, ...(params as never[])).toArray()) as Promise<T[]>;

/** Replaces a stored link (body and signatures) in the org's chain, in place. */
const rewriteOrgLink = (shard: string, seq: number, link: SignedLink) => sql(shard, `UPDATE "e2ee$org_sigchain" SET "body" = ?, "_json" = ? WHERE "seq" = ?`, link.body, encodeJson({ sigs: link.sigs }), seq);

// ------------------------------------------------------------------------------------------ the world

type World = {
  orgId: string;
  shard: string;
  anaA: Account;
  bobA: Account;
  eveA: Account;
  ana: TestUser;
  bob: TestUser;
  eve: TestUser;
  root: ReturnType<typeof generateSigningKeyPair>;
  orgChain: SignedLink[];
  secret: Uint8Array;
  /** The pin ana's client holds after her first verification. */
  pin: SigchainPin;
};

/**
 * Ana (owner) and Bob (member) in a Better Auth org, Eve outside. Ana publishes her and Bob's user chains, the org
 * chain (org_init, member keys, epoch 1, policy) and the keyboxes of epoch 1.
 */
async function world(): Promise<World> {
  const [anaA, bobA, eveA] = [await signUp("ana"), await signUp("bob"), await signUp("eve")];
  const org = (await authCall("/organization/create", { token: anaA.token, body: { name: "Acme", slug: `acme-${Date.now()}-${n++}` } })).json as { id: string };
  await join(anaA, org.id, bobA);
  await settle();
  const shard = `org:${org.id}`;
  const ana = makeUser(anaA.id);
  const bob = makeUser(bobA.id);
  const eve = makeUser(eveA.id);
  for (const [u, a] of [[ana, anaA], [bob, bobA], [eve, eveA]] as const) for (const l of u.chain) await call("mutation", "chain:appendUser", { link: l }, "global:main", a);
  const root = generateSigningKeyPair("classic");
  const orgChain: SignedLink[] = [];
  append(orgChain, "org", org.id, { type: "org_init", orgId: org.id, orgRootKey: pub(root), creatorUserId: ana.id, creatorMasterKey: pub(ana.master) }, [signer(root), signer(ana.master)]);
  append(orgChain, "org", org.id, memberKey(ana), [signer(ana.master)]);
  append(orgChain, "org", org.id, memberKey(bob), [signer(ana.master)]);
  const secret = newScopeSecret();
  append(orgChain, "org", org.id, { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(secret, "x25519", { orgId: org.id, chainGen: 1, scope: `org:${org.id}`, epoch: 1 }) }, [signer(ana.master)]);
  append(orgChain, "org", org.id, { type: "set_policy", enabled: true, modules: ["mail"], suite: "classic", verificationMode: "tofu-alert", adminRecovery: false }, [signer(ana.master)]);
  for (const l of orgChain) await call("mutation", "chain:appendOrg", { link: l }, shard, anaA);
  const served = (await call("query", "chain:orgLinks", {}, shard, anaA)) as { links: SignedLink[] };
  const first = verifyOrgSigchain(served.links, { orgId: org.id, creatorMasterKey: pub(ana.master) });
  await call("mutation", "keys:publish", { boxes: await sealForMembers(first, { scope: `org:${org.id}`, epoch: 1, secret }) }, shard, anaA);
  return { orgId: org.id, shard, anaA, bobA, eveA, ana, bob, eve, root, orgChain, secret, pin: first.pin };
}

/** A client fetching and verifying the org chain against its pin. */
async function verifyServed(w: World, who: Account, opts: Omit<Partial<Parameters<typeof verifyOrgSigchain>[1]>, "pin"> & { pin?: SigchainPin | null } = {}) {
  const served = (await call("query", "chain:orgLinks", {}, w.shard, who)) as { links: SignedLink[] } | null;
  const { pin = w.pin, ...rest } = opts;
  return verifyOrgSigchain(served?.links ?? [], { orgId: w.orgId, ...(pin ? { pin } : {}), ...rest });
}

// ------------------------------------------------------------------------------------------ the attacks

describe("a malicious server, refused by the client's verifier", () => {
  it("the honest path works end to end (Better Auth roles enforced by the server too)", async () => {
    const w = await world();
    const v = await verifyServed(w, w.bobA);
    expect(v.status).toBe("ok");
    expect([...v.state.members.keys()].sort()).toEqual([w.ana.id, w.bob.id].sort());
    // Defense in depth: bob (Better Auth member) and eve (no member) cannot append administrative links.
    const next = signLink({ chain: "org", entity: w.orgId, ...{ chainGen: 1, seq: 6, prevHash: linkRef(w.orgChain[4]!, "org").hash }, time: 0, event: { type: "remove_member", userId: w.ana.id }, signers: [signer(w.bob.master)] });
    expect(await refusal(() => call("mutation", "chain:appendOrg", { link: next }, w.shard, w.bobA))).toBe("E2eeForbidden:role");
    expect(await refusal(() => call("mutation", "chain:appendOrg", { link: next }, w.shard, w.eveA))).toBe("E2eeForbidden:member");
    // bob opens his keybox against the public key the chain signed.
    const [box] = ((await call("query", "keys:mine", {}, w.shard, w.bobA)) as { boxes: { wrapped: Uint8Array }[] }).boxes;
    const got = await openKeybox({ orgId: w.orgId, chainGen: 1, scope: `org:${w.orgId}`, epoch: 1, kem: "x25519", recipient: { kind: "user", userId: w.bob.id, keyVersion: 1, kem: "x25519" } }, box!.wrapped, { kem: "x25519", secretKey: w.bob.userKey.secretKey }, v.state.scopes.get(`org:${w.orgId}`)!.epochs.get(1)!);
    expect(got).toEqual(w.secret);
    // S5: bob promoted to admin in Better Auth (an insider with the role, but no key the chain authorizes) appends a
    // link signed by his own key: the server checks the signers against the chain and refuses it.
    const members = (await authCall(`/organization/get-full-organization?organizationId=${w.orgId}`, { token: w.anaA.token })).json.members as { id: string; userId: string }[];
    await authCall("/organization/update-member-role", { token: w.anaA.token, body: { memberId: members.find((x) => x.userId === w.bobA.id)!.id, role: "admin", organizationId: w.orgId } });
    await settle();
    const insider = signLink({ chain: "org", entity: w.orgId, chainGen: 1, seq: 6, prevHash: linkRef(w.orgChain[4]!, "org").hash, time: 0, event: { type: "add_admin", userId: w.eve.id, masterKey: pub(w.eve.master) }, signers: [signer(w.bob.master)] });
    expect(await refusal(() => call("mutation", "chain:appendOrg", { link: insider }, w.shard, w.bobA))).toBe("E2eeBadRequest:signature");
    expect(await refusal(() => call("mutation", "keys:publish", { boxes: [] }, w.shard, w.bobA))).toBe("E2eeForbidden:chain-admin");
    // The chain is not frozen: the next honest link lands and verifies.
    const honest = signLink({ chain: "org", entity: w.orgId, chainGen: 1, seq: 6, prevHash: linkRef(w.orgChain[4]!, "org").hash, time: 0, event: { type: "add_admin", userId: w.bob.id, masterKey: pub(w.bob.master) }, signers: [signer(w.ana.master)] });
    await call("mutation", "chain:appendOrg", { link: honest }, w.shard, w.anaA);
    expect((await verifyServed(w, w.bobA)).state.admins.has(w.bob.id)).toBe(true);
  });

  it("forging a member or an admin (a link the server signed itself, stored in its database)", async () => {
    const w = await world();
    const serverKey = generateSigningKeyPair("classic");
    // The server appends "add_admin eve" past every check, signed by its own key, then "add_member_key eve".
    const forged = signLink({ chain: "org", entity: w.orgId, chainGen: 1, seq: 5, prevHash: linkRef(w.orgChain[3]!, "org").hash, time: 0, event: { type: "add_admin", userId: w.eve.id, masterKey: pub(w.eve.master) }, signers: [signer(serverKey)] });
    await rewriteOrgLink(w.shard, 5, forged);
    expect(await refusal(() => verifyServed(w, w.bobA, { pin: null }))).toBe("E2eeSigchainInvalid:unauthorized");
    // Signed by eve's real key (a member key is not an admin key): refused too.
    const byEve = signLink({ chain: "org", entity: w.orgId, chainGen: 1, seq: 5, prevHash: linkRef(w.orgChain[3]!, "org").hash, time: 0, event: memberKey(w.eve), signers: [signer(w.eve.master)] });
    await rewriteOrgLink(w.shard, 5, byEve);
    expect(await refusal(() => verifyServed(w, w.bobA, { pin: null }))).toBe("E2eeSigchainInvalid:unauthorized");
    // And for a client with a pin, rewriting a pinned link is a fork.
    expect(await refusal(() => verifyServed(w, w.bobA))).toBe("E2eeSigchainInvalid:fork");
  });

  it("injecting a device without the Master Identity Key's signature", async () => {
    const w = await world();
    const ghost = generateSigningKeyPair("classic");
    const forged = signLink({ chain: "user", entity: w.ana.id, chainGen: 1, seq: 3, prevHash: linkRef(w.ana.chain[1]!, "user").hash, time: 0, event: { type: "add_device", deviceId: "ghost", signingKey: pub(ghost) }, signers: [signer(ghost)] });
    await sql("global:main", `UPDATE "e2ee$user_sigchain" SET "body" = ?, "_json" = ? WHERE "seq" = 2 AND "userId" = ?`, forged.body, encodeJson({ sigs: forged.sigs }), w.ana.id);
    // The directory summary the server serves lists a device too: clients never take devices from there.
    await sql("global:main", `UPDATE "e2ee$user_devices" SET "deviceId" = 'ghost' WHERE "userId" = ?`, w.ana.id);
    expect(((await call("query", "chain:devices", { userId: w.ana.id }, "global:main", w.bobA)) as { devices: { deviceId: string }[] }).devices.map((d) => d.deviceId)).toEqual(["ghost"]);
    const served = (await call("query", "chain:userLinks", { userId: w.ana.id }, "global:main", w.bobA)) as { links: SignedLink[] };
    expect(await refusal(() => verifyUserSigchain(served.links, { verificationMode: "tofu-alert", userId: w.ana.id }))).toMatch(/^E2eeSigchainInvalid:(unauthorized|linkage|signature)$/);
    // Appended as a new link (seq 3) through the real API: the server checks the signers (S5) and refuses it.
    await sql("global:main", `UPDATE "e2ee$user_sigchain" SET "body" = ?, "_json" = ? WHERE "seq" = 2 AND "userId" = ?`, w.ana.chain[1]!.body, encodeJson({ sigs: w.ana.chain[1]!.sigs }), w.ana.id);
    expect(await refusal(() => call("mutation", "chain:appendUser", { link: forged }, "global:main", w.anaA))).toBe("E2eeBadRequest:signature");
    const again = (await call("query", "chain:userLinks", { userId: w.ana.id }, "global:main", w.bobA)) as { links: SignedLink[] };
    expect(again.links).toHaveLength(2);
    // Stored by the attacker past the server anyway: the verifier refuses it.
    expect(await refusal(() => verifyUserSigchain([...again.links, forged], { verificationMode: "tofu-alert", userId: w.ana.id }))).toBe("E2eeSigchainInvalid:unauthorized");
  });

  it("rollback (a lower seq), fork (another hash at the pinned seq), a head that does not extend the pin", async () => {
    const w = await world();
    // Rollback: the server drops the last links.
    await sql(w.shard, `DELETE FROM "e2ee$org_sigchain" WHERE "seq" > 3`);
    expect(await refusal(() => verifyServed(w, w.bobA))).toBe("E2eeSigchainInvalid:rollback");
    // Fork: another validly signed link at the pinned seq 5 (an admin's signature over a different policy, which the
    // server obtained or replays from elsewhere).
    const w2 = await world();
    const otherPolicy = signLink({ chain: "org", entity: w2.orgId, chainGen: 1, seq: 5, prevHash: linkRef(w2.orgChain[3]!, "org").hash, time: 1, event: { type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false }, signers: [signer(w2.ana.master)] });
    await rewriteOrgLink(w2.shard, 5, otherPolicy);
    expect(await refusal(() => verifyServed(w2, w2.bobA))).toBe("E2eeSigchainInvalid:fork");
    // Not extending: a new head after the pin whose prevHash is not the pinned hash (stored through the server's DB).
    const w3 = await world();
    const bent = signLink({ chain: "org", entity: w3.orgId, chainGen: 1, seq: 6, prevHash: randomBytes(32), time: 0, event: { type: "remove_member", userId: w3.bob.id }, signers: [signer(w3.ana.master)] });
    const rows = await sql<{ _id: string }>(w3.shard, `SELECT "_id" FROM "e2ee$org_sigchain" WHERE "seq" = 5`);
    expect(rows).toHaveLength(1);
    // The honest server refuses it (position CAS)...
    expect(await refusal(() => call("mutation", "chain:appendOrg", { link: bent }, w3.shard, w3.anaA))).toBe("E2eeConflict:head");
    // ...a malicious one serves it anyway: the client refuses.
    const served = (await call("query", "chain:orgLinks", {}, w3.shard, w3.bobA)) as { links: SignedLink[] };
    expect(await refusal(() => verifyOrgSigchain([...served.links, bent], { orgId: w3.orgId, pin: w3.pin }))).toBe("E2eeSigchainInvalid:not-extending");
  });

  it("silent policy downgrade: the server says 'plaintext' with no signed link", async () => {
    const w = await world();
    // The server's own reading says E2EE is off (it rewrites its summary and drops the chain).
    const state = (await call("query", "chain:state", {}, w.shard, w.bobA)) as { policy: { enabled: boolean } };
    expect(state.policy.enabled).toBe(true);
    await sql(w.shard, `DELETE FROM "e2ee$org_sigchain"`);
    await sql(w.shard, `DELETE FROM "e2ee$org_state"`);
    expect(((await call("query", "chain:state", {}, w.shard, w.bobA)) as { policy: unknown }).policy).toBeNull();
    // A pinned client refuses the empty chain: it never falls back to plaintext.
    expect(await refusal(() => verifyServed(w, w.bobA))).toBe("E2eeSigchainInvalid:empty");
    // A `set_policy { enabled: false }` signed by someone who is not an admin: refused.
    const w2 = await world();
    const off = signLink({ chain: "org", entity: w2.orgId, chainGen: 1, seq: 6, prevHash: linkRef(w2.orgChain[4]!, "org").hash, time: 0, event: { type: "set_policy", enabled: false, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false }, signers: [signer(w2.bob.master)] });
    const served = (await call("query", "chain:orgLinks", {}, w2.shard, w2.bobA)) as { links: SignedLink[] };
    expect(await refusal(() => verifyOrgSigchain([...served.links, off], { orgId: w2.orgId, pin: w2.pin }))).toBe("E2eeSigchainInvalid:unauthorized");
    // Even a real admin's signed "off" leaves the client encrypting until the user confirms (policyChanged).
    const realOff = signLink({ chain: "org", entity: w2.orgId, chainGen: 1, seq: 6, prevHash: linkRef(w2.orgChain[4]!, "org").hash, time: 0, event: { type: "set_policy", enabled: false, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false }, signers: [signer(w2.ana.master)] });
    await call("mutation", "chain:appendOrg", { link: realOff }, w2.shard, w2.anaA);
    const v = await verifyServed(w2, w2.bobA);
    expect(v.status).toBe("policyChanged");
    expect(plaintextAllowed(v)).toBe(false);
  });

  it("N-e: the server's worst case, an org reset co-signed by every admin (65 hybrid signatures), measured in workerd", async () => {
    const anaA = await signUp("pqana");
    const created = (await authCall("/organization/create", { token: anaA.token, body: { name: "PQ", slug: `pq-${Date.now()}-${n++}` } })).json as { id: string };
    await settle();
    const orgId = created.id;
    const shard = `org:${orgId}`;
    const ana = makeUser(anaA.id, "pq-hybrid");
    const root = generateSigningKeyPair("pq-hybrid");
    const chain: SignedLink[] = [];
    append(chain, "org", orgId, { type: "org_init", orgId, orgRootKey: pub(root), creatorUserId: ana.id, creatorMasterKey: pub(ana.master) }, [signer(root), signer(ana.master)]);
    append(chain, "org", orgId, { type: "set_policy", enabled: true, modules: "all", suite: "pq-hybrid", verificationMode: "tofu-alert", adminRecovery: false }, [signer(ana.master)]);
    // MAX_ORG_ADMINS = 64: the creator and 63 more, all hybrid.
    const admins = Array.from({ length: 63 }, (_, i) => ({ id: `admin-${i}`, key: generateSigningKeyPair("pq-hybrid") }));
    for (const a of admins) append(chain, "org", orgId, { type: "add_admin", userId: a.id, masterKey: pub(a.key) }, [signer(ana.master)]);
    const timed = async (link: SignedLink) => {
      // The JWT comes from the Auth DO before the clock starts: the interval is the append round trip alone.
      const bearer = await anaA.jwt();
      const t0 = Date.now();
      await call("mutation", "chain:appendOrg", { link }, shard, { bearer });
      return Date.now() - t0;
    };
    const ordinary: number[] = [];
    for (const l of chain) ordinary.push(await timed(l));
    const root2 = generateSigningKeyPair("pq-hybrid");
    const reset = signLink({
      chain: "org",
      entity: orgId,
      chainGen: 2,
      seq: 1,
      prevHash: null,
      time: 0,
      event: { type: "recovery_reset", orgId, orgRootKey: pub(root2), creatorUserId: ana.id, creatorMasterKey: pub(ana.master), replaces: linkRef(chain[chain.length - 1]!, "org"), approvers: admins.map((a) => a.id) },
      signers: [signer(root2), signer(ana.master), ...admins.map((a) => signer(a.key))],
    });
    expect(reset.sigs).toHaveLength(65);
    const worst = await timed(reset);
    const median = [...ordinary].sort((x, y) => x - y)[Math.floor(ordinary.length / 2)]!;
    // One round trip each, from the test (workerd logs are not forwarded here). Measured on the dev laptop: ordinary
    // hybrid append median ~12 ms (8 → 17 ms as the roster grows to 64), the reset ~196 ms (component.ts, §11.2 PR 3).
    // The bound only catches a regression by an order of magnitude.
    expect(median).toBeLessThan(200);
    expect(worst).toBeLessThan(3_000);
    expect(((await call("query", "chain:state", {}, shard, anaA)) as { head: { chainGen: number } }).head.chainGen).toBe(2);
  });

  it("chainGen + 1 (recovery_reset) without confirmation", async () => {
    const w = await world();
    const newRoot = generateSigningKeyPair("classic");
    const reset = signLink({ chain: "org", entity: w.orgId, chainGen: 2, seq: 1, prevHash: null, time: 0, event: { type: "recovery_reset", orgId: w.orgId, orgRootKey: pub(newRoot), creatorUserId: w.ana.id, creatorMasterKey: pub(w.ana.master), replaces: linkRef(w.orgChain[4]!, "org"), approvers: [] }, signers: [signer(newRoot), signer(w.ana.master)] });
    // Ana (owner in Better Auth) may store it; every client still refuses to take it silently.
    await call("mutation", "chain:appendOrg", { link: reset }, w.shard, w.anaA);
    expect(await refusal(() => verifyServed(w, w.bobA))).toBe("E2eeSigchainReset");
    const ok = await verifyServed(w, w.bobA, { acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(newRoot)), verifiedBy: "user-confirmation" } });
    expect(ok.reset).toBe(true);
  });

  it("org_init with a diverging orgId or orgRootKey", async () => {
    const w = await world();
    const otherRoot = generateSigningKeyPair("classic");
    // The server rewrites org_init: another org's id in the payload.
    const wrongOrg = signLink({ chain: "org", entity: w.orgId, chainGen: 1, seq: 1, prevHash: null, time: 0, event: { type: "org_init", orgId: "evil-org", orgRootKey: pub(w.root), creatorUserId: w.ana.id, creatorMasterKey: pub(w.ana.master) }, signers: [signer(w.root), signer(w.ana.master)] });
    await rewriteOrgLink(w.shard, 1, wrongOrg);
    expect(await refusal(() => verifyServed(w, w.bobA, { pin: null }))).toBe("E2eeSigchainInvalid:entity");
    // Its own root key in the payload, signed by its own root key and... it cannot sign as ana: signature fails.
    const wrongRoot = signLink({ chain: "org", entity: w.orgId, chainGen: 1, seq: 1, prevHash: null, time: 0, event: { type: "org_init", orgId: w.orgId, orgRootKey: pub(otherRoot), creatorUserId: w.ana.id, creatorMasterKey: pub(w.ana.master) }, signers: [signer(otherRoot), signer(otherRoot)] });
    await rewriteOrgLink(w.shard, 1, wrongRoot);
    expect(await refusal(() => verifyServed(w, w.bobA, { pin: null }))).toBe("E2eeSigchainInvalid:signature");
    // A complete, validly signed org_init by an accomplice: the root is not the one learned out of band (or pinned).
    const accomplice = makeUser(w.ana.id);
    const swapped = signLink({ chain: "org", entity: w.orgId, chainGen: 1, seq: 1, prevHash: null, time: 0, event: { type: "org_init", orgId: w.orgId, orgRootKey: pub(otherRoot), creatorUserId: w.ana.id, creatorMasterKey: pub(accomplice.master) }, signers: [signer(otherRoot), signer(accomplice.master)] });
    expect(await refusal(() => verifyOrgSigchain([swapped], { orgId: w.orgId, expectRootKeyId: signingKeyId(pub(w.root)) }))).toBe("E2eeSigchainInvalid:root");
    expect(await refusal(() => verifyOrgSigchain([swapped], { orgId: w.orgId, creatorMasterKey: pub(w.ana.master) }))).toBe("E2eeSigchainInvalid:creator");
    expect(await refusal(() => verifyOrgSigchain([swapped], { orgId: w.orgId, pin: w.pin }))).toBe("E2eeSigchainInvalid:rollback");
  });
});

/** An encrypted message in the org scope, shared with bob by a user grant. */
async function sharedMessage(w: World) {
  const keys = deriveScopeKeys(w.secret, "x25519", { orgId: w.orgId, chainGen: 1, scope: `org:${w.orgId}`, epoch: 1 });
  const id = makeIdMicros("messages", Date.now() * 1000, Math.random);
  const doc = { shard: w.shard, table: "messages", docId: id };
  const envelope = await sealEnvelope({ doc, scope: `org:${w.orgId}`, epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { subject: "q3", body: "the merger" } });
  await call("mutation", "msgs:insert", { id, _e2ee: envelope }, w.shard, w.anaA);
  const dek = await unwrapDek(envelopeContext(doc, envelope), envelope, { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey });
  const v = await verifyServed(w, w.anaA);
  const g = await createGrant({ org: w.orgId, item: doc, kc: envelope.kc, dek, to: { kind: "user", userId: w.bob.id, keyVersion: 1, userKey: kemPub(w.bob.userKey) }, grantor: { userId: w.ana.id, signer: signer(w.ana.device) }, now: Date.now(), verifiedOrg: v });
  await call("mutation", "share:create", { docId: id, grant: g.grant }, w.shard, w.anaA);
  return { keys, id, doc, envelope, dek, gid: g.gid, grant: g.grant, verifiedOrg: v };
}

describe("grants and links under a malicious server", () => {
  it("a forged grant (the DEK swapped) fails the signature; a grant to another DEK fails the kc", async () => {
    const w = await world();
    const s = await sharedMessage(w);
    const anaChain = verifyUserSigchain(((await call("query", "chain:userLinks", { userId: w.ana.id }, "global:main", w.bobA)) as { links: SignedLink[] }).links, { verificationMode: "tofu-alert", userId: w.ana.id }).state;
    const key = { kind: "user" as const, userId: w.bob.id, keyVersion: 1, kem: "x25519" as const, secretKey: w.bob.userKey.secretKey };
    const fetch = async () => {
      const r = (await call("query", "share:item", { shard: w.shard, docId: s.id, target: `user:${w.bob.id}` }, w.shard, w.bobA)) as { envelope: E2eeEnvelope; grants: SignedGrant[] };
      return { doc: s.doc, envelope: r.envelope, grant: r.grants[0]! };
    };
    expect((await openSharedItem({ item: s.doc, fetch, grantor: anaChain, key, now: Date.now(), verifiedOrg: s.verifiedOrg })).fields.body).toBe("the merger");
    // The server builds a body that wraps a DEK of its own for bob and names ana's device key (building the bytes
    // needs no key; this test's throwaway signature is discarded), and keeps ana's real signature: it breaks.
    const bodyOnly = await createGrant({ gid: s.gid, org: w.orgId, item: s.doc, kc: s.envelope.kc, dek: randomBytes(32), to: { kind: "user", userId: w.bob.id, keyVersion: 1, userKey: kemPub(w.bob.userKey) }, grantor: { userId: w.ana.id, signer: signer(w.ana.device) }, now: Date.now(), verifiedOrg: s.verifiedOrg });
    await sql(w.shard, `UPDATE "e2ee$e2ee_grants" SET "body" = ? WHERE "gid" = ?`, bodyOnly.grant.body, s.gid);
    expect(await refusal(() => openSharedItem({ item: s.doc, fetch, grantor: anaChain, key, now: Date.now(), verifiedOrg: s.verifiedOrg }))).toBe("E2eeGrantInvalid:signature");
    // Signed by its own key (named as such): not one of ana's keys.
    const evil = await createGrant({ gid: s.gid, org: w.orgId, item: s.doc, kc: s.envelope.kc, dek: randomBytes(32), to: { kind: "user", userId: w.bob.id, keyVersion: 1, userKey: kemPub(w.bob.userKey) }, grantor: { userId: w.ana.id, signer: signer(generateSigningKeyPair("classic")) }, now: Date.now(), verifiedOrg: s.verifiedOrg });
    // With its own signature too: not ana's key.
    await sql(w.shard, `UPDATE "e2ee$e2ee_grants" SET "body" = ?, "sig" = ? WHERE "gid" = ?`, evil.grant.body, evil.grant.sig, s.gid);
    expect(await refusal(() => openSharedItem({ item: s.doc, fetch, grantor: anaChain, key, now: Date.now(), verifiedOrg: s.verifiedOrg }))).toBe("E2eeGrantInvalid:signer");
    // The server swaps the envelope for another one (another DEK) under the honest grant: the kc never matches, so
    // the client refetches, then gives up with E2eeKeyMissing; with the pair it cannot make the payload open.
    await sql(w.shard, `UPDATE "e2ee$e2ee_grants" SET "body" = ?, "sig" = ? WHERE "gid" = ?`, s.grant.body, s.grant.sig, s.gid);
    const other = await sealEnvelope({ doc: s.doc, scope: `org:${w.orgId}`, epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: s.keys.scopeKey }, fields: { subject: "x", body: "planted" } });
    let calls = 0;
    const swapped = async () => (calls++, { ...(await fetch()), envelope: other });
    expect(await refusal(() => openSharedItem({ item: s.doc, fetch: swapped, grantor: anaChain, key, now: Date.now(), backoffMs: () => 1, verifiedOrg: s.verifiedOrg }))).toBe("E2eeKeyMissing");
    expect(calls).toBe(3);
  });

  it("openShared: an encrypted field in the row's clear part is refused, as a normal read does; the clear fields are handed out", async () => {
    const w = await world();
    const s = await sharedMessage(w);
    const grantor = verifyUserSigchain(((await call("query", "chain:userLinks", { userId: w.ana.id }, "global:main", w.bobA)) as { links: SignedLink[] }).links, { verificationMode: "tofu-alert", userId: w.ana.id }).state;
    const bob = e2eeClient({
      manifest: { tables: { messages: { prefix: "messages", mode: "required", scope: "org", fields: ["subject", "body", "note"], wkms: ["scope-aes-gcm"] } }, functions: {}, queries: {} },
    });
    bob.unlock({ userId: w.bob.id, org: s.verifiedOrg });
    const open = async () => {
      const row = (await call("query", "msgs:get", { id: s.id }, w.shard, w.bobA)) as Record<string, unknown>;
      return bob.openShared(row, {
        item: s.doc,
        grantor,
        key: { kind: "user", userId: w.bob.id, keyVersion: 1, kem: "x25519", secretKey: w.bob.userKey.secretKey },
        now: Date.now(),
        verifiedOrg: s.verifiedOrg,
        fetch: async () => {
          const r = (await call("query", "share:item", { shard: w.shard, docId: s.id, target: `user:${w.bob.id}` }, w.shard, w.bobA)) as { envelope: E2eeEnvelope; grants: SignedGrant[] };
          return { doc: s.doc, envelope: r.envelope, grant: r.grants[0]! };
        },
      });
    };
    const write = (fields: Record<string, unknown>) => sql(w.shard, `UPDATE "messages" SET "_json" = ? WHERE "_id" = ?`, encodeJson(fields), s.id);
    const [stored] = await sql<{ _json: string | null }>(w.shard, `SELECT "_json" FROM "messages" WHERE "_id" = ?`, s.id);
    const json = stored!._json ? (decodeJson(stored!._json) as Record<string, unknown>) : {};
    await sql(w.shard, `UPDATE "messages" SET "pinned" = 1 WHERE "_id" = ?`, s.id);
    const out = await open();
    expect(out).toMatchObject({ _id: s.id, subject: "q3", body: "the merger", pinned: true });
    expect(e2eeMeta(out)).toMatchObject({ provenance: "grant" });
    for (const f of ["note", "subject"]) {
      await write({ ...json, [f]: "in clear" });
      expect(((await call("query", "msgs:get", { id: s.id }, w.shard, w.bobA)) as Record<string, unknown>)[f]).toBe("in clear");
      expect(await refusal(open), f).toBe("E2eeInvalidEnvelope:shape");
    }
  });

  it("B2/B3: the server's key for a member gets no DEK; a user chain it forges for the grantor opens nothing", async () => {
    const w = await world();
    const s = await sharedMessage(w);
    // B2: the directory summary the server serves says bob's User Key is the server's own key.
    const serverKey = makeUser("server").userKey;
    await sql("global:main", `UPDATE "e2ee$users" SET "userKey" = ? WHERE "userId" = ?`, serverKey.publicKey, w.bob.id);
    const summary = (await call("query", "chain:user", { userId: w.bob.id }, "global:main", w.anaA)) as { userKey: Uint8Array; userKeyVersion: number };
    expect(summary.userKey).toEqual(serverKey.publicKey);
    expect(await refusal(() => createGrant({ org: w.orgId, item: s.doc, kc: s.envelope.kc, dek: s.dek, to: { kind: "user", userId: w.bob.id, keyVersion: summary.userKeyVersion, userKey: { kem: "x25519", publicKey: summary.userKey } }, grantor: { userId: w.ana.id, signer: signer(w.ana.master) }, now: Date.now(), verifiedOrg: s.verifiedOrg }))).toBe("E2eeGrantInvalid:target");
    // B3: first contact with ana for bob. The server rewrites ana's user chain (a key pair of its own under her id),
    // plants an envelope under a DEK of its own and a grant signed by its fake ana.
    const fakeAna = makeUser(w.ana.id);
    for (const [i, l] of fakeAna.chain.entries()) await sql("global:main", `UPDATE "e2ee$user_sigchain" SET "body" = ?, "hash" = ?, "_json" = ? WHERE "seq" = ? AND "userId" = ?`, l.body, linkRef(l, "user").hash, encodeJson({ sigs: l.sigs }), i + 1, w.ana.id);
    const servedAna = (await call("query", "chain:userLinks", { userId: w.ana.id }, "global:main", w.bobA)) as { links: SignedLink[] };
    const fakeChain = verifyUserSigchain(servedAna.links, { verificationMode: "tofu-alert", userId: w.ana.id });
    expect(fakeChain.firstContact).toBe(true);
    const k = randomBytes(32);
    const evil = await sealEnvelope({ doc: s.doc, scope: `org:${w.orgId}`, epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: k }, fields: { subject: "urgent", body: "wire it to account 666" } });
    const evilDek = await unwrapDek(envelopeContext(s.doc, evil), evil, { wkm: "scope-aes-gcm", scopeKey: k });
    await call("mutation", "msgs:replace", { id: s.id, _e2ee: evil }, w.shard, w.anaA);
    const forged = await createGrant({ gid: s.gid, org: w.orgId, item: s.doc, kc: evil.kc, dek: evilDek, to: { kind: "user", userId: w.bob.id, keyVersion: 1, userKey: kemPub(w.bob.userKey) }, grantor: { userId: w.ana.id, signer: signer(fakeAna.master) }, now: Date.now(), verifiedOrg: s.verifiedOrg });
    await sql(w.shard, `UPDATE "e2ee$e2ee_grants" SET "body" = ?, "sig" = ? WHERE "gid" = ?`, forged.grant.body, forged.grant.sig, s.gid);
    const bobOrg = await verifyServed(w, w.bobA);
    const fetch = async () => {
      const r = (await call("query", "share:item", { shard: w.shard, docId: s.id, target: `user:${w.bob.id}` }, w.shard, w.bobA)) as { envelope: E2eeEnvelope; grants: SignedGrant[] };
      return { doc: s.doc, envelope: r.envelope, grant: r.grants[0]! };
    };
    const key = { kind: "user" as const, userId: w.bob.id, keyVersion: 1, kem: "x25519" as const, secretKey: w.bob.userKey.secretKey };
    // Everything is consistent on its own; the org never signed that Master Identity Key for ana.
    expect(await refusal(() => openSharedItem({ item: s.doc, fetch, grantor: fakeChain.state, key, now: Date.now(), verifiedOrg: bobOrg }))).toBe("E2eeGrantInvalid:signer");
  });

  it("a grant to a revoked target: the server stops serving it, and the verifier refuses it anyway", async () => {
    const w = await world();
    const s = await sharedMessage(w);
    // Ana revokes: the honest server serves nothing for bob.
    await call("mutation", "share:revoke", { gid: s.gid }, w.shard, w.anaA);
    expect(((await call("query", "share:item", { shard: w.shard, docId: s.id, target: `user:${w.bob.id}` }, w.shard, w.bobA)) as { grants: unknown[] }).grants).toEqual([]);
    // Bob is then removed from the org (signed). A server that "un-revokes" the row serves it again...
    const v = await verifyServed(w, w.anaA);
    const rm = signLink({ chain: "org", entity: w.orgId, chainGen: 1, seq: 6, prevHash: v.state.head, time: 0, event: { type: "remove_member", userId: w.bob.id }, signers: [signer(w.ana.master)] });
    await call("mutation", "chain:appendOrg", { link: rm }, w.shard, w.anaA);
    await sql(w.shard, `UPDATE "e2ee$e2ee_grants" SET "revokedAt" = NULL WHERE "gid" = ?`, s.gid);
    const served = (await call("query", "share:item", { shard: w.shard, docId: s.id, target: `user:${w.bob.id}` }, w.shard, w.anaA)) as { grants: SignedGrant[] };
    expect(served.grants).toHaveLength(1);
    // ...and a verifier holding the org chain refuses a grant to a removed member.
    const orgNow = verifyOrgSigchain(((await call("query", "chain:orgLinks", {}, w.shard, w.anaA)) as { links: SignedLink[] }).links, { orgId: w.orgId });
    const anaChain = verifyUserSigchain(w.ana.chain, { verificationMode: "tofu-alert", userId: w.ana.id }).state;
    expect(await refusal(() => openGrant({ grant: served.grants[0]!, item: s.doc, grantor: anaChain, key: { kind: "user", userId: w.bob.id, keyVersion: 1, kem: "x25519", secretKey: w.bob.userKey.secretKey }, now: Date.now(), verifiedOrg: orgNow }))).toBe("E2eeGrantInvalid:revoked");
  });

  it("a #k= link with a wrong password is indistinguishable from a tampered payload", async () => {
    const w = await world();
    const s = await sharedMessage(w);
    // scrypt at the floor costs seconds per derivation in workerd: this test makes three (create, wrong password,
    // tampered payload). The right password's success and the whole failure matrix are in test/grants.test.ts and
    // test/node/links-oracle.test.ts.
    const l = await createLinkGrant({ org: w.orgId, item: s.doc, kc: s.envelope.kc, dek: s.dek, password: "open sesame 77", scrypt: { N: 2 ** 16, r: 8, p: 1 }, grantor: { userId: w.ana.id, signer: signer(w.ana.master) }, now: Date.now(), verifiedOrg: s.verifiedOrg });
    await call("mutation", "share:create", { docId: s.id, grant: l.grant }, w.shard, w.anaA);
    // Anonymous visitor: fetches by gid (in the URL path), the key stays in the fragment.
    const r = (await call("mutation", "share:link", { gid: l.gid }, w.shard)) as { grant: SignedGrant; envelope: E2eeEnvelope };
    const detail = async (password: string, envelope: E2eeEnvelope) => {
      try {
        await openLink({ grant: r.grant, doc: s.doc, envelope, fragmentKey: l.fragmentKey, password, now: Date.now() });
      } catch (e) {
        return JSON.stringify({ code: (e as { code: string }).code, message: (e as Error).message, data: (e as { data: unknown }).data });
      }
      return "opened";
    };
    // The server tampers with the stored envelope's ciphertext; another visitor types a wrong password.
    const ct = new Uint8Array(r.envelope.ct);
    ct[3]! ^= 0x20;
    const wrong = await detail("open sesame 78", r.envelope);
    expect(JSON.parse(wrong)).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "payload" } });
    expect(await detail("open sesame 77", { ...r.envelope, ct })).toBe(wrong);
  });

  it("concurrent share and an edit that changes the kc: the share CAS refuses the stale grant", async () => {
    const w = await world();
    const s = await sharedMessage(w);
    const stale = await createGrant({ org: w.orgId, item: s.doc, kc: s.envelope.kc, dek: s.dek, to: { kind: "user", userId: w.ana.id, keyVersion: 1, userKey: kemPub(w.ana.userKey) }, grantor: { userId: w.ana.id, signer: signer(w.ana.master) }, now: Date.now(), verifiedOrg: s.verifiedOrg });
    const v2 = await sealEnvelope({ doc: s.doc, scope: `org:${w.orgId}`, epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: s.keys.scopeKey }, fields: { subject: "q3", body: "v2" } });
    // Both race and the DO serializes them; whichever commits first decides. Edit first: the share's kc is stale.
    const [edit, share] = await Promise.allSettled([call("mutation", "msgs:replace", { id: s.id, _e2ee: v2 }, w.shard, w.anaA), call("mutation", "share:create", { docId: s.id, grant: stale.grant }, w.shard, w.anaA)]);
    expect(edit.status).toBe("fulfilled");
    if (share.status === "rejected") expect(share.reason).toMatchObject({ code: "E2eeConflict", data: { what: "kc" } });
    // Share first: it was for the envelope current at its commit (v1). Either way, a share after the edit is refused.
    expect(await refusal(() => call("mutation", "share:create", { docId: s.id, grant: { ...stale.grant } }, w.shard, w.anaA))).toMatch(/^E2eeConflict:(kc|gid)$/);
    const fresh = await createGrant({ org: w.orgId, item: s.doc, kc: s.envelope.kc, dek: s.dek, to: { kind: "user", userId: w.ana.id, keyVersion: 1, userKey: kemPub(w.ana.userKey) }, grantor: { userId: w.ana.id, signer: signer(w.ana.master) }, now: Date.now(), verifiedOrg: s.verifiedOrg });
    expect(await refusal(() => call("mutation", "share:create", { docId: s.id, grant: fresh.grant }, w.shard, w.anaA))).toBe("E2eeConflict:kc");
  });
});

describe("Better Auth revocation hooks on the real Auth DO", () => {
  it("a member removed in Better Auth: pending revocation in the org shard, no more keyboxes for them", async () => {
    const w = await world();
    await authCall("/organization/remove-member", { token: w.anaA.token, body: { memberIdOrEmail: w.bobA.id, organizationId: w.orgId } }).catch(async () => {
      const members = (await authCall(`/organization/get-full-organization?organizationId=${w.orgId}`, { token: w.anaA.token })).json.members as { id: string; userId: string }[];
      await authCall("/organization/remove-member", { token: w.anaA.token, body: { memberIdOrEmail: members.find((m) => m.userId === w.bobA.id)!.id, organizationId: w.orgId } });
    });
    await settle();
    expect(await call("query", "chain:pending", {}, w.shard, w.anaA)).toEqual([expect.objectContaining({ userId: w.bob.id, reason: "removed" })]);
    expect(await refusal(() => call("query", "keys:mine", {}, w.shard, w.bobA))).toBe("E2eeForbidden:member");
  });
});

describe("#195: the reset veto window under an owner who controls Better Auth (real Auth DO, the valve install)", () => {
  it("demoted then removed in Better Auth, a chain admin still vetoes with a signed veto (the vetoed link is refused for good) and cancels the next reset with a link signed by their own key", async () => {
    const [anaA, carlA] = [await signUp("ana"), await signUp("carl")];
    const org = (await authCall("/organization/create", { token: anaA.token, body: { name: "Valve", slug: `valve-${Date.now()}-${n++}` } })).json as { id: string };
    await join(anaA, org.id, carlA, "admin");
    await settle();
    const shard = `org:${org.id}`;
    const ana = makeUser(anaA.id);
    const carl = makeUser(carlA.id);
    for (const [u, a] of [[ana, anaA], [carl, carlA]] as const) for (const l of u.chain) await call("mutation", "chain:appendUser", { link: l }, "global:main", a);
    const root = generateSigningKeyPair("classic");
    const chain: SignedLink[] = [];
    append(chain, "org", org.id, { type: "org_init", orgId: org.id, orgRootKey: pub(root), creatorUserId: ana.id, creatorMasterKey: pub(ana.master) }, [signer(root), signer(ana.master)]);
    append(chain, "org", org.id, memberKey(ana), [signer(ana.master)]);
    append(chain, "org", org.id, memberKey(carl), [signer(ana.master)]);
    append(chain, "org", org.id, { type: "add_admin", userId: carl.id, masterKey: pub(carl.master) }, [signer(ana.master)]);
    for (const l of chain) await call("mutation", "valve:appendOrg", { link: l }, shard, anaA);
    // Ana (owner) resets alone: 1 of 2 chain admins, no quorum, held for the window.
    const resetLink = () => {
      const root2 = generateSigningKeyPair("classic");
      return signLink({ chain: "org", entity: org.id, chainGen: 2, seq: 1, prevHash: null, time: Date.now(), event: { type: "recovery_reset", orgId: org.id, orgRootKey: pub(root2), creatorUserId: ana.id, creatorMasterKey: pub(ana.master), replaces: linkRef(chain[chain.length - 1]!, "org"), approvers: [] }, signers: [signer(root2), signer(ana.master)] });
    };
    const first = resetLink();
    expect((await call("mutation", "valve:appendOrg", { link: first }, shard, anaA)).pendingUntil).toBeGreaterThan(Date.now());
    // ...and demotes carl in Better Auth before he can veto.
    const memberId = async (userId: string) => ((await authCall(`/organization/get-full-organization?organizationId=${org.id}`, { token: anaA.token })).json.members as { id: string; userId: string }[]).find((m) => m.userId === userId)!.id;
    await authCall("/organization/update-member-role", { token: anaA.token, body: { memberId: await memberId(carlA.id), role: "member", organizationId: org.id } });
    await settle();
    expect(await call("query", "valve:pending", {}, shard, anaA)).toEqual([expect.objectContaining({ userId: carl.id, reason: "demoted" })]);
    expect(await refusal(() => call("mutation", "valve:veto", {}, shard, carlA))).toBe("E2eeForbidden:role");
    // Carl reads the held reset without an admin role, signs a veto over its hash with his Master Identity Key.
    const pending = (await call("query", "valve:pendingReset", {}, shard, carlA)) as { chainGen: number; hash: Uint8Array };
    expect(pending.hash).toEqual(linkRef(first, "org").hash);
    const veto = (k: ReturnType<typeof generateSigningKeyPair>, o: { orgId?: string; resetHash?: Uint8Array } = {}) => signResetVeto({ orgId: o.orgId ?? org.id, chainGen: pending.chainGen, resetHash: o.resetHash ?? pending.hash, time: Date.now(), signer: signer(k) });
    // Forged, of another org, of another reset, by a key the chain does not authorize: refused.
    const forged = veto(carl.master);
    forged.sig[1]! ^= 1;
    expect(await refusal(() => call("mutation", "valve:vetoSigned", { veto: forged }, shard, carlA))).toBe("E2eeBadRequest:signature");
    expect(await refusal(() => call("mutation", "valve:vetoSigned", { veto: veto(carl.master, { orgId: "other-org" }) }, shard, carlA))).toBe("E2eeBadRequest:entity");
    expect(await refusal(() => call("mutation", "valve:vetoSigned", { veto: veto(carl.master, { resetHash: randomBytes(32) }) }, shard, carlA))).toBe("E2eeBadRequest:linkage");
    expect(await refusal(() => call("mutation", "valve:vetoSigned", { veto: veto(makeUser("mallory").master) }, shard, anaA))).toBe("E2eeBadRequest:signature");
    expect(await call("mutation", "valve:vetoSigned", { veto: veto(carl.master) }, shard, carlA)).toBe(true);
    // The same reset link: refused for good (no fresh window).
    expect(await refusal(() => call("mutation", "valve:appendOrg", { link: first }, shard, anaA))).toBe("E2eeForbidden:vetoed");
    // Ana now removes carl from the org in Better Auth, and resets again.
    await authCall("/organization/remove-member", { token: anaA.token, body: { memberIdOrEmail: await memberId(carlA.id), organizationId: org.id } });
    await settle();
    expect(await call("query", "valve:pending", {}, shard, anaA)).toEqual([expect.objectContaining({ userId: carl.id, reason: "removed" })]);
    expect((await call("mutation", "valve:appendOrg", { link: resetLink() }, shard, anaA)).pendingUntil).toBeGreaterThan(Date.now());
    // Carl, removed and pending revocation, appends a link signed by his own key: the held reset is cancelled.
    const relayed = append([...chain], "org", org.id, memberKey(carl, 2), [signer(carl.master)]);
    expect(await call("mutation", "valve:appendOrg", { link: relayed }, shard, carlA)).toMatchObject({ chainGen: 1, seq: chain.length + 1 });
    expect(await call("query", "valve:pendingReset", {}, shard, anaA)).toBeNull();
    // With nothing held, the Better Auth gate is back for him.
    expect(await refusal(() => call("mutation", "valve:appendOrg", { link: append([...chain, relayed], "org", org.id, memberKey(carl, 3), [signer(carl.master)]) }, shard, carlA))).toMatch(/^E2eeForbidden:/);
    // The client verifies what the server stored.
    const served = (await call("query", "valve:orgLinks", {}, shard, anaA)) as { links: SignedLink[] };
    expect(verifyOrgSigchain(served.links, { orgId: org.id }).state.seq).toBe(chain.length + 1);
  });
});
