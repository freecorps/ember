// Zero-access inbound (PR 8, docs/design/e2ee.md §9.2 `email`): the component's email() hook on the real engine seals
// the message to the mailbox scope's PUBLIC key before anything is stored. Nothing of the content reaches the
// database, the full-text index, the files or the onInbound hook; a client with the private key opens it (provenance
// "zero-access", never "member"); without the sealer the message is refused, never stored in clear. Plus the `#k=`
// link email helper.
import { createFunctionHandle } from "@freecorps/ember-server";
import { generateHpkeKeyPair, HPKE_CLASSIC } from "@freecorps/ember-e2ee/crypto";
import { afterEach, describe, expect, test } from "vitest";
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
      const wrong = [{}, { error: "not found" }, { ...good, publicKey: undefined }, { ...good, publicKey: "AAAA" }, { ...good, scope: "" }, { ...good, epoch: "1" }, { ...good, epoch: -1 }, { ...good, wkm: "scope-aes-gcm" }, { ...good, publicKey: new Uint8Array(0) }];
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
