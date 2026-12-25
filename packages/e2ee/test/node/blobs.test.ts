// Sealed bodies on the client (docs/design/blob-fields.md §10): what is sent, what a document gives, what an edit keeps, and
// what a server that changes its rows gets for it. The engine's half: packages/server/test/blobs-e2ee.test.ts.
import { describe, expect, it } from "vitest";
import { makeIdMicros } from "@freecorps/ember-server";
import { encodeJsonStable } from "@freecorps/ember-values";
import { unsafeRef } from "@freecorps/ember-client";
import { openBody, type E2eeBody } from "../../src/blobs.ts";
import { e2eeClient, e2eeMeta } from "../../src/client-plugin.ts";
import { aesGcmEncrypt, encodeAad, hkdfExpand, hkdfExtract, randomBytes } from "../../src/crypto/index.ts";
import { utf8 } from "../../src/crypto/bytes.ts";
import { sealEnvelope, unwrapDek } from "../../src/envelope-crypto.ts";
import { sealFileBytes } from "../../src/files.ts";
import { createBackup, memoryBackupSink, resealRow, restoreBackup, type BackupOpenBody, type BackupRow } from "../../src/backup.ts";
import { createGrant } from "../../src/grants.ts";
import { deriveScopeKeys } from "../../src/keys.ts";
import { verifyUserSigchain } from "../../src/sigchain.ts";
import { signer } from "../chains.ts";
import { SHARD, until } from "../client-world.ts";
import { api, blobWorld, manifest, type Page } from "./blobs-world.ts";

const HTML = "<p>The merger closes on Friday — não conte.</p>";
const codeOf = async (p: Promise<unknown> | (() => unknown)): Promise<unknown> => {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
  return "none";
};

describe("write and read", () => {
  it("a string and bytes: sealed bytes go out, `openBody` gives them back, and nothing in clear is sent or stored", async () => {
    const t = blobWorld();
    const { c, get } = t.user();
    const bin = new Uint8Array(3000).map((_, i) => i);
    const id = await c.mutation(api.pages.add, { title: "Secret title", body: HTML, maybe: bin });
    const [, sent] = t.calls[0]!;
    expect(Object.keys(sent).sort()).toEqual(["_e2ee", "body", "id", "maybe"]);
    expect(Buffer.from(sent.body.subarray(0, 7)).toString()).toBe("EMBERF2");
    const doc = await get(id);
    expect(doc.title).toBe("Secret title");
    expect(doc.body).toMatchObject({ size: Buffer.byteLength(HTML), text: true, sealed: { chainGen: 1, scope: "org:acme", epoch: 1, wkm: "scope-aes-gcm" } });
    expect(await openBody(t.bytes(doc.body.id), doc.body)).toBe(HTML);
    expect(await openBody(t.bytes(doc.maybe.id), doc.maybe)).toEqual(bin);
    // The stored row: the reference and the sealed size.
    expect(t.raw(id)).toMatchObject({ body: { id: doc.body.id, size: 68 + 16 + Buffer.byteLength(HTML) } });
    // Neither the content nor a key: on the wire, in the rows, in the bodies.
    const seen = Buffer.concat([Buffer.from(t.frames.join("\n")), ...t.sql(`SELECT "bytes" FROM "_ember_blobs_kept"`).map((r) => Buffer.from(r.bytes)), Buffer.from(JSON.stringify(t.sql(`SELECT * FROM "pages"`)))]);
    for (const x of ["merger", "Secret title", Buffer.from(doc.body.key).toString("base64").slice(0, 42), Buffer.from(doc.body.key).toString("hex")]) expect(seen.includes(x), x).toBe(false);
    c.close();
  });

  it("content is copied at the call; an empty body and one of several chunks", async () => {
    const t = blobWorld();
    const { c, get } = t.user();
    const bytes = new Uint8Array(10).fill(1);
    const p = c.mutation(api.pages.add, { title: "a", body: bytes, maybe: "" });
    bytes.fill(9);
    const doc = await get(await p);
    expect(await openBody(t.bytes(doc.body.id), doc.body)).toEqual(new Uint8Array(10).fill(1));
    expect(await openBody(t.bytes(doc.maybe.id), doc.maybe)).toBe("");
    c.close();
  });

  it("`openBody` takes the URL; a value without a key is refused before the fetch, another body or cut bytes are an error", async () => {
    const t = blobWorld();
    const { c, get } = t.user();
    const doc = await get(await c.mutation(api.pages.add, { title: "a", body: HTML, maybe: "other" }));
    const urls: string[] = [];
    const serve = (b: Uint8Array | null) => ((u: string) => (urls.push(String(u)), Promise.resolve(b ? new Response(b as BufferSource) : new Response("no", { status: 404 })))) as never;
    expect(await openBody("https://x.test/b", doc.body, { fetch: serve(t.bytes(doc.body.id)) })).toBe(HTML);
    expect(await codeOf(openBody("https://x.test/b", { id: doc.body.id, size: 5 }, { fetch: serve(t.bytes(doc.body.id)) }))).toBe("E2eeInvalidInput");
    expect(urls).toHaveLength(1);
    expect(await codeOf(openBody("https://x.test/b", doc.body, { fetch: serve(null) }))).toBe("E2eeInvalidInput");
    for (const b of [t.bytes(doc.maybe.id), t.bytes(doc.body.id).subarray(0, -1), new Uint8Array(0)]) expect(await codeOf(openBody(b, doc.body))).toBe("E2eeDecryptFailed");
    c.close();
  });
});

describe("edits", () => {
  it("`doc.body` keeps the body and sends nothing of it; `null` removes it; leaving it out is a conflict", async () => {
    const t = blobWorld();
    const { c, get } = t.user();
    const id = await c.mutation(api.pages.add, { title: "a", body: HTML, maybe: "m" });
    const one = await get(id);
    await c.mutation(api.pages.edit, { id, title: "b", body: one.body, maybe: one.maybe });
    expect(Object.keys(t.calls.at(-1)![1]).sort()).toEqual(["_e2ee", "id"]);
    const two = await get(id);
    expect([two.title, two.body]).toEqual(["b", one.body]);
    expect(await openBody(t.bytes(two.body.id), two.body)).toBe(HTML);

    expect(await codeOf(c.mutation(api.pages.edit, { id, title: "c", maybe: two.maybe }))).toBe("E2eeBodyConflict");
    await c.mutation(api.pages.edit, { id, title: "c", body: null, maybe: null });
    const three = await get(id);
    expect(three).toMatchObject({ title: "c", maybe: null });
    expect(three).not.toHaveProperty("body");
    c.close();
  });

  it("two clients: the title edit with the body that was replaced is refused, and repeated with the current one it is taken", async () => {
    const t = blobWorld();
    const [a, b] = [t.user(), t.user()];
    const id = await a.c.mutation(api.pages.add, { title: "t", body: "old" });
    const seen = await b.get(id);
    await a.c.mutation(api.pages.edit, { id, title: "t", body: "new" });
    const refused = await b.c.mutation(api.pages.edit, { id, title: "u", body: seen.body }).then(() => null, (e) => e);
    expect([refused.code, refused.data]).toEqual(["E2eeBodyConflict", { table: "pages", id, fields: ["body"] }]);
    await b.c.mutation(api.pages.edit, { id, title: "u", body: (await b.get(id)).body });
    const now = await a.get(id);
    expect([now.title, await openBody(t.bytes(now.body.id), now.body)]).toEqual(["u", "new"]);
    a.c.close();
    b.c.close();
  });

  it("a copy into another page: one body, no bytes sent, and it opens from both", async () => {
    const t = blobWorld();
    const { c, get } = t.user();
    const from = await c.mutation(api.pages.add, { title: "x", body: HTML });
    const x = await get(from);
    const y = await get(await c.mutation(api.pages.copy, { from, title: "y", body: x.body }));
    expect(Object.keys(t.calls.at(-1)![1]).sort()).toEqual(["_e2ee", "from", "id"]);
    expect([y.body.id, await openBody(t.bytes(y.body.id), y.body)]).toEqual([x.body.id, HTML]);
    c.close();
  });

  it("an optional table: in clear while the policy allows it, and only with content where the document was sealed", async () => {
    const t = blobWorld();
    const { c, e2ee } = t.user();
    const drafts = async () => (await c.query(api.drafts.list, {}, { shard: SHARD }))[0]!;
    const org = e2ee.getState().policy!;
    expect(org.enabled).toBe(true);
    // A document in clear (written by a server function), edited under the policy that encrypts: `doc.body` has no key.
    t.engine.runMutation("drafts:add", { title: "clear", body: "clear body" });
    const clear = await drafts();
    expect(clear.body).toEqual({ id: expect.any(String), size: 10 });
    const sent = t.calls.length;
    expect(await codeOf(c.mutation(api.drafts.edit, { id: clear._id, title: "x", body: clear.body }))).toBe("E2eeInvalidInput");
    expect(t.calls.length).toBe(sent);
    await c.mutation(api.drafts.edit, { id: clear._id, title: "x", body: "clear body" });
    const sealed = await drafts();
    expect(await openBody(t.bytes(sealed.body.id), sealed.body)).toBe("clear body");
    // The other way round: the policy lets it go in clear, and the key must not.
    const off = { ...t.w.verify(), effectivePolicy: { ...org, enabled: false } } as never;
    e2ee.setOrg(off, { confirmed: true });
    expect(await codeOf(c.mutation(api.drafts.edit, { id: clear._id, title: "y", body: sealed.body }))).toBe("E2eeInvalidInput");
    expect(t.calls.length).toBe(sent + 1);
    c.close();
  });

  it("a rotation between the seal and the send: the envelope is sealed again, the body goes as it was", async () => {
    const t = blobWorld();
    const { c, e2ee, get } = t.user();
    const id = await c.mutation(api.pages.add, { title: "a", body: "one" });
    const args = { _e2ee: t.raw(id)._e2ee, id, body: t.bytes((await get(id)).body.id) };
    const opened = await e2ee.unseal({ fn: "pages:edit", shard: SHARD }, args);
    expect(opened!.plain).toMatchObject({ id, title: "a", body: { size: 3, text: true } });
    const again = await e2ee.resealFreshId({ fn: "pages:add", shard: SHARD }, args, { userId: "ana", orgId: "acme", chainGen: 1 });
    expect(again.body).toEqual(args.body);
    expect((again._e2ee as { bodies: object }).bodies).toEqual(args._e2ee.bodies);
    const other = await c.mutation(api.pages.add, again as never);
    const doc = await get(other);
    expect([other === id, await openBody(t.bytes(doc.body.id), doc.body)]).toEqual([false, "one"]);
    c.close();
  });
});

describe("the key never leaves in clear", () => {
  it("in no call's arguments, at any depth, whatever the function", async () => {
    const t = blobWorld();
    const { c, get } = t.user();
    const id = await c.mutation(api.pages.add, { title: "a", body: HTML });
    const { body } = await get(id);
    const [sent, frames] = [t.calls.length, t.frames.length];
    const deep = { list: [{ was: { ...(body as E2eeBody) } }] };
    expect(await codeOf(c.mutation(api.pages.status, { id, status: "s", note: body }))).toBe("E2eeInvalidInput");
    expect(await codeOf(c.mutation(api.pages.status, { id, status: "s", note: deep }))).toBe("E2eeInvalidInput");
    expect(await codeOf(c.mutation(api.pages.edit, { id, title: "a", body, status: deep as never }))).toBe("E2eeInvalidInput");
    expect(await codeOf(c.query(api.pages.list, { deep }, { shard: SHARD }))).toBe("E2eeInvalidInput");
    expect(await codeOf(c.action(unsafeRef<"action">("pages:act"), { deep }, { shard: SHARD }))).toBe("E2eeInvalidInput");
    expect([t.calls.length, t.frames.length]).toEqual([sent, frames]);
    c.close();
  });

  it("a call sealed by the app may carry the body that its envelope names, and no other", async () => {
    const t = blobWorld();
    const { c, get } = t.user();
    const id = await c.mutation(api.pages.add, { title: "a", body: HTML, maybe: "m" });
    const doc = await get(id);
    const _e2ee = t.raw(id)._e2ee;
    const sealed = t.bytes(doc.body.id);
    for (const bad of [{ body: t.bytes(doc.maybe.id) }, { body: HTML }, { body: null }, { body: sealed.subarray(1) }, { title: "x" }]) expect(await codeOf(c.mutation(api.pages.edit, { id, _e2ee, ...bad } as never)), JSON.stringify(bad).slice(0, 40)).toBe("E2eeInvalidInput");
    await c.mutation(api.pages.edit, { id, _e2ee, body: sealed } as never);
    expect(await openBody(t.bytes((await get(id)).body.id), doc.body)).toBe(HTML);
    c.close();
  });
});

describe("a new body and a title edit, one after the other", () => {
  const edits = (t: ReturnType<typeof blobWorld>, u: ReturnType<ReturnType<typeof blobWorld>["user"]>, id: string) => {
    let shown: Page | undefined;
    const off = u.c.subscribe(api.pages.list, {}, {}, (r: { status: string; value?: unknown }) => void (r.status === "success" && (shown = (r.value as Page[]).find((p) => p._id === id))));
    const update = (a: object) =>
      u.c.mutation(api.pages.edit, { id, ...a } as never, {
        optimisticUpdate: (store: any, { id: at, ...rest }: any) => store.setQuery(api.pages.list, {}, (store.getQuery(api.pages.list, {}) ?? []).map((p: Page) => (p._id === at ? { ...p, ...rest } : p))),
      } as never);
    return { shown: () => shown, update, off };
  };

  it("the optimistic update shows a body without a key, and the second edit keeps it: both are taken", async () => {
    const t = blobWorld();
    const u = t.user();
    const id = await u.c.mutation(api.pages.add, { title: "a", body: "old" });
    const e = edits(t, u, id);
    await until(() => e.shown()?.title === "a");
    const first = e.update({ title: "a", body: "new body" });
    await until(() => e.shown()?.body.pending);
    expect(e.shown()!.body).toEqual({ pending: expect.any(String), size: 8, text: true });
    const second = e.update({ title: "b", body: e.shown()!.body });
    await Promise.all([first, second]);
    const now = await u.get(id);
    expect([now.title, await openBody(t.bytes(now.body.id), now.body)]).toEqual(["b", "new body"]);
    expect(Object.keys(t.calls.at(-1)![1]).sort()).toEqual(["_e2ee", "id"]);
    e.off();
    u.c.close();
  });

  it("what is remembered of a new body is its key, not its sealed bytes; a call without a body names none", async () => {
    const t = blobWorld();
    const u = t.user();
    const held = async () => Promise.all((u.blobs as unknown as { pending: Map<string, Promise<object>> }).pending.values());
    const id = await u.c.mutation(api.pages.add, { title: "a", body: "x".repeat(100_000) });
    await u.c.mutation(api.pages.edit, { id, title: "b", body: new Uint8Array(50_000) });
    const all = await held();
    expect(all.map((x) => Object.keys(x))).toEqual([["d"], ["d"]]);
    const bare = await u.c.mutation(api.pages.add, { title: "no body" });
    expect(Object.keys(t.raw(bare)._e2ee)).not.toContain("bodies");
    await u.c.mutation(api.pages.edit, { id: bare, title: "none still", body: null });
    expect(Object.keys(t.raw(bare)._e2ee)).not.toContain("bodies");
    expect(t.raw(id)._e2ee.bodies).toEqual({ body: expect.any(String) });
    u.c.close();
  });

  it("the first refused: the second is too, and the app hears of both", async () => {
    const t = blobWorld();
    const u = t.user();
    const id = await u.c.mutation(api.pages.add, { title: "a", body: "old" });
    const e = edits(t, u, id);
    await until(() => e.shown()?.title === "a");
    t.before = (_fn, args) => {
      if (args.body) throw Object.assign(new Error("no"), { code: "Denied" });
    };
    const first = codeOf(e.update({ title: "a", body: "new body" }));
    await until(() => e.shown()?.body.pending);
    const second = codeOf(e.update({ title: "b", body: e.shown()!.body }));
    expect([await first, await second]).toEqual(["Denied", "E2eeBodyConflict"]);
    expect((await u.get(id)).title).toBe("a");
    e.off();
    u.c.close();
  });

  it("a lock forgets it, and zeroes the keys that `doc.body` had: neither is ever sealed again", async () => {
    const t = blobWorld();
    const u = t.user();
    const id = await u.c.mutation(api.pages.add, { title: "a", body: "old" });
    const e = edits(t, u, id);
    await until(() => e.shown()?.title === "a");
    const first = e.update({ title: "a", body: "new body" });
    await until(() => e.shown()?.body.pending);
    const handle = e.shown()!.body;
    await first;
    const { body } = await u.get(id);
    u.e2ee.lock();
    u.unlock();
    const sent = t.calls.length;
    for (const b of [handle, body]) expect(await codeOf(u.c.mutation(api.pages.edit, { id, title: "b", body: b }))).toBe("E2eeInvalidInput");
    expect(t.calls.length).toBe(sent);
    e.off();
    u.c.close();
  });
});

describe("a server that changes its rows", () => {
  it("a reference without a descriptor, a descriptor without its reference, and any other shape are errors, never values", async () => {
    const t = blobWorld();
    const { c, e2ee } = t.user();
    const [one, none] = [await c.mutation(api.pages.add, { title: "a", body: HTML }), await c.mutation(api.pages.add, { title: "b" })];
    const doc = t.raw(one);
    const ref = doc.body;
    expect((await t.open(e2ee, doc)).title).toBe("a");
    for (const body of [undefined, null, HTML, "", { ...ref, size: ref.size + 1 }, { ...ref, more: 1 }, { id: ref.id }, [ref], new Uint8Array(3), { id: 1, size: ref.size }]) {
      expect(await codeOf(t.open(e2ee, { ...doc, body })), JSON.stringify(body) ?? "undefined").toBe("E2eeInvalidEnvelope");
      expect(await codeOf(t.open(e2ee, { ...t.raw(none), body: body ?? ref }))).toBe("E2eeInvalidEnvelope");
    }
    // Two fields exchanged, and one in clear beside them.
    expect(await codeOf(t.open(e2ee, { ...doc, body: undefined, maybe: ref }))).toBe("E2eeInvalidEnvelope");
    expect(await codeOf(t.open(e2ee, { ...doc, title: "forged" }))).toBe("E2eeInvalidEnvelope");
    // The envelope taken away: a "required" table has no such field in clear, the reference included.
    expect(await codeOf(t.open(e2ee, { ...doc, _e2ee: undefined }))).toBe("E2eeInvalidEnvelope");
    c.close();
  });

  it("a document from before the field was a `v.blob()`: the list opens, `openBody` gives its text, and an edit makes it a body", async () => {
    const t = blobWorld();
    const { c, list, get } = t.user();
    await c.mutation(api.pages.add, { title: "new", body: HTML });
    const key = { wkm: "scope-aes-gcm" as const, scopeKey: deriveScopeKeys(t.w.secrets.get("org:acme")!, "x25519", t.w.ref("org:acme", 1)).scopeKey };
    const old = async (id: string, fields: Record<string, unknown>) => {
      t.engine.runMutation("pages:add", { id, _e2ee: await sealEnvelope({ doc: { shard: SHARD, table: "pages", docId: id }, scope: "org:acme", epoch: 1, key, fields }) });
      return id;
    };
    const [text, bytes, other] = [1, 2, 3].map((n) => makeIdMicros("pages", Date.now() * 1000 + n, Math.random)) as [string, string, string];
    await old(text, { title: "old", body: "text", maybe: "" });
    await old(bytes, { title: "older", body: utf8("bytes") });
    expect((await list()).map((p) => p.title).sort()).toEqual(["new", "old", "older"]);
    const doc = await get(text);
    expect([doc.body, doc.maybe, t.raw(text).body]).toEqual(["text", "", undefined]);
    expect([await openBody(null, doc.body), await openBody("https://x.test/none", (await get(bytes)).body)]).toEqual(["text", utf8("bytes")]);
    // Without a body, and with the one of another document, `null` for the URL is an error.
    for (const body of [undefined, (await list()).find((p) => p.title === "new")!.body]) expect(await codeOf(openBody(null, body))).toBe("E2eeInvalidInput");
    await c.mutation(api.pages.edit, { id: text, title: "edited", body: doc.body });
    const now = await get(text);
    expect([now.title, await openBody(t.bytes(now.body.id), now.body), now.maybe]).toEqual(["edited", "text", undefined]);
    // A server that puts a reference beside such a text, and a value that never was a content, are still errors.
    expect(await codeOf(t.open(t.user().e2ee, { ...t.raw(bytes), body: t.raw(text).body }))).toBe("E2eeInvalidEnvelope");
    await old(other, { title: "x", body: 5 });
    expect(await codeOf(list())).toBe("E2eeInvalidEnvelope");
    c.close();
  });

  it("another id opens nothing else: the bytes of another body are an error", async () => {
    const t = blobWorld();
    const { c, e2ee } = t.user();
    const [a, b] = [await c.mutation(api.pages.add, { title: "a", body: "aaaa" }), await c.mutation(api.pages.add, { title: "b", body: "bbbb" })];
    const doc = await t.open(e2ee, { ...t.raw(a), body: t.raw(b).body });
    expect(doc.body.id).toBe(t.raw(b).body.id);
    expect(await codeOf(openBody(t.bytes(doc.body.id), doc.body))).toBe("E2eeDecryptFailed");
    c.close();
  });

  it("only the name in `bodies` is wrong (an import): it reads, a title edit is refused here, and the content repairs it", async () => {
    const t = blobWorld();
    const { c, e2ee, get } = t.user();
    const id = await c.mutation(api.pages.add, { title: "a", body: HTML });
    const doc = t.raw(id);
    const wrong = await t.open(e2ee, { ...doc, _e2ee: { ...doc._e2ee, bodies: { body: "A".repeat(22) } } });
    expect(wrong.body.resend).toBe(true);
    expect(await openBody(t.bytes(wrong.body.id), wrong.body)).toBe(HTML);
    const sent = t.calls.length;
    expect(await codeOf(c.mutation(api.pages.edit, { id, title: "b", body: wrong.body }))).toBe("E2eeInvalidInput");
    expect(t.calls.length).toBe(sent);
    await c.mutation(api.pages.edit, { id, title: "b", body: HTML });
    expect((await get(id)).body.resend).toBeUndefined();
    c.close();
  });
});

describe("the options", () => {
  it("a manifest with bodies needs `blobs`; a document that cannot be opened is shown without its references", async () => {
    expect(() => e2eeClient({ manifest })).toThrow(expect.objectContaining({ code: "E2eeInvalidInput", data: { what: "manifest", reason: "mismatch" } }));
    const t = blobWorld();
    const { c } = t.user();
    const id = await c.mutation(api.pages.add, { title: "a", body: HTML, status: "s" });
    const other = t.user({ options: { onKeyMissing: "omit" } });
    other.e2ee.keyring.clear();
    other.e2ee.unlock({ userId: "ana", org: t.w.verify() });
    const doc = await other.get(id);
    expect([doc.status, Object.keys(doc).filter((k) => k === "body" || k === "title")]).toEqual(["s", []]);
    c.close();
    other.c.close();
  });
});

describe("a shared document", () => {
  /** A page with a body, and what somebody with a grant of it opens it with. */
  async function shared() {
    const t = blobWorld();
    const u = t.user();
    const id: string = await u.c.mutation(api.pages.add, { title: "shared", body: HTML });
    const row = t.raw(id);
    const item = { shard: SHARD, table: "pages", docId: id };
    const key = { kind: "scope", scope: "mailbox:mbx_1", epoch: 1, scopeKey: deriveScopeKeys(t.w.secrets.get("mailbox:mbx_1")!, "x25519", t.w.ref("mailbox:mbx_1")).scopeKey } as const;
    const org = t.w.verify();
    const orgKey = deriveScopeKeys(t.w.secrets.get("org:acme")!, "x25519", t.w.ref("org:acme")).scopeKey;
    const dek = await unwrapDek({ ...item, scope: "org:acme", epoch: 1, wkm: "scope-aes-gcm" }, row._e2ee, { wkm: "scope-aes-gcm", scopeKey: orgKey });
    const g = await createGrant({ org: "acme", item, kc: row._e2ee.kc, dek: dek.slice(), to: key, grantor: { userId: "ana", signer: signer(t.w.ana.master) }, now: Date.now(), verifiedOrg: org });
    const reader = t.user();
    const open = (doc: Record<string, unknown>, envelope = doc._e2ee) =>
      reader.e2ee.openShared<Page>(doc, { item, grantor: verifyUserSigchain(t.w.ana.chain, { userId: "ana", verificationMode: "tofu-alert" }).state, key, verifiedOrg: org, now: Date.now(), fetch: async () => ({ doc: item, envelope, grant: g.grant }) });
    return { t, u, id, row, dek, open, reader };
  }

  it("the grant opens the body, and `openShared` checks the reference as a normal read does", async () => {
    const { t, row, open } = await shared();
    const doc = await open(row);
    expect([doc.title, e2eeMeta(doc)!.provenance, await openBody(t.bytes(doc.body.id), doc.body)]).toEqual(["shared", "grant", HTML]);
    for (const body of [undefined, null, HTML, new Uint8Array(3), { ...row.body, size: 1 }, { ...row.body, more: 1 }]) expect(await codeOf(open({ ...row, body }))).toBe("E2eeInvalidEnvelope");
    expect(await codeOf(open({ ...row, maybe: row.body }))).toBe("E2eeInvalidEnvelope");
    const wrong = await open({ ...row, _e2ee: { ...row._e2ee, bodies: { body: "A".repeat(22) } } }, row._e2ee);
    expect(wrong.body.resend).toBe(true);
  });

  it("the limit of a grant (§5): who else has the document's key can, with the server, make a body that opens for its reader; a member is not fooled", async () => {
    const { t, id, row, dek, open, u } = await shared();
    const { sealed, sha256, file } = await sealFileBytes(utf8("forged"));
    const { key, fid, chunk, size } = file;
    const fields = { title: "shared", body: { v: 1, key, fid, chunk, size, sha256, text: true, sealed: { chainGen: 1, scope: "org:acme", epoch: 1, wkm: "scope-aes-gcm" } } };
    const aad = encodeAad({ shard: SHARD, table: "pages", docId: id, scope: "org:acme", epoch: 1, wkm: "scope-aes-gcm", files: [] }, "ember-e2ee:v1");
    const iv = randomBytes(12);
    const ct = await aesGcmEncrypt(hkdfExpand(hkdfExtract(undefined, dek), utf8("ember-e2ee:v1:payload-key"), 32), iv, utf8(encodeJsonStable(fields)), aad);
    const forged = { ...row, body: { id: row.body.id, size: sealed.length }, _e2ee: { ...row._e2ee, iv, ct } };
    const doc = await open(forged);
    expect(await openBody(sealed, doc.body)).toBe("forged");
    expect(await codeOf(t.open(u.e2ee, forged))).toBe("E2eeDecryptFailed");
  });
});

describe("random writes by three clients", () => {
  it.each([1, 2, 3, 4])("every document stays readable, its bodies included, whatever is refused (seed %i)", async (seed) => {
    let x = seed * 2654435761;
    const rnd = (n: number) => ((x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) >>> 0) >>> 3) % n;
    const t = blobWorld();
    const users = [t.user(), t.user(), t.user()];
    const ids: string[] = [];
    const truth = new Map<string, Record<string, unknown>>();
    // What each client read last, possibly long ago, with the content it had then.
    const seen = users.map(() => new Map<string, { doc: Page; was: Record<string, unknown> }>());
    const read = async (u: number) => {
      for (const doc of await users[u]!.list()) seen[u]!.set(doc._id, { doc, was: { ...truth.get(doc._id)! } });
    };
    for (let i = 0; i < 3; i++) {
      const id = await users[0]!.c.mutation(api.pages.add, { title: "t", body: `b${i}` });
      ids.push(id);
      truth.set(id, { title: "t", body: `b${i}`, maybe: undefined });
    }
    for (let u = 0; u < 3; u++) await read(u);
    const codes: Record<string, number> = {};
    for (let n = 0; n < 60; n++) {
      const u = rnd(3);
      if (rnd(3) === 0) await read(u);
      const id = ids[rnd(3)]!;
      const { doc, was } = seen[u]!.get(id)!;
      const args: Record<string, unknown> = { id, title: `t${n}` };
      const next: Record<string, unknown> = { title: `t${n}` };
      for (const f of ["body", "maybe"] as const) {
        const how = rnd(5);
        if (how <= 2) [args[f], next[f]] = [doc[f], was[f]];
        else if (how === 3) [args[f], next[f]] = [`${f}${n}`, `${f}${n}`];
        else if (rnd(3) === 0) [args[f], next[f]] = [null, f === "maybe" ? null : undefined];
      }
      const code = String(await codeOf(users[u]!.c.mutation(api.pages.edit, args as never)));
      codes[code] = (codes[code] ?? 0) + 1;
      if (code === "none") truth.set(id, next);
    }
    // Both happened, and nothing else did.
    expect(Object.keys(codes).sort()).toEqual(["E2eeBodyConflict", "none"]);
    for (const doc of await users[0]!.list()) {
      const have = { title: doc.title, body: doc.body && (await openBody(t.bytes(doc.body.id), doc.body)), maybe: doc.maybe && (await openBody(t.bytes(doc.maybe.id), doc.maybe)) };
      expect(have).toEqual(truth.get(doc._id));
    }
    for (const u of users) u.c.close();
  });
});

describe("`.ember-backup`", () => {
  const key = { recoveryKey: new Uint8Array(32).fill(3) };
  const create = (t: ReturnType<typeof blobWorld>, sink: (b: Uint8Array) => void = () => {}) => createBackup({ sink, key, signer: signer(t.w.ana.master), userId: "ana", schemaVersion: "s", now: 1 });
  const row = ({ _id: id, title, body, maybe }: Page): BackupRow => ({ id, fields: { title, body, maybe } });

  it("a document's bodies go with it, and come back into an empty shard under new keys, sealed or in clear", async () => {
    const t = blobWorld();
    const { c, list } = t.user();
    const bin = new Uint8Array(9000).map((_, i) => i * 7);
    await c.mutation(api.pages.add, { title: "text and bytes", body: HTML, maybe: bin });
    await c.mutation(api.pages.add, { title: "empty and null", body: "", maybe: null });
    t.engine.runMutation("drafts:add", { title: "clear", body: "clear body" });
    const [pages, drafts] = [await list(), await c.query(api.drafts.list, {}, { shard: SHARD })];
    const asked: string[] = [];
    const open: BackupOpenBody = (body, { id, field }) => {
      asked.push(`${id}.${field}`);
      const bytes = t.bytes(body.id);
      return "key" in body ? openBody(bytes, body) : new TextDecoder().decode(bytes);
    };
    const out: Uint8Array[] = [];
    const w = await create(t, (b) => void out.push(b));
    await w.addRows("pages", pages.map(row), { openBody: open });
    await w.addRows("drafts", drafts.map(row), { openBody: open });
    await w.finish();
    const [a, b] = ["text and bytes", "empty and null"].map((x) => pages.find((p) => p.title === x)!);
    expect(asked.sort()).toEqual([`${a!._id}.body`, `${a!._id}.maybe`, `${b!._id}.body`, `${drafts[0]!._id}.body`].sort());

    const sink = memoryBackupSink();
    await restoreBackup({ source: () => out, key, trust: { keys: [{ suite: t.w.ana.master.suite, publicKey: t.w.ana.master.publicKey }] }, sink });
    expect(sink.rows.get("drafts")).toEqual([{ id: drafts[0]!._id, fields: { title: "clear", body: "clear body" }, bodies: ["body"] }]);
    // (Written again to another backup: the content is there already.)
    await (await create(t)).addRows("pages", sink.rows.get("pages")!);

    const to = blobWorld();
    const reader = to.user();
    const dest = { shard: SHARD, table: "pages", scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm" as const, scopeKey: deriveScopeKeys(to.w.secrets.get("org:acme")!, "x25519", to.w.ref("org:acme", 1)).scopeKey } };
    for (const r of sink.rows.get("pages")!) {
      await expect(resealRow(r, dest)).rejects.toMatchObject({ code: "ValidationError", message: expect.stringContaining("chainGen") });
      const { id, _e2ee, bodies } = await resealRow(r, { ...dest, chainGen: 1 });
      to.engine.runMutation("pages:add", { id, _e2ee, ...bodies });
    }
    const [x, y] = [await reader.get(a!._id), await reader.get(b!._id)];
    expect([x.title, await openBody(to.bytes(x.body.id), x.body), await openBody(to.bytes(x.maybe.id), x.maybe)]).toEqual(["text and bytes", HTML, bin]);
    expect([y.title, await openBody(to.bytes(y.body.id), y.body), y.maybe]).toEqual(["empty and null", "", null]);
    expect([x.body.sealed, x.body.resend]).toEqual([{ chainGen: 1, scope: "org:acme", epoch: 1, wkm: "scope-aes-gcm" }, undefined]);
    // Not the keys of the first shard, and an edit keeps the body.
    expect([x.body.key, x.body.fid]).not.toEqual([a!.body.key, a!.body.fid]);
    await reader.c.mutation(api.pages.edit, { id: x._id, title: "edited", body: x.body, maybe: x.maybe });
    const edited = await reader.get(x._id);
    expect([edited.title, edited.body.id]).toEqual(["edited", x.body.id]);
    c.close();
    reader.c.close();
  });

  it("a body is never left out in silence: without its content, with another one, or not sent yet, the row is refused by name", async () => {
    const t = blobWorld();
    const { c, get } = t.user();
    const one = await get(await c.mutation(api.pages.add, { title: "a", body: HTML }));
    const add = async (r: BackupRow, openBody?: BackupOpenBody) => (await create(t)).addRows("pages", [r], openBody && { openBody });
    const refused = (what: string) => ({ code: "ValidationError", message: `e2ee: body of ${one._id} ${what}` });
    const clear = { id: `_storage_${"0".repeat(26)}`, size: 3 };
    for (const body of [one.body, clear]) await expect(add({ id: one._id, fields: { body } })).rejects.toMatchObject(refused("is a v.blob(): pass addRows an openBody, which gives its content"));
    for (const other of [`${HTML}!`, utf8(HTML), undefined]) await expect(add(row(one), () => other as never)).rejects.toMatchObject(refused(`is not what openBody gave for it (${one.body.id})`));
    await expect(add({ id: one._id, fields: { body: clear } }, () => "four")).rejects.toMatchObject(refused(`is not what openBody gave for it (${clear.id})`));
    await expect(add({ id: one._id, fields: { body: { pending: "p1", size: 3, text: true } } }, () => "abc")).rejects.toMatchObject(refused("is a v.blob() that is not sent yet: back the document up once it is"));
    await expect(add({ id: one._id, fields: { body: "x".repeat((16 << 20) + 1) }, bodies: ["body"] })).rejects.toMatchObject(refused("is more than one row of a backup takes (16 MiB as JSON)"));
    const offline = new Error("offline");
    await expect(add(row(one), () => Promise.reject(offline))).rejects.toBe(offline);
    // `bodies` that names no content; a value that only looks like a reference stays as it is.
    for (const bodies of [["title"], ["body"], ["none"], ["body", "body"], "body"]) await expect(add({ id: one._id, fields: { title: 1, body: null }, bodies } as never)).rejects.toMatchObject({ code: "E2eeInvalidInput", data: { what: "entry", reason: "format" } });
    await add({ id: one._id, fields: { title: "a", body: { id: "shoe", size: 42 } } });
    c.close();
  });

  it("a `v.blob()` in an array, an object or a record is refused with its path; a `v.file()` with its size is none", async () => {
    const t = blobWorld();
    const { c, get } = t.user();
    const one = await get(await c.mutation(api.pages.add, { title: "a", body: HTML }));
    const add = async (fields: Record<string, unknown>, o: Partial<BackupRow> = {}) => (await create(t)).addRows("mails", [{ id: "m1", fields, ...o }], { openBody: () => HTML });
    const clear = { id: `_storage_${"0".repeat(26)}`, size: 3 };
    const values = { sealed: one.body, clear, pending: { pending: "p1", size: 3, text: true } };
    for (const x of Object.values(values)) {
      for (const [fields, path] of [
        [{ parts: [{ name: "text", data: "in the row" }, { name: "html", data: x }] }, "parts[1].data"],
        [{ by: { a: x } }, "by.a"],
        [{ list: [null, x] }, "list[1]"],
        [{ deep: { a: [{ b: { c: x } }] } }, "deep.a[0].b.c"],
      ] as const)
        await expect(add(fields)).rejects.toMatchObject({ code: "ValidationError", message: expect.stringMatching(`e2ee: ${path} of m1 is a v.blob() inside another value`.replace(/[[\]().]/g, "\\$&")) });
    }
    // Ordinary data with a body's field names is none, and is written as it is.
    for (const x of [{ pending: 2, text: "to pack", size: "XL" }, { sealed: true, fid: 7 }, { sealed: {}, fid: new Uint8Array(15) }, { pending: "p1", size: 3, text: "yes" }]) await add({ title: x, list: [x], deep: { a: x } });
    // The file's bytes are in the backup under its id, or `finish()` refuses.
    await add({ attachments: [{ id: clear.id, size: 3 }], cover: clear }, { files: [clear.id] });
    await expect(add({ attachments: [{ id: clear.id, size: 3 }] }, { files: [`_storage_${"1".repeat(26)}`] })).rejects.toMatchObject({ code: "ValidationError" });
    await add({ bytes: [new Uint8Array(3)], more: { id: "shoe", size: 1 } });
    c.close();
  });
});
