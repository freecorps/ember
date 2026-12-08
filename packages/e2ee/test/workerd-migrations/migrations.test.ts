/**
 * The data migrations on workerd (docs/design/e2ee.md §7, §11.2 PR 7 done criteria), with a real Worker, Shard
 * Durable Object, R2 bucket and workpool:
 * - the zero-access server-side `encrypt` of 500 documents + R2 files, paused and resumed midway (the shard's alarm
 *   runs the workpool's action jobs), with writers editing documents during the backfill: the CAS keeps every edit
 *   (nothing lost), the old plaintext blobs lose their refcount;
 * - the client runner over the admin API (what `ember e2ee migrate` does): `decrypt` back, files included;
 * - the deploy guard of `ember deploy` (the CLI's `e2eeDeployGuard`) asking this shard: "required" -> "optional" over
 *   encrypted documents is refused with the count (`E2eeDowngradeError`) unless --allow-e2ee-downgrade.
 */
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { E2EE_PLANNER_VERSION, makeIdMicros } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { openEnvelope, sealEnvelope } from "../../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../../src/envelope.ts";
import { deriveScopeKeys, E2eeKeyring, newScopeSecret, scopePublicKey, sealForMembers } from "../../src/keys.ts";
import { openFileBlob, runClientMigration, type E2eeMigrationStatus, type E2eeMigrationTransport } from "../../src/migrations.ts";
import { fileRef, openFileBytes, sealedFileFormat, sealFileBytes, type E2eeFileRef } from "../../src/files.ts";
import { collectSigchainPages, signLink, verifyOrgSigchain, type SigchainPage, type SigchainPin } from "../../src/sigchain.ts";
import { append, makeOrg, makeUser, memberKey, signer } from "../chains.ts";
import { e2eeDeployGuard, throwE2eeRefusals, E2eeDowngradeError } from "../../../cli/src/deploy/preflight.ts";
import { manifest, schema } from "./worker.ts";

const BASE = "http://localhost";
const SHARD = "org:acme";
const shardStub = () => env.SHARD.get(env.SHARD.idFromName(SHARD));

/** An app function through the admin function runner (`POST /api/_ember/run`, tagged JSON), as `who`. */
async function run(fn: string, args: Record<string, unknown>, who = "ana"): Promise<any> {
  const res = await SELF.fetch(`${BASE}/api/_ember/run`, {
    method: "POST",
    headers: { authorization: "Bearer admin-secret", "content-type": "application/json" },
    body: encodeJson({ fn, args, shard: SHARD, as: { subject: who } }),
  });
  const body = decodeJson(await res.text()) as { ok: boolean; value?: unknown; error?: { code: string; message: string; data?: unknown } };
  if (!body.ok) throw Object.assign(new Error(`${fn}: ${body.error?.code}: ${body.error?.message}`), body.error);
  return body.value;
}
const transport: E2eeMigrationTransport = { query: (fn, a) => run(fn, a), mutation: (fn, a) => run(fn, a), action: (fn, a) => run(fn, a) };
const status = (direction: string) => run("mig:status", { table: "notes", direction }) as Promise<E2eeMigrationStatus>;
const status_ = (table: string, direction: string) => run("mig:status", { table, direction }) as Promise<E2eeMigrationStatus>;
const sql = <T = Record<string, unknown>>(statement: string, ...params: unknown[]) => runInDurableObject(shardStub(), (_i, state) => state.storage.sql.exec(statement, ...(params as never[])).toArray()) as Promise<T[]>;

type Note = { _id: string; n: number; title?: string; body?: string; attachments?: string[]; _e2ee?: E2eeEnvelope };

/** Waits until `until` holds (the shard's alarm runs the scheduled steps on its own; nudged in case it idles). */
async function poll(until: () => Promise<boolean>, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  for (let i = 0; Date.now() < end; i++) {
    if (await until()) return;
    if (i % 20 === 19) await runDurableObjectAlarm(shardStub());
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("the migration did not get there");
}

// ------------------------------------------------------------------------------------------ the org

const ana = makeUser("ana");
const bob = makeUser("bob");
const org = makeOrg("acme", ana);
const secret = newScopeSecret();
const ref = { orgId: "acme", chainGen: 1, scope: "org:acme", epoch: 1 };
let ready: Promise<void> | undefined;
/** The operator's pin (the chain as set up): the runner refuses an org verified on first contact. */
let pin: SigchainPin | undefined;
function setup() {
  return (ready ??= (async () => {
    append(org.chain, "org", "acme", memberKey(ana), [signer(ana.master)]);
    append(org.chain, "org", "acme", memberKey(bob), [signer(ana.master)]);
    append(org.chain, "org", "acme", { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(secret, "x25519", ref) }, [signer(ana.master)]);
    for (const link of org.chain) await run("chain:appendOrg", { link });
    pin = verifyOrgSigchain(org.chain, { orgId: "acme" }).pin;
    await run("chain:publish", { boxes: await sealForMembers(verifyOrgSigchain(org.chain, { orgId: "acme" }), { scope: "org:acme", epoch: 1, secret }) });
  })());
}
/** The chain as the server serves it, verified against the pin (a signed weakening policy change confirmed). */
const serverOrg = async () => {
  const links = (await collectSigchainPages("org", (fromSeq) => run("mig:orgLinks", { fromSeq }) as Promise<SigchainPage | null>))!.links;
  const v = verifyOrgSigchain(links, { orgId: "acme", pin: pin! });
  const c = v.policyChange;
  return v.status === "policyChanged" && c ? verifyOrgSigchain(links, { orgId: "acme", pin: pin!, acceptPolicyChange: { chainGen: c.chainGen, seq: c.seq, hash: c.hash } }) : v;
};
/** A signed `set_policy` leaving `notes` in clear (what a `decrypt` needs), at the server's head. */
const clearNotes = async () => {
  const head = (await serverOrg()).state;
  const event = { type: "set_policy", enabled: true, modules: ["mail"], suite: "classic", verificationMode: "tofu-alert", adminRecovery: false } as never;
  await run("chain:appendOrg", { link: signLink({ chain: "org", entity: "acme", chainGen: head.chainGen, seq: head.seq + 1, prevHash: head.head, time: Date.now(), event, signers: [signer(ana.master)] }) });
};
const keyring = () => {
  const k = new E2eeKeyring();
  k.addScope(ref, secret, "x25519");
  return k;
};

describe("#203: EMBERF2 where the schema holds an E2eeFileRef (real R2)", () => {
  it("the server-side encrypt turns a bare id into a reference and rotates a reference that was in clear", async () => {
    await setup();
    const enc = new TextEncoder();
    const plainId = await run("mig:writeFile", { bytes: enc.encode("a plaintext attachment"), sealed: false });
    const inClear = await sealFileBytes(enc.encode("a sealed object whose key sits in clear"));
    const oldRef = fileRef(inClear.file, { storageId: await run("mig:writeFile", { bytes: inClear.sealed, sealed: true }), sha256: inClear.sha256 }, { name: "k.pdf" });
    const a = await run("refs:insert", { doc: { title: "bare", file: plainId } });
    const b = await run("refs:insert", { doc: { title: "ref", file: oldRef } });
    expect(await run("mig:start", { table: "refs", direction: "encrypt" })).toMatchObject({ side: "server", state: "running" });
    await poll(async () => (await status_("refs", "encrypt")).state === "done");
    const docs = (await run("refs:all", {})) as Array<{ _id: string; _e2ee: E2eeEnvelope }>;
    const key = { wkm: "hpke-x25519" as const, secretKey: deriveScopeKeys(secret, "x25519", ref).secretKey };
    const open = async (id: string) => {
      const d = docs.find((x) => x._id === id)!;
      return (await openEnvelope({ doc: { shard: SHARD, table: "refs", docId: id }, envelope: d._e2ee, key, expect: { scope: "org:acme", wkm: "hpke-x25519" } })).fields as { file: E2eeFileRef };
    };
    const blob = async (id: string) => new Uint8Array((await run("mig:readFile", { id })) as Uint8Array);
    const fa = (await open(a)).file;
    expect(sealedFileFormat(await blob(fa.id))).toBe("EMBERF2");
    expect(new TextDecoder().decode(await openFileBytes(await blob(fa.id), fa))).toBe("a plaintext attachment");
    const fb = (await open(b)).file;
    expect(fb.id).not.toBe(oldRef.id);
    expect(fb.key).not.toEqual(oldRef.key);
    expect(fb.name).toBe("k.pdf");
    expect(new TextDecoder().decode(await openFileBytes(await blob(fb.id), fb))).toBe("a sealed object whose key sits in clear");
  });
});

describe("encrypt on the server: 500 documents + R2 files", () => {
  it("pause / resume midway, concurrent writes kept (CAS), plaintext blobs released; decrypt back on the client", async () => {
    await setup();
    const enc = new TextEncoder();
    const originals = new Map<number, Uint8Array>();
    const fileOf = new Map<number, string>();
    for (let i = 0; i < 500; i += 50) {
      const docs = [];
      for (let j = i; j < i + 50; j++) {
        if (j % 20 === 0) {
          const bytes = enc.encode(`attachment ${j};`.repeat(j === 0 ? 70_000 : 40));
          originals.set(j, bytes);
          fileOf.set(j, await run("mig:writeFile", { bytes, sealed: false }));
        }
        docs.push({ n: j, title: `title ${j}`, body: `body ${j}`, ...(fileOf.has(j) ? { attachments: [fileOf.get(j)] } : {}) });
      }
      await run("notes:insertMany", { docs });
    }
    expect((await sql(`SELECT count(*) AS c FROM "notes" WHERE "_e2ee" IS NULL`))[0]).toEqual({ c: 500 });

    // The shard's alarm runs the workpool's steps in the background (as in production), batch after batch.
    const lastWrite = new Map<string, string>();
    expect(await run("mig:start", { table: "notes", direction: "encrypt", batchSize: 10 })).toMatchObject({ side: "server", state: "running" });
    // Writers keep editing documents in clear while the backfill runs: the ones the next batches will read. An edit
    // that loses the race to the step is still there (the step's CAS on the document's digest skips it and the batch
    // is read again); an edit refused because its document was sealed meanwhile never happened (the app re-seals).
    let writes = 0;
    const writer = (async () => {
      for (let round = 0; round < 80; round++) {
        // The documents just past the sealed frontier: the ones the next steps read.
        const notes = ((await run("notes:all", {})) as Note[]).filter((n) => n._e2ee === undefined).sort((a, b) => a.n - b.n);
        if (!notes.length || (await status("encrypt")).state !== "running") return;
        // Close to the frontier (a write may race the step reading it) and further ahead (sealed later, edited).
        for (const d of [5, 20, 40, 60, 80].map((i) => notes[Math.min(i, notes.length - 1)])) {
          if (!d) continue;
          const body = `edited ${round} ${d.n}`;
          try {
            await run("notes:patch", { id: d._id, doc: { body } });
            lastWrite.set(d._id, body);
            writes++;
          } catch (e) {
            // Sealed meanwhile: a plaintext field next to `_e2ee` is refused, the write never happened.
            expect((e as { code?: string }).code).toBe("ValidationError");
          }
        }
      }
    })();
    await poll(async () => (await status("encrypt")).processed >= 150);
    // Pause midway: nothing moves while paused (the step in flight, if any, writes nothing: its run is stale).
    expect(await run("mig:pause", { table: "notes", direction: "encrypt" })).toBe(true);
    await writer;
    await new Promise((r) => setTimeout(r, 300));
    const paused = await status("encrypt");
    expect(paused.state).toBe("paused");
    const sealed = Number((await sql<{ c: number }>(`SELECT count(*) AS c FROM "notes" WHERE "_e2ee" IS NOT NULL`))[0]!.c);
    expect(sealed).toBeGreaterThanOrEqual(150);
    expect(sealed).toBeLessThan(500);
    // One edit in clear while paused, whatever the writer managed under load: the resumed job must seal its content
    // (`sealed < 500` above: a document in clear is there).
    const clear = ((await run("notes:all", {})) as Note[]).find((n) => n._e2ee === undefined);
    expect(clear, "a document still in clear while paused").toBeDefined();
    await run("notes:patch", { id: clear!._id, doc: { body: "edited while paused" } });
    lastWrite.set(clear!._id, "edited while paused");
    writes++;
    await new Promise((r) => setTimeout(r, 300));
    expect(Number((await sql<{ c: number }>(`SELECT count(*) AS c FROM "notes" WHERE "_e2ee" IS NOT NULL`))[0]!.c)).toBe(sealed);
    expect((await status("encrypt")).processed).toBe(paused.processed);

    // Resume: from the checkpoint to the end.
    expect(await run("mig:resume", { table: "notes", direction: "encrypt" })).toMatchObject({ state: "running", run: paused.run + 1 });
    await poll(async () => (await status("encrypt")).state === "done");
    const done = await status("encrypt");
    expect(done).toMatchObject({ state: "done", changed: 500 });
    expect(writes).toBeGreaterThan(0);
    console.log(`e2ee migration (workerd): 500 documents in ${done.batches} batches, ${writes} concurrent writes, ${done.conflicts} CAS conflicts read again`);
    expect((await sql(`SELECT count(*) AS c FROM "notes" WHERE "_e2ee" IS NULL`))[0]).toEqual({ c: 0 });

    // Every document: zero-access, the latest content (nothing lost), files re-encrypted for their document.
    const hpke = { wkm: "hpke-x25519" as const, secretKey: deriveScopeKeys(secret, "x25519", ref).secretKey };
    const notes = (await run("notes:all", {})) as Note[];
    for (const n of notes) {
      expect(n._e2ee!.wkm).toBe("hpke-x25519");
      expect(n.title).toBeUndefined();
      const doc = { shard: SHARD, table: "notes", docId: n._id };
      const f = (await openEnvelope({ doc, envelope: n._e2ee, key: hpke, expect: { scope: "org:acme", wkm: "hpke-x25519" } })).fields as { title: string; body: string; attachments?: string[] };
      expect(f.title).toBe(`title ${n.n}`);
      // Nothing lost: the last write of each document is what was sealed.
      expect(f.body).toBe(lastWrite.get(n._id) ?? `body ${n.n}`);
      if (originals.has(n.n)) {
        const id = f.attachments![0]!;
        expect(id).not.toBe(fileOf.get(n.n));
        expect(n._e2ee!.files).toEqual([id]);
        const blob = (await run("mig:readFile", { id })) as Uint8Array;
        const opened = await openFileBlob(blob, { doc, field: "attachments", ordinal: 0 }, async (d, envelope) => (await openEnvelope({ doc: d, envelope, key: hpke, expect: { scope: "org:acme", wkm: "hpke-x25519" } })).fields);
        expect(opened).toEqual(originals.get(n.n));
      }
    }
    // The plaintext blobs are referenced by nothing any more (the GC takes them); the sealed ones once each.
    const plainIds = [...fileOf.values()];
    const refs = await sql<{ id: string; refcount: number }>(`SELECT "id", "refcount" FROM "_files" WHERE "id" IN (${plainIds.map(() => "?").join(",")})`, ...plainIds);
    expect(refs.every((r) => Number(r.refcount) === 0)).toBe(true);

    // The client runner (what `ember e2ee migrate --direction decrypt --key-file` drives): back in clear, files too.
    await clearNotes();
    const st = await runClientMigration({ transport, module: "mig", manifest, table: "notes", direction: "decrypt", shard: SHARD, keyring: keyring(), org: await serverOrg(), refreshOrg: serverOrg, minHead: { chainGen: (await serverOrg()).state.chainGen, seq: (await serverOrg()).state.seq }, batchSize: 100, concurrency: 8 });
    expect(st).toMatchObject({ state: "done", changed: 500 });
    const plain = (await run("notes:all", {})) as Note[];
    expect(plain.every((n) => n._e2ee === undefined && n.title === `title ${n.n}`)).toBe(true);
    for (const n of plain) if (originals.has(n.n)) expect(await run("mig:readFile", { id: n.attachments![0]! })).toEqual(originals.get(n.n));
  });
});

describe("ember deploy: the .e2ee() guard asks a real shard", () => {
  it('"required" -> "optional" over encrypted documents: E2eeDowngradeError with the count; --allow-e2ee-downgrade plans it', async () => {
    await setup();
    const k = keyring().sealKey(await serverOrg(), "org:acme")!;
    for (let i = 0; i < 3; i++) {
      const id = makeIdMicros("vault", Date.now() * 1000 + i, Math.random);
      const _e2ee = await sealEnvelope({ doc: { shard: SHARD, table: "vault", docId: id }, scope: "org:acme", epoch: k.epoch, key: k.key, fields: { secret: `s${i}` } });
      await run("vault:insert", { id, _e2ee });
    }
    // The schema about to be deployed: `vault` relaxed to "optional" (another version).
    const next = JSON.parse(JSON.stringify(schema.manifest)) as { version: string; tables: Record<string, { e2ee?: { mode: string } }> };
    next.tables.vault!.e2ee!.mode = "optional";
    next.version = "d".repeat(64);
    // The CLI's admin calls refuse redirects (`redirect: "error"`, Node and Bun); workerd's fetch does not implement
    // that value, so this stand-in asks for "manual" and refuses a 3xx itself, as the CLI's runtime would.
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const refuse = (init?.redirect ?? (input instanceof Request ? input.redirect : undefined)) === "error";
      const res = await SELF.fetch(input instanceof Request && refuse ? new Request(input, { redirect: "manual" }) : input, refuse ? { ...init, redirect: "manual" } : init);
      if (refuse && res.status >= 300 && res.status < 400) throw new TypeError(`redirect refused (HTTP ${res.status})`);
      return res;
    }) as typeof globalThis.fetch;
    const o = { url: BASE, adminToken: "admin-secret", schema: next, shards: [SHARD], fetch, log: () => {} };
    const report = await e2eeDeployGuard(o);
    expect(report.unchecked).toEqual([]);
    expect(report.refusals).toEqual([{ shard: SHARD, table: "vault", field: "_e2ee", e2ee: "downgrade", reason: expect.stringMatching(/^E2eeDowngradeError: .*but 3 encrypted document\(s\) exist/) }]);
    let err: unknown;
    try {
      throwE2eeRefusals(report, "prod");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(E2eeDowngradeError);
    expect((err as Error).message).toContain("To deploy it anyway: ember deploy --env prod --allow-e2ee-downgrade");
    // --allow-e2ee-migration is not the flag; --allow-e2ee-downgrade is.
    expect((await e2eeDeployGuard({ ...o, e2eeAllow: { migration: true } })).refusals).toHaveLength(1);
    expect((await e2eeDeployGuard({ ...o, e2eeAllow: { downgrade: true } })).refusals).toEqual([]);
    // Nothing was written by asking: the shard still runs its schema, the documents are there.
    expect((await sql(`SELECT count(*) AS c FROM "vault"`))[0]).toEqual({ c: 3 });

    // #203: the shard registered in global:main's catalog before its first mutation (an `.e2ee()` schema): the guard
    // finds it there with no registry at all, and with the flag it records the deploy's arm token (the allowance binds
    // to the shards checked); a runtime whose planner is not this CLI's is not trusted with the flag.
    const listed = (await (await SELF.fetch(`${BASE}/api/_ember/shards`, { headers: { authorization: "Bearer admin-secret" } })).json()) as { ok: boolean; shards: Array<{ shard: string }>; next: string | null };
    expect(listed.ok).toBe(true);
    expect(listed.shards.map((x) => x.shard)).toContain(SHARD);
    expect(listed.next).toBeNull();
    const caps = (await (await SELF.fetch(`${BASE}/api/_ember/capabilities`, { headers: { authorization: "Bearer admin-secret" } })).json()) as { e2eePlannerVersion?: number; features: string[] };
    expect(caps.e2eePlannerVersion).toBe(E2EE_PLANNER_VERSION);
    expect(caps.features).toEqual(expect.arrayContaining(["shards", "preflight/arm"]));
    const token = "QXJtLXRva2VuLWZvci0yMDM";
    const { shards: _only, ...noFilter } = o;
    void _only;
    const armed = await e2eeDeployGuard({ ...noFilter, e2eeAllow: { downgrade: true }, arm: token, plannerVersion: E2EE_PLANNER_VERSION, directory: true });
    expect(armed).toMatchObject({ refusals: [], unchecked: [] });
    expect(armed.shards).toBeGreaterThanOrEqual(2);
    expect((await sql<{ v: string }>(`SELECT v FROM "_ember_rt_meta" WHERE k = ?`, "e2ee_allow_armed"))[0]?.v).toBe(token);
    // A refused plan records nothing (`--allow-e2ee-migration` does not relax a downgrade).
    const other = "T3RoZXItdG9rZW4tZm9yLTIwMw";
    await e2eeDeployGuard({ ...noFilter, e2eeAllow: { migration: true }, arm: other, plannerVersion: E2EE_PLANNER_VERSION, directory: true });
    expect((await sql<{ v: string }>(`SELECT v FROM "_ember_rt_meta" WHERE k = ?`, "e2ee_allow_armed"))[0]?.v).toBe(token);
    const stale = await e2eeDeployGuard({ ...noFilter, e2eeAllow: { downgrade: true }, arm: token, plannerVersion: E2EE_PLANNER_VERSION + 1, directory: true });
    expect(stale.unchecked).toEqual([{ shard: "*", error: expect.stringContaining(`this CLI's is ${E2EE_PLANNER_VERSION + 1}`) }]);
  });
});
