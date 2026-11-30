/**
 * Encrypted files on workerd with real R2 (docs/design/e2ee.md §11.2 PR 8): the real Worker, the org's Shard DO, the
 * Better Auth DO and the `EMBER_FILES` bucket (proxy mode, as in `ember dev`). An honest client seals and uploads a file
 * (one request, then multipart in 10 MiB parts), stores its reference in an `.e2ee()` document (the id in
 * `_e2ee.files`), reads it back whole and by range, shares it with one grant row (nothing re-uploaded), and deletes it:
 * the refcount falls and the shard's GC removes the object.
 */
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { ClientFiles } from "@freecorps/ember-client/files";
import { makeIdMicros } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { envelopeContext, openEnvelope, sealEnvelope, unwrapDek } from "../../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../../src/envelope.ts";
import { E2EE_FILE_CONTENT_TYPE, fetchFileRange, openFileBytes, sealedFileSize, uploadEncryptedFile, type E2eeFileRef, type EncryptedFilesClient } from "../../src/files.ts";
import { createGrant, openSharedItem, type SignedGrant } from "../../src/grants.ts";
import { deriveScopeKeys } from "../../src/keys.ts";
import { verifyUserSigchain, type SignedLink } from "../../src/sigchain.ts";
import { kemPub, signer } from "../chains.ts";
import { hex, sha256 } from "../../src/crypto/index.ts";
import { BASE, call, shardStub, sql, world, type Account, type World } from "./world.ts";

const MiB = 1024 * 1024;
/** The Worker under test, as a `fetch` (uploads, part PUTs and downloads all go through it). */
const selfFetch = ((input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(String(input instanceof Request ? input.url : input), init as never)) as unknown as typeof fetch;

/** An `EmberClient`-shaped object over HTTP (the real `ClientFiles` uploads through it). */
function clientOf(who: Account, shard: string): EncryptedFilesClient {
  const raw = { url: BASE, mutation: (fn: string, args: Record<string, unknown>, o?: { shard?: string }) => call("mutation", fn, args, o?.shard ?? shard, who) };
  const files = new ClientFiles(raw as never);
  return { mutation: raw.mutation as never, files: { url: (p) => files.url(p), upload: (d, o) => files.upload(d, o as never) as never } };
}

/** A recognisable plaintext (the marker must never appear in R2). */
function content(size: number, marker: string): Uint8Array {
  const out = new Uint8Array(size);
  const m = new TextEncoder().encode(marker);
  for (let i = 0; i < size; i++) out[i] = i % 4096 < m.length ? m[i % 4096]! : (i * 7) & 0xff;
  return out;
}

/** Large byte arrays compared by digest (a deep `toEqual` enumerates every index: gigabytes for 12 MiB). */
const digest = (b: Uint8Array) => hex(sha256(b));

const objects = async () => (await env.EMBER_FILES.list()).objects;
const includes = (hay: Uint8Array, needle: Uint8Array) => {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
};

/** Seals `{ title, file }` for a new `docs` row and inserts it. */
async function saveDoc(w: World, ref: E2eeFileRef, title: string) {
  const keys = deriveScopeKeys(w.secret, "x25519", { orgId: w.orgId, chainGen: 1, scope: `org:${w.orgId}`, epoch: 1 });
  const id = makeIdMicros("docs", Date.now() * 1000, Math.random);
  const doc = { shard: w.shard, table: "docs", docId: id };
  const envelope = await sealEnvelope({ doc, scope: `org:${w.orgId}`, epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { title, file: ref }, files: [ref.id] });
  await call("mutation", "files:insert", { id, _e2ee: envelope }, w.shard, w.anaA);
  return { id, doc, envelope, keys };
}

/** A member reads the document and the whole file back through its URL. */
async function readBack(w: World, who: Account, id: string, scopeKey: Uint8Array) {
  const stored = (await call("query", "files:get", { id }, w.shard, who)) as { _e2ee: E2eeEnvelope };
  const opened = await openEnvelope({ doc: { shard: w.shard, table: "docs", docId: id }, envelope: stored._e2ee, key: { wkm: "scope-aes-gcm", scopeKey }, expect: { scope: `org:${w.orgId}` } });
  const ref = opened.fields.file as E2eeFileRef;
  const url = ((await call("query", "files:url", { id: ref.id }, w.shard, who)) as string);
  return { ref, url, opened };
}

describe("encrypted files in R2", () => {
  it("one-request upload, whole and range download, nothing in clear in the bucket", async () => {
    const w = await world();
    const plain = content(2 * MiB + 12345, "TOP-SECRET-QUARTERLY-NUMBERS");
    const ref = await uploadEncryptedFile(clientOf(w.anaA, w.shard), new Blob([plain]), { mutation: "files:generateUploadUrl", shard: w.shard, name: "q3.xlsx", type: "application/vnd.ms-excel", fetch: selfFetch });
    expect(ref).toMatchObject({ v: 1, size: plain.length, chunk: MiB, name: "q3.xlsx" });
    const { id, keys } = await saveDoc(w, ref, "Q3");
    // The refcount came from `_e2ee.files` (the server never saw the reference).
    expect((await sql(w.shard, `SELECT refcount, content_type, state FROM _files WHERE id = ?`, ref.id))[0]).toMatchObject({ refcount: 1, content_type: E2EE_FILE_CONTENT_TYPE, state: "ready" });
    const objs = await objects();
    const mine = objs.find((o) => o.key.endsWith(ref.sha256))!;
    expect(mine.size).toBe(68 + plain.length + 16 * 3);
    const raw = new Uint8Array(await (await env.EMBER_FILES.get(mine.key))!.arrayBuffer());
    expect(includes(raw, new TextEncoder().encode("TOP-SECRET"))).toBe(false);
    expect(includes(raw, new TextEncoder().encode("q3.xlsx"))).toBe(false);

    const back = await readBack(w, w.anaA, id, keys.scopeKey);
    const whole = new Uint8Array(await (await selfFetch(back.url)).arrayBuffer());
    expect(digest(await openFileBytes(whole, back.ref))).toBe(digest(plain));
    // Range seek: a slice across the first chunk boundary, one inside the last chunk, the very end.
    let ranged = 0;
    const counting = ((u: RequestInfo | URL, i?: RequestInit) => {
      ranged++;
      expect(new Headers(i?.headers).get("range")).toMatch(/^bytes=\d+-\d+$/);
      return selfFetch(u, i);
    }) as typeof fetch;
    for (const [s, e] of [[MiB - 10, MiB + 10], [2 * MiB + 100, 2 * MiB + 200], [plain.length - 1, plain.length]] as const) {
      expect(await fetchFileRange(back.url, back.ref, s, e, { fetch: counting })).toEqual(plain.slice(s, e));
    }
    expect(ranged).toBe(3);
  });

  it("multipart upload (10 MiB parts) from a stream, then a range seek near the end", async () => {
    const w = await world();
    const plain = content(12 * MiB + 777, "MULTIPART-SECRET");
    let at = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (at >= plain.length) return c.close();
        c.enqueue(plain.slice(at, at + 300_000));
        at += 300_000;
      },
    });
    const progress: number[] = [];
    const ref = await uploadEncryptedFile(clientOf(w.anaA, w.shard), stream, {
      size: plain.length,
      mutation: "files:generateUploadUrl",
      shard: w.shard,
      multipartThreshold: MiB,
      fetch: selfFetch,
      onProgress: (p) => progress.push(p.loaded),
    });
    // What `onProgress` promises: non-decreasing, ending at the sealed size (not how often it is called).
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.at(-1)).toBe(sealedFileSize(plain.length, MiB));
    expect(progress.every((p, i) => i === 0 || p >= progress[i - 1]!)).toBe(true);
    const { id, keys } = await saveDoc(w, ref, "big");
    const back = await readBack(w, w.anaA, id, keys.scopeKey);
    const s = 12 * MiB - 5;
    expect(await fetchFileRange(back.url, back.ref, s, s + 100, { fetch: selfFetch })).toEqual(plain.slice(s, s + 100));
    const whole = new Uint8Array(await (await selfFetch(back.url)).arrayBuffer());
    expect(digest(await openFileBytes(whole, back.ref))).toBe(digest(plain));
  });

  it("O(1) sharing: one grant row, no new object, and bob reads the file through the grant", async () => {
    const w = await world();
    const plain = content(MiB + 5, "SHARED-ONLY-WITH-BOB");
    const ref = await uploadEncryptedFile(clientOf(w.anaA, w.shard), plain, { mutation: "files:generateUploadUrl", shard: w.shard, fetch: selfFetch });
    const { id, doc, envelope, keys } = await saveDoc(w, ref, "for bob");
    const before = { objects: (await objects()).length, grants: (await sql(w.shard, `SELECT count(*) AS n FROM "e2ee$e2ee_grants"`))[0]!.n as number, files: (await sql(w.shard, `SELECT count(*) AS n FROM _files`))[0]!.n as number };
    // Share: unwrap the document's DEK, wrap it for bob (nothing about the file is touched).
    const dek = await unwrapDek(envelopeContext(doc, envelope), envelope, { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey });
    const g = await createGrant({ org: w.orgId, item: doc, kc: envelope.kc, dek, to: { kind: "user", userId: w.bob.id, keyVersion: 1, userKey: kemPub(w.bob.userKey) }, grantor: { userId: w.ana.id, signer: signer(w.ana.device) }, now: Date.now(), verifiedOrg: await w.verified(w.anaA) });
    await call("mutation", "files:share", { docId: id, grant: g.grant }, w.shard, w.anaA);
    expect((await objects()).length).toBe(before.objects);
    expect((await sql(w.shard, `SELECT count(*) AS n FROM _files`))[0]!.n).toBe(before.files);
    expect((await sql(w.shard, `SELECT count(*) AS n FROM "e2ee$e2ee_grants"`))[0]!.n).toBe(before.grants + 1);

    // Bob: the grant gives the document, the document gives the file.
    const anaChain = verifyUserSigchain(((await call("query", "chain:userLinks", { userId: w.ana.id }, "global:main", w.bobA)) as { links: SignedLink[] }).links, { verificationMode: "tofu-alert", userId: w.ana.id }).state;
    const fetchItem = async () => {
      const r = (await call("query", "files:item", { shard: w.shard, docId: id, target: `user:${w.bob.id}` }, w.shard, w.bobA)) as { envelope: E2eeEnvelope; grants: SignedGrant[] };
      return { doc, envelope: r.envelope, grant: r.grants[0]! };
    };
    const opened = await openSharedItem({ item: doc, fetch: fetchItem, grantor: anaChain, key: { kind: "user", userId: w.bob.id, keyVersion: 1, kem: "x25519", secretKey: w.bob.userKey.secretKey }, now: Date.now(), verifiedOrg: await w.verified(w.bobA) });
    const bobRef = opened.fields.file as E2eeFileRef;
    const url = ((await call("query", "files:url", { id: bobRef.id }, w.shard, w.bobA)) as string);
    expect(digest(await openFileBytes(new Uint8Array(await (await selfFetch(url)).arrayBuffer()), bobRef))).toBe(digest(plain));
  });

  it("GC after delete: the document goes, the refcount falls to 0 and the shard's GC removes the object", async () => {
    const w = await world();
    const ref = await uploadEncryptedFile(clientOf(w.anaA, w.shard), content(4096, "GONE"), { mutation: "files:generateUploadUrl", shard: w.shard, fetch: selfFetch });
    const { id } = await saveDoc(w, ref, "to delete");
    const key = (await sql<{ key: string }>(w.shard, `SELECT key FROM _files WHERE id = ?`, ref.id))[0]!.key;
    expect(await env.EMBER_FILES.head(key)).not.toBeNull();
    await call("mutation", "files:remove", { id }, w.shard, w.anaA);
    expect((await sql(w.shard, `SELECT refcount FROM _files WHERE id = ?`, ref.id))[0]).toMatchObject({ refcount: 0 });
    // The grace (24 h) passes: the row's zero time moved back, as the clock would move it forward.
    await sql(w.shard, `UPDATE _files SET zero_since = 1 WHERE id = ?`, ref.id);
    // The shard's GC pass itself, awaited (what its alarm runs); the alarm only as a fallback, under a deadline.
    await runInDurableObject(shardStub(w.shard) as never, async (shard: unknown) => void (await (shard as { filesGc(): Promise<number> }).filesGc()));
    for (const end = Date.now() + 10_000; (await env.EMBER_FILES.head(key)) !== null && Date.now() < end; ) {
      await runDurableObjectAlarm(shardStub(w.shard));
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(await env.EMBER_FILES.head(key)).toBeNull();
    expect(await sql(w.shard, `SELECT id FROM _files WHERE id = ?`, ref.id)).toEqual([]);
  });
});
