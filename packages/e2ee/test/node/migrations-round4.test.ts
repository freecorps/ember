// CodeRabbit's fourth round on PR 7 of `ember e2ee migrate`: each finding fixed here as a regression test over the
// real engine (`emberTest`, node:sqlite). Each failed on the code before the fix.
import { makeIdMicros } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { envelopeContext, sealEnvelope, unwrapDek } from "../../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../../src/envelope.ts";
import { createGrant, parseGrant, type SignedGrant } from "../../src/grants.ts";
import { E2eeKeyring } from "../../src/keys.ts";
import { collectLegacyProofs, LEGACY_PROOF_LATER } from "../../src/legacy-import.ts";
import { runClientMigration, type ClientMigrationOptions, type E2eeMigrationStatus, type MigrationMinHead, type TrustedOrgChain } from "../../src/migrations.ts";
import { verifyUserSigchain } from "../../src/sigchain.ts";
import type { KtResult } from "../../src/kt/verify.ts";
import { sign } from "../../src/crypto/ed25519.ts";
import { signer } from "../chains.ts";
import { migrationWorld, ORG, type MigrationWorld } from "./migration-app.ts";

// Compact storage keeps one document per µs: a random µs within the same ms collides about once in 1,000 draws
// (`DocumentExists { slot: true }`), so ids made in this file take distinct µs from a counter.
let microSeq = 0;
const nextMicro = () => microSeq++ % 1000;

type Note = { _id: string; _e2ee?: E2eeEnvelope };
const kt = (): (() => Promise<KtResult>) => async () => ({ ktStatus: "verified", entry: { chainGen: 1, latestSeq: 1 << 20 }, timestamp: Date.now() }) as unknown as KtResult;
const get = (w: MigrationWorld, id: string) => w.as("ana").query(w.api.notes.get!, { id } as never, ORG as never) as Promise<Note | null>;
const item = (w: MigrationWorld, docId: string) => w.as("ana").query(w.api.notes.item!, { docId } as never, ORG as never) as Promise<{ envelope: E2eeEnvelope; grants: Array<SignedGrant & { gid: string; target: string }> }>;
const share = (w: MigrationWorld, docId: string, grant: SignedGrant, who = "ana") => w.as(who).mutation(w.api.notes.share!, { docId, grant } as never, ORG as never);
const status = (w: MigrationWorld, direction: string) => w.as("ana").query(w.api.mig("status"), { table: "notes", direction } as never, ORG as never) as Promise<E2eeMigrationStatus>;
const insert = (w: MigrationWorld, doc: Record<string, unknown>) => w.as("ana").mutation(w.api.notes.insert!, { doc } as never, ORG as never) as Promise<string>;
const grantor = (w: MigrationWorld) => ({ userId: "ana", signer: signer(w.ana.master) });
const member = (u: MigrationWorld["bob"]) => ({ kind: "user" as const, userId: u.id, keyVersion: 1, userKey: { kem: u.userKey.kem, publicKey: u.userKey.publicKey } });
const headOf = (o: TrustedOrgChain) => ({ chainGen: o.state.chainGen, seq: o.state.seq });
const targets = async (w: MigrationWorld, id: string) => (await item(w, id)).grants.map((g) => g.target).sort();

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

/** A document a member sealed under `epoch` (its key from `keyring`, default the world's). */
async function memberDoc(w: MigrationWorld, epoch = 1, fields: Record<string, unknown> = { title: "t", body: "b" }) {
  const key = { wkm: "scope-aes-gcm" as const, scopeKey: w.keyring().scopeKey(w.ref(epoch))! };
  const id = makeIdMicros("notes", Date.now() * 1000 + nextMicro(), Math.random);
  const doc = { shard: "org:acme", table: "notes", docId: id };
  const env = await sealEnvelope({ doc, scope: "org:acme", epoch, key, fields });
  await w.as("ana").mutation(w.api.notes.insert!, { doc: { _e2ee: env }, id } as never, ORG as never);
  const dek = await unwrapDek(envelopeContext(doc, env), env, key as never);
  return { id, doc, env, dek };
}

/** A device-signed scope grant as a release before PR 7 wrote it (no DEK proof): bob's phone, over `dek`, to `epoch`. */
async function protoGrant(w: MigrationWorld, d: Awaited<ReturnType<typeof memberDoc>>, dek: Uint8Array, epoch: number) {
  const scopeKey = w.keyring().scopeKey(w.ref(epoch))!;
  const g = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek, to: { kind: "scope", scope: "org:acme", epoch, scopeKey }, grantor: { userId: "bob", signer: signer(w.bob.device) }, now: Date.now(), verifiedOrg: w.verify() });
  const body = g.grant.body.slice(0, -36);
  const grant = { body, sig: sign(w.bob.device.suite, w.bob.device.secretKey, "ember-e2ee:v1:grant", body) };
  expect(parseGrant(grant).proof).toBeUndefined();
  await share(w, d.id, grant, "bob");
  return g.gid;
}
const bobChain = (w: MigrationWorld) => verifyUserSigchain(w.bob.chain, { verificationMode: "tofu-alert", userId: "bob" }).state;

describe("CodeRabbit r4733606080: an empty client batch checks the head too, and a mismatch makes the pass dirty", () => {
  it("a rotation between pages: the clean pages after it never end the pass `done` with an earlier page unvisited", async () => {
    const w = await migrationWorld();
    const a = await memberDoc(w);
    const keyring = w.keyring();
    const base = w.transport();
    let rotated = false;
    const transport = {
      ...base,
      mutation: async (fn: string, x: Record<string, unknown>) => {
        // Page 1 judged `a` current (an empty batch). The org rotates before it is written; a member then writes `b`
        // under the new epoch, so page 2 is empty and clean too.
        if (fn === "mig:apply" && !rotated && x.error === undefined) {
          rotated = true;
          const e = await w.rotate();
          keyring.addScope(w.ref(e), w.secrets.get(e)!, "x25519");
          await memberDoc(w, e);
        }
        return base.mutation(fn, x);
      },
    };
    const st = await runner(w, "rekey", { transport, keyring, batchSize: 1 });
    expect(rotated).toBe(true);
    expect(st).toMatchObject({ state: "done" });
    expect(st.pass).toBeGreaterThan(1);
    // Read again on the next pass, under the new epoch.
    expect((await get(w, a.id))!._e2ee!.epoch).toBe(2);
  });
});

describe("CodeRabbit r4733606086: the first refresh after a batch read is bounded too", () => {
  it("a complete view goes at once; a refresh that never settles after the read fails the job (kt), never hangs", async () => {
    const w = await migrationWorld();
    await memberDoc(w);
    await w.rotate();
    const org = await w.serverOrg();
    const complete: TrustedOrgChain = { ...org, ktStatus: "verified", pendingLinks: 0 };
    const at = Date.now();
    await expect(runner(w, "rekey", { org: complete, refreshOrg: () => new Promise<TrustedOrgChain>(() => {}), legacy: { signer: signer(w.ana.master), verifyKt: kt(), timeoutMs: 100, intervalMs: 5 } })).rejects.toMatchObject({ data: { reason: "kt" } });
    expect(Date.now() - at).toBeLessThan(2000);
    expect(await status(w, "rekey")).toMatchObject({ state: "failed", lastError: "E2eeMigrationFailed: kt", changed: 0 });
  });
});

describe("CodeRabbit r4733606090: a forced job is bound to its revocation list", () => {
  /** Two documents, each shared with cy (to revoke) and bob; a forced rekey with `revoke` paused after its first batch. */
  async function paused() {
    const w = await migrationWorld();
    const docs = [];
    for (let i = 0; i < 2; i++) {
      const d = await memberDoc(w, 1, { title: `t${i}`, body: "b" });
      const gids: Record<string, string> = {};
      for (const u of [w.cy, w.bob]) {
        const g = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: member(u), grantor: grantor(w), now: Date.now(), verifiedOrg: w.verify() });
        await share(w, d.id, g.grant);
        gids[u.id] = g.gid;
      }
      docs.push({ ...d, gids });
    }
    const stop = new AbortController();
    const first = await runner(w, "rekey", { all: true, batchSize: 1, signal: stop.signal, onBatch: () => stop.abort(), grants: { grantor: grantor(w), revoke: ["user:cy"] } });
    expect(first).toMatchObject({ state: "paused", forced: true, changed: 1 });
    expect(await targets(w, docs[0]!.id)).toEqual(["user:bob"]);
    const kc0 = (await get(w, docs[0]!.id))!._e2ee!.kc;
    return { w, docs, kc0 };
  }

  it("the same list resumes from the checkpoint; another list is refused, and with --restart scans again from the start", async () => {
    const same = await paused();
    expect(await runner(same.w, "rekey", { all: true, batchSize: 1, grants: { grantor: grantor(same.w), revoke: ["user:cy"] } })).toMatchObject({ state: "done" });
    // Not re-sealed again: the resume kept its cursor (and later passes are not forced).
    expect((await get(same.w, same.docs[0]!.id))!._e2ee!.kc).toEqual(same.kc0);
    for (const d of same.docs) expect(await targets(same.w, d.id)).toEqual(["user:bob"]);

    // One more revocation (bob on the first document, before the cursor), and a server that withholds that grant's row
    // from the batches (so no pass sees the document serving it): the forced scan starts over, so the document still
    // gets a new DEK (the withheld row unwraps nothing current) and its grants are replaced without bob's.
    const other = await paused();
    const bobOnFirst = other.docs[0]!.gids.bob!;
    const base = other.w.transport();
    const withholding = {
      ...base,
      query: async (fn: string, x: Record<string, unknown>) => {
        const r = await base.query(fn, x);
        if (fn !== "mig:batch") return r;
        const b = r as { page: Array<{ grants?: { rows: Array<{ gid: string }> } }> };
        for (const d of b.page) if (d.grants) d.grants.rows = d.grants.rows.filter((g) => g.gid !== bobOnFirst);
        return b;
      },
    };
    // Another list without `restart` (round 5, N2): refused, nothing moves (the running job's list would be dropped for
    // the documents it has not reached).
    const before = await status(other.w, "rekey");
    await expect(runner(other.w, "rekey", { transport: withholding, all: true, batchSize: 1, grants: { grantor: grantor(other.w), revoke: ["user:cy", bobOnFirst] } })).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "revoke" } });
    expect(await status(other.w, "rekey")).toEqual(before);
    const st = await runner(other.w, "rekey", { transport: withholding, all: true, restart: true, batchSize: 1, grants: { grantor: grantor(other.w), revoke: ["user:cy", bobOnFirst] } });
    expect(st).toMatchObject({ state: "done", forced: true });
    expect((await get(other.w, other.docs[0]!.id))!._e2ee!.kc).not.toEqual(other.kc0);
    expect(await targets(other.w, other.docs[0]!.id)).toEqual([]);
    expect(await targets(other.w, other.docs[1]!.id)).toEqual(["user:bob"]);
  });

  it("a resume that omits the list is refused before anything runs (revoke); a restart drops it", async () => {
    const { w, docs } = await paused();
    const before = await status(w, "rekey");
    await expect(runner(w, "rekey", { all: true, batchSize: 1 })).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "revoke" } });
    // Without `all` either (the job is forced for its life: the same refusal).
    await expect(runner(w, "rekey", { batchSize: 1 })).rejects.toMatchObject({ data: { reason: "revoke" } });
    // Nothing moved: the job is as the pause left it, cy's grant still on the second document.
    expect(await status(w, "rekey")).toEqual(before);
    expect(await targets(w, docs[1]!.id)).toEqual(["user:bob", "user:cy"]);
    // A restart is a fresh scan (the operator's explicit choice): it runs.
    expect(await runner(w, "rekey", { restart: true, batchSize: 1 })).toMatchObject({ state: "done" });
  });
});

describe("CodeRabbit r4733606094: legacy proofs stop at the first conclusive page", () => {
  it("collectLegacyProofs: `stop` ends the collection on the first non-absent proof (nothing more asked)", async () => {
    const asked: number[][] = [];
    const out = await collectLegacyProofs(
      [0, 1, 2],
      async (sub) => {
        asked.push([...sub]);
        if (asked.length > 1) throw new Error("the page after a conclusive one is never asked");
        return sub.map((x) => (x === 0 ? "included" : LEGACY_PROOF_LATER));
      },
      (_imp, p) => p === "included",
    );
    expect(out).toBeNull();
    expect(asked).toEqual([[0, 1, 2]]);
  });

  it("a document included by the first answer is legacy even when the deferred page would fail", async () => {
    const w = await migrationWorld();
    // Two `legacy_import`s of the table: `a` in the first, `b` in the second.
    await insert(w, { title: "a", body: "b" });
    await runner(w, "encrypt");
    const [a] = (await w.as("ana").query(w.api.notes.all!, {} as never, ORG as never)) as Note[];
    await insert(w, { title: "b", body: "b" });
    await runner(w, "encrypt");
    await w.rotate();
    const base = w.transport();
    let deferred = 0;
    const transport = {
      ...base,
      query: async (fn: string, x: Record<string, unknown>) => {
        if (fn !== "mig:legacyProofs" || x.docId !== a!._id) return base.query(fn, x);
        // The first answer proves `a` included in the first import and defers the second; asking again fails.
        if (deferred++) throw new Error("proofs unavailable");
        const got = (await base.query(fn, x)) as unknown[];
        return [got[0], ...got.slice(1).map(() => LEGACY_PROOF_LATER)];
      },
    };
    expect(await runner(w, "rekey", { transport })).toMatchObject({ state: "done", changed: 2 });
    expect(deferred).toBe(1);
    expect((await get(w, a!._id))!._e2ee!.epoch).toBe(2);
  });
});

describe("CodeRabbit r4733606099: a proofless scope grant whose historical scope key the runner lacks", () => {
  /** A document under epoch 2 with bob's device grant (no proof) to the scope at epoch 1; the chain then at epoch 3. */
  async function historical() {
    const w = await migrationWorld();
    await w.rotate();
    const d = await memberDoc(w, 2);
    const gid = await protoGrant(w, d, d.dek, 1);
    await w.rotate();
    // The operator's keyring: epochs 2 and 3 (the one the item is under, the current one), never epoch 1.
    const keyring = new E2eeKeyring();
    for (const e of [2, 3]) keyring.addScope(w.ref(e), w.secrets.get(e)!, "x25519");
    return { w, d, gid, keyring };
  }

  it("stops before anything is written, naming the grant and the key; --drop-unreachable-grants drops it", async () => {
    const { w, d, gid, keyring } = await historical();
    await expect(runner(w, "rekey", { keyring, grants: { grantor: grantor(w), grantorChain: async () => bobChain(w) } })).rejects.toMatchObject({ data: { reason: "grants" } });
    const st = await status(w, "rekey");
    expect(st).toMatchObject({ state: "failed", changed: 0 });
    expect(st.lastError).toContain(`grant ${gid} of document ${d.id}`);
    expect(st.lastError).toContain("scope:org:acme:1 is not in the keyring");
    expect((await get(w, d.id))!._e2ee!.kc).toEqual(d.env.kc);
    expect((await item(w, d.id)).grants.map((g) => g.gid)).toEqual([gid]);
    expect(await runner(w, "rekey", { keyring, grants: { grantor: grantor(w), grantorChain: async () => bobChain(w), dropUnreachable: true } })).toMatchObject({ state: "done", changed: 1 });
    expect((await item(w, d.id)).grants).toEqual([]);
  });

  it("with the key, the grant is checked and carried over", async () => {
    const { w, d, gid } = await historical();
    expect(await runner(w, "rekey", { grants: { grantor: grantor(w), grantorChain: async () => bobChain(w) } })).toMatchObject({ state: "done", changed: 1 });
    expect((await item(w, d.id)).grants.map((g) => [g.gid, parseGrant(g).target])).toEqual([[gid, { kind: "scope", scope: "org:acme", epoch: 3 }]]);
  });
});

describe("CodeRabbit r4733606104: a failed batch read is recorded in the job", () => {
  it("the job fails with the reason and keeps the saved cursor; a run after it resumes and finishes", async () => {
    const w = await migrationWorld({ wkms: ["scope-aes-gcm"] });
    for (let i = 0; i < 2; i++) await insert(w, { title: `t${i}`, body: "b" });
    const base = w.transport();
    let reads = 0;
    const transport = {
      ...base,
      query: async (fn: string, x: Record<string, unknown>) => {
        if (fn === "mig:batch" && ++reads === 2) throw Object.assign(new Error("shard unavailable"), { code: "Unavailable" });
        return base.query(fn, x);
      },
    };
    await expect(runner(w, "encrypt", { transport, batchSize: 1 })).rejects.toThrow("shard unavailable");
    const st = await status(w, "encrypt");
    expect(st).toMatchObject({ state: "failed", lastError: "Unavailable", changed: 1, batches: 2 });
    expect(st.cursor).not.toBeNull();
    expect(await runner(w, "encrypt", { batchSize: 1 })).toMatchObject({ state: "done", changed: 2 });
  });
});

describe("CodeRabbit r4733606106: another admin's link while the batch's legacy_import is appended", () => {
  it("the batch is discarded and judged again: a member removed meanwhile never gets the new DEK", async () => {
    const w = await migrationWorld();
    // A legacy document (encrypted from clear by the runner), shared with bob.
    await insert(w, { title: "t", body: "b" });
    await runner(w, "encrypt");
    const [n] = (await w.as("ana").query(w.api.notes.all!, {} as never, ORG as never)) as Note[];
    const env = n!._e2ee!;
    const doc = { shard: "org:acme", table: "notes", docId: n!._id };
    const dek = await unwrapDek(envelopeContext(doc, env), env, { wkm: "scope-aes-gcm", scopeKey: w.keyring().scopeKey(w.ref(1))! } as never);
    const g = await createGrant({ org: "acme", item: doc, kc: env.kc, dek, to: member(w.bob), grantor: grantor(w), now: Date.now(), verifiedOrg: w.verify() });
    await share(w, n!._id, g.grant);
    await w.rotate();
    const base = w.transport();
    let raced = 0;
    let judged = 0;
    const transport = {
      ...base,
      query: (fn: string, x: Record<string, unknown>) => {
        if (fn === "mig:batch") judged++;
        return base.query(fn, x);
      },
      mutation: async (fn: string, x: Record<string, unknown>) => {
        // Another admin removes bob after the batch was prepared (bob's grant re-encapsulated), before our import.
        if (fn === "mig:appendLegacy" && !raced++) await w.appendOrg({ type: "remove_member", userId: "bob" });
        return base.mutation(fn, x);
      },
    };
    expect(await runner(w, "rekey", { transport })).toMatchObject({ state: "done", changed: 1 });
    expect(raced).toBeGreaterThan(1);
    // Read and judged again (bob removed in that view): the write carries no grant for bob.
    expect(judged).toBeGreaterThan(1);
    expect((await get(w, n!._id))!._e2ee!.kc).not.toEqual(env.kc);
    expect((await item(w, n!._id)).grants).toEqual([]);
  });
});
