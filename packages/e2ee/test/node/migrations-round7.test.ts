// Round 7 of PR 7 (`ember e2ee migrate`): CodeRabbit's review of f82da523, as regression tests over the real engine
// (`emberTest`, node:sqlite). The forced case failed on the code before the fix.
//
// r4734185127: a client batch refused as stale (the shard's head is not the one its `apply` named) is chain movement
// unless the gap is the runner's own `legacy_import`s: the pass is dirty and a forced job restarts its full re-seal.
import { makeFunctionReference, makeIdMicros } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { envelopeContext, sealEnvelope, unwrapDek } from "../../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../../src/envelope.ts";
import { concat } from "../../src/crypto/bytes.ts";
import { createGrant } from "../../src/grants.ts";
import { legacyImportTree } from "../../src/legacy-import.ts";
import { runClientMigration, type ClientMigrationOptions, type E2eeMigrationStatus, type TrustedOrgChain } from "../../src/migrations.ts";
import type { KtResult } from "../../src/kt/verify.ts";
import { signLink } from "../../src/sigchain.ts";
import { signer } from "../chains.ts";
import { migrationWorld, ORG, type MigrationWorld } from "./migration-app.ts";

type Note = { _id: string; _e2ee?: E2eeEnvelope };
type Head = { chainGen: number; seq: number; hash: Uint8Array };
const kt = (): (() => Promise<KtResult>) => async () => ({ ktStatus: "verified", entry: { chainGen: 1, latestSeq: 1 << 20 }, timestamp: Date.now() }) as unknown as KtResult;
const all = (w: MigrationWorld) => w.as("ana").query(w.api.notes.all!, {} as never, ORG as never) as Promise<Note[]>;
const item = (w: MigrationWorld, docId: string) => w.as("ana").query(w.api.notes.item!, { docId } as never, ORG as never) as Promise<{ envelope: E2eeEnvelope; grants: Array<{ target: string }> }>;
const headOf = (o: TrustedOrgChain) => ({ chainGen: o.state.chainGen, seq: o.state.seq });
const current = async (w: MigrationWorld) => (await w.serverOrg()).state.scopes.get("org:acme")!.epoch;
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

/** Two documents at epoch 1, each shared with bob. */
async function sharedDocs(w: MigrationWorld): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
    const key = { wkm: "scope-aes-gcm" as const, scopeKey: w.keyring().scopeKey(w.ref(1))! };
    const id = makeIdMicros("notes", Date.now() * 1000 + i * 2000, Math.random);
    const doc = { shard: "org:acme", table: "notes", docId: id };
    const env = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key, fields: { title: "t", body: "b" } });
    await w.as("ana").mutation(w.api.notes.insert!, { doc: { _e2ee: env }, id } as never, ORG as never);
    const dek = await unwrapDek(envelopeContext(doc, env), env, key as never);
    const g = await createGrant({ org: "acme", item: doc, kc: env.kc, dek, to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: w.bob.userKey.kem, publicKey: w.bob.userKey.publicKey } }, grantor: { userId: "ana", signer: signer(w.ana.master) }, now: Date.now(), verifiedOrg: w.verify() });
    await w.as("ana").mutation(w.api.notes.share!, { docId: id, grant: g.grant } as never, ORG as never);
    ids.push(id);
    await tick();
  }
  return ids;
}

/** A transport that runs `land` once, right before the apply of the second non-empty batch (page B judged, not written). */
function landBeforeSecondApply(w: MigrationWorld, land: () => Promise<void>) {
  const base = w.transport();
  const applies: unknown[][] = [];
  let pages = 0;
  const transport = {
    ...base,
    mutation: async (fn: string, x: Record<string, unknown>) => {
      if (fn === "mig:apply" && (x.items as unknown[]).length && ++pages === 2) await land();
      const r = await base.mutation(fn, x);
      if (fn === "mig:apply") applies.push((r as { results: unknown[] }).results);
      return r;
    },
  };
  return { transport, applies, landed: () => pages >= 2 };
}

describe("CodeRabbit r4734185127: a stale client batch is chain movement", () => {
  it("forced rekey --all: remove_member bob (no rotation) between page B's judgment and its apply; bob is no target at done", async () => {
    const w = await migrationWorld();
    const ids = await sharedDocs(w);
    const t = landBeforeSecondApply(w, async () => {
      await w.appendOrg({ type: "remove_member", userId: "bob" });
    });
    const st = await runClientMigration(await opts(w, { all: true, transport: t.transport as never }));
    expect(t.landed()).toBe(true);
    // Page A re-sealed at H (bob a target), page B refused as stale: nothing written.
    expect(t.applies.slice(0, 2)).toEqual([["ok"], ["conflict"]]);
    expect(st.state).toBe("done");
    // The stale batch restarted the full re-seal: page A is re-sealed again under the head without bob.
    expect(st.forcedPass).toBe(2);
    for (const id of ids) expect((await item(w, id)).grants.map((g) => g.target)).not.toContain("user:bob");
  });

  it("plain rekey: a rotation landing the same way leaves every document at the latest epoch", async () => {
    const w = await migrationWorld();
    await sharedDocs(w);
    const keyring = w.keyring();
    const t = landBeforeSecondApply(w, async () => {
      const e = await w.rotate();
      keyring.addScope(w.ref(e), w.secrets.get(e)!, "x25519");
    });
    // A rotation first, so the plain rekey has work on both pages.
    const e0 = await w.rotate();
    keyring.addScope(w.ref(e0), w.secrets.get(e0)!, "x25519");
    const st = await runClientMigration(await opts(w, { transport: t.transport as never }, keyring));
    expect(t.landed()).toBe(true);
    expect(t.applies.slice(0, 2)).toEqual([["ok"], ["conflict"]]);
    expect(st.state).toBe("done");
    expect(await current(w)).toBe(3);
    for (const d of await all(w)) expect(d._e2ee!.epoch).toBe(3);
  });
});

describe("r4734185127: the component's `checkpoint` reads a stale batch's gap (`staleHead`)", () => {
  const status = (w: MigrationWorld) => w.as("ana").query(w.api.mig("status"), { table: "notes", direction: "rekey" } as never, ORG as never) as Promise<E2eeMigrationStatus>;
  const begin = (w: MigrationWorld, forced: boolean) =>
    w.as("ana").mutation(makeFunctionReference("dbg:begin") as never, { a: { orgId: "acme", name: "notes:rekey", direction: "rekey", table: "notes", side: "client", ...(forced ? { forced: true } : {}) } } as never, ORG as never) as Promise<E2eeMigrationStatus>;
  const checkpoint = (w: MigrationWorld, a: Record<string, unknown>) =>
    w.as("ana").mutation(makeFunctionReference("dbg:checkpoint") as never, { a: { name: "notes:rekey", processed: 1, changed: 0, conflicts: 0, by: "ana", ...a } } as never, ORG as never) as Promise<{ ok: boolean; state: string }>;
  const serverHead = async (w: MigrationWorld): Promise<Head> => {
    const s = (await w.serverOrg()).state;
    return { chainGen: s.chainGen, seq: s.seq, hash: s.head };
  };
  /** One of ana's own `legacy_import`s, through the job's `appendLegacy`. */
  const ownImport = async (w: MigrationWorld, run: number): Promise<Head> => {
    const h = await serverHead(w);
    const tree = legacyImportTree([{ docId: `x${h.seq}`, digest: new Uint8Array(32).fill(h.seq & 0xff) }]);
    const link = signLink({ chain: "org", entity: "acme", chainGen: h.chainGen, seq: h.seq + 1, prevHash: h.hash, time: Date.now(), event: { type: "legacy_import", table: "notes", scope: "org:acme", epoch: 1, root: tree.root }, signers: [signer(w.ana.master)] });
    return (await w.transport().mutation("mig:appendLegacy", { name: "notes:rekey", run, link, keys: concat(...tree.keys) })) as Head;
  };

  it("a forced job: a foreign link after the head the stale batch named restarts the full re-seal; `null` too", async () => {
    for (const named of [true, false]) {
      const w = await migrationWorld();
      const s = await begin(w, true);
      const h0 = await serverHead(w);
      await checkpoint(w, { run: s.run, cursor: "c1", head: h0, judgedHead: h0 });
      await w.appendOrg({ type: "remove_member", userId: "bob" });
      // The pre-fix call (no `staleHead`) left the forced pass running at the cursor.
      await checkpoint(w, { run: s.run, cursor: "c2", head: await serverHead(w), judgedHead: h0, staleHead: named ? h0 : null, dirty: true });
      expect([named, await status(w)]).toMatchObject([named, { pass: 2, forcedPass: 2, cursor: null }]);
    }
  });

  it("a plain job: the same stale batch dirties the pass (the next pass starts over)", async () => {
    const w = await migrationWorld();
    const s = await begin(w, false);
    const h0 = await serverHead(w);
    await checkpoint(w, { run: s.run, cursor: "c1", head: h0, judgedHead: h0 });
    await w.rotate();
    await checkpoint(w, { run: s.run, cursor: "c2", head: await serverHead(w), judgedHead: h0, staleHead: h0 });
    expect(await checkpoint(w, { run: s.run, cursor: "c3", head: await serverHead(w), end: true })).toEqual({ ok: true, state: "running" });
    expect(await status(w)).toMatchObject({ pass: 2, cursor: null });
  });

  it("the exemption holds: only the runner's own imports between the named head and the shard's are no move", async () => {
    const w = await migrationWorld();
    const s = await begin(w, true);
    const h0 = await serverHead(w);
    await checkpoint(w, { run: s.run, cursor: "c1", head: h0, judgedHead: h0 });
    // Another job of ana's appended its import after this batch named h0 (the batch is stale, the chain did not move).
    const h1 = await ownImport(w, s.run);
    await checkpoint(w, { run: s.run, cursor: "c2", head: h1, judgedHead: h0, staleHead: h0 });
    expect(await status(w)).toMatchObject({ pass: 1, cursor: "c2" });
    // Someone else's run: the same gap is a move.
    await checkpoint(w, { run: s.run, cursor: "c3", head: h1, judgedHead: h1 });
    const h2 = await ownImport(w, s.run);
    await checkpoint(w, { run: s.run, cursor: "c4", head: h2, judgedHead: h1, staleHead: h1, by: "cy" });
    expect(await status(w)).toMatchObject({ pass: 2, forcedPass: 2, cursor: null });
  });
});
