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
import { runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { E2EE_PLANNER_VERSION, makeIdMicros } from "@freecorps/ember-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openEnvelope, sealEnvelope } from "../../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../../src/envelope.ts";
import { deriveScopeKeys } from "../../src/keys.ts";
import { openFileBlob, runClientMigration } from "../../src/migrations.ts";
import { fileRef, openFileBytes, sealedFileFormat, sealFileBytes, type E2eeFileRef } from "../../src/files.ts";
import { COLD_MOVER } from "../../../runtime/src/cold.ts";
import { e2eeDeployGuard, throwE2eeRefusals, E2eeDowngradeError } from "../../../cli/src/deploy/preflight.ts";
import { BASE, clearNotes, keyring, poll, ref, run, secret, serverOrg, setup, SHARD, shardStub, sql, status, transport } from "./world.ts";
import { manifest, schema, trigger } from "./worker.ts";

const mover = { ...COLD_MOVER };
beforeEach(() => void (COLD_MOVER.on = false));
afterEach(() => void Object.assign(COLD_MOVER, mover));

type Note = { _id: string; n: number; title?: string; body?: string; attachments?: string[]; _e2ee?: E2eeEnvelope };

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
    await poll(async () => (await status("encrypt", "refs")).state === "done");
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

describe("the clear files that an encrypt replaces (real R2, in an app that keeps its files)", () => {
  it("the job is done only when their objects are gone: while R2 refuses the delete it says what it waits for", async () => {
    await setup();
    const bytes = new TextEncoder().encode("a clear file");
    const id = await run("mig:writeFile", { bytes, sealed: false });
    await run("refs:insert", { doc: { title: "t", file: id } });
    const [{ key }] = (await sql<{ key: string }>(`SELECT "key" FROM "_files" WHERE "id" = ?`, id)) as [{ key: string }];
    type Inside = { env: Record<string, unknown> };
    const inside = <T>(f: (i: Inside) => T) => runInDurableObject(shardStub(), (i) => f(i as unknown as Inside)) as Promise<T>;
    const real = await inside((i) => i.env);
    const r2 = real.EMBER_FILES as R2Bucket;
    let refused = 0;
    await inside((i) => {
      const bucket = new Proxy(r2, { get: (b, k) => (k === "delete" ? () => (refused++, Promise.reject(new Error("R2 failed (test)"))) : typeof b[k as "get"] === "function" ? (b[k as "get"] as () => unknown).bind(b) : b[k as "get"]) });
      i.env = { ...real, EMBER_FILES: bucket };
    });
    await run("mig:start", { table: "refs", direction: "encrypt" });
    await poll(async () => (await status("encrypt", "refs")).lastError?.startsWith("waiting: 1 old files") === true);
    // It asks again, and stays where it is: the document is sealed, its clear file is no file of the app any more, and the bytes are there.
    await new Promise((r) => setTimeout(r, 6_000));
    expect(await status("encrypt", "refs")).toMatchObject({ state: "running", filesReplaced: 1 });
    expect(refused).toBeGreaterThan(0);
    expect(await run("mig:readFile", { id })).toBeNull();
    expect(await inside(() => r2.head(key).then((o) => o?.size))).toBe(bytes.length);
    await inside((i) => void (i.env = real));
    // (The collector tries again after a minute: here it is over.)
    await sql(`UPDATE "_files" SET "updated_at" = 0 WHERE "state" = 'deleting'`);
    await run("mig:deleteFile", { id: await run("mig:writeFile", { bytes: new Uint8Array([1]), sealed: false }) });
    await poll(async () => (await status("encrypt", "refs")).state === "done");
    const done = await status("encrypt", "refs");
    expect(done).toMatchObject({ filesReplaced: 1 });
    expect([done.filesHeld, done.lastError]).toEqual([undefined, undefined]);
    expect(await inside(() => r2.head(key))).toBeNull();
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

describe("a table with .retain()", () => {
  const sealed = async () => (await sql<{ _id: string; e: unknown }>(`SELECT "_id", "_e2ee" IS NOT NULL AS e FROM "refs"`)).map((r) => [r._id, r.e]);
  /** Every document of `refs` leaves for the archive. */
  const leave = async () => {
    COLD_MOVER.on = true;
    await expect.poll(async () => {
      await runInDurableObject(shardStub(), (i) => (i as unknown as { armAlarm(): void }).armAlarm());
      await runDurableObjectAlarm(shardStub());
      return sealed();
    }, { timeout: 20_000 }).toEqual([]);
    COLD_MOVER.on = false;
  };

  it("a migration goes over the documents that are in the shard, and one that leaves under way does not hold it up", async () => {
    await setup();
    await run("refs:insert", { doc: { title: "archived in clear" } });
    await leave();
    const here = await run("refs:insert", { doc: { title: "here" } });
    await run("mig:start", { table: "refs", direction: "encrypt" });
    await poll(async () => (await status("encrypt", "refs")).state !== "running");
    expect(await status("encrypt", "refs")).toMatchObject({ state: "done", changed: 1 });
    expect(await sealed()).toEqual([[here, 1]]);

    await clearNotes();
    const batches: unknown[] = [];
    const org = await serverOrg();
    const st = await runClientMigration({
      transport: {
        ...transport,
        query: async (fn, a) => {
          const r = await transport.query(fn, a);
          if (fn !== "mig:batch") return r;
          batches.push((r as { page: Array<{ id: string }> }).page.map((d) => d.id));
          if (batches.length === 1) await leave();
          return r;
        },
      },
      module: "mig", manifest, table: "refs", direction: "decrypt", shard: SHARD, keyring: keyring(), org, refreshOrg: serverOrg, minHead: { chainGen: org.state.chainGen, seq: org.state.seq },
    });
    expect(batches[0]).toEqual([here]);
    expect(st).toMatchObject({ state: "done", changed: 0, conflicts: 0 });
  });

  it("a document whose trigger asks for an archived one is refused, and the job does not end as if it were sealed", async () => {
    await setup();
    const old = await run("refs:insert", { doc: { title: "archived" } });
    await leave();
    await run("notes:insertMany", { docs: [{ n: 1000, title: "clear title", body: "clear body" }] });
    trigger.reads = old;
    try {
      await run("mig:start", { table: "notes", direction: "encrypt" });
      await poll(async () => (await status("encrypt")).state !== "running");
    } finally {
      delete trigger.reads;
    }
    expect(await status("encrypt")).toMatchObject({ state: "failed", lastError: expect.stringContaining("ArchivedDocument") });
    await sql(`DELETE FROM "notes"`);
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
