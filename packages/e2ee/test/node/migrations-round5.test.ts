// Security re-check 3 of PR 7 (`ember e2ee migrate`): each finding as a regression test over the real engine
// (`emberTest`, node:sqlite). B1 and S1 failed on the code before the fix.
//
// B1: a client job is bound to the org head its earlier pages were judged under (`migration_jobs.head`, compared by
// the component's `checkpoint`, across resumes and takeovers). A link other than the runner's own `legacy_import`s
// between two accepted batches dirties the pass (a forced job re-seals again from the start).
import { makeFunctionReference, makeIdMicros } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { envelopeContext, sealEnvelope, unwrapDek } from "../../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../../src/envelope.ts";
import { createGrant, parseGrant } from "../../src/grants.ts";
import { legacyImportTree } from "../../src/legacy-import.ts";
import { MIGRATION_MAX_HEAD_GAP, MIGRATION_MAX_PASSES } from "../../src/component.ts";
import { runClientMigration, sealFileBlob, type ClientMigrationOptions, type E2eeMigrationStatus, type TrustedOrgChain } from "../../src/migrations.ts";
import type { KtResult } from "../../src/kt/verify.ts";
import { collectSigchainPages, linkRef, signingKeyId, signLink, verifyOrgSigchain, verifyUserSigchain, type SigchainPage, type SignedLink } from "../../src/sigchain.ts";
import { newScopeSecret, scopePublicKey } from "../../src/keys.ts";
import { generateSigningKeyPair } from "../../src/crypto/index.ts";
import { sign } from "../../src/crypto/ed25519.ts";
import { append, memberKey, pub, signer } from "../chains.ts";
import { migrationWorld, ORG, type MigrationWorld } from "./migration-app.ts";

type Note = { _id: string; _e2ee?: E2eeEnvelope };
type Head = { chainGen: number; seq: number; hash: Uint8Array };
const kt = (): (() => Promise<KtResult>) => async () => ({ ktStatus: "verified", entry: { chainGen: 1, latestSeq: 1 << 20 }, timestamp: Date.now() }) as unknown as KtResult;
const get = (w: MigrationWorld, id: string) => w.as("ana").query(w.api.notes.get!, { id } as never, ORG as never) as Promise<Note | null>;
const all = (w: MigrationWorld) => w.as("ana").query(w.api.notes.all!, {} as never, ORG as never) as Promise<Note[]>;
const item = (w: MigrationWorld, docId: string) => w.as("ana").query(w.api.notes.item!, { docId } as never, ORG as never) as Promise<{ envelope: E2eeEnvelope; grants: Array<{ target: string }> }>;
const status = (w: MigrationWorld, direction = "rekey") => w.as("ana").query(w.api.mig("status"), { table: "notes", direction } as never, ORG as never) as Promise<E2eeMigrationStatus>;
const headOf = (o: TrustedOrgChain) => ({ chainGen: o.state.chainGen, seq: o.state.seq });
const current = async (w: MigrationWorld) => (await w.serverOrg()).state.scopes.get("org:acme")!.epoch;
const serverHead = async (w: MigrationWorld): Promise<Head> => {
  const s = (await w.serverOrg()).state;
  return { chainGen: s.chainGen, seq: s.seq, hash: s.head };
};

async function memberDoc(w: MigrationWorld, epoch = 1, keyring = w.keyring(), at = Date.now() * 1000) {
  const key = { wkm: "scope-aes-gcm" as const, scopeKey: keyring.scopeKey(w.ref(epoch))! };
  const id = makeIdMicros("notes", at + Math.floor(Math.random() * 1000), Math.random);
  const doc = { shard: "org:acme", table: "notes", docId: id };
  const env = await sealEnvelope({ doc, scope: "org:acme", epoch, key, fields: { title: "t", body: "b" } });
  await w.as("ana").mutation(w.api.notes.insert!, { doc: { _e2ee: env }, id } as never, ORG as never);
  return { id, doc, env, key };
}
const plain = (w: MigrationWorld) => w.as("ana").mutation(w.api.notes.insert!, { doc: { title: "plain", body: "b" } } as never, ORG as never);
const tick = () => new Promise((r) => setTimeout(r, 5));

async function opts(w: MigrationWorld, extra: Partial<ClientMigrationOptions> = {}, keyring = w.keyring()): Promise<ClientMigrationOptions> {
  const org = await w.serverOrg();
  return {
    transport: w.transport(),
    module: "mig",
    manifest: w.manifest,
    table: "notes",
    direction: "rekey",
    shard: "org:acme",
    keyring,
    org,
    refreshOrg: () => w.serverOrg(),
    minHead: headOf(org),
    legacy: { signer: signer(w.ana.master), verifyKt: kt(), timeoutMs: 2000, intervalMs: 5 },
    grants: { grantor: { userId: "ana", signer: signer(w.ana.master) } },
    batchSize: 1,
    ...extra,
  } as ClientMigrationOptions;
}

describe("B1: a client job is bound to the org head its earlier pages were judged under", () => {
  it("a rotation between pages (after page 1's apply, before page 2's read): the doc page 1 skipped is re-sealed", async () => {
    const w = await migrationWorld();
    const a = await memberDoc(w);
    await tick();
    // In clear (an optional table): rekey skips it, so page 2 alone is judged clean.
    await plain(w);
    const keyring = w.keyring();
    const base = w.transport();
    let reads = 0;
    const transport = {
      ...base,
      query: async (fn: string, x: Record<string, unknown>) => {
        if (fn === "mig:batch" && ++reads === 2) {
          const e = await w.rotate();
          keyring.addScope(w.ref(e), w.secrets.get(e)!, "x25519");
        }
        return base.query(fn, x);
      },
    };
    const st = await runClientMigration(await opts(w, { transport }, keyring));
    expect(st.state).toBe("done");
    expect(st.pass).toBeGreaterThan(1);
    expect((await get(w, a.id))!._e2ee!.epoch).toBe(await current(w));
    expect(await current(w)).toBe(2);
  });

  it("pause after page 1, rotate, resume: the job is not done until page 1 is judged again", async () => {
    const w = await migrationWorld();
    await w.rotate();
    const keyring = w.keyring();
    const a = await memberDoc(w, 2, keyring);
    await tick();
    await plain(w);
    const stop = new AbortController();
    const first = await runClientMigration(await opts(w, { signal: stop.signal, onBatch: () => stop.abort() }, keyring));
    expect(first.state).toBe("paused");
    const e = await w.rotate();
    keyring.addScope(w.ref(e), w.secrets.get(e)!, "x25519");
    const st = await runClientMigration(await opts(w, {}, keyring));
    expect(st.state).toBe("done");
    expect((await get(w, a.id))!._e2ee!.epoch).toBe(e);
  });

  it("a takeover at the cursor (the first runner died after page 1, the chain rotated): page 1 is judged again", async () => {
    const w = await migrationWorld();
    await w.rotate();
    const keyring = w.keyring();
    const a = await memberDoc(w, 2, keyring);
    await tick();
    await plain(w);
    // The first runner dies right after its first batch: the job stays `running` at the cursor.
    await expect(runClientMigration(await opts(w, { onBatch: () => { throw new Error("crash"); } }, keyring))).rejects.toThrow("crash");
    expect((await status(w)).state).toBe("running");
    const e = await w.rotate();
    keyring.addScope(w.ref(e), w.secrets.get(e)!, "x25519");
    const st = await runClientMigration(await opts(w, {}, keyring));
    expect(st.state).toBe("done");
    expect((await get(w, a.id))!._e2ee!.epoch).toBe(e);
  });

  it("forced `rekey --all` paused, a member removed (no rotation), resumed: the removed member is no target after `done`", async () => {
    const w = await migrationWorld();
    const ids: string[] = [];
    const kcs: Record<string, Uint8Array> = {};
    for (let i = 0; i < 2; i++) {
      const d = await memberDoc(w, 1, w.keyring(), Date.now() * 1000 + i * 2000);
      const dek = await unwrapDek(envelopeContext(d.doc, d.env), d.env, d.key as never);
      const g = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek, to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: w.bob.userKey.kem, publicKey: w.bob.userKey.publicKey } }, grantor: { userId: "ana", signer: signer(w.ana.master) }, now: Date.now(), verifiedOrg: w.verify() });
      await w.as("ana").mutation(w.api.notes.share!, { docId: d.id, grant: g.grant } as never, ORG as never);
      ids.push(d.id);
      kcs[d.id] = d.env.kc;
      await tick();
    }
    const stop = new AbortController();
    const first = await runClientMigration(await opts(w, { all: true, signal: stop.signal, onBatch: () => stop.abort() }));
    expect(first).toMatchObject({ state: "paused", changed: 1 });
    // Doc 0 already re-sealed with bob a target: bob's removal must reach it too.
    expect((await item(w, ids[0]!)).grants.map((g) => g.target)).toEqual(["user:bob"]);
    await w.appendOrg({ type: "remove_member", userId: "bob" });
    const st = await runClientMigration(await opts(w, { all: true }));
    expect(st.state).toBe("done");
    expect(st.forcedPass).toBe(2);
    for (const id of ids) {
      const x = await item(w, id);
      expect(x.envelope.kc).not.toEqual(kcs[id]);
      expect(x.grants.map((g) => g.target)).not.toContain("user:bob");
    }
  });
});

describe("B1: the component's head check (`checkpoint`)", () => {
  const begin = (w: MigrationWorld, a: Record<string, unknown> = {}) =>
    w.as("ana").mutation(makeFunctionReference("dbg:begin") as never, { a: { orgId: "acme", name: "notes:rekey", direction: "rekey", table: "notes", side: "client", ...a } } as never, ORG as never) as Promise<E2eeMigrationStatus>;
  const checkpoint = (w: MigrationWorld, a: Record<string, unknown>) =>
    w.as("ana").mutation(makeFunctionReference("dbg:checkpoint") as never, { a: { name: "notes:rekey", processed: 1, changed: 0, conflicts: 0, ...a } } as never, ORG as never) as Promise<{ ok: boolean; state: string }>;
  /** A `legacy_import` by `who`'s signature, appended by ana (the server records `by: ana`). */
  const importLink = async (w: MigrationWorld, run?: number) => {
    const h = await serverHead(w);
    const tree = legacyImportTree([{ docId: `x${h.seq}`, digest: new Uint8Array(32).fill(h.seq & 0xff) }]);
    const link = signLink({ chain: "org", entity: "acme", chainGen: h.chainGen, seq: h.seq + 1, prevHash: h.hash, time: Date.now(), event: { type: "legacy_import", table: "notes", scope: "org:acme", epoch: 1, root: tree.root }, signers: [signer(w.ana.master)] });
    const { concat } = await import("../../src/crypto/bytes.ts");
    await w.transport().mutation("mig:appendLegacy", { name: "notes:rekey", run: run ?? (await status(w)).run, link, keys: concat(...tree.keys) });
  };

  it("control: only the runner's own imports between batches keep the pass clean (`done` in pass 1)", async () => {
    const w = await migrationWorld();
    const s = await begin(w);
    await checkpoint(w, { run: s.run, cursor: "c1", head: await serverHead(w), by: "ana" });
    await importLink(w);
    await importLink(w);
    await checkpoint(w, { run: s.run, cursor: "c2", head: await serverHead(w), by: "ana" });
    await importLink(w);
    expect(await checkpoint(w, { run: s.run, cursor: "c3", head: await serverHead(w), by: "ana", end: true })).toEqual({ ok: true, state: "done" });
    expect((await status(w)).pass).toBe(1);
  });

  it("someone else's import, a removal, a policy, a gap too large, no runner: the pass is dirty", async () => {
    for (const move of ["foreign-import", "remove", "policy", "gap", "no-runner"] as const) {
      const w = await migrationWorld();
      const s = await begin(w);
      await checkpoint(w, { run: s.run, cursor: "c1", head: await serverHead(w), by: "ana" });
      if (move === "foreign-import" || move === "no-runner") await importLink(w);
      else if (move === "remove") await w.appendOrg({ type: "remove_member", userId: "cy" });
      else if (move === "policy") await w.appendOrg({ type: "set_policy", ...(await w.serverOrg()).state.policy, verificationMode: "tofu-alert" } as never);
      else for (let i = 0; i <= MIGRATION_MAX_HEAD_GAP; i++) await importLink(w);
      const by = move === "foreign-import" ? "cy" : move === "no-runner" ? undefined : "ana";
      const cp = await checkpoint(w, { run: s.run, cursor: "c2", head: await serverHead(w), ...(by ? { by } : {}), end: true });
      expect([move, cp]).toEqual([move, { ok: true, state: "running" }]);
      expect([move, (await status(w)).pass]).toEqual([move, 2]);
    }
  });

  it("CodeRabbit (advisory a): `appendLegacy` only for the running run of a client job", async () => {
    const w = await migrationWorld();
    const s = await begin(w);
    await importLink(w, s.run);
    const seq = (await serverHead(w)).seq;
    // Taken over: the old run appends nothing more.
    const t = await begin(w);
    await expect(importLink(w, s.run)).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "state" } });
    // Paused (or canceled): nothing either, the current run included.
    await w.as("ana").mutation(w.api.mig("pause"), { table: "notes", direction: "rekey" } as never, ORG as never);
    await expect(importLink(w, t.run)).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "state" } });
    // A server-side job never imports.
    await begin(w, { side: "server", restart: true });
    await expect(importLink(w)).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "state" } });
    expect((await serverHead(w)).seq).toBe(seq);
  });

  it("a fresh start forgets the head; a resume keeps it", async () => {
    const w = await migrationWorld();
    const s = await begin(w);
    await checkpoint(w, { run: s.run, cursor: "c1", head: await serverHead(w), by: "ana" });
    await w.appendOrg({ type: "remove_member", userId: "cy" });
    // A restart: nothing behind the cursor, so no head to compare.
    const r = await begin(w, { restart: true });
    await checkpoint(w, { run: r.run, cursor: "c1", head: await serverHead(w), by: "ana" });
    // Paused, the chain moves, resumed (`resume`, not `begin`): the first batch after it is compared with the head.
    await w.as("ana").mutation(w.api.mig("pause"), { table: "notes", direction: "rekey" } as never, ORG as never);
    await w.appendOrg({ type: "remove_member", userId: "bob" });
    const again = (await w.as("ana").mutation(w.api.mig("resume"), { table: "notes", direction: "rekey" } as never, ORG as never)) as E2eeMigrationStatus;
    expect(await checkpoint(w, { run: again.run, cursor: "c2", head: await serverHead(w), by: "ana", end: true })).toEqual({ ok: true, state: "running" });
    expect((await status(w)).pass).toBe(2);
    // The new pass: no head behind its cursor, so a clean read of it is `done`.
    expect(await checkpoint(w, { run: again.run, cursor: "c3", head: await serverHead(w), by: "ana", end: true })).toEqual({ ok: true, state: "done" });
  });

  it("continuous churn ends at `MIGRATION_MAX_PASSES` with a clear reason (plain and forced)", async () => {
    for (const forced of [false, true]) {
      const w = await migrationWorld();
      const s = await begin(w, forced ? { forced: true } : {});
      let st: { ok: boolean; state: string } = { ok: true, state: "running" };
      for (let i = 0; i < 4 * MIGRATION_MAX_PASSES && st.state === "running"; i++) {
        await checkpoint(w, { run: s.run, cursor: `c${i}`, head: await serverHead(w), by: "ana", end: false });
        await w.rotate();
        st = await checkpoint(w, { run: s.run, cursor: `d${i}`, head: await serverHead(w), by: "ana", end: !forced });
      }
      const after = await status(w);
      expect(after.state).toBe("failed");
      expect(after.pass).toBe(MIGRATION_MAX_PASSES);
      expect(after.lastError).toMatch(/^E2eeMigrationFailed: the org's chain kept changing/);
      if (forced) expect(after.forcedPass).toBe(MIGRATION_MAX_PASSES);
      // Resumed: a fresh scan (pass 1, forced pass 1 again), with no head behind it.
      const again = (await w.as("ana").mutation(w.api.mig("resume"), { table: "notes", direction: "rekey" } as never, ORG as never)) as E2eeMigrationStatus;
      expect(again).toMatchObject({ state: "running", pass: 1, cursor: null });
      expect(again.forcedPass).toBeUndefined();
    }
  });
});

describe("Mira r4733722901 (regression): apply's head after publishLegacy", () => {
  async function legacyWorld(n: number) {
    const w = await migrationWorld();
    for (let i = 0; i < n; i++) await w.as("ana").mutation(w.api.notes.insert!, { doc: { title: `t${i}`, body: "b" } } as never, ORG as never);
    const org0 = await w.serverOrg();
    await runClientMigration({ transport: w.transport(), module: "mig", manifest: w.manifest, table: "notes", direction: "encrypt", shard: "org:acme", keyring: w.keyring(), org: org0, refreshOrg: () => w.serverOrg(), legacy: { signer: signer(w.ana.master), verifyKt: kt(), timeoutMs: 2000, intervalMs: 5 } } as ClientMigrationOptions);
    await w.rotate();
    return w;
  }
  const rekey = async (w: MigrationWorld, transport: ClientMigrationOptions["transport"]) => runClientMigration(await opts(w, { transport }));

  it("one legacy_import per batch: never stale", async () => {
    const w = await legacyWorld(3);
    const base = w.transport();
    const applies: unknown[] = [];
    let imports = 0;
    const transport = {
      ...base,
      mutation: async (fn: string, x: Record<string, unknown>) => {
        if (fn === "mig:appendLegacy") imports++;
        const r = await base.mutation(fn, x);
        if (fn === "mig:apply") applies.push((r as { results: unknown[] }).results);
        return r;
      },
    };
    const st = await rekey(w, transport);
    expect(st).toMatchObject({ state: "done", changed: 3, pass: 2 });
    expect(imports).toBe(3);
    expect(applies.slice(0, 3)).toEqual([["ok"], ["ok"], ["ok"]]);
    for (const d of await all(w)) expect(d._e2ee!.epoch).toBe(2);
  });

  it("several imports in one batch, head threaded from the last append: never stale", async () => {
    const w = await legacyWorld(2);
    const base = w.transport();
    const applies: unknown[] = [];
    const { concat } = await import("../../src/crypto/bytes.ts");
    const transport = {
      ...base,
      mutation: async (fn: string, x: Record<string, unknown>) => {
        const r = await base.mutation(fn, x);
        if (fn === "mig:appendLegacy") {
          // A second group's import, extending the head the first one returned (as publishLegacy's loop does).
          const h = r as Head;
          const tree = legacyImportTree([{ docId: "zz-other", digest: new Uint8Array(32).fill(9) }]);
          const link = signLink({ chain: "org", entity: "acme", chainGen: h.chainGen, seq: h.seq + 1, prevHash: h.hash, time: Date.now(), event: { type: "legacy_import", table: "notes", scope: "org:acme", epoch: 1, root: tree.root }, signers: [signer(w.ana.master)] });
          return base.mutation(fn, { ...x, link, keys: concat(...tree.keys) });
        }
        if (fn === "mig:apply") applies.push((r as { results: unknown[] }).results);
        return r;
      },
    };
    const st = await rekey(w, transport);
    expect(applies.slice(0, 2)).toEqual([["ok"], ["ok"]]);
    expect(st).toMatchObject({ state: "done", changed: 2 });
  });

  it("a foreign link after the runner's import, before apply: stale, nothing written", async () => {
    const w = await legacyWorld(1);
    const base = w.transport();
    const [before] = await all(w);
    const applies: unknown[] = [];
    let raced = false;
    let kcAtStaleApply: unknown;
    const transport = {
      ...base,
      mutation: async (fn: string, x: Record<string, unknown>) => {
        if (fn === "mig:apply" && (x.items as unknown[]).length && !raced) {
          raced = true;
          await w.appendOrg({ type: "remove_member", userId: "cy" });
          const r = await base.mutation(fn, x);
          applies.push((r as { results: unknown[] }).results);
          kcAtStaleApply = (await all(w))[0]!._e2ee!.kc;
          return r;
        }
        const r = await base.mutation(fn, x);
        if (fn === "mig:apply") applies.push((r as { results: unknown[] }).results);
        return r;
      },
    };
    const st = await rekey(w, transport);
    expect(applies[0]).toEqual(["conflict"]);
    expect(kcAtStaleApply).toEqual(before!._e2ee!.kc);
    expect(st).toMatchObject({ state: "done", changed: 1 });
    expect((await all(w))[0]!._e2ee!.epoch).toBe(2);
  });
});

describe("S1: an app upload that starts with `EMBERF1`", () => {
  it("a real blob sealed for another document: nothing written, `E2eeMigrationFailed { files }`, the job names the document and the file", async () => {
    const w = await migrationWorld();
    const k1 = w.keyring().sealKey(w.verify(), "org:acme")!;
    const other = { shard: "org:acme", table: "notes", docId: makeIdMicros("notes", Date.now() * 1000 - 5000, Math.random) };
    const secret = "secret pdf";
    const blob = await sealFileBlob(new TextEncoder().encode(secret), { doc: other, field: "cover", ordinal: 0 }, (doc, fields) => sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: k1.key, fields }));
    const fileId = (await w.transport().action("mig:writeFile", { bytes: blob, sealed: false })) as string;
    const id = makeIdMicros("notes", Date.now() * 1000, Math.random);
    const doc = { shard: "org:acme", table: "notes", docId: id };
    const env = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: k1.key, fields: { title: "t", body: "b", cover: fileId }, files: [fileId] });
    await w.as("ana").mutation(w.api.notes.insert!, { doc: { _e2ee: env }, id } as never, ORG as never);
    await w.rotate();
    const writes: string[] = [];
    const base = w.transport();
    const transport = { ...base, action: async (fn: string, x: Record<string, unknown>) => (fn === "mig:writeFile" && writes.push(fn), base.action(fn, x)) };
    const err = await runClientMigration(await opts(w, { transport, batchSize: 50 })).then(
      () => null,
      (e: unknown) => e as { code?: string; data?: { reason?: string } },
    );
    expect(err).toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "files" } });
    expect(writes).toEqual([]);
    expect((await get(w, id))!._e2ee!.epoch).toBe(1);
    const st = await status(w);
    expect(st.state).toBe("failed");
    expect(st.lastError).toBe(`E2eeMigrationFailed: files: file ${fileId} of document ${id} (a sealed file this document's key does not open: another document's blob, or damaged)`);
    expect(st.lastError).not.toContain(secret);
  });
});

describe("CodeRabbit r4733761735: a device-signed scope grant of generation 1 survives a reset", () => {
  const ORG_LINKS = makeFunctionReference("mig:orgLinks") as never;
  const servedLinks = async (w: MigrationWorld) => (await collectSigchainPages("org", async (fromSeq) => (await w.as("ana").query(ORG_LINKS, { fromSeq } as never, ORG as never)) as SigchainPage | null))!.links;
  // The document of generation 1 is published again in generation 2 (a `legacy_import`): a witness of generation 2.
  const kt2 = async () => ({ ktStatus: "verified", entry: { chainGen: 2, latestSeq: 1 << 20 }, timestamp: Date.now() }) as unknown as KtResult;
  const bobChain = (w: MigrationWorld) => verifyUserSigchain(w.bob.chain, { verificationMode: "tofu-alert", userId: "bob" }).state;

  /** A document of generation 1 (epoch 3) with bob's phone's grants to `scope:org:acme:3`; then a reset to generation 2. */
  async function resetWorld(o: { proof: boolean; revokedDevice?: boolean }) {
    const w = await migrationWorld();
    await w.rotate();
    await w.rotate();
    const g1 = await w.serverOrg();
    const k3 = w.keyring().scopeKey(w.ref(3))!;
    const d = await memberDoc(w, 3);
    const dek = await unwrapDek(envelopeContext(d.doc, d.env), d.env, d.key as never);
    const made = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek, to: { kind: "scope", scope: "org:acme", epoch: 3, scopeKey: k3 }, grantor: { userId: "bob", signer: signer(w.bob.device) }, now: Date.now(), verifiedOrg: g1 });
    let grant = made.grant;
    if (!o.proof) {
      // As a release before PR 7 wrote it: no DEK proof (only the historical scope key proves the old DEK).
      const body = grant.body.slice(0, -36);
      grant = { body, sig: sign(w.bob.device.suite, w.bob.device.secretKey, "ember-e2ee:v1:grant", body) };
      expect(parseGrant(grant).proof).toBeUndefined();
    }
    await w.as("bob").mutation(w.api.notes.share!, { docId: d.id, grant } as never, ORG as never);
    // The reset: generation 2 (ana its creator, bob a member again) restarts org:acme at epoch 1.
    const last = (await servedLinks(w)).at(-1) as SignedLink;
    const root2 = generateSigningKeyPair("classic");
    const gen2: SignedLink[] = [];
    append(gen2, "org", "acme", { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root2), creatorUserId: "ana", creatorMasterKey: pub(w.ana.master), replaces: linkRef(last, "org"), approvers: [] }, [signer(root2), signer(w.ana.master)], { chainGen: 2, seq: 1, prevHash: null });
    append(gen2, "org", "acme", memberKey(w.bob), [signer(w.ana.master)]);
    const s2 = newScopeSecret();
    const ref2 = { orgId: "acme", chainGen: 2, scope: "org:acme", epoch: 1 };
    append(gen2, "org", "acme", { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(s2, "x25519", ref2) }, [signer(w.ana.master)]);
    for (const l of gen2) await w.as("ana").mutation(makeFunctionReference("chain:appendOrg") as never, { link: l } as never, ORG as never);
    // The reset accepted out of band and the view witnessed (a key-transparency view covering every link).
    const view = async () => ({ ...verifyOrgSigchain(await servedLinks(w), { orgId: "acme", acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(root2)), verifiedBy: "out-of-band" } }), ktStatus: "verified", pendingLinks: 0 }) as TrustedOrgChain;
    const org = await view();
    expect(org.state.chainGen).toBe(2);
    const keyring = w.keyring();
    keyring.addScope(ref2, s2, "x25519");
    let chain = bobChain(w);
    if (o.revokedDevice) {
      const dev = [...chain.devices.values()][0]!;
      chain = { ...chain, devices: new Map([...chain.devices].map(([k, x]) => [k, x === dev ? { ...x, revoked: true } : x])) };
    }
    const run = () => runClientMigration({ transport: w.transport(), module: "mig", manifest: w.manifest, table: "notes", direction: "rekey", shard: "org:acme", keyring, org, refreshOrg: view, minHead: headOf(org), legacy: { signer: signer(w.ana.master), verifyKt: kt2, timeoutMs: 2000, intervalMs: 5 }, grants: { grantor: { userId: "ana", signer: signer(w.ana.master) }, grantorChain: async () => chain } } as ClientMigrationOptions);
    return { w, d, gid: made.gid, run };
  }

  for (const proof of [true, false]) {
    it(`${proof ? "with its DEK proof" : "proofless, with the historical key"}: kept, moved to the scope's current epoch of generation 2`, async () => {
      const { w, d, gid, run } = await resetWorld({ proof });
      expect(await run()).toMatchObject({ state: "done", changed: 1 });
      const x = await item(w, d.id);
      expect(x.envelope.kc).not.toEqual(d.env.kc);
      expect(x.grants.map((g) => [(g as unknown as { gid: string }).gid, parseGrant(g as never).target])).toEqual([[gid, { kind: "scope", scope: "org:acme", epoch: 1 }]]);
    });
  }

  it("a device the verified chain shows revoked: dropped", async () => {
    const { w, d, run } = await resetWorld({ proof: true, revokedDevice: true });
    expect(await run()).toMatchObject({ state: "done", changed: 1 });
    expect((await item(w, d.id)).grants).toEqual([]);
  });
});

describe("CodeRabbit (advisory b): a decrypt batch not committed leaves no plaintext copy behind", () => {
  const CLEAR_NOTES = { type: "set_policy", enabled: true, modules: ["mail"], suite: "classic", verificationMode: "tofu-alert", adminRecovery: false } as never;
  async function docWithFile(w: MigrationWorld, bytes: Uint8Array) {
    const k1 = w.keyring().sealKey(w.verify(), "org:acme")!;
    const id = makeIdMicros("notes", Date.now() * 1000, Math.random);
    const doc = { shard: "org:acme", table: "notes", docId: id };
    const seal = (d: typeof doc, fields: Record<string, unknown>) => sealEnvelope({ doc: d, scope: "org:acme", epoch: 1, key: k1.key, fields });
    const blob = await sealFileBlob(bytes, { doc, field: "cover", ordinal: 0 }, seal);
    const fileId = (await w.transport().action("mig:writeFile", { bytes: blob, sealed: true })) as string;
    const env = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: k1.key, fields: { title: "t", body: "b", cover: fileId }, files: [fileId] });
    await w.as("ana").mutation(w.api.notes.insert!, { doc: { _e2ee: env }, id } as never, ORG as never);
    return { id, fileId };
  }
  const readFile = async (w: MigrationWorld, id: string) => (await w.transport().action("mig:readFile", { id })) as Uint8Array | null;

  it("a refused write (a stale head): the plaintext object it wrote is deleted; the next pass writes it again", async () => {
    const w = await migrationWorld();
    const PDF = new TextEncoder().encode("%PDF-1.7 the decrypted attachment");
    const d = await docWithFile(w, PDF);
    await w.appendOrg(CLEAR_NOTES);
    const base = w.transport();
    const plainIds: string[] = [];
    let raced = false;
    const transport = {
      ...base,
      action: async (fn: string, x: Record<string, unknown>) => {
        const r = await base.action(fn, x);
        if (fn === "mig:writeFile" && x.sealed === false) plainIds.push(r as string);
        return r;
      },
      mutation: async (fn: string, x: Record<string, unknown>) => {
        if (fn === "mig:apply" && (x.items as unknown[]).length && !raced) {
          raced = true;
          // A link between the judgment and the write: nothing of the batch is written (stale).
          await w.appendOrg({ type: "remove_member", userId: "cy" });
          const r = await base.mutation(fn, x);
          expect((r as { results: unknown[] }).results).toEqual(["conflict"]);
          return r;
        }
        return base.mutation(fn, x);
      },
    };
    expect(await runClientMigration(await opts(w, { transport, direction: "decrypt" }))).toMatchObject({ state: "done", changed: 1 });
    expect(plainIds.length).toBe(2);
    // The first copy is gone (the same bytes stored again get a new object: the first was deleted).
    expect(plainIds[0]).not.toBe(plainIds[1]);
    expect(await readFile(w, plainIds[0]!)).toBeNull();
    const final = (await get(w, d.id)) as unknown as { cover: string };
    expect(final.cover).toBe(plainIds[1]);
    expect(new Uint8Array((await readFile(w, final.cover))!)).toEqual(PDF);
  });

  it("a batch that fails after writing its plaintext copies (a later document stops it): none is left", async () => {
    const w = await migrationWorld();
    const PDF = new TextEncoder().encode("%PDF-1.7 written then discarded");
    await docWithFile(w, PDF);
    await tick();
    // A second document whose file does not open as its own: the batch stops before `apply`.
    const other = await docWithFile(w, new TextEncoder().encode("x"));
    const blob = (await readFile(w, other.fileId))!;
    const k1 = w.keyring().sealKey(w.verify(), "org:acme")!;
    const bad = makeIdMicros("notes", Date.now() * 1000 + 5000, Math.random);
    const env = await sealEnvelope({ doc: { shard: "org:acme", table: "notes", docId: bad }, scope: "org:acme", epoch: 1, key: k1.key, fields: { title: "t", body: "b", cover: other.fileId }, files: [other.fileId] });
    await w.as("ana").mutation(w.api.notes.insert!, { doc: { _e2ee: env }, id: bad } as never, ORG as never);
    expect(blob.length).toBeGreaterThan(0);
    await w.appendOrg(CLEAR_NOTES);
    const base = w.transport();
    const plainIds: string[] = [];
    const transport = {
      ...base,
      action: async (fn: string, x: Record<string, unknown>) => {
        const r = await base.action(fn, x);
        if (fn === "mig:writeFile" && x.sealed === false) plainIds.push(r as string);
        return r;
      },
    };
    await expect(runClientMigration(await opts(w, { transport, direction: "decrypt", batchSize: 50, concurrency: 1 }))).rejects.toMatchObject({ data: { reason: "files" } });
    expect(plainIds.length).toBeGreaterThan(0);
    for (const id of plainIds) expect(await readFile(w, id)).toBeNull();
  });
});

describe("security re-check 4 B1′: a forced job keeps its head across the pass boundary", () => {
  it("rekey --all: remove_member bob after pass 1 ends (no rotation) is seen by pass 2, and bob is no target at done", async () => {
    const w = await migrationWorld();
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const d = await memberDoc(w, 1, w.keyring(), Date.now() * 1000 + i * 2000);
      const dek = await unwrapDek(envelopeContext(d.doc, d.env), d.env, d.key as never);
      const g = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek, to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: w.bob.userKey.kem, publicKey: w.bob.userKey.publicKey } }, grantor: { userId: "ana", signer: signer(w.ana.master) }, now: Date.now(), verifiedOrg: w.verify() });
      await w.as("ana").mutation(w.api.notes.share!, { docId: d.id, grant: g.grant } as never, ORG as never);
      ids.push(d.id);
      await tick();
    }
    const base = w.transport();
    let removed = false;
    // The removal lands right after pass 1's last `apply` (its end: dirty, every document re-sealed with bob a target),
    // before pass 2 reads anything: pass 2 skips what pass 1 re-sealed unless the job's head shows the removal.
    const transport = {
      ...base,
      mutation: async (fn: string, x: Record<string, unknown>) => {
        const r = await base.mutation(fn, x);
        if (fn === "mig:apply" && x.isDone === true && !removed) {
          removed = true;
          await w.appendOrg({ type: "remove_member", userId: "bob" });
        }
        return r;
      },
    };
    const st = await runClientMigration(await opts(w, { all: true, transport: transport as never }));
    expect(removed).toBe(true);
    expect(st.state).toBe("done");
    for (const id of ids) expect((await item(w, id)).grants.map((g) => g.target)).not.toContain("user:bob");
  });
});
