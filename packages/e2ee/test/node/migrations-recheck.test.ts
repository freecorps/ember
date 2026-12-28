// The security re-check of `ember e2ee migrate` (PR 7, fix round 2, and R1 of re-check 2): each finding (X1, X2, R1,
// N3, N4 and the should-fix items) as a regression test over the real engine (`emberTest`, node:sqlite). Each failed on the code before the
// fix (the re-check's probes: a `done` job re-sealing nothing, a stale org view acted on, a replayed grant row,
// `legacy.proofs` building every tree on every call).
import { makeFunctionReference, makeIdMicros } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { concat } from "../../src/crypto/bytes.ts";
import { envelopeContext, sealEnvelope, unwrapDek } from "../../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../../src/envelope.ts";
import { createGrant, parseGrant, type SignedGrant } from "../../src/grants.ts";
import { checkLegacyImport, collectLegacyProofs, LEGACY_PROOF_LATER, legacyImportProof, legacyImportTree, legacyProofFrom, legacyProofTree } from "../../src/legacy-import.ts";
import { E2EE_COMPONENT_LIMITS } from "../../src/component.ts";
import { runClientMigration, type ClientMigrationOptions, type E2eeMigrationStatus, type MigrationMinHead, type TrustedOrgChain } from "../../src/migrations.ts";
import { collectSigchainPages, signLink, verifyOrgSigchain, verifyUserSigchain, type SigchainPage } from "../../src/sigchain.ts";
import type { KtResult } from "../../src/kt/verify.ts";
import { makeUser, signer } from "../chains.ts";
import { migrationWorld, nextMicro, ORG, type MigrationWorld } from "./migration-app.ts";

type Note = { _id: string; _e2ee?: E2eeEnvelope };
const kt = (): (() => Promise<KtResult>) => async () => ({ ktStatus: "verified", entry: { chainGen: 1, latestSeq: 1 << 20 }, timestamp: Date.now() }) as unknown as KtResult;
const get = (w: MigrationWorld, id: string) => w.as("ana").query(w.api.notes.get!, { id } as never, ORG as never) as Promise<Note | null>;
const item = (w: MigrationWorld, docId: string) => w.as("ana").query(w.api.notes.item!, { docId } as never, ORG as never) as Promise<{ envelope: E2eeEnvelope; grants: Array<SignedGrant & { gid: string; target: string }> }>;
const share = (w: MigrationWorld, docId: string, grant: SignedGrant, who = "ana") => w.as(who).mutation(w.api.notes.share!, { docId, grant } as never, ORG as never);
const status = (w: MigrationWorld, direction: string) => w.as("ana").query(w.api.mig("status"), { table: "notes", direction } as never, ORG as never) as Promise<E2eeMigrationStatus>;
const grantor = (w: MigrationWorld) => ({ userId: "ana", signer: signer(w.ana.master) });
const member = (u: MigrationWorld["bob"]) => ({ kind: "user" as const, userId: u.id, keyVersion: 1, userKey: { kem: u.userKey.kem, publicKey: u.userKey.publicKey } });
const headOf = (o: TrustedOrgChain) => ({ chainGen: o.state.chainGen, seq: o.state.seq });

/** `extra.minHead: undefined`: no minimum head (default: the honest server's head, what the operator knows). */
async function runner(w: MigrationWorld, direction: ClientMigrationOptions["direction"], extra: Partial<Omit<ClientMigrationOptions, "minHead">> & { minHead?: MigrationMinHead | undefined } = {}) {
  const org = await w.serverOrg();
  const { minHead, ...rest } = extra;
  const head = "minHead" in extra ? minHead : headOf(org);
  return runClientMigration({
    transport: w.transport(),
    module: "mig",
    manifest: w.manifest,
    table: "notes",
    direction,
    shard: "org:acme",
    keyring: w.keyring(),
    org,
    refreshOrg: () => w.serverOrg(),
    ...(head ? { minHead: head } : {}),
    legacy: { signer: signer(w.ana.master), verifyKt: kt(), timeoutMs: 2000, intervalMs: 5 },
    grants: { grantor: grantor(w) },
    ...rest,
  });
}

async function memberDoc(w: MigrationWorld, fields: Record<string, unknown> = { title: "t", body: "b" }) {
  const k1 = w.keyring().sealKey(w.verify(), "org:acme")!;
  const id = makeIdMicros("notes", Date.now() * 1000 + nextMicro(), Math.random);
  const doc = { shard: "org:acme", table: "notes", docId: id };
  const env = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: k1.key, fields });
  await w.as("ana").mutation(w.api.notes.insert!, { doc: { _e2ee: env }, id } as never, ORG as never);
  const dek = await unwrapDek(envelopeContext(doc, env), env, k1.key as never);
  return { id, doc, env, dek };
}

/** The org chain as the server served it at this moment, verified against the pin: a later "stale" view. */
async function snapshot(w: MigrationWorld): Promise<TrustedOrgChain> {
  const links = (await collectSigchainPages("org", async (fromSeq) => (await w.as("ana").query(makeFunctionReference("mig:orgLinks") as never, { fromSeq } as never, ORG as never)) as SigchainPage | null))!.links;
  return verifyOrgSigchain(links, { orgId: "acme", pin: w.pin });
}

/** A transport that records every `apply` (what the runner would have written). */
function recording(w: MigrationWorld) {
  const applied: Array<{ items: Array<{ envelope?: E2eeEnvelope; grants?: { replace: SignedGrant[] } }>; error?: string }> = [];
  const base = w.transport();
  return { applied, transport: { ...base, mutation: (fn: string, a: Record<string, unknown>) => (fn === "mig:apply" && applied.push(a as never), base.mutation(fn, a)) } };
}

describe("X1: a migrate on a done job starts a fresh pass", () => {
  it("a second rekey after a later rotation re-seals under the new epoch; --all-documents on a done job is forced", async () => {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    await w.rotate();
    expect(await runner(w, "rekey")).toMatchObject({ state: "done" });
    expect((await get(w, d.id))!._e2ee!.epoch).toBe(2);
    // A member removed, the epoch rotated: the same job (done) runs again and re-seals, no --restart needed.
    await w.rotate();
    expect(await runner(w, "rekey")).toMatchObject({ state: "done", changed: 1 });
    const e3 = (await get(w, d.id))!._e2ee!;
    expect(e3.epoch).toBe(3);
    // Retroactive revocation on the done job: every document again (a new DEK), and `forced` recorded.
    const st = await runner(w, "rekey", { all: true });
    expect(st).toMatchObject({ state: "done", forced: true, changed: 1 });
    expect((await get(w, d.id))!._e2ee!.kc).not.toEqual(e3.kc);
    // A clean pass on a done job is cheap and ends done again (`forced` only when asked).
    const again = await runner(w, "rekey");
    expect(again).toMatchObject({ state: "done", changed: 0, pass: 1 });
    expect(again.forced).toBeUndefined();
  });

  it("begin on a done job: running, cursor and counters cleared, forced recorded", async () => {
    const w = await migrationWorld();
    const begin = (a: Record<string, unknown>) => w.as("ana").mutation(makeFunctionReference("dbg:begin") as never, { a: { orgId: "acme", name: "notes:rekey", direction: "rekey", table: "notes", side: "client", ...a } } as never, ORG as never) as Promise<E2eeMigrationStatus>;
    const first = await begin({});
    await w.as("ana").mutation(makeFunctionReference("dbg:checkpoint") as never, { a: { name: "notes:rekey", run: first.run, cursor: "c", processed: 3, changed: 0, conflicts: 0, end: true } } as never, ORG as never);
    expect(await status(w, "rekey")).toMatchObject({ state: "done", processed: 3 });
    const st = await begin({ forced: true });
    expect(st).toMatchObject({ state: "running", cursor: null, processed: 0, pass: 1, forced: true });
    expect(st.run).toBeGreaterThan(first.run);
  });

  it("a forced request on a paused job not forced yet starts over (its cursor skipped current documents)", async () => {
    const w = await migrationWorld();
    const begin = (a: Record<string, unknown>) => w.as("ana").mutation(makeFunctionReference("dbg:begin") as never, { a: { orgId: "acme", name: "notes:rekey", direction: "rekey", table: "notes", side: "client", ...a } } as never, ORG as never) as Promise<E2eeMigrationStatus>;
    const first = await begin({});
    await w.as("ana").mutation(makeFunctionReference("dbg:checkpoint") as never, { a: { name: "notes:rekey", run: first.run, cursor: "c", processed: 3, changed: 0, conflicts: 0 } } as never, ORG as never);
    await w.as("ana").mutation(w.api.mig("pause"), { table: "notes", direction: "rekey" } as never, ORG as never);
    expect(await begin({ forced: true })).toMatchObject({ state: "running", cursor: null, processed: 0, forced: true });
    // Already forced: a resume (forced or not) keeps its cursor and stays forced.
    const cur = await status(w, "rekey");
    await w.as("ana").mutation(makeFunctionReference("dbg:checkpoint") as never, { a: { name: "notes:rekey", run: cur.run, cursor: "d", processed: 1, changed: 0, conflicts: 0 } } as never, ORG as never);
    await w.as("ana").mutation(w.api.mig("pause"), { table: "notes", direction: "rekey" } as never, ORG as never);
    expect(await begin({})).toMatchObject({ cursor: "d", forced: true });
  });
});

describe("X2: the runner never acts on a stale org view", () => {
  /** ana shares with bob; the admin then removes bob and rotates: `stale` is the server's view from before. */
  async function removal() {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    const g = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: member(w.bob), grantor: grantor(w), now: Date.now(), verifiedOrg: w.verify() });
    await share(w, d.id, g.grant);
    const stale = await snapshot(w);
    await w.appendOrg({ type: "remove_member", userId: "bob" });
    await w.rotate();
    const fresh = await w.serverOrg();
    expect(fresh.state.removed.has("bob")).toBe(true);
    return { w, d, g, stale, fresh };
  }

  it("Key Transparency: links past the witnessed head are waited for, then refused (nothing written)", async () => {
    const { w, d, stale, fresh } = await removal();
    const pending = { ...stale, ktStatus: "verified" as const, pendingLinks: fresh.state.seq - stale.state.seq };
    const { applied, transport } = recording(w);
    await expect(runner(w, "rekey", { transport, org: pending, refreshOrg: async () => pending, minHead: undefined, all: true, restart: true })).rejects.toMatchObject({ data: { reason: "kt" } });
    // A view without its pending count proves nothing either.
    const unknown = { ...stale, ktStatus: "verified" as const };
    await expect(runner(w, "rekey", { transport, org: unknown, refreshOrg: async () => unknown, minHead: undefined })).rejects.toMatchObject({ data: { reason: "kt" } });
    expect(applied).toEqual([]);
    expect((await get(w, d.id))!._e2ee!.kc).toEqual(d.env.kc);
  });

  it("Key Transparency with honest lag: the runner waits until the witness covers the served head, then drops bob", async () => {
    const { w, d, g, fresh } = await removal();
    let calls = 0;
    const lagging = async (): Promise<TrustedOrgChain> => ({ ...(await w.serverOrg()), ktStatus: "verified", pendingLinks: ++calls < 3 ? 2 : 0 });
    const st = await runner(w, "rekey", { org: { ...fresh, ktStatus: "verified", pendingLinks: 2 }, refreshOrg: lagging, minHead: headOf(fresh) });
    expect(st).toMatchObject({ state: "done", changed: 1 });
    expect(calls).toBeGreaterThanOrEqual(3);
    expect((await get(w, d.id))!._e2ee!.epoch).toBe(2);
    expect((await item(w, d.id)).grants.map((x) => x.gid)).not.toContain(g.gid);
  });

  it("pin only: rekey / upgrade-pq / decrypt need the operator's minimum head; a pinned prefix short of it is refused", async () => {
    const { w, d, stale, fresh } = await removal();
    const { applied, transport } = recording(w);
    for (const direction of ["rekey", "upgrade-pq", "decrypt"] as const) await expect(runner(w, direction, { transport, minHead: undefined })).rejects.toMatchObject({ data: { reason: "head" } });
    // The probe: the server serves exactly the pinned prefix (before the removal); the operator knows the real head.
    await expect(runner(w, "rekey", { transport, org: stale, refreshOrg: async () => stale, minHead: headOf(fresh), all: true, restart: true })).rejects.toMatchObject({ data: { reason: "head" } });
    expect(applied).toEqual([]);
    expect((await get(w, d.id))!._e2ee!.kc).toEqual(d.env.kc);
    for (const bad of [{ chainGen: 0, seq: 1 }, { chainGen: 1, seq: 1.5 }, { chainGen: 1 } as never]) await expect(runner(w, "rekey", { minHead: bad })).rejects.toMatchObject({ data: { reason: "head" } });
  });

  it("a refresh that rolls back to an older head (the pinned prefix) stops the run before the batch is written", async () => {
    const { w, d, stale, fresh } = await removal();
    const { applied, transport } = recording(w);
    // Fresh at the start (and above a minHead the operator gave), the prefix on the refresh after the batch is read.
    await expect(runner(w, "rekey", { transport, org: fresh, refreshOrg: async () => stale, minHead: { chainGen: 1, seq: 1 } })).rejects.toMatchObject({ data: { reason: "head" } });
    // Only the failure is recorded (no item): the job names the reason.
    expect(applied).toEqual([expect.objectContaining({ items: [], error: "E2eeMigrationFailed: head" })]);
    expect((await get(w, d.id))!._e2ee!.kc).toEqual(d.env.kc);
  });

  it("decrypt: a rollback to a policy that allowed the module in clear is refused (B4 on a stale view)", async () => {
    const w = await migrationWorld();
    await memberDoc(w);
    await w.appendOrg({ type: "set_policy", enabled: true, modules: ["mail"], suite: "classic", verificationMode: "tofu-alert", adminRecovery: false } as never);
    const permissive = await snapshot(w);
    // The org encrypts `notes` again: a server serving the earlier prefix would let the run write them in clear.
    await w.appendOrg({ type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false } as never);
    const fresh = await w.serverOrg();
    await expect(runner(w, "decrypt", { org: permissive, refreshOrg: async () => permissive, minHead: undefined })).rejects.toMatchObject({ data: { reason: "head" } });
    await expect(runner(w, "decrypt", { org: permissive, refreshOrg: async () => permissive, minHead: headOf(fresh) })).rejects.toMatchObject({ data: { reason: "head" } });
    await expect(runner(w, "decrypt", { minHead: headOf(fresh) })).rejects.toMatchObject({ data: { reason: "policy" } });
  });
});

describe("N3a: the operator's revocations win over the server's grant list", () => {
  it("a grant row the server serves again after its revocation is dropped when the operator names it (gid or target)", async () => {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    const toCy = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: member(w.cy), grantor: grantor(w), now: Date.now(), verifiedOrg: w.verify() });
    const toBob = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: member(w.bob), grantor: grantor(w), now: Date.now(), verifiedOrg: w.verify() });
    await share(w, d.id, toBob.grant);
    await w.rotate();
    // The server re-injects the row it was told to revoke (cy's).
    const base = w.transport();
    const replies: Array<Array<{ gid: string; target: unknown }>> = [];
    const transport = () => ({
      ...base,
      query: async (fn: string, a: Record<string, unknown>) => {
        const r = (await base.query(fn, a)) as { page: Array<{ id: string; grants?: { grantsVersion: number; rows: unknown[] } }> };
        if (fn === "mig:batch") for (const x of r.page) if (x.id === d.id && x.grants) x.grants.rows.push({ gid: toCy.gid, target: "user:cy", ...toCy.grant });
        return r;
      },
      mutation: async (fn: string, a: Record<string, unknown>) => {
        if (fn === "mig:apply") {
          const items = a.items as Array<{ grants?: { replace: SignedGrant[] } }>;
          if (items.length) {
            replies.push(items[0]!.grants!.replace.map((g) => parseGrant(g)).map((g) => ({ gid: g.gid, target: g.target })));
            throw Object.assign(new Error("probe stop"), { code: "probe" });
          }
        }
        return base.mutation(fn, a);
      },
    });
    // Without the operator's list: the replayed row would get the new DEK (what grant-level revocation trusts).
    await expect(runner(w, "rekey", { transport: transport() })).rejects.toMatchObject({ code: "probe" });
    expect(replies).toHaveLength(1);
    expect(replies[0]!.map((x) => x.gid).sort()).toEqual([toBob.gid, toCy.gid].sort());
    // Each selector on its own job (`restart`: a forced job is bound to its list, so another list is refused at
    // `start`): each run reaches the probe, and adds exactly one reply.
    for (const revoke of [[toCy.gid], ["user:cy"]]) {
      const before = replies.length;
      await expect(runner(w, "rekey", { transport: transport(), all: true, restart: true, grants: { grantor: grantor(w), revoke } })).rejects.toMatchObject({ code: "probe" });
      expect(replies.length).toBe(before + 1);
      expect(replies.at(-1)!.map((x) => x.gid)).toEqual([toBob.gid]);
    }
  });
});

describe("should-fix 3: an unreachable recipient names its grant; dropping it is opt-in", () => {
  it("the job fails with the gid and document in lastError; with dropUnreachable the run drops it and finishes", async () => {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    const dan = makeUser("dan");
    const ext = verifyUserSigchain(dan.chain, { verificationMode: "tofu-alert", userId: "dan" });
    const g = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: { kind: "user", userId: "dan", keyVersion: 1, userKey: { kem: dan.userKey.kem, publicKey: dan.userKey.publicKey }, external: ext, acceptFirstContact: true }, grantor: grantor(w), now: Date.now(), verifiedOrg: w.verify() });
    await share(w, d.id, g.grant);
    await w.rotate();
    await expect(runner(w, "rekey")).rejects.toMatchObject({ data: { reason: "recipient" } });
    const st = await status(w, "rekey");
    expect(st.state).toBe("failed");
    expect(st.lastError).toContain(g.gid);
    expect(st.lastError).toContain(d.id);
    const done = await runner(w, "rekey", { grants: { grantor: grantor(w), dropUnreachable: true } });
    expect(done).toMatchObject({ state: "done", changed: 1 });
    expect((await item(w, d.id)).grants).toEqual([]);
  });

  it("a device-signed grant with no verifiable grantor chain is dropped only when opted in", async () => {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    const g = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: member(w.cy), grantor: { userId: "bob", signer: signer(w.bob.device) }, now: Date.now(), verifiedOrg: w.verify() });
    await share(w, d.id, g.grant, "bob");
    await w.rotate();
    await expect(runner(w, "rekey")).rejects.toMatchObject({ data: { reason: "grants" } });
    expect((await status(w, "rekey")).lastError).toContain(g.gid);
    expect(await runner(w, "rekey", { grants: { grantor: grantor(w), dropUnreachable: true } })).toMatchObject({ state: "done" });
    expect((await item(w, d.id)).grants).toEqual([]);
  });
});

describe("R1 (re-check 2): a witness-verified view is not proof of a current one", () => {
  /** ana shares with bob; the admin removes bob and rotates. The server stops mapping AND serving at the old head. */
  async function removal() {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    const g = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: member(w.bob), grantor: grantor(w), now: Date.now(), verifiedOrg: w.verify() });
    await share(w, d.id, g.grant);
    const stale = await snapshot(w);
    await w.appendOrg({ type: "remove_member", userId: "bob" });
    await w.rotate();
    const fresh = await w.serverOrg();
    // What `verifyOrgWithKt` returns then: the witness covers every link served (none past the old head).
    const witnessed: TrustedOrgChain = { ...stale, ktStatus: "verified", pendingLinks: 0 };
    return { w, d, g, stale, fresh, witnessed };
  }

  it("rekey / upgrade-pq / decrypt need minHead with a witness too (the probe: a re-seal under epoch 1, re-granted to bob)", async () => {
    const { w, d, fresh, witnessed } = await removal();
    const { applied, transport } = recording(w);
    for (const direction of ["rekey", "upgrade-pq", "decrypt"] as const)
      await expect(runner(w, direction, { transport, org: witnessed, refreshOrg: async () => witnessed, minHead: undefined, all: direction === "rekey" })).rejects.toMatchObject({ data: { reason: "head" } });
    // With the head the operator knows, the witnessed prefix is short of it.
    await expect(runner(w, "rekey", { transport, org: witnessed, refreshOrg: async () => witnessed, minHead: headOf(fresh), all: true })).rejects.toMatchObject({ data: { reason: "head" } });
    expect(applied).toEqual([]);
    expect((await get(w, d.id))!._e2ee!.kc).toEqual(d.env.kc);
  });

  it("a keyring holding a later epoch (or the next generation) of a scope proves the view stale, whatever minHead says", async () => {
    const { w, d, stale, witnessed } = await removal();
    const { applied, transport } = recording(w);
    // The operator passes the stale head too (copied from the server): the key file holds epoch 2, the view says 1.
    await expect(runner(w, "rekey", { transport, org: witnessed, refreshOrg: async () => witnessed, minHead: headOf(stale), all: true })).rejects.toMatchObject({ data: { reason: "head" } });
    await expect(runner(w, "rekey", { transport, org: stale, refreshOrg: async () => stale, minHead: headOf(stale), all: true })).rejects.toMatchObject({ data: { reason: "head" } });
    // A key of generation 2 (after a reset the view does not show) proves it too.
    const k = w.keyring();
    const only1 = new (k.constructor as new () => typeof k)();
    only1.addScope(w.ref(1), w.secrets.get(1)!, "x25519");
    only1.addScope({ ...w.ref(1), chainGen: 2 }, w.secrets.get(2)!, "x25519");
    await expect(runner(w, "rekey", { transport, keyring: only1, org: stale, refreshOrg: async () => stale, minHead: headOf(stale), all: true })).rejects.toMatchObject({ data: { reason: "head" } });
    expect(applied).toEqual([]);
    expect((await get(w, d.id))!._e2ee!.kc).toEqual(d.env.kc);
    // The honest view (the key file's epoch is current) runs, and bob's grant goes.
    expect(await runner(w, "rekey", { transport, all: true })).toMatchObject({ state: "done", changed: 1 });
    expect((await item(w, d.id)).grants).toEqual([]);
  });
});

describe("should-fix 6: kt: false is refused for an org whose verified policy is strict", () => {
  it("even when the server says it has no Key Transparency log", async () => {
    const w = await migrationWorld();
    await memberDoc(w);
    await w.appendOrg({ type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "strict", adminRecovery: false } as never);
    await w.rotate();
    expect(await w.as("ana").query(w.api.mig("ktProof"), {} as never, ORG as never)).toBeNull();
    await expect(runner(w, "rekey", { legacy: { signer: signer(w.ana.master), kt: false } })).rejects.toMatchObject({ data: { reason: "kt" } });
  });

  it("or whose PINNED policy is strict (the pin the operator holds, whatever the served chain now says)", async () => {
    const w = await migrationWorld();
    await memberDoc(w);
    const org = await w.serverOrg();
    expect(org.state.policy.verificationMode).not.toBe("strict");
    const pinned: TrustedOrgChain = { ...org, pin: { ...org.pin, pinnedPolicy: { ...org.state.policy, verificationMode: "strict" } } };
    await expect(runner(w, "reseal-scope", { org: pinned, refreshOrg: async () => pinned, legacy: { signer: signer(w.ana.master), kt: false } })).rejects.toMatchObject({ data: { reason: "kt" } });
  });
});

describe("N4: legacy.proofs keeps its trees built and bounds each call's work", () => {
  /** A `legacy_import` of `n` random pairs, appended and recorded through the app (`appendLegacy`). */
  async function importOf(w: MigrationWorld, n: number) {
    const pairs = Array.from({ length: n }, (_, i) => ({ docId: `x${i}`, digest: crypto.getRandomValues(new Uint8Array(32)) }));
    const tree = legacyImportTree(pairs);
    const head = (await w.serverOrg()).state;
    const link = signLink({ chain: "org", entity: "acme", chainGen: head.chainGen, seq: head.seq + 1, prevHash: head.head, time: Date.now(), event: { type: "legacy_import", table: "notes", scope: "org:acme", epoch: 1, root: tree.root }, signers: [signer(w.ana.master)] });
    // `appendLegacy` serves a running client job only: one for the imports.
    const job = (await w.as("ana").query(w.api.mig("status"), { table: "notes", direction: "encrypt" } as never, ORG as never)) as E2eeMigrationStatus | null;
    const run = job?.state === "running" ? job.run : ((await w.as("ana").mutation(makeFunctionReference("dbg:begin") as never, { a: { orgId: "acme", name: "notes:encrypt", direction: "encrypt", table: "notes", side: "client" } } as never, ORG as never)) as E2eeMigrationStatus).run;
    await w.as("ana").mutation(w.api.mig("appendLegacy"), { name: "notes:encrypt", run, link, keys: concat(...tree.keys) } as never, ORG as never);
    return { seq: head.seq + 1, root: tree.root, tree };
  }

  it("the packed tree answers exactly as the in-memory one", () => {
    for (const n of [1, 2, 3, 7, 64, 65, 300]) {
      const tree = legacyImportTree(Array.from({ length: n }, (_, i) => ({ docId: `d${i}`, digest: new Uint8Array(32).fill(i % 251) })));
      const packed = legacyProofTree(concat(...tree.keys));
      expect(packed.root).toEqual(tree.root);
      for (const pair of [{ docId: "d0", digest: new Uint8Array(32) }, { docId: "zz", digest: new Uint8Array(32).fill(9) }, { docId: `d${n - 1}`, digest: new Uint8Array(32).fill((n - 1) % 251) }]) {
        expect(legacyProofFrom(packed, pair)).toEqual(legacyImportProof(tree, pair));
        expect(checkLegacyImport(tree.root, pair, legacyProofFrom(packed, pair))).toBe(checkLegacyImport(tree.root, pair, legacyImportProof(tree, pair)));
      }
    }
  });

  it("a call past legacyProofLeaves defers the rest (`later`), kept-built trees cost nothing, the client collects all", async () => {
    const w = await migrationWorld();
    const per = E2EE_COMPONENT_LIMITS.legacyKeys;
    const count = Math.floor(E2EE_COMPONENT_LIMITS.legacyProofLeaves / per) + 1;
    const imports: Array<Awaited<ReturnType<typeof importOf>>> = [];
    for (let i = 0; i < count; i++) imports.push(await importOf(w, per));
    const pair = { docId: "notes-absent", digest: new Uint8Array(32).fill(7) };
    const ask = (seqs: number[]) => w.as("ana").query(w.api.mig("legacyProofs"), { ...pair, seqs } as never, ORG as never) as Promise<unknown[]>;
    // Nothing built yet (another world's trees never answer for these roots): the last import does not fit.
    const first = await ask(imports.map((i) => i.seq));
    expect(first.at(-1)).toBe(LEGACY_PROOF_LATER);
    expect(first.slice(0, -1).every((p) => p !== LEGACY_PROOF_LATER)).toBe(true);
    // The client asks again for what was deferred: every import proves the pair absent.
    const all = await collectLegacyProofs(imports, (sub) => ask(sub.map((i) => i.seq)));
    expect(all!.every((p, i) => checkLegacyImport(imports[i]!.root, pair, p) === "absent")).toBe(true);
    // Everything is kept built now: one call answers all, without deferring.
    expect((await ask(imports.map((i) => i.seq))).includes(LEGACY_PROOF_LATER)).toBe(false);
  }, 120_000);

  it("a round that answers nothing new, or a malformed answer, proves nothing (collectLegacyProofs → null)", async () => {
    expect(await collectLegacyProofs([1, 2], async (sub) => sub.map(() => LEGACY_PROOF_LATER))).toBeNull();
    expect(await collectLegacyProofs([1, 2], async () => [1])).toBeNull();
    expect(await collectLegacyProofs([1, 2], async () => null)).toBeNull();
    let n = 0;
    expect(await collectLegacyProofs([1, 2, 3], async (sub) => sub.map((x, i) => (n++ === 0 && i === 2 ? LEGACY_PROOF_LATER : `p${x}`)))).toEqual(["p1", "p2", "p3"]);
  });
});
