// Zero-access inbound (PR 8, docs/design/e2ee.md §9.2 `email`): the component's email() hook on the real engine seals
// the message to the mailbox scope's PUBLIC key before anything is stored. Nothing of the content reaches the
// database, the full-text index, the files or the onInbound hook; a client with the private key opens it (provenance
// "zero-access", never "member"); without the sealer the message is refused, never stored in clear. Plus the `#k=`
// link email helper.
import { createFunctionHandle, idMicros, makeIdMicros, MAX_ID_SKEW_MS } from "@freecorps/ember-server";
import { generateHpkeKeyPair, HPKE_CLASSIC } from "@freecorps/ember-e2ee/crypto";
import { afterEach, describe, expect, test, vi } from "vitest";
import { email, SEALED_SUBJECT, setEmailZeroAccess } from "../src/index.ts";
import { generateLinkPassword, openInboundFile, openInboundMessage, secureLinkEmail, zeroAccessInbound } from "../src/e2ee.ts";
import { inboxHarness, probe } from "./harness.ts";

type H = ReturnType<typeof inboxHarness>;
const SECRET = "Contrato-sigiloso-7731";
const PDF = "%PDF-1.4 conteudo-do-anexo-sigiloso";

/** A harness whose `ctx.storage.store` registers real files of the shard (refcounted) and keeps their bytes. */
function zeroHarness(withKey = true, requireSealed?: boolean) {
  const h = inboxHarness({ zeroAccess: { key: createFunctionHandle("hooks:zeroKey"), ...(requireSealed !== undefined ? { requireSealed } : {}) } });
  const keys = generateHpkeKeyPair(HPKE_CLASSIC);
  probe.zeroKey = (mailbox) => (withKey && mailbox === "support" ? { scope: "mailbox:support", epoch: 1, wkm: "hpke-x25519", publicKey: keys.publicKey } : null);
  const blobs = new Map<string, Uint8Array>();
  const store = async (bytes: Uint8Array, o: { contentType?: string }) => {
    const id = h.storeFile(o.contentType ?? "application/octet-stream", bytes.length);
    blobs.set(id, new Uint8Array(bytes));
    return id;
  };
  return { h, keys, blobs, store };
}

async function deliver(h: H, store: (b: Uint8Array, o: { contentType?: string }) => Promise<string>) {
  const boundary = "b0undary";
  const raw = [
    "Authentication-Results: mx.cloudflare.net; dkim=pass; dmarc=pass header.from=x; spf=pass",
    "From: Ana <ana@user.test>",
    "To: support@acme.test",
    `Subject: ${SECRET}`,
    `Message-ID: <${Math.random()}@x.test>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/html; charset=utf-8",
    "",
    `<p>O valor do ${SECRET} e R$ 1.000.000</p>`,
    `--${boundary}`,
    "Content-Type: application/pdf",
    'Content-Disposition: attachment; filename="sigiloso.pdf"',
    "",
    PDF,
    `--${boundary}--`,
    "",
  ].join("\r\n");
  const bytes = new TextEncoder().encode(raw);
  let rejected: string | null = null;
  const msg = { from: "ana@user.test", to: "support@acme.test", headers: new Headers(), raw: new Response(bytes).body!, rawSize: bytes.length, setReject: (r: string) => void (rejected = r), forward: async () => ({}), reply: async () => ({}) };
  await (email as any).email.handler({ ...h.ctxFor("@email/lib:send"), env: { EMBER_FILES: {} }, storage: { store } }, msg);
  return rejected as string | null;
}

/** Every value of every table of the shard, as text (what someone holding the database reads). */
function dump(h: H): string {
  const tables = h.driver.exec(`SELECT name FROM sqlite_master WHERE type = 'table'`).rows.map((r) => String(r.name));
  return tables.map((t) => JSON.stringify(h.driver.exec(`SELECT * FROM "${t}"`).rows, (_k, v) => (v instanceof Uint8Array ? new TextDecoder().decode(v) : typeof v === "bigint" ? String(v) : v))).join("\n");
}

const threads = (h: H) => h.query("@email/lib:threads", { mailbox: "support" }).page as any[];
const latest = (h: H) => h.query("@email/lib:thread", { threadId: threads(h)[0]._id }).messages.at(-1);

afterEach(() => {
  setEmailZeroAccess(null);
  delete probe.zeroKey;
});

describe("zero-access inbound", () => {
  test("sealed before storing: nothing of the content in the database, the search index, the files or the hook", async () => {
    const { h, keys, blobs, store } = zeroHarness();
    setEmailZeroAccess(zeroAccessInbound());
    expect(await deliver(h, store)).toBeNull();
    const t = threads(h);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ subject: SEALED_SUBJECT, snippet: "", contact: "ana@user.test" });
    const m = latest(h);
    expect(m).toMatchObject({ subject: "", text: "", snippet: "", direction: "inbound", from: { email: "ana@user.test" } });
    expect(m.sealed).toMatchObject({ __e2ee: 1, scope: "mailbox:support", epoch: 1, wkm: "hpke-x25519" });
    expect(m.attachments).toHaveLength(1);
    expect(m.attachments[0]).toMatchObject({ filename: "", contentType: "application/vnd.ember.e2ee-file" });
    expect(m.raw).toBeDefined();
    // The files are counted (refcount 1 each), so the GC keeps them while the message lives.
    for (const id of [m.raw, m.attachments[0].file]) expect(h.driver.exec(`SELECT refcount FROM _files WHERE id = ?`, id).rows[0]).toMatchObject({ refcount: 1 });
    // Nothing in clear anywhere: rows, the FTS tables, the R2 objects, the onInbound hook's event.
    const all = dump(h);
    for (const s of [SECRET, "sigiloso.pdf", "conteudo-do-anexo", "1.000.000"]) expect(all.includes(s), s).toBe(false);
    for (const b of blobs.values()) expect(new TextDecoder().decode(b).includes(SECRET)).toBe(false);
    expect(h.query("@email/lib:search", { query: "Contrato" })).toEqual([]);
    const seen = h.query("app:seen", { kind: "inbound" }) as any[];
    // The hook ran (once), told the message is sealed, and got nothing of its content.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ sealed: true, subject: "(encrypted)", snippet: "" });
    expect(JSON.stringify(seen)).not.toContain(SECRET);

    // A client with the scope's private key opens it: zero-access provenance, files bound in the AAD.
    const opened = await openInboundMessage(m, { key: { wkm: "hpke-x25519", secretKey: keys.secretKey }, scope: "mailbox:support" });
    expect(opened).toMatchObject({ subject: SECRET, provenance: "zero-access" });
    expect(opened.html).toContain("1.000.000");
    expect(opened.attachments[0]).toMatchObject({ filename: "sigiloso.pdf", contentType: "application/pdf" });
    const pdf = await openInboundFile(blobs.get(m.attachments[0].file)!, opened.attachments[0]!.file);
    expect(new TextDecoder().decode(pdf)).toContain("conteudo-do-anexo-sigiloso");
    const eml = await openInboundFile(blobs.get(m.raw)!, opened.raw!);
    expect(new TextDecoder().decode(eml)).toContain(`Subject: ${SECRET}`);

    // The client's own context decides: another expected scope, the envelope under another message id, a file id
    // the envelope does not bind, all refused.
    await expect(openInboundMessage(m, { key: { wkm: "hpke-x25519", secretKey: keys.secretKey }, scope: "mailbox:privacy" })).rejects.toMatchObject({ code: "E2eeInvalidEnvelope" });
    await expect(openInboundMessage({ ...m, _id: `${m._id.slice(0, -1)}${m._id.endsWith("X") ? "Y" : "X"}` }, { key: { wkm: "hpke-x25519", secretKey: keys.secretKey }, scope: "mailbox:support" })).rejects.toMatchObject({ code: "E2eeDecryptFailed" });
    await expect(openInboundMessage({ ...m, attachments: [] }, { key: { wkm: "hpke-x25519", secretKey: keys.secretKey }, scope: "mailbox:support" })).rejects.toThrow(/files/);
  });

  test("a zero-access mailbox without the sealer refuses the message (never stored in clear); no key: stored as usual", async () => {
    const z = zeroHarness();
    expect(await deliver(z.h, z.store)).toBe("Mailbox unavailable");
    expect(threads(z.h)).toEqual([]);
    expect(z.blobs.size).toBe(0);
    const plain = zeroHarness(false);
    setEmailZeroAccess(zeroAccessInbound());
    expect(await deliver(plain.h, plain.store)).toBeNull();
    expect(latest(plain.h)).toMatchObject({ subject: SECRET });
    expect(latest(plain.h).sealed).toBeUndefined();
  });

  test("requireSealed: no key refuses (never in clear); { sealed: false } is the explicit plaintext mailbox", async () => {
    setEmailZeroAccess(zeroAccessInbound());
    const strict = zeroHarness(false, true);
    expect(await deliver(strict.h, strict.store)).toBe("Mailbox unavailable");
    expect(threads(strict.h)).toEqual([]);
    expect(strict.blobs.size).toBe(0);
    expect(dump(strict.h).includes(SECRET)).toBe(false);
    // The app names a plaintext mailbox explicitly: stored as usual even under requireSealed.
    const optOut = zeroHarness(false, true);
    probe.zeroKey = () => ({ sealed: false });
    expect(await deliver(optOut.h, optOut.store)).toBeNull();
    expect(latest(optOut.h)).toMatchObject({ subject: SECRET });
    expect(latest(optOut.h).sealed).toBeUndefined();
    // With a key, requireSealed changes nothing: sealed.
    const sealed = zeroHarness(true, true);
    expect(await deliver(sealed.h, sealed.store)).toBeNull();
    expect(latest(sealed.h).sealed).toMatchObject({ scope: "mailbox:support" });
  });

  test("a key query that throws, or answers another shape, refuses the message cleanly (never read as plaintext)", async () => {
    setEmailZeroAccess(zeroAccessInbound());
    for (const requireSealed of [undefined, false, true]) {
      const z = zeroHarness(true, requireSealed);
      probe.zeroKey = () => {
        throw new Error("key service down");
      };
      expect(await deliver(z.h, z.store)).toBe("Mailbox unavailable");
      expect(threads(z.h)).toEqual([]);
      const odd = zeroHarness(true, requireSealed);
      probe.zeroKey = () => ({ sealed: true });
      expect(await deliver(odd.h, odd.store)).toBe("Mailbox unavailable");
      expect(threads(odd.h)).toEqual([]);
    }
  });

  test("only null is \"no key\": a falsy, non-object or wrong-shaped answer is refused, even without requireSealed (#207)", async () => {
    setEmailZeroAccess(zeroAccessInbound());
    for (const requireSealed of [undefined, false]) {
      const good = { scope: "mailbox:support", epoch: 1, wkm: "hpke-x25519", publicKey: new Uint8Array(32).fill(7) };
      // An object of the wrong shape too (Mira, #207): never handed to the sealer.
      const wrong = [{}, { error: "not found" }, { ...good, publicKey: undefined }, { ...good, publicKey: "AAAA" }, { ...good, scope: "" }, { ...good, epoch: "1" }, { ...good, epoch: -1 }, { ...good, wkm: "scope-aes-gcm" }, { ...good, publicKey: new Uint8Array(0) }, { ...good, sealed: false }, { scope: good.scope, sealed: false }];
      for (const bad of [false, 0, "", undefined, "key", 1, true, [], ...wrong]) {
        const z = zeroHarness(true, requireSealed);
        probe.zeroKey = () => bad;
        expect(await deliver(z.h, z.store)).toBe("Mailbox unavailable");
        expect(threads(z.h)).toEqual([]);
        expect(z.blobs.size).toBe(0);
        expect(dump(z.h).includes(SECRET)).toBe(false);
      }
      // `null` is still "no key" (stored in clear without requireSealed), `{ sealed: false }` the explicit opt-out.
      for (const ok of [null, { sealed: false }]) {
        const z = zeroHarness(true, requireSealed);
        probe.zeroKey = () => ok;
        expect(await deliver(z.h, z.store)).toBeNull();
        expect(latest(z.h)).toMatchObject({ subject: SECRET });
      }
    }
  });

  test("ingest refuses a sealed message with content in clear or files it does not bind", async () => {
    const { h } = zeroHarness();
    const sealed = { __e2ee: 1, wkm: "hpke-x25519", files: [] };
    expect(() => h.ingest({ sealed, id: "email$messages_x" })).toThrow(/content in clear/);
    expect(() => h.ingest({ sealed: { ...sealed, wkm: "scope-aes-gcm" }, subject: "", text: "", id: "x" })).toThrow(/zero-access/);
    // Review of PR 8 (N3): an attachment placeholder with a name or its real type in clear is content too.
    const att = (filename: string, contentType: string, extra: Record<string, unknown> = {}) => ({ sealed: { ...sealed, files: ["_storage_a"] }, subject: "", text: "", id: "email$messages_y", attachments: [{ filename, contentType, file: "_storage_a", size: 10, ...extra }] });
    const SEALED_TYPE = "application/vnd.ember.e2ee-file";
    expect(() => h.ingest(att("contrato-sigiloso.pdf", SEALED_TYPE))).toThrow(/name, type, Content-ID or inline flag in clear/);
    expect(() => h.ingest(att("", "application/pdf"))).toThrow(/name, type, Content-ID or inline flag in clear/);
    // Second fix round: a Content-ID (what the HTML embeds as cid:) or the inline flag is content in clear too.
    expect(() => h.ingest(att("", SEALED_TYPE, { contentId: "logo-do-banco@acme" }))).toThrow(/Content-ID or inline flag in clear/);
    expect(() => h.ingest(att("", SEALED_TYPE, { inline: true }))).toThrow(/Content-ID or inline flag in clear/);
    expect(() => h.ingest(att("", SEALED_TYPE, { inline: false }))).toThrow(/Content-ID or inline flag in clear/);
  });
});

// #292: a sealed message's id is chosen before sealing (the AAD binds it), and compact storage keeps one document per µs
// of a table: ids of messages sealed in one millisecond must never share a µs, and a µs another isolate took first is
// sealed again under a fresh id (never lost). The harness clock stands still, so every delivery here is in one ms.
describe("zero-access inbound ids in one millisecond (#292)", () => {
  const all = (h: H) => threads(h).flatMap((t) => h.query("@email/lib:thread", { threadId: t._id }).messages as any[]);
  const opens = async (m: any, secretKey: Uint8Array) => (await openInboundMessage(m, { key: { wkm: "hpke-x25519", secretKey }, scope: "mailbox:support" })).subject;

  test("N messages delivered concurrently to one shard in one millisecond: all stored, each opens under its own id", async () => {
    const { h, keys, store } = zeroHarness();
    setEmailZeroAccess(zeroAccessInbound());
    const N = 8;
    const out = await Promise.allSettled(Array.from({ length: N }, () => deliver(h, store)));
    expect(out.map((r) => (r.status === "fulfilled" ? r.value : `threw: ${(r.reason as Error).message}`))).toEqual(Array(N).fill(null));
    const ms = all(h).filter((m) => m.direction === "inbound");
    expect(ms).toHaveLength(N);
    expect(new Set(ms.map((m) => m._id)).size).toBe(N);
    expect(new Set(ms.map((m) => idMicros(m._id))).size).toBe(N);
    // Every id is of the delivery's millisecond (the clock stood still) or a later one when the µs ran past 999 (the
    // sequence is the isolate's, shared by this file's tests), within the engine's skew; every envelope opens under it.
    for (const m of ms) {
      const ahead = idMicros(m._id)! / 1000 - h.now();
      expect(ahead).toBeGreaterThanOrEqual(0);
      expect(ahead).toBeLessThan(MAX_ID_SKEW_MS);
    }
    for (const m of ms) expect(await opens(m, keys.secretKey)).toBe(SECRET);
  });

  test("a µs another isolate took first: sealed again under a fresh id, same files, nothing lost or orphaned", async () => {
    const { h, keys, blobs, store } = zeroHarness();
    const real = zeroAccessInbound();
    const docs: string[] = [];
    let sealerCalls = 0;
    let raced = false;
    // Another isolate delivers a message into the very µs this one picked, between the seal and the insert.
    setEmailZeroAccess(async (o) => {
      sealerCalls++;
      docs.push(o.doc.docId);
      const sealedOut = await real(o);
      const out = { ...sealedOut, reseal: (d: typeof o.doc) => (docs.push(d.docId), sealedOut.reseal!(d)) };
      if (!raced) {
        raced = true;
        const micros = idMicros(o.doc.docId)!;
        const other = makeIdMicros(o.doc.table, micros, Math.random);
        const theirs = await real({ ...o, doc: { ...o.doc, docId: other } });
        h.ingest({ sealed: theirs.sealed, subject: "", text: "", attachments: theirs.attachments, raw: theirs.raw, id: other, messageId: "other-isolate@x.test" });
      }
      return out;
    });
    expect(await deliver(h, store)).toBeNull();
    const ms = all(h).filter((m) => m.direction === "inbound");
    expect(ms).toHaveLength(2);
    const mine = ms.find((m) => m.messageIdHeader !== "other-isolate@x.test")!;
    // Sealed under the taken id, then again under a fresh one (another µs: never one this isolate handed out), the
    // stored id; the files once.
    expect(sealerCalls).toBe(1);
    expect(docs).toHaveLength(2);
    expect(idMicros(docs.at(-1)!)).not.toBe(idMicros(docs[0]!));
    expect(mine._id).toBe(docs.at(-1));
    expect(await opens(mine, keys.secretKey)).toBe(SECRET);
    // The envelope was sealed again, not the files: each file stored once, every one referenced.
    expect(blobs.size).toBe(4);
    const refs = h.driver.exec(`SELECT refcount FROM _files`).rows.map((r) => Number(r.refcount));
    expect(refs).toEqual(Array(4).fill(1));
  });

  test("a sealer without reseal: the whole message sealed again; the first attempt's files left unreferenced", async () => {
    const { h, keys, blobs, store } = zeroHarness();
    const real = zeroAccessInbound();
    const docs: string[] = [];
    let raced = false;
    setEmailZeroAccess(async (o) => {
      docs.push(o.doc.docId);
      const { reseal: _drop, ...out } = await real(o);
      if (!raced) {
        raced = true;
        const other = makeIdMicros(o.doc.table, idMicros(o.doc.docId)!, Math.random);
        const theirs = await real({ ...o, doc: { ...o.doc, docId: other } });
        h.ingest({ sealed: theirs.sealed, subject: "", text: "", attachments: theirs.attachments, raw: theirs.raw, id: other, messageId: "other-isolate@x.test" });
      }
      return out;
    });
    expect(await deliver(h, store)).toBeNull();
    const ms = all(h).filter((m) => m.direction === "inbound");
    expect(ms).toHaveLength(2);
    const mine = ms.find((m) => m.messageIdHeader !== "other-isolate@x.test")!;
    expect(docs).toHaveLength(2);
    expect(mine._id).toBe(docs.at(-1));
    expect(await opens(mine, keys.secretKey)).toBe(SECRET);
    // Every attempt stored its two files (and the rival two); only the last attempt's are referenced (the files GC
    // takes the others).
    expect(blobs.size).toBe(2 * docs.length + 2);
    const refs = h.driver.exec(`SELECT refcount FROM _files ORDER BY refcount`).rows.map((r) => Number(r.refcount));
    expect(refs).toEqual([...Array(2 * docs.length - 2).fill(0), 1, 1, 1, 1]);
  });

  test("bounded: every fresh µs taken too → five offers, then the engine's DocumentExists out of email() (no loop)", async () => {
    const { h, store } = zeroHarness();
    const real = zeroAccessInbound();
    const offered: string[] = [];
    let rival = 0;
    // A rival takes the µs of every id this delivery is sealed under, before its insert.
    const take = async (o: Parameters<ReturnType<typeof zeroAccessInbound>>[0], docId: string) => {
      offered.push(docId);
      const other = makeIdMicros(o.doc.table, idMicros(docId)!, Math.random);
      const theirs = await real({ ...o, doc: { ...o.doc, docId: other } });
      // A fresh µs is never one this isolate handed out in that millisecond, so each rival's slot is free.
      h.ingest({ sealed: theirs.sealed, subject: "", text: "", attachments: theirs.attachments, raw: theirs.raw, id: other, messageId: `rival-${rival++}@x.test` });
    };
    setEmailZeroAccess(async (o) => {
      const out = await real(o);
      await take(o, o.doc.docId);
      return { ...out, reseal: async (d: typeof o.doc) => (await take(o, d.docId), out.reseal!(d)) };
    });
    await expect(deliver(h, store)).rejects.toMatchObject({ code: "DocumentExists", data: { slot: true } });
    expect(offered).toHaveLength(5);
    // Only the rivals were stored.
    expect(all(h).filter((m) => m.direction === "inbound").every((m) => m.messageIdHeader.startsWith("rival-"))).toBe(true);
  });

  test("a fresh µs is never one the isolate's sequence hands out next: the next message of that millisecond lands at once", async () => {
    const { h, keys, store } = zeroHarness();
    h.advance(10_000); // a millisecond no earlier test of this file gave ids in (the sequence is the isolate's)
    const real = zeroAccessInbound();
    const sealedUnder: string[][] = [];
    let raced = false;
    setEmailZeroAccess(async (o) => {
      const mine = [o.doc.docId];
      sealedUnder.push(mine);
      const out = await real(o);
      if (!raced) {
        raced = true;
        const other = makeIdMicros(o.doc.table, idMicros(o.doc.docId)!, Math.random);
        const theirs = await real({ ...o, doc: { ...o.doc, docId: other } });
        h.ingest({ sealed: theirs.sealed, subject: "", text: "", attachments: theirs.attachments, raw: theirs.raw, id: other, messageId: "other-isolate@x.test" });
      }
      return { ...out, reseal: (d: typeof o.doc) => (mine.push(d.docId), out.reseal!(d)) };
    });
    // The µs draws (`1 + r % 999`): 10 starts the sequence, 11 is the fresh one after the race, 100 is spare. Only the
    // id picker draws into a one-element Uint16Array; every other draw (the sealing's) goes to the real source.
    const draws = [9, 10, 99];
    const original = crypto.getRandomValues.bind(crypto);
    const spy = vi.spyOn(crypto, "getRandomValues").mockImplementation(((a: ArrayBufferView) => {
      if (a instanceof Uint16Array && a.length === 1 && draws.length) {
        a[0] = draws.shift()!;
        return a;
      }
      return original(a as Uint8Array<ArrayBuffer>);
    }) as typeof crypto.getRandomValues);
    try {
      expect(await deliver(h, store)).toBeNull();
      expect(await deliver(h, store)).toBeNull();
    } finally {
      spy.mockRestore();
    }
    // The first: µs 10 (taken by the rival), then the fresh 11. The second: the sequence's next free µs, 12, sealed
    // once (a sequence that ignored the fresh 11 would offer it, meet the first message there and seal again).
    expect(sealedUnder.map((ids) => ids.map((id) => idMicros(id)! % 1000))).toEqual([[10, 11], [12]]);
    const ms = all(h).filter((m) => m.direction === "inbound" && m.messageIdHeader !== "other-isolate@x.test");
    expect(ms.map((m) => m._id).sort()).toEqual([sealedUnder[0]![1]!, sealedUnder[1]![0]!].sort());
    for (const m of ms) expect(await opens(m, keys.secretKey)).toBe(SECRET);
  });

  test("a plaintext message and a sealed one in the same millisecond both land (µs 0 is the engine's)", async () => {
    const { h, keys, store } = zeroHarness();
    setEmailZeroAccess(zeroAccessInbound());
    h.ingest({ subject: "plain", messageId: "plain@x.test" });
    // An engine-generated id (a message stored in clear, outbound or inbound) of a new ms takes its µs 0: here one
    // that joins the existing conversation (no thread insert before it in that ms).
    h.advance(1);
    const joined = h.ingest({ subject: "plain", messageId: "plain2@x.test" });
    expect(joined.newThread).toBe(false);
    expect(idMicros(joined.messageId)).toBe(h.now() * 1000);
    expect(await deliver(h, store)).toBeNull();
    h.ingest({ subject: "plain", messageId: "plain3@x.test" });
    const ms = all(h).filter((m) => m.direction === "inbound");
    expect(ms).toHaveLength(4);
    expect(new Set(ms.map((m) => idMicros(m._id))).size).toBe(4);
    const sealed = ms.find((m) => m.sealed)!;
    expect(await opens(sealed, keys.secretKey)).toBe(SECRET);
  });
});

describe("secureLinkEmail", () => {
  test("puts the #k= link in the body and refuses a link without a password unless told", () => {
    const url = "https://app.acme.test/s/g_1#k=abcDEF_-123";
    const withPassword = { target: { kind: "link" as const, linkId: "g_1", scrypt: "scrypt$1$N=65536$r=8$p=1$c2FsdA" } };
    const r = secureLinkEmail({ url, grant: withPassword, sender: "Ana" });
    expect(r.text).toContain(url);
    expect(r.html).toContain('href="https://app.acme.test/s/g_1#k=abcDEF_-123"');
    expect(r.text).toContain("password");
    expect(() => secureLinkEmail({ url, passwordProtected: false })).toThrow(/readable by the server/);
    expect(secureLinkEmail({ url, passwordProtected: false, allowWithoutPassword: true }).text).toContain(url);
    expect(() => secureLinkEmail({ url: "https://app.acme.test/s?k=abc", grant: withPassword })).toThrow(/fragment/);
  });

  // Security review of PR 8 (S8): the password is checked on the grant, never taken on the caller's word.
  test("passwordProtected is checked against the link grant; generateLinkPassword gives 80 bits", () => {
    const url = "https://app.acme.test/s/g_1#k=abcDEF_-123";
    expect(() => secureLinkEmail({ url, passwordProtected: true })).toThrow(/needs the link's grant/);
    expect(() => secureLinkEmail({ url, passwordProtected: true, grant: { target: { kind: "link", linkId: "g_1" } } })).toThrow(/no password/);
    expect(() => secureLinkEmail({ url, grant: { target: { kind: "link", linkId: "g_1" } } })).toThrow(/readable by the server/);
    expect(() => secureLinkEmail({ url, grant: { target: { kind: "scope", scope: "org:acme", epoch: 1 } } })).toThrow(/not a link grant/);
    const pw = generateLinkPassword();
    expect(pw).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    expect(new Set(Array.from({ length: 50 }, generateLinkPassword)).size).toBe(50);
  });
});
