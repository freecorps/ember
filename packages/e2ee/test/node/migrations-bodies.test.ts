// `ember e2ee migrate` on a table with encrypted `v.blob()` fields (docs/design/blob-fields.md §10.8): each direction seals or opens
// the bodies with their envelopes, on the real engine, whose checks decide what is written.
import { createHash } from "node:crypto";
import { BlobBodies, e2eeClientManifest, makeIdMicros } from "@freecorps/ember-server";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { afterEach, describe, expect, it, vi } from "vitest";
import { e2eeBlobs, type E2eeBody } from "../../src/blobs.ts";
import { e2eeClient } from "../../src/client-plugin.ts";
import { bodyDescriptor, bodyId, openSealedBody, sealBody, type E2eeBodyDescriptor, type E2eeBodySealed } from "../../src/body-core.ts";
import { envelopeContext, openEnvelope, sealEnvelope, unwrapDek } from "../../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../../src/envelope.ts";
import { createGrant, openSharedItem, type SignedGrant } from "../../src/grants.ts";
import { deriveScopeKeys } from "../../src/keys.ts";
import { runClientMigration, type ClientMigrationOptions, type E2eeMigrationStatus, type E2eeMigrationTransport } from "../../src/migrations.ts";
import { verifyUserSigchain } from "../../src/sigchain.ts";
import { signer } from "../chains.ts";
import { migrationWorld, ORG, type MigrationWorld } from "./migration-app.ts";

type Ref = { id: string; size: number };
type Page = { _id: string; title?: string; status?: string; body?: Ref; maybe?: Ref | null; _e2ee?: E2eeEnvelope };
const MiB = 1 << 20;
const world = () => migrationWorld();
const run = (w: MigrationWorld, name: string, args: object) => w.as("ana").mutation(w.api.pages[name]!, args as never, ORG as never);
const insert = (w: MigrationWorld, doc: object, id?: string) => run(w, "insert", { doc, ...(id && { id }) }) as Promise<string>;
let micros = Date.now() * 1000;
const newId = () => makeIdMicros("pages", ++micros, Math.random);
/** Bytes as their hash: comparing megabytes with `toEqual` takes seconds. */
const hash = (x: unknown) => (x instanceof Uint8Array ? `${x.length} bytes ${createHash("sha256").update(x).digest("hex")}` : x);
const get = async (w: MigrationWorld, id: string) => (await w.as("ana").query(w.api.pages.get!, { id } as never, ORG as never)) as Page;
const read = (w: MigrationWorld, id: string) => w.transport().action("mig:readBody", { id }) as Promise<string | Uint8Array | null>;
const status = (w: MigrationWorld, direction: string) => w.as("ana").query(w.api.mig("status"), { table: "pages", direction } as never, ORG as never) as Promise<E2eeMigrationStatus>;

async function migrate(w: MigrationWorld, direction: ClientMigrationOptions["direction"], extra: Partial<ClientMigrationOptions> = {}) {
  const org = await w.serverOrg();
  return runClientMigration({
    transport: w.transport(),
    module: "mig",
    manifest: w.manifest,
    table: "pages",
    direction,
    keyring: w.keyring(),
    org,
    refreshOrg: () => w.serverOrg(),
    minHead: { chainGen: org.state.chainGen, seq: org.state.seq },
    shard: "org:acme",
    grants: { grantor: { userId: "ana", signer: signer(w.ana.master) } },
    legacy: { signer: signer(w.ana.master), kt: false },
    ...extra,
  });
}
/** The zero-access `encrypt`, in the Worker. */
async function onServer(w: MigrationWorld, extra: object = {}) {
  await w.as("ana").mutation(w.api.mig("start"), { table: "pages", direction: "encrypt", ...extra } as never, ORG as never);
  await w.t.finishScheduled();
  return status(w, "encrypt");
}
const clearPages = { type: "set_policy", enabled: true, modules: ["mail"], suite: "classic", verificationMode: "tofu-alert", adminRecovery: false } as never;

/** The payload of a page's envelope, as a member opens it. */
async function open(w: MigrationWorld, p: Page): Promise<Record<string, unknown>> {
  const { epoch, wkm } = p._e2ee!;
  const keys = deriveScopeKeys(w.secrets.get(epoch)!, wkm === "hpke-x25519-mlkem768" ? "x-wing" : "x25519", w.ref(epoch));
  const key = wkm === "scope-aes-gcm" ? { wkm, scopeKey: keys.scopeKey } : { wkm, secretKey: keys.secretKey };
  const { fields } = await openEnvelope({ doc: { shard: "org:acme", table: "pages", docId: p._id }, envelope: p._e2ee, key: key as never, expect: { scope: "org:acme", wkm } });
  return fields;
}
const descriptorOf = async (w: MigrationWorld, p: Page, k: "body" | "maybe" = "body") => bodyDescriptor((await open(w, p))[k])!;
/** A page as a member reads it: every body opened, each checked against the name in its envelope. */
async function view(w: MigrationWorld, id: string) {
  const p = await get(w, id);
  const fields = await open(w, p);
  const out: Record<string, unknown> = { ...fields };
  const names: Record<string, string> = {};
  for (const k of ["body", "maybe"] as const) {
    const d = bodyDescriptor(fields[k]);
    expect(d !== undefined, k).toBe(p[k] !== undefined);
    if (!d) continue;
    names[k] = bodyId(d.fid);
    out[k] = hash(await openSealedBody((await read(w, p[k]!.id)) as Uint8Array, d));
  }
  expect(p._e2ee!.bodies ?? {}).toEqual(names);
  return out;
}
/** Seals a page as a member's client does. */
async function seal(w: MigrationWorld, id: string, fields: Record<string, unknown>, bodies: Record<string, E2eeBodyDescriptor>, o: { epoch?: number; fv?: string } = {}) {
  const epoch = o.epoch ?? w.secrets.size;
  const names = Object.fromEntries(Object.entries(bodies).map(([k, d]) => [k, bodyId(d.fid)]));
  const key = { wkm: "scope-aes-gcm" as const, scopeKey: deriveScopeKeys(w.secrets.get(epoch)!, "x25519", w.ref(epoch)).scopeKey };
  return sealEnvelope({ doc: { shard: "org:acme", table: "pages", docId: id }, scope: "org:acme", epoch, key, fields: { ...fields, ...bodies }, ...(Object.keys(names).length ? { bodies: names } : {}), ...(o.fv ? { fv: o.fv } : {}) });
}
/** A title edit: the bodies stay, and so do their keys. */
async function retitle(w: MigrationWorld, id: string, title: string) {
  const fields = await open(w, await get(w, id));
  const bodies = Object.fromEntries(["body", "maybe"].flatMap((k) => (bodyDescriptor(fields[k]) ? [[k, bodyDescriptor(fields[k])!]] : [])));
  await run(w, "patch", { id, doc: { _e2ee: await seal(w, id, { title }, bodies) } });
}
/** A page a member wrote, sealed under the current epoch. */
async function sealedPage(w: MigrationWorld, title: string, content: string | Uint8Array) {
  const id = newId();
  const as: E2eeBodySealed = { chainGen: 1, scope: "org:acme", epoch: w.secrets.size, wkm: "scope-aes-gcm" };
  const { d, bytes } = await sealBody(typeof content === "string" ? (new TextEncoder().encode(content) as never) : (content.slice() as never), typeof content === "string", as);
  return insert(w, { body: bytes, _e2ee: await seal(w, id, { title }, { body: d }) }, id);
}
const fill = (n: number, seed = 7) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 255);

describe("encrypt and decrypt", () => {
  const contents = { small: "<p>olá ☕</p>", bom: "\uFEFFx", empty: "", large: "é".repeat(400_000), bytes: fill(1_900_000) };
  for (const side of ["server", "client"] as const) {
    it(`${side} side: text and bytes of each size are sealed, and a decrypt gives them back as they were`, async () => {
      const w = await world();
      const ids = await Promise.all(Object.entries(contents).map(([title, body]) => insert(w, { title, status: "a", body })));
      const nulls = await insert(w, { title: "nulls", maybe: null });
      const two = await insert(w, { title: "two", body: "one", maybe: fill(20_000) });
      const done = side === "server" ? await onServer(w) : await migrate(w, "encrypt");
      expect(done).toMatchObject({ state: "done", changed: 7, bodiesReplaced: 7 });
      for (const [i, [title, body]] of Object.entries(contents).entries()) {
        const p = await get(w, ids[i]!);
        expect([p.title, p.status, p._e2ee!.wkm]).toEqual([undefined, "a", side === "server" ? "hpke-x25519" : "scope-aes-gcm"]);
        expect(await view(w, ids[i]!)).toEqual({ title, body: hash(body) });
        expect((await descriptorOf(w, p)).sealed).toEqual({ chainGen: 1, scope: "org:acme", epoch: 1, wkm: p._e2ee!.wkm });
      }
      expect(await view(w, two)).toEqual({ title: "two", body: "one", maybe: hash(fill(20_000)) });
      // (An envelope has the `null` inside, and nothing beside it.)
      expect([await view(w, nulls), Object.hasOwn(await get(w, nulls), "maybe")]).toEqual([{ title: "nulls", maybe: null }, false]);

      await w.appendOrg(clearPages);
      expect(await migrate(w, "decrypt")).toMatchObject({ state: "done", changed: 7, bodiesReplaced: 7 });
      for (const [i, [title, body]] of Object.entries(contents).entries()) {
        const p = await get(w, ids[i]!);
        expect([p.title, p._e2ee]).toEqual([title, undefined]);
        expect(hash(await read(w, p.body!.id))).toEqual(hash(body));
      }
      expect(await get(w, nulls)).toMatchObject({ title: "nulls", maybe: null });
      expect(await read(w, (await get(w, two)).maybe!.id)).toEqual(fill(20_000));
    });
  }

  it("a batch is cut to what one mutation writes, on both sides, and nothing is left out", async () => {
    for (const side of ["server", "client"] as const) {
      const w = await world();
      const ids: string[] = [];
      for (let i = 0; i < 11; i++) ids.push(await insert(w, { title: `t${i}`, body: fill(1_800_000, i) }));
      const items: number[] = [];
      const t = w.transport();
      const transport: E2eeMigrationTransport = { ...t, mutation: (fn, a) => (fn === "mig:apply" && items.push((a.items as unknown[]).length), t.mutation(fn, a)) };
      const done = side === "server" ? await onServer(w) : await migrate(w, "encrypt", { transport });
      expect(done).toMatchObject({ state: "done", changed: 11, conflicts: 0 });
      if (side === "client") expect(items.filter((n) => n)).toEqual([4, 4, 3]);
      for (const [i, id] of ids.entries()) expect(await view(w, id)).toEqual({ title: `t${i}`, body: hash(fill(1_800_000, i)) });
    }
  });

  it("a body too large to be sealed stops the job by name, and one that is not there as well; nothing of the batch is written", async () => {
    for (const side of ["server", "client"] as const) {
      const w = await world();
      const id = await insert(w, { title: "t", body: fill(2 * MiB) });
      const go = side === "server" ? await onServer(w) : await migrate(w, "encrypt").catch((e: { data?: unknown }) => e.data);
      if (side === "client") expect(go).toEqual({ reason: "bodies" });
      expect(await status(w, "encrypt")).toMatchObject({ state: "failed", changed: 0, lastError: expect.stringMatching(new RegExp(`^E2eeMigrationFailed: bodies: the body in body of document ${id} has 2097152 bytes, too many to be sealed`)) });
      expect(await get(w, id)).toMatchObject({ title: "t", body: { size: 2 * MiB } });
    }
    const w = await world();
    const id = await insert(w, { title: "t", body: "x" });
    const t = w.transport();
    await expect(migrate(w, "encrypt", { transport: { ...t, action: async (fn, a) => (fn === "mig:readBody" ? null : t.action(fn, a)) } })).rejects.toMatchObject({ data: { reason: "bodies" } });
    expect((await status(w, "encrypt")).lastError).toBe(`E2eeMigrationFailed: bodies: the body in body of document ${id} is missing`);
    // An app's own `readBody` that gives something else: the content is not replaced by it.
    for (const other of [5, undefined, "xy", "", new Uint8Array(2), { size: 1 }, ["x"]]) {
      await expect(migrate(w, "encrypt", { transport: { ...t, action: async (fn, a) => (fn === "mig:readBody" ? other : t.action(fn, a)) } })).rejects.toMatchObject({ data: { reason: "bodies" } });
      expect((await status(w, "encrypt")).lastError).toBe(`E2eeMigrationFailed: bodies: the body in body of document ${id} is not what readBody gave: it has another length, or is neither text nor bytes`);
    }
    expect(await read(w, (await get(w, id)).body!.id)).toBe("x");
  });

  it("a connection that takes 1 MiB: smaller batches, and a document too large for it is named with the way to go on", async () => {
    const w = await world();
    for (let i = 0; i < 6; i++) await insert(w, { title: `t${i}`, body: fill(300_000, i) });
    const t = w.transport();
    const sent: number[] = [];
    const small = (code: string): E2eeMigrationTransport => ({
      ...t,
      mutation: async (fn, a) => {
        const n = encodeJson({ fn, args: a, shard: "org:acme" }).length;
        if (fn === "mig:apply") sent.push(n);
        if (n > MiB) throw Object.assign(new Error("the request body is at most 1048576 bytes"), { code });
        return t.mutation(fn, a);
      },
    });
    for (const code of ["too_large", "frame_too_large"]) {
      sent.length = 0;
      expect(await migrate(w, "encrypt", { transport: small(code), ...(code === "too_large" ? {} : { restart: true }) })).toMatchObject({ state: "done" });
      expect(sent.filter((n) => n > MiB).length).toBeLessThanOrEqual(1);
    }
    const big = await insert(w, { title: "big", body: fill(900_000) });
    await expect(migrate(w, "encrypt", { transport: small("too_large") })).rejects.toMatchObject({ data: { reason: "batch" } });
    expect((await status(w, "encrypt")).lastError).toMatch(new RegExp(`document ${big} is \\d+ bytes to send, and this connection takes 1 MiB .*ember e2ee migrate`));
    // The CLI's calls have no such limit.
    expect(await migrate(w, "encrypt")).toMatchObject({ state: "done" });
    expect(await view(w, big)).toEqual({ title: "big", body: hash(fill(900_000)) });
  });
});

describe("rekey, upgrade-pq and reseal-scope go by the body, not only by the envelope", () => {
  it("a member is removed, the epoch rotated, the title edited: `rekey` without --all-documents gives the body a new key, once", async () => {
    const w = await world();
    const id = await sealedPage(w, "one", "secret");
    const clean = await sealedPage(w, "no body change", "other");
    const old = await descriptorOf(w, await get(w, id));
    await w.appendOrg({ type: "remove_member", userId: "bob" } as never);
    await w.rotate();
    await retitle(w, id, "two");
    const before = await get(w, id);
    expect([before._e2ee!.epoch, (await descriptorOf(w, before)).sealed.epoch, (await descriptorOf(w, before)).key]).toEqual([2, 1, old.key]);
    expect(await migrate(w, "rekey")).toMatchObject({ state: "done", changed: 2, bodiesReplaced: 2 });
    const after = await get(w, id);
    const d = await descriptorOf(w, after);
    expect([d.sealed, after.body!.id === before.body!.id]).toEqual([{ chainGen: 1, scope: "org:acme", epoch: 2, wkm: "scope-aes-gcm" }, false]);
    expect(await view(w, id)).toEqual({ title: "two", body: "secret" });
    expect(await view(w, clean)).toEqual({ title: "no body change", body: "other" });
    // The key that the removed member may have kept opens the old bytes, and not the new ones.
    const sealed = (await read(w, after.body!.id)) as Uint8Array;
    await expect(openSealedBody(sealed, old)).rejects.toMatchObject({ code: "E2eeDecryptFailed" });
    expect(await openSealedBody((await read(w, before.body!.id)) as Uint8Array, old)).toBe("secret");
    // Nothing is left to do. The job still has the old bodies of the run before: they are there, and `status` says when they go.
    expect(await migrate(w, "rekey")).toMatchObject({ state: "done", changed: 0, bodiesReplaced: 2 });
    expect((await status(w, "rekey")).bodiesReplaced).toBe(2);
  });

  it("a member wrote a later epoch in the body's descriptor: an edit does not pass it on, and `rekey` gives the body a new key", async () => {
    const w = await world();
    const c = e2eeClient({ manifest: e2eeClientManifest(w.schema.manifest.tables as never, [{ name: "pages:patch", e2ee: { table: "pages", fields: ["title", "body", "maybe"], id: "id" } }] as never), blobs: e2eeBlobs() });
    const read1 = async (id: string) => ((await c.decode(await get(w, id), { kind: "query", fn: "pages:get", shard: "org:acme" })) as { title: string; body: E2eeBody }).body;
    // Under epoch 1: a seal that claims epoch 2, another scope of the org (where a page could move to), and generation 2.
    const ids: string[] = [];
    for (const lie of [{ epoch: 2 }, { scope: "project:x", epoch: 2 }, { chainGen: 2 }]) {
      const id = newId();
      const { d, bytes } = await sealBody(new TextEncoder().encode("secret") as never, true, { chainGen: 1, scope: "org:acme", epoch: 1, wkm: "scope-aes-gcm", ...lie });
      ids.push(await insert(w, { body: bytes, _e2ee: await seal(w, id, { title: "one" }, { body: d }) }, id));
    }
    await w.appendOrg({ type: "remove_member", userId: "bob" } as never);
    await w.rotate();
    // Somebody else edits the titles: the envelopes are of epoch 2 now.
    const ring = w.keyring();
    for (const [epoch, s] of w.secrets) c.keyring.addScope(w.ref(epoch), s, "x25519");
    ring.clear();
    c.unlock({ userId: "ana", org: await w.serverOrg() });
    const old = new Map<string, E2eeBodyDescriptor>();
    for (const id of ids) {
      const body = await read1(id);
      expect(body.sealed).toEqual({ chainGen: 1, scope: "org:acme", epoch: 0, wkm: "scope-aes-gcm" });
      const { wireArgs } = await c.plugin.mutationArgs!({ id, title: "two", body }, { kind: "mutation", fn: "pages:patch", shard: "org:acme" });
      const { id: _, ...doc } = await wireArgs;
      await run(w, "patch", { id, doc });
      const now = await get(w, id);
      const d = await descriptorOf(w, now);
      expect([now._e2ee!.epoch, d.sealed.epoch]).toEqual([2, 0]);
      old.set(id, { ...d, key: d.key.slice() });
    }
    expect(await migrate(w, "rekey")).toMatchObject({ state: "done", changed: 3, bodiesReplaced: 3 });
    for (const id of ids) {
      const p = await get(w, id);
      expect([await view(w, id), (await descriptorOf(w, p)).sealed.epoch]).toEqual([{ title: "two", body: "secret" }, 2]);
      await expect(openSealedBody((await read(w, p.body!.id)) as Uint8Array, old.get(id)!)).rejects.toMatchObject({ code: "E2eeDecryptFailed" });
    }
    expect(await migrate(w, "rekey")).toMatchObject({ changed: 0 });
  });

  it("upgrade-pq: a body sealed under an X25519 epoch, though its envelope is under the X-Wing one", async () => {
    const w = await world();
    const id = await sealedPage(w, "one", "secret");
    await w.rotate("x-wing");
    const p = await get(w, id);
    const d = await descriptorOf(w, p);
    const scopeKey = deriveScopeKeys(w.secrets.get(2)!, "x-wing", w.ref(2)).scopeKey;
    const env = await sealEnvelope({ doc: { shard: "org:acme", table: "pages", docId: id }, scope: "org:acme", epoch: 2, key: { wkm: "scope-aes-gcm", scopeKey }, fields: { title: "two", body: d }, bodies: { body: bodyId(d.fid) } });
    await run(w, "patch", { id, doc: { _e2ee: env } });
    expect(await migrate(w, "upgrade-pq")).toMatchObject({ state: "done", changed: 1 });
    const item = await openEnvelope({ doc: { shard: "org:acme", table: "pages", docId: id }, envelope: (await get(w, id))._e2ee, key: { wkm: "scope-aes-gcm", scopeKey }, expect: { scope: "org:acme" } });
    const now = bodyDescriptor(item.fields.body)!;
    expect([now.sealed.epoch, now.key.join() === d.key.join()]).toEqual([2, false]);
    expect(await openSealedBody((await read(w, (await get(w, id)).body!.id)) as Uint8Array, now)).toBe("secret");
    expect(await migrate(w, "upgrade-pq")).toMatchObject({ changed: 0 });
  });

  it("reseal-scope: a body the server sealed, also after a member's edit; its content stays marked as the server's", async () => {
    const w = await world();
    const [a, b] = [await insert(w, { title: "a", body: "one" }), await insert(w, { title: "b", body: "two" })];
    await onServer(w);
    await retitle(w, a, "edited");
    expect([(await get(w, a))._e2ee!.wkm, (await descriptorOf(w, await get(w, a))).sealed.wkm]).toEqual(["scope-aes-gcm", "hpke-x25519"]);
    const imports = (await w.serverOrg()).state.legacyImports.length;
    expect(await migrate(w, "reseal-scope")).toMatchObject({ state: "done", changed: 2 });
    for (const [id, title, body] of [[a, "edited", "one"], [b, "b", "two"]] as const) {
      expect(await view(w, id)).toEqual({ title, body });
      expect((await descriptorOf(w, await get(w, id))).sealed.wkm).toBe("scope-aes-gcm");
    }
    expect((await w.serverOrg()).state.legacyImports.length).toBeGreaterThan(imports);
    expect(await migrate(w, "reseal-scope")).toMatchObject({ changed: 0 });
  });

  it("a copy in another document keeps the old body and its key, and the job says how many stay", async () => {
    const w = await world();
    const x = await sealedPage(w, "x", "secret");
    const d = await descriptorOf(w, await get(w, x));
    const y = newId();
    await run(w, "copy", { from: x, id: y, doc: { _e2ee: await seal(w, y, { title: "y" }, { body: d }) } });
    await w.rotate();
    // (Y is written again meanwhile: under the new epoch, it still holds the body that X had.)
    const t = w.transport();
    let edited = false;
    const only: E2eeMigrationTransport = {
      ...t,
      mutation: async (fn, a) => {
        if (fn === "mig:apply" && !edited) {
          edited = true;
          await retitle(w, y, "y2");
        }
        return t.mutation(fn, a);
      },
    };
    const before = (await get(w, x)).body!.id;
    let first: E2eeMigrationStatus | undefined;
    const done = await migrate(w, "rekey", { transport: only, onBatch: (s) => (first ??= structuredClone(s)) });
    expect(first).toMatchObject({ changed: 1, conflicts: 1, bodiesHeld: 1 });
    // The next pass gives Y a body of its own, and then nothing holds the old one.
    expect(done).toMatchObject({ state: "done", changed: 2, bodiesHeld: 1, bodiesReplaced: 1 });
    const [px, py] = [await get(w, x), await get(w, y)];
    expect(new Set([before, px.body!.id, py.body!.id]).size).toBe(3);
    expect(await view(w, y)).toEqual({ title: "y2", body: "secret" });
  });

  it("beside an edit, in both orders: the edit's body wins, and an envelope that was sealed before the rekey is refused", async () => {
    const w = await world();
    const id = await sealedPage(w, "one", "old");
    await w.rotate();
    const t = w.transport();
    let edited = false;
    const as: E2eeBodySealed = { chainGen: 1, scope: "org:acme", epoch: 2, wkm: "scope-aes-gcm" };
    // The edit lands between the runner's read and its write.
    const done = await migrate(w, "rekey", {
      transport: {
        ...t,
        mutation: async (fn, a) => {
          if (fn === "mig:apply" && !edited) {
            edited = true;
            const { d, bytes } = await sealBody(new TextEncoder().encode("new") as never, true, as);
            await run(w, "patch", { id, doc: { body: bytes, _e2ee: await seal(w, id, { title: "two" }, { body: d }) } });
          }
          return t.mutation(fn, a);
        },
      },
    });
    expect(done).toMatchObject({ state: "done", changed: 0, conflicts: 1 });
    expect(await view(w, id)).toEqual({ title: "two", body: "new" });
    // The rekey lands between a client's read and its title edit.
    const d = await descriptorOf(w, await get(w, id));
    const stale = await seal(w, id, { title: "three" }, { body: d });
    expect(await migrate(w, "rekey", { all: true })).toMatchObject({ state: "done", changed: 1 });
    await expect(run(w, "patch", { id, doc: { _e2ee: stale } })).rejects.toMatchObject({ code: "E2eeBodyConflict" });
    expect(await view(w, id)).toEqual({ title: "two", body: "new" });
  });

  it("a run that dies in a batch: the next one goes on, and every page opens", async () => {
    const w = await world();
    const ids: string[] = [];
    for (let i = 0; i < 9; i++) ids.push(await sealedPage(w, `t${i}`, fill(1_500_000, i)));
    await w.rotate();
    const t = w.transport();
    let applies = 0;
    const dies = (when: "before" | "after"): E2eeMigrationTransport => ({
      ...t,
      mutation: async (fn, a) => {
        if (fn !== "mig:apply" || ++applies !== 2) return t.mutation(fn, a);
        if (when === "after") await t.mutation(fn, a);
        throw new Error("connection lost");
      },
    });
    for (const when of ["before", "after"] as const) {
      applies = 0;
      await expect(migrate(w, "rekey", { transport: dies(when) })).rejects.toThrow("connection lost");
    }
    expect(await migrate(w, "rekey")).toMatchObject({ state: "done", changed: 9, bodiesReplaced: 9 });
    for (const [i, id] of ids.entries()) expect(await view(w, id)).toEqual({ title: `t${i}`, body: hash(fill(1_500_000, i)) });
  });

  it("a page shared with a member: the grant is kept, and opens the body under its new key", async () => {
    const w = await world();
    const id = await sealedPage(w, "shared", "for bob");
    const item = { shard: "org:acme", table: "pages", docId: id };
    const p = await get(w, id);
    const old = await descriptorOf(w, p);
    const scopeKey = deriveScopeKeys(w.secrets.get(1)!, "x25519", w.ref(1)).scopeKey;
    const dek = await unwrapDek(envelopeContext(item, p._e2ee!), p._e2ee!, { wkm: "scope-aes-gcm", scopeKey });
    const to = { kind: "user" as const, userId: "bob", keyVersion: 1, userKey: { kem: w.bob.userKey.kem, publicKey: w.bob.userKey.publicKey } };
    const grant = await createGrant({ org: "acme", item, kc: p._e2ee!.kc, dek, to, grantor: { userId: "ana", signer: signer(w.ana.master) }, now: Date.now(), verifiedOrg: w.verify() });
    await run(w, "share", { docId: id, grant: grant.grant });
    await w.rotate();
    expect(await migrate(w, "rekey")).toMatchObject({ state: "done", changed: 1, bodiesReplaced: 1 });
    const served = (await w.as("ana").query(w.api.pages.item!, { docId: id } as never, ORG as never)) as { envelope: E2eeEnvelope; grants: (SignedGrant & { gid: string })[] };
    expect(served.grants.map((g) => g.gid)).toEqual([grant.gid]);
    const asBob = async (g: SignedGrant) =>
      openSharedItem({
        item,
        fetch: async () => ({ doc: item, envelope: served.envelope, grant: g }),
        grantor: verifyUserSigchain(w.ana.chain, { verificationMode: "tofu-alert", userId: "ana" }).state,
        key: { kind: "user", userId: "bob", keyVersion: 1, kem: "x25519", secretKey: w.bob.userKey.secretKey },
        verifiedOrg: await w.serverOrg(),
        now: Date.now(),
        backoffMs: () => 0,
      } as never);
    const d = bodyDescriptor((await asBob(served.grants[0]!)).fields.body)!;
    const bytes = (await read(w, (await get(w, id)).body!.id)) as Uint8Array;
    expect([await openSealedBody(bytes, d), d.sealed.epoch]).toEqual(["for bob", 2]);
    await expect(openSealedBody(bytes, old)).rejects.toMatchObject({ code: "E2eeDecryptFailed" });
    await expect(asBob(grant.grant)).rejects.toMatchObject({ code: "E2eeKeyMissing" });
  });

  it("a server that puts another page's body beside the envelope, or hides it, stops the run", async () => {
    const w = await world();
    const [a, b] = [await sealedPage(w, "a", "one"), await sealedPage(w, "b", "two")];
    await w.rotate();
    const t = w.transport();
    const other = (await get(w, b)).body!;
    const lying = (change: (doc: Page) => void): E2eeMigrationTransport => ({
      ...t,
      query: async (fn, args) => {
        const r = decodeJson(encodeJson(await t.query(fn, args))) as { page: { id: string; doc: Page }[] };
        if (fn === "mig:batch") for (const d of r.page) if (d.id === a) change(d.doc);
        return r;
      },
    });
    for (const [change, why] of [[(p: Page) => void (p.body = other), "does not open"], [(p: Page) => void delete p.body, "is not the one"], [(p: Page) => void (p.maybe = other), "is not the one"]] as const) {
      await expect(migrate(w, "rekey", { transport: lying(change) })).rejects.toMatchObject({ data: { reason: "bodies" } });
      expect((await status(w, "rekey")).lastError).toContain(why);
    }
    expect(await view(w, a)).toEqual({ title: "a", body: "one" });
  });
});

describe("reshape-fields", () => {
  it("a text that was in the payload becomes a body, a body that is kept keeps its key, one that is left out goes", async () => {
    const w = await world();
    const text = newId();
    // As a client sealed it while `body` was a v.string().
    await insert(w, { _e2ee: await seal(w, text, { title: "old", body: "in the payload" }, {}, { fv: "old" }) }, text);
    const kept = await sealedPage(w, "kept", "stays");
    const dropped = await sealedPage(w, "dropped", "goes");
    const [k, g] = [await get(w, kept), await get(w, dropped)];
    const done = await migrate(w, "reshape-fields", { reshape: (f) => (f.title === "dropped" ? { title: f.title } : f) });
    expect(done).toMatchObject({ state: "done", changed: 3, bodiesReplaced: 1 });
    expect(await view(w, text)).toEqual({ title: "old", body: "in the payload" });
    expect([await view(w, kept), (await get(w, kept)).body]).toEqual([{ title: "kept", body: "stays" }, k.body]);
    expect([await view(w, dropped), (await get(w, dropped)).body]).toEqual([{ title: "dropped" }, undefined]);
    expect(g.body).toBeDefined();
    expect(await migrate(w, "reshape-fields")).toMatchObject({ changed: 0 });
    // A body of another field, or of nothing, is refused.
    const id = await sealedPage(w, "one", "secret");
    await expect(migrate(w, "reshape-fields", { reshape: (f) => ({ title: f.title, maybe: f.body }), restart: true })).rejects.toMatchObject({ data: { reason: "bodies" } });
    expect(await view(w, id)).toEqual({ title: "one", body: "secret" });
  });

  it("a body that is kept does not keep the epoch that its writer made up", async () => {
    const w = await world();
    const id = newId();
    const { d, bytes } = await sealBody(new TextEncoder().encode("secret") as never, true, { chainGen: 1, scope: "org:acme", epoch: 2, wkm: "scope-aes-gcm" });
    await insert(w, { body: bytes, _e2ee: await seal(w, id, { title: "one" }, { body: d }, { fv: "old" }) }, id);
    await w.rotate();
    expect(await migrate(w, "reshape-fields")).toMatchObject({ state: "done", changed: 1 });
    expect([(await get(w, id))._e2ee!.epoch, (await descriptorOf(w, await get(w, id))).sealed.epoch]).toEqual([2, 0]);
    expect(await migrate(w, "rekey")).toMatchObject({ state: "done", changed: 1 });
  });

  it("a document that is refused in every pass is named, with the reason", async () => {
    const w = await world();
    const [id] = [await sealedPage(w, "one", "secret"), await sealedPage(w, "two", "other")];
    await w.rotate();
    const t = w.transport();
    const wrong: E2eeMigrationTransport = {
      ...t,
      mutation: (fn, args) => {
        for (const x of fn === "mig:apply" ? (args.items as { id: string; envelope: { bodies: object } }[]) : []) if (x.id === id) x.envelope.bodies = { body: "A".repeat(22) };
        return t.mutation(fn, args);
      },
    };
    const notes: unknown[] = [];
    const job = await migrate(w, "rekey", { transport: wrong, onBatch: (s) => notes.push([s.state, s.lastError]) });
    const why = `refused: document ${id}, ValidationError`;
    expect(job).toMatchObject({ state: "failed", lastError: `E2eeMigrationFailed: documents still changed (or were refused) after 5 passes over the table (${why}); resume to try again` });
    expect(notes[0]).toEqual(["running", why]);
    const done = await migrate(w, "rekey");
    expect([done.state, done.lastError]).toEqual(["done", undefined]);
  });
});

describe("more bodies wait for their copy to R2 than a migration may add to", () => {
  afterEach(() => void vi.restoreAllMocks());
  for (const side of ["server", "client"] as const) {
    it(`${side} side: the batch waits, in the same pass, and says for what`, async () => {
      const w = await world();
      const ids = await Promise.all(Array.from({ length: 4 }, (_, i) => insert(w, { title: `t${i}`, body: fill(20_000, i) })));
      // Half of the limit is for the app. (A first body goes in whatever the limit is.)
      let asked = 0;
      const seen: unknown[] = [];
      vi.spyOn(BlobBodies.prototype, "backlogSize").mockImplementation(() => ({ bytes: ++asked === 2 || asked === 3 ? 81_000 : 1, limit: 200_000 }));
      const waits = { state: "running", pass: 1, batches: 1, changed: 2, conflicts: 0, lastError: expect.stringMatching(/^waiting: 81000 bytes of v\.blob\(\) bodies are not copied to R2 yet, and a migration adds none past 100000/) };
      if (side === "server") {
        await w.as("ana").mutation(w.api.mig("start"), { table: "pages", direction: "encrypt", batchSize: 2 } as never, ORG as never);
        while (asked < 2) await w.t.finishScheduled(1).catch(() => undefined); // (it throws when more is left)
        expect(await status(w, "encrypt")).toMatchObject(waits);
        await w.t.finishScheduled();
      } else {
        await migrate(w, "encrypt", { batchSize: 2, onBatch: (s) => s.waits && seen.push(s) });
        // Told once, though it was sent again twice.
        expect(seen).toMatchObject([waits]);
      }
      expect(asked).toBe(4);
      const done = await status(w, "encrypt");
      expect(done).toMatchObject({ state: "done", pass: 2, changed: 4, conflicts: 0 });
      expect(done.lastError).toBeUndefined();
      for (const [i, id] of ids.entries()) expect(await view(w, id)).toEqual({ title: `t${i}`, body: hash(fill(20_000, i)) });
    });
  }

  it("a runner that is aborted while it waits pauses the job", async () => {
    const w = await world();
    await insert(w, { title: "t", body: fill(20_000) });
    vi.spyOn(BlobBodies.prototype, "backlogSize").mockImplementation(() => ({ bytes: 90_000, limit: 200_000 }));
    const stop = new AbortController();
    expect(await migrate(w, "encrypt", { signal: stop.signal, onBatch: () => stop.abort() })).toMatchObject({ state: "paused", changed: 0 });
  });
});
