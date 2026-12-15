/**
 * `@freecorps/ember-email/e2ee`: E2EE for the email component (docs/design/e2ee.md §9.2 `email`, PR 8). A separate entry
 * point: an app that does not use it never loads `@freecorps/ember-e2ee` (an optional peer dependency).
 *
 * ## Zero-access inbound (`zeroAccessInbound`)
 * Mail from the internet arrives in clear (SMTP): the Worker sees it for the milliseconds it takes to parse it. With
 * `config.zeroAccess.key` (an app query answering the mailbox's scope public key, or null) and this sealer registered
 * (`setEmailZeroAccess(zeroAccessInbound())` in the Worker's entry), the `email()` hook, before anything is stored:
 * - seals the raw `.eml` and every attachment as encrypted files (`@freecorps/ember-e2ee/files`, a fresh File DEK each);
 * - seals subject, text, HTML and the file references (keys included) into ONE envelope to the scope's PUBLIC key
 *   (`sealToPublicKey`, `hpke-x25519` / `hpke-x25519-mlkem768`), bound to the message's real id, shard and table;
 * - stores the message with that envelope in `sealed`, the content fields empty (`subject`, `text`, `snippet`,
 *   `searchText`: the server's full-text index gets nothing), and placeholders for the files (their ids, for the
 *   refcount; `filename` empty, the sealed content type).
 * The server can never read it back (it has no private key). What stays in clear, as routing metadata: the addresses
 * (from, to, cc, the thread's contact), the Message-ID / In-Reply-To / References, the authentication results, the
 * sizes and times. Threading by subject is off for sealed messages (a subject key would leak the subject). The
 * `onScreen` hook, if any, still sees the message in clear at ingress (it runs before sealing): leave it unset for a
 * strictly zero-access mailbox.
 *
 * Provenance: a sealed inbound message is `hpke-*`, so it is NEVER content a member wrote (anyone with the public key,
 * the server included, can seal one): `openInboundMessage` opens only `hpke-*` and says `provenance: "zero-access"`.
 *
 * ## External links (`secureLinkEmail`)
 * Sending to someone outside the system: the body is a link to the app with the item's key in the fragment (`#k=`,
 * a link grant of `@freecorps/ember-e2ee/grants`). The email itself goes through the server (Email Service), so the
 * server sees that link, fragment included: only a link PASSWORD (shared through another channel) keeps the server
 * from opening it. `secureLinkEmail` refuses a link without one unless `allowWithoutPassword: true`.
 */
import type { FileId } from "@freecorps/ember-server";
import type { E2eeEnvelope, E2eeKeyResolver, E2eeOpenKey } from "@freecorps/ember-e2ee";
import { openEnvelope } from "@freecorps/ember-e2ee";
import { E2EE_FILE_CONTENT_TYPE, fileRef, openFileBytes, sealFileBytes, type E2eeFileRef } from "@freecorps/ember-e2ee/files";
import { parseGrant, type GrantBody, type SignedGrant } from "@freecorps/ember-e2ee/grants";
import { sealToPublicKey, type E2eePublicWkm } from "@freecorps/ember-e2ee/seal";
import { escapeHtml } from "./template.ts";

/** The scope public key a mailbox seals to (from the e2ee component's `scopes`, as the app's key query reads it). */
export type ZeroAccessKey = { scope: string; epoch: number; wkm: E2eePublicWkm; publicKey: Uint8Array };

/** What the sealer gets: the parsed message, in clear, in the Worker only. */
export type ZeroAccessContent = {
  subject: string;
  text: string;
  html?: string;
  attachments: Array<{ filename: string; contentType: string; content: Uint8Array; contentId?: string; inline?: boolean }>;
  raw?: Uint8Array;
};

/** A sealed attachment inside the envelope. */
export type SealedAttachment = { filename: string; contentType: string; size: number; contentId?: string; inline?: boolean; file: E2eeFileRef };

/** The envelope's fields once opened. */
export type OpenedInbound = { subject: string; text: string; html?: string; attachments: SealedAttachment[]; raw?: E2eeFileRef };

export type SealedInbound = {
  sealed: E2eeEnvelope;
  /** What the message row holds in clear for each file: the id (refcount), no name, the sealed type and size. */
  attachments: Array<{ filename: string; contentType: string; file: FileId; size: number }>;
  raw?: FileId;
  /**
   * The same content and files sealed again into a new envelope bound to another id (#292: the component chose an id
   * whose µs another message took first; the AAD binds the id, so it is a new envelope, never the old one relabelled).
   * `zeroAccessInbound()` always gives it; a custom sealer without it is called again in full.
   */
  reseal?: (doc: { shard: string; table: string; docId: string }) => Promise<E2eeEnvelope>;
};

export type ZeroAccessSealer = (o: {
  doc: { shard: string; table: string; docId: string };
  key: ZeroAccessKey;
  content: ZeroAccessContent;
  /** Stores bytes as a file of the component's shard (`ctx.storage.store`), returning its id. */
  store: (bytes: Uint8Array, contentType: string) => Promise<FileId>;
}) => Promise<SealedInbound>;

/** The sealer to register with `setEmailZeroAccess` (from `@freecorps/ember-email`). */
export function zeroAccessInbound(): ZeroAccessSealer {
  return async ({ doc, key, content, store }) => {
    const sealFile = async (bytes: Uint8Array) => {
      const s = await sealFileBytes(bytes);
      const id = await store(s.sealed, E2EE_FILE_CONTENT_TYPE);
      return { id, ref: fileRef(s.file, { storageId: id, sha256: s.sha256 }), sealedSize: s.sealed.length };
    };
    const [raw, ...files] = await Promise.all([content.raw ? sealFile(content.raw) : Promise.resolve(undefined), ...content.attachments.map((a) => sealFile(a.content))]);
    const attachments: SealedAttachment[] = content.attachments.map((a, i) => ({
      filename: a.filename,
      contentType: a.contentType,
      size: a.content.length,
      ...(a.contentId ? { contentId: a.contentId } : {}),
      ...(a.inline ? { inline: true } : {}),
      file: files[i]!.ref,
    }));
    const fields: Record<string, unknown> = { subject: content.subject, text: content.text, attachments, ...(content.html !== undefined ? { html: content.html } : {}), ...(raw ? { raw: raw.ref } : {}) };
    const seal = (d: { shard: string; table: string; docId: string }) =>
      sealToPublicKey({
        doc: d,
        scope: key.scope,
        epoch: key.epoch,
        wkm: key.wkm,
        publicKey: key.publicKey,
        fields,
        files: [...(raw ? [raw.id] : []), ...files.map((f) => f!.id)],
      });
    return {
      sealed: await seal(doc),
      reseal: seal,
      attachments: files.map((f) => ({ filename: "", contentType: E2EE_FILE_CONTENT_TYPE, file: f!.id as FileId, size: f!.sealedSize })),
      ...(raw ? { raw: raw.id as FileId } : {}),
    };
  };
}

/**
 * Opens a sealed inbound message on a client holding the scope's private key. `table` is the component's physical
 * messages table (`<install>$messages`, `email$messages` by default), `shard` the component's shard (`global:main` by
 * default), `scope` the one this client expects for the mailbox (from its own context, never from the envelope).
 * Refuses an envelope whose `files` are not the message's file ids. Only `hpke-*` opens: inbound mail is zero-access.
 */
export async function openInboundMessage(
  message: { _id: string; sealed?: unknown; raw?: string; attachments?: ReadonlyArray<{ file: string }> },
  o: { key: E2eeOpenKey | E2eeKeyResolver; scope: string; shard?: string; table?: string },
): Promise<OpenedInbound & { provenance: "zero-access" }> {
  const opened = await openEnvelope({
    doc: { shard: o.shard ?? "global:main", table: o.table ?? "email$messages", docId: message._id },
    envelope: message.sealed,
    key: o.key,
    expect: { scope: o.scope, wkm: ["hpke-x25519", "hpke-x25519-mlkem768"] },
  });
  const ids = [...(message.raw ? [message.raw] : []), ...(message.attachments ?? []).map((a) => a.file)].sort();
  const bound = [...opened.files].sort();
  if (ids.length !== bound.length || ids.some((x, i) => x !== bound[i])) throw new Error("email e2ee: the message's files are not the sealed ones");
  return { ...(opened.fields as unknown as OpenedInbound), provenance: "zero-access" };
}

/** Opens one sealed attachment (or the raw `.eml`) from its bytes (`openFileBytes`). */
export const openInboundFile = (sealed: Uint8Array, ref: E2eeFileRef): Promise<Uint8Array> => openFileBytes(sealed, ref);

/** Crockford base32 (no I, L, O, U): what `generateLinkPassword` draws from. */
const PASSWORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * A link password to share out of band (by phone, in person, another channel): 16 characters of Crockford base32
 * (80 bits) in groups of 4, `XXXX-XXXX-XXXX-XXXX`. Use it, not one a person makes up: the server that sends the email
 * holds the `#k=` key AND the grant's scrypt parameters, so it can guess the password offline; scrypt (64 MiB) slows each
 * guess, it does not make a short or common password safe. At least 60 bits; this gives 80.
 */
export function generateLinkPassword(): string {
  const b = globalThis.crypto.getRandomValues(new Uint8Array(16));
  let out = "";
  for (let i = 0; i < 16; i++) out += (i && i % 4 === 0 ? "-" : "") + PASSWORD_ALPHABET[b[i]! & 31];
  return out;
}

/**
 * The text and HTML of an email that carries an encrypted item as a link (`#k=…`) instead of its content: what
 * `Email.send` / `lib:send` gets as `text` / `html`. The server sending it sees the link, so the link must have a
 * password: pass the link's `grant` (the `SignedGrant` of `createLinkGrant`, or its parsed body) and it is checked to
 * hold one (`target.scrypt`); `passwordProtected: true` without the grant is refused (a claim nobody checks). Make the
 * password with `generateLinkPassword()` (80 bits) and share it out of band: the server can guess a weak one offline.
 * `allowWithoutPassword: true` accepts that the server can open the item.
 */
export function secureLinkEmail(o: {
  url: string;
  grant?: SignedGrant | Pick<GrantBody, "target">;
  passwordProtected?: boolean;
  allowWithoutPassword?: boolean;
  sender?: string;
  note?: string;
  expiresAt?: number;
}): { text: string; html: string } {
  if (!/^https:\/\/[^\s#]+#k=[A-Za-z0-9_-]+$/.test(o.url)) throw new Error("email e2ee: url must be an https link with its key in the fragment (#k=…)");
  const target = o.grant === undefined ? undefined : "body" in o.grant && o.grant.body instanceof Uint8Array ? parseGrant(o.grant as SignedGrant).target : (o.grant as Pick<GrantBody, "target">).target;
  if (target !== undefined && target.kind !== "link") throw new Error("email e2ee: grant is not a link grant");
  const hasPassword = target?.kind === "link" && typeof target.scrypt === "string";
  if (o.passwordProtected === true && target === undefined) throw new Error("email e2ee: passwordProtected needs the link's grant (grant) to check that it has a password");
  if (o.passwordProtected === true && !hasPassword) throw new Error("email e2ee: the link grant has no password (target.scrypt)");
  if (!hasPassword && o.allowWithoutPassword !== true) throw new Error("email e2ee: a link without a password is readable by the server that sends it; set a link password or allowWithoutPassword: true");
  const who = o.sender ? `${o.sender} sent you an encrypted message.` : "You have an encrypted message.";
  const until = o.expiresAt ? ` The link expires on ${new Date(o.expiresAt).toUTCString()}.` : "";
  const pw = hasPassword ? " You need the password the sender gave you separately." : "";
  const note = o.note ? `\n\n${o.note}` : "";
  const text = `${who}${note}\n\nOpen it here:\n${o.url}\n${pw}${until}`.trim();
  const html = `<p>${escapeHtml(who)}</p>${o.note ? `<p>${escapeHtml(o.note)}</p>` : ""}<p><a href="${escapeHtml(o.url)}">Open the encrypted message</a></p><p>${escapeHtml(`${pw}${until}`.trim())}</p>`;
  return { text, html };
}
