// Round 6 of PR 7 (`ember e2ee migrate`): CodeRabbit's review of 3f722174, each valid finding as a regression test
// over the real engine (`emberTest`, node:sqlite). Each failed on the code before the fix.
//
// r4733948978: a batch's own `legacy_import`s never count as the chain moving (`judgedHead`), however many.
// r4733948993: two import groups in one batch, both real (two scopes on one page).
// r4733948981: the revocation list is read once (a snapshot), before `start`.
// r4733948984: a damaged chunk envelope is the file's diagnostic; a missing key stays itself.
// r4733948986: the file cleanup is bounded; the batch's failure is still recorded.
// Advisory (b): a client `apply` names its batch (`seq`): a replayed end-of-pass submission completes nothing.
import { makeFunctionReference, makeIdMicros } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { concat } from "../../src/crypto/bytes.ts";
import { envelopeContext, sealEnvelope, unwrapDek } from "../../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../../src/envelope.ts";
import { createGrant, parseGrant, type SignedGrant } from "../../src/grants.ts";
import { legacyImportTree } from "../../src/legacy-import.ts";
import { MIGRATION_MAX_HEAD_GAP } from "../../src/component.ts";
import { runClientMigration, sealFileBlob, type ClientMigrationOptions, type E2eeMigrationStatus, type TrustedOrgChain } from "../../src/migrations.ts";
import { newScopeSecret } from "../../src/keys.ts";
import type { KtResult } from "../../src/kt/verify.ts";
import { parseSigchainLink, signLink, type SignedLink } from "../../src/sigchain.ts";
import { signer } from "../chains.ts";
import { migrationWorld, nextMicro, ORG, type MigrationWorld } from "./migration-app.ts";

type Doc = { _id: string; _e2ee?: E2eeEnvelope };
type Head = { chainGen: number; seq: number; hash: Uint8Array };
const kt = (): (() => Promise<KtResult>) => async () => ({ ktStatus: "verified", entry: { chainGen: 1, latestSeq: 1 << 20 }, timestamp: Date.now() }) as unknown as KtResult;
const get = (w: MigrationWorld, id: string) => w.as("ana").query(w.api.notes.get!, { id } as never, ORG as never) as Promise<Doc | null>;
const projects = (w: MigrationWorld) => w.as("ana").query(w.api.projects.all!, {} as never, ORG as never) as Promise<Doc[]>;
const item = (w: MigrationWorld, docId: string) => w.as("ana").query(w.api.notes.item!, { docId } as never, ORG as never) as Promise<{ envelope: E2eeEnvelope; grants: Array<SignedGrant & { gid: string }> }>;
const status = (w: MigrationWorld, table = "notes", direction = "rekey") => w.as("ana").query(w.api.mig("status"), { table, direction } as never, ORG as never) as Promise<E2eeMigrationStatus>;
const headOf = (o: TrustedOrgChain) => ({ chainGen: o.state.chainGen, seq: o.state.seq });
const grantor = (w: MigrationWorld) => ({ userId: "ana", signer: signer(w.ana.master) });
const tick = () => new Promise((r) => setTimeout(r, 5));
const serverHead = async (w: MigrationWorld): Promise<Head> => {
  const s = (await w.serverOrg()).state;
  return { chainGen: s.chainGen, seq: s.seq, hash: s.head };
};

async function opts(w: MigrationWorld, extra: Partial<ClientMigrationOptions> = {}): Promise<ClientMigrationOptions> {
  const org = await w.serverOrg();
  return {
    transport: w.transport(),
    module: "mig",
    manifest: w.manifest,
    table: "notes",
    direction: "rekey",
    shard: "org:acme",
    keyring: w.keyring(),
    org,
    refreshOrg: () => w.serverOrg(),
    minHead: headOf(org),
    legacy: { signer: signer(w.ana.master), verifyKt: kt(), timeoutMs: 2000, intervalMs: 5 },
    grants: { grantor: grantor(w) },
    batchSize: 1,
    ...extra,
  } as ClientMigrationOptions;
}

async function memberDoc(w: MigrationWorld, fields: Record<string, unknown> = { title: "t", body: "b" }, files?: string[], id = makeIdMicros("notes", Date.now() * 1000 + nextMicro(), Math.random)) {
  const k1 = w.keyring().sealKey(w.verify(), "org:acme")!;
  const doc = { shard: "org:acme", table: "notes", docId: id };
  const env = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: k1.key, fields, ...(files ? { files } : {}) });
  await w.as("ana").mutation(w.api.notes.insert!, { doc: { _e2ee: env }, id } as never, ORG as never);
  const dek = await unwrapDek(envelopeContext(doc, env), env, k1.key as never);
  return { id, doc, env, dek, key: k1.key };
}

/**
 * `projects` in clear, `perScope` documents in each of `scopes` (inserted round-robin: one page of `scopes.length`
 * holds one document of every scope), then encrypted by the client runner: each one is legacy (covered by an import).
 */
async function legacyProjects(w: MigrationWorld, scopes: readonly string[], perScope: number) {
  await w.createScopes(scopes);
  for (let i = 0; i < perScope; i++) for (const s of scopes) await w.as("ana").mutation(w.api.projects.insert!, { doc: { project: s.slice("project:".length), title: `${s} ${i}` } } as never, ORG as never);
  const o = await opts(w, { table: "projects", direction: "encrypt", batchSize: 200 });
  delete o.minHead;
  const st = await runClientMigration(o);
  expect(st.state).toBe("done");
}

/** The runner's `appendLegacy` and `apply` calls, as sent and answered. */
function recording(w: MigrationWorld) {
  const base = w.transport();
  const appends: Array<{ link: { body: Uint8Array }; head: Head }> = [];
  const applies: Array<{ args: Record<string, unknown>; result: { ok: boolean; state: string; results: string[] } }> = [];
  const transport = {
    ...base,
    mutation: async (fn: string, x: Record<string, unknown>) => {
      const r = await base.mutation(fn, x);
      if (fn === "mig:appendLegacy") appends.push({ link: x.link as { body: Uint8Array }, head: r as Head });
      if (fn === "mig:apply") applies.push({ args: x, result: r as never });
      return r;
    },
  };
  return { transport, appends, applies };
}

describe("CodeRabbit r4733948978: a forced scan never restarts on its own imports", () => {
  it(`a page with legacy documents in more than MIGRATION_MAX_HEAD_GAP (${MIGRATION_MAX_HEAD_GAP}) scopes: one forced pass, then done`, async () => {
    const w = await migrationWorld();
    const n = MIGRATION_MAX_HEAD_GAP + 1;
    const scopes = Array.from({ length: n }, (_, i) => `project:p${i}`);
    await legacyProjects(w, scopes, 2);
    const { transport, applies } = recording(w);
    const st = await runClientMigration(await opts(w, { table: "projects", transport, all: true, batchSize: n }));
    // Before the fix: page 2's 65 imports read as the chain moving (gap > 64), the forced scan restarted every pass and
    // the job failed with "the org's chain kept changing".
    expect(st.state).toBe("done");
    expect(st.lastError).toBeUndefined();
    expect(st.forcedPass ?? 1).toBe(1);
    expect(st.pass).toBe(2);
    expect(st.changed).toBe(2 * n);
    // The second page: its judged head is where the first left the chain, its own imports beyond the gap.
    const second = applies.filter((a) => (a.args.items as unknown[]).length)[1]!.args;
    const judged = second.judgedHead as Head;
    const head = second.head as Head;
    expect(head.seq - judged.seq).toBe(n);
    expect(head.seq - judged.seq).toBeGreaterThan(MIGRATION_MAX_HEAD_GAP);
    expect(applies[0]!.args.head).toEqual(judged);
    for (const d of await projects(w)) expect(d._e2ee!.kc).toBeInstanceOf(Uint8Array);
  });

  describe("the component's `checkpoint` judges `judgedHead`, records `head`", () => {
    const begin = (w: MigrationWorld) =>
      w.as("ana").mutation(makeFunctionReference("dbg:begin") as never, { a: { orgId: "acme", name: "notes:rekey", direction: "rekey", table: "notes", side: "client", forced: true } } as never, ORG as never) as Promise<E2eeMigrationStatus>;
    const checkpoint = (w: MigrationWorld, a: Record<string, unknown>) =>
      w.as("ana").mutation(makeFunctionReference("dbg:checkpoint") as never, { a: { name: "notes:rekey", processed: 1, changed: 0, conflicts: 0, by: "ana", ...a } } as never, ORG as never) as Promise<{ ok: boolean; state: string }>;
    /** `k` of ana's own `legacy_import`s in a row (one chain read), through the job's `appendLegacy`. */
    const imports = async (w: MigrationWorld, run: number, k: number): Promise<Head> => {
      let h = await serverHead(w);
      for (let i = 0; i < k; i++) {
        const tree = legacyImportTree([{ docId: `x${h.seq}`, digest: new Uint8Array(32).fill(h.seq & 0xff) }]);
        const link = signLink({ chain: "org", entity: "acme", chainGen: h.chainGen, seq: h.seq + 1, prevHash: h.hash, time: Date.now(), event: { type: "legacy_import", table: "notes", scope: "org:acme", epoch: 1, root: tree.root }, signers: [signer(w.ana.master)] });
        h = (await w.transport().mutation("mig:appendLegacy", { name: "notes:rekey", run, link, keys: concat(...tree.keys) })) as Head;
      }
      return h;
    };

    it("imports past the gap between `judgedHead` and `head` are not a move; without `judgedHead` they are (as before)", async () => {
      for (const sendJudged of [true, false]) {
        const w = await migrationWorld();
        const s = await begin(w);
        const h0 = await serverHead(w);
        expect(await checkpoint(w, { run: s.run, cursor: "c1", head: h0 })).toEqual({ ok: true, state: "running" });
        const h1 = await imports(w, s.run, MIGRATION_MAX_HEAD_GAP + 6);
        await checkpoint(w, { run: s.run, cursor: "c2", head: h1, ...(sendJudged ? { judgedHead: h0 } : {}) });
        const st = await status(w);
        if (sendJudged) expect(st).toMatchObject({ pass: 1, cursor: "c2" });
        else expect(st).toMatchObject({ pass: 2, forcedPass: 2, cursor: null });
        if (!sendJudged) continue;
        // `head` is what was recorded: the next batch, judged there, is clean.
        expect(await checkpoint(w, { run: s.run, cursor: "c3", head: h1, judgedHead: h1 })).toEqual({ ok: true, state: "running" });
        expect(await status(w)).toMatchObject({ pass: 1, cursor: "c3" });
      }
    });

    it("a `judgedHead` that is not an ancestor of `head` (another hash, a later seq, another generation) is a move", async () => {
      for (const bad of [(h: Head) => ({ ...h, hash: new Uint8Array(32).fill(7) }), (h: Head) => ({ ...h, seq: h.seq + 1 }), (h: Head) => ({ ...h, chainGen: 2 })]) {
        const w = await migrationWorld();
        const s = await begin(w);
        const h0 = await serverHead(w);
        await checkpoint(w, { run: s.run, cursor: "c1", head: h0 });
        const h1 = await imports(w, s.run, 1);
        await checkpoint(w, { run: s.run, cursor: "c2", head: h1, judgedHead: bad(h0) });
        expect(await status(w)).toMatchObject({ pass: 2, forcedPass: 2, cursor: null });
      }
    });

    it("a foreign link between the recorded head and `judgedHead` still moves the chain (the gap rules hold)", async () => {
      const w = await migrationWorld();
      const s = await begin(w);
      const h0 = await serverHead(w);
      await checkpoint(w, { run: s.run, cursor: "c1", head: h0 });
      await w.appendOrg({ type: "remove_member", userId: "cy" });
      const judged = await serverHead(w);
      const h1 = await imports(w, s.run, 2);
      await checkpoint(w, { run: s.run, cursor: "c2", head: h1, judgedHead: judged });
      expect(await status(w)).toMatchObject({ pass: 2, forcedPass: 2, cursor: null });
    });
  });
});

describe("CodeRabbit r4733948993: two import groups in one batch, both appended by the runner", () => {
  it("two legacy documents of two scopes on one page: two appends, the second extends the first, apply gets the final head", async () => {
    const w = await migrationWorld();
    await legacyProjects(w, ["project:a", "project:b"], 1);
    const before = await serverHead(w);
    const { transport, appends, applies } = recording(w);
    const st = await runClientMigration(await opts(w, { table: "projects", transport, all: true, batchSize: 50 }));
    expect(st).toMatchObject({ state: "done", changed: 2 });
    expect(appends).toHaveLength(2);
    const [l1, l2] = appends.map((a) => parseSigchainLink(a.link as unknown as SignedLink, "org"));
    expect(new Set([l1!.event, l2!.event].map((e) => (e as { scope: string }).scope))).toEqual(new Set(["project:a", "project:b"]));
    expect(l1!.seq).toBe(before.seq + 1);
    expect(l1!.prevHash).toEqual(before.hash);
    // The second link extends the head the first append returned.
    expect(l2!.seq).toBe(appends[0]!.head.seq + 1);
    expect(l2!.prevHash).toEqual(appends[0]!.head.hash);
    const first = applies[0]!;
    expect(first.args.head).toEqual(appends[1]!.head);
    expect(first.args.judgedHead).toEqual(before);
    expect(first.result.results).toEqual(["ok", "ok"]);
  });
});

describe("CodeRabbit r4733948981: the revocation list is one snapshot", () => {
  it("a caller that empties its array while `start` is pending: the bound list still drops the revoked grant", async () => {
    const w = await migrationWorld();
    const d = await memberDoc(w);
    const member = (u: MigrationWorld["bob"]) => ({ kind: "user" as const, userId: u.id, keyVersion: 1, userKey: { kem: u.userKey.kem, publicKey: u.userKey.publicKey } });
    const toBob = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: member(w.bob), grantor: grantor(w), now: Date.now(), verifiedOrg: w.verify() });
    const toCy = await createGrant({ org: "acme", item: d.doc, kc: d.env.kc, dek: d.dek, to: member(w.cy), grantor: grantor(w), now: Date.now(), verifiedOrg: w.verify() });
    for (const g of [toBob, toCy]) await w.as("ana").mutation(w.api.notes.share!, { docId: d.id, grant: g.grant } as never, ORG as never);
    await w.rotate();
    const revoke = ["user:bob"];
    const base = w.transport();
    let started: Record<string, unknown> | undefined;
    const transport = {
      ...base,
      mutation: async (fn: string, x: Record<string, unknown>) => {
        if (fn === "mig:start") {
          started = x;
          revoke.length = 0;
        }
        return base.mutation(fn, x);
      },
    };
    const st = await runClientMigration(await opts(w, { transport, all: true, grants: { grantor: grantor(w), revoke } }));
    expect(st).toMatchObject({ state: "done", changed: 1 });
    expect(started!.revoke).toEqual(expect.stringMatching(/^[A-Za-z0-9_-]{43}$/));
    // Bob's grant (revoked in the list as it was given) is gone; cy's is renewed.
    const kept = (await item(w, d.id)).grants.map((g) => parseGrant(g).target);
    expect(kept).toEqual([expect.objectContaining({ kind: "user", userId: "cy" })]);
  });
});

describe("CodeRabbit r4733948984: a damaged chunk envelope names its file", () => {
  /** A document whose `cover` is an `EMBERF1` blob sealed for it, each chunk's envelope passed through `damage`. */
  async function coverDoc(w: MigrationWorld, damage: (e: E2eeEnvelope) => E2eeEnvelope, key?: Parameters<typeof sealEnvelope>[0]["key"], epoch = 1) {
    const k1 = w.keyring().sealKey(w.verify(), "org:acme")!;
    const id = makeIdMicros("notes", Date.now() * 1000 + nextMicro(), Math.random);
    const doc = { shard: "org:acme", table: "notes", docId: id };
    const blob = await sealFileBlob(new TextEncoder().encode("cover"), { doc, field: "cover", ordinal: 0 }, async (cd, fields) => damage(await sealEnvelope({ doc: cd, scope: "org:acme", epoch, key: key ?? k1.key, fields })));
    const fileId = (await w.transport().action("mig:writeFile", { bytes: blob, sealed: true })) as string;
    await memberDoc(w, { title: "t", body: "b", cover: fileId }, [fileId], id);
    return { id, fileId };
  }

  it("a wrapped key of the wrong length (E2eeInvalidEnvelope inside): E2eeMigrationFailed { files } with the file and document ids", async () => {
    const w = await migrationWorld();
    const { id, fileId } = await coverDoc(w, (e) => ({ ...e, wk: e.wk.slice(1) }));
    await w.rotate();
    await expect(runClientMigration(await opts(w, { batchSize: 50 }))).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "files" } });
    const st = await status(w);
    expect(st.state).toBe("failed");
    expect(st.lastError).toBe(`E2eeMigrationFailed: files: file ${fileId} of document ${id} (a sealed file this document's key does not open: another document's blob, or damaged)`);
    expect((await get(w, id))!._e2ee!.epoch).toBe(1);
  });

  it("a chunk under an epoch the keyring lacks stays E2eeKeyMissing (loading the key recovers it)", async () => {
    const w = await migrationWorld();
    const { id } = await coverDoc(w, (e) => e, { wkm: "scope-aes-gcm", scopeKey: newScopeSecret() }, 9);
    await w.rotate();
    const err = await runClientMigration(await opts(w, { batchSize: 50 })).then(
      () => null,
      (e: unknown) => e as { code?: string },
    );
    expect(err?.code).toBe("E2eeKeyMissing");
    expect((await status(w)).lastError).not.toContain("files");
    expect((await get(w, id))!._e2ee!.epoch).toBe(1);
  });
});

describe("CodeRabbit r4733948986: the file cleanup is bounded", () => {
  it("a deleteFile that never settles: the batch's own failure is still recorded, after the deadline", async () => {
    const w = await migrationWorld();
    const k1 = w.keyring().sealKey(w.verify(), "org:acme")!;
    // Document 1: a real sealed cover (its re-sealed copy is written, then discarded when the batch fails).
    const id1 = makeIdMicros("notes", Date.now() * 1000 + nextMicro(), Math.random);
    const d1 = { shard: "org:acme", table: "notes", docId: id1 };
    const own = await sealFileBlob(new TextEncoder().encode("one"), { doc: d1, field: "cover", ordinal: 0 }, (cd, fields) => sealEnvelope({ doc: cd, scope: "org:acme", epoch: 1, key: k1.key, fields }));
    const f1 = (await w.transport().action("mig:writeFile", { bytes: own, sealed: true })) as string;
    await memberDoc(w, { title: "t", body: "b", cover: f1 }, [f1], id1);
    await tick();
    // Document 2: a cover that is another document's blob (the batch fails on it).
    const other = { shard: "org:acme", table: "notes", docId: makeIdMicros("notes", Date.now() * 1000 - 5000, Math.random) };
    const foreign = await sealFileBlob(new TextEncoder().encode("two"), { doc: other, field: "cover", ordinal: 0 }, (cd, fields) => sealEnvelope({ doc: cd, scope: "org:acme", epoch: 1, key: k1.key, fields }));
    const f2 = (await w.transport().action("mig:writeFile", { bytes: foreign, sealed: true })) as string;
    const d2 = await memberDoc(w, { title: "t", body: "b", cover: f2 }, [f2]);
    await w.rotate();
    const base = w.transport();
    const deletes: unknown[] = [];
    const transport = { ...base, action: (fn: string, x: Record<string, unknown>) => (fn === "mig:deleteFile" ? (deletes.push(x.id), new Promise<never>(() => {})) : base.action(fn, x)) };
    const t0 = Date.now();
    await expect(runClientMigration(await opts(w, { transport, batchSize: 50, concurrency: 1, cleanupTimeoutMs: 50 }))).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "files" } });
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(deletes).toHaveLength(1);
    const st = await status(w);
    expect(st.state).toBe("failed");
    expect(st.lastError).toContain(`of document ${d2.id}`);
  });
});

describe("CodeRabbit advisory (b): a client apply names its batch", () => {
  it("a replayed end-of-pass apply does not complete the next pass", async () => {
    const w = await migrationWorld();
    await memberDoc(w);
    await tick();
    await memberDoc(w);
    await tick();
    // In clear (an optional table): rekey skips it, so the pass's last page writes nothing.
    await w.as("ana").mutation(w.api.notes.insert!, { doc: { title: "plain", body: "b" } } as never, ORG as never);
    await w.rotate();
    const base = w.transport();
    let replay: { ok: boolean; state: string } | undefined;
    let afterReplay: E2eeMigrationStatus | undefined;
    const reads: number[] = [];
    const transport = {
      ...base,
      query: async (fn: string, x: Record<string, unknown>) => {
        if (fn === "mig:batch") reads.push((await status(w)).pass);
        return base.query(fn, x);
      },
      mutation: async (fn: string, x: Record<string, unknown>) => {
        const r = await base.mutation(fn, x);
        if (fn === "mig:apply" && x.isDone === true && !replay) {
          // Pass 1 ended dirty (it wrote): the job is at pass 2, clean so far. The same submission again (a duplicate
          // or a delayed retry) must not end pass 2 unread.
          expect((x.items as unknown[]).length).toBe(0);
          replay = (await base.mutation(fn, x)) as typeof replay;
          afterReplay = await status(w);
        }
        return r;
      },
    };
    const st = await runClientMigration(await opts(w, { transport }));
    expect(replay).toMatchObject({ ok: false });
    expect(afterReplay).toMatchObject({ state: "running", pass: 2 });
    expect(st).toMatchObject({ state: "done", pass: 2, changed: 2 });
    // Pass 2 was read in full.
    expect(reads.filter((p) => p === 2).length).toBeGreaterThanOrEqual(3);
  });
});
