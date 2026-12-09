/**
 * The grant's body `b` (docs/design/get-session-worker.md §1.2, §1.3; #217 Q12): the session and user rows of the
 * answer that issued the grant, which the Worker answers `/get-session` with and creates `session_data` from. Sealed by
 * the Auth DO, opened by the Worker: base64url of `salt ‖ AES-256-GCM(Kb', nonce 0¹², deflate-raw(JSON), AAD)` with
 * `Kb' = HKDF-SHA256(Kb, salt, "ember/refresh-body/v1")`, one key per body (no nonce budget to track), and the AAD
 * `"eb1." + sid + "." + th` binding it to the session and token the grant names. WebCrypto and compression streams
 * only: no Better Auth, so the lazy Worker opens it.
 */
import type { SessionData } from "./cookie.ts";
import { b64url, fromB64url } from "./wire.ts";

/**
 * The output schema's version folded into a claims version (`~b<bv>`, G11), with the Auth DO's epoch when it has one
 * (`.<epoch>`, D-70: Q12 back on retires the bodies from before it was off): `bv` is 22 base64url characters.
 */
const BODY_VERSION = /~b[A-Za-z0-9_-]{22}(?:\.[1-9]\d*)?$/;
/** Whether claims version `cv` carries `~b<bv>`: Q12 on at the Auth DO that recorded it. */
export const hasBodyVersion = (cv: string): boolean => BODY_VERSION.test(cv);
/** `cv` without its `~b<bv>[.<epoch>]`. */
export const withoutBodyVersion = (cv: string): string => cv.replace(BODY_VERSION, "");

/**
 * `k`: `"cc"`, the content of the `session_data` the answer set (`s` and `u` as `setCookieCache` filtered them, `v`
 * its version, `h` the session fields the body drops); `"out"`, the session Better Auth answered with (no
 * `session_data`: the cookie cache off, or a `dont_remember` request). `s.token` is always `""` (its key kept in place).
 */
export interface GrantBody {
  k: "cc" | "out";
  s: Record<string, unknown>;
  u: Record<string, unknown>;
  h: string[];
  v?: unknown;
}

/** `b` is refused when it inflates past this (it never should: the grant's MAC covers it). */
export const MAX_BODY_BYTES = 65_536;
const SALT_BYTES = 16;
const INFO = new TextEncoder().encode("ember/refresh-body/v1");
const NONCE = new Uint8Array(12);
const utf8 = new TextEncoder();

const aad = (sid: string, th: string) => utf8.encode(`eb1.${sid}.${th}`);
const keyOf = (kb: CryptoKey, salt: Uint8Array<ArrayBuffer>, use: "encrypt" | "decrypt") =>
  crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: INFO }, kb, { name: "AES-GCM", length: 256 }, false, [use]);

/** `bytes` through a compression stream; null past `cap` output bytes. */
async function pipe(bytes: Uint8Array<ArrayBuffer>, t: CompressionStream | DecompressionStream, cap = Infinity): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = new Blob([bytes]).stream().pipeThrough(t).getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > cap) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Seals `body` for the grant of session `sid` whose token hashes to `th`. */
export async function sealBody(kb: CryptoKey, ids: { sid: string; th: string }, body: GrantBody): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const plain = (await pipe(new Uint8Array(utf8.encode(JSON.stringify(body))), new CompressionStream("deflate-raw")))!;
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: NONCE, additionalData: aad(ids.sid, ids.th) }, await keyOf(kb, salt, "encrypt"), plain));
  const out = new Uint8Array(SALT_BYTES + ct.length);
  out.set(salt);
  out.set(ct, SALT_BYTES);
  return b64url(out);
}

/** The body `b` holds, or null: it does not decrypt under `Kb` for these ids, inflate within the cap, or parse. */
export async function openBody(kb: CryptoKey, ids: { sid: string; th: string }, b: string): Promise<GrantBody | null> {
  const raw = fromB64url(b);
  if (!raw || raw.length <= SALT_BYTES + 16) return null;
  try {
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: NONCE, additionalData: aad(ids.sid, ids.th) }, await keyOf(kb, raw.slice(0, SALT_BYTES), "decrypt"), raw.slice(SALT_BYTES)));
    const json = await pipe(plain, new DecompressionStream("deflate-raw"), MAX_BODY_BYTES);
    if (!json) return null;
    const v: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(json));
    if (!isObj(v) || (v.k !== "cc" && v.k !== "out") || !isObj(v.s) || !isObj(v.u) || !Array.isArray(v.h) || !v.h.every((x) => typeof x === "string")) return null;
    return v as unknown as GrantBody;
  } catch {
    return null;
  }
}

/** `s` with the token in its place (and without the names of `drop`), keys in their order. */
function sessionWith(s: Record<string, unknown>, token: string, drop: readonly string[] = []): Record<string, unknown> {
  // `Object.fromEntries`, not assignment: a column named `__proto__` stays a column.
  return Object.fromEntries(Object.entries(s).filter(([k]) => !drop.includes(k)).map(([k, v]) => [k, k === "token" ? token : v]));
}

/** `/get-session`'s body for the request's `token`, as Better Auth's DB path answers it (§1.3): `{ session, user }`. */
export function sessionAnswerOf(b: GrantBody, token: string): string {
  return JSON.stringify({ session: sessionWith(b.s, token, b.h), user: b.u });
}

/** The `session_data` content a `"cc"` body creates (§1.3): the one the DO set with this grant, so it digests to `cd`. */
export function cacheContentOf(b: GrantBody, token: string): SessionData {
  return { session: sessionWith(b.s, token), user: b.u, updatedAt: 0, version: b.v };
}

/** The `session` and `user` with the token blanked, as plain JSON (dates as ISO strings). */
function blank(v: { session: unknown; user: unknown }): { s: Record<string, unknown>; u: Record<string, unknown> } | null {
  const j = JSON.parse(JSON.stringify({ session: v.session, user: v.user })) as { session: unknown; user: unknown };
  if (!isObj(j.session) || !isObj(j.user)) return null;
  return { s: "token" in j.session ? sessionWith(j.session, "") : j.session, u: j.user };
}

/**
 * The DO's body for an answer (§1.2): from the `session_data` content it set (`"cc"`; `hidden` holds the session fields
 * the body drops, every `returned: false` field of the output schema), else from the session it answered with
 * (`"out"`). Null when either is not a plain session and user.
 */
export function bodyOf(src: { content: SessionData; hidden: ReadonlySet<string> } | { out: { session: unknown; user: unknown } }): GrantBody | null {
  if ("content" in src) {
    const r = blank(src.content);
    if (!r) return null;
    const h = Object.keys(r.s).filter((k) => src.hidden.has(k));
    return { k: "cc", s: r.s, u: r.u, h, ...(src.content.version !== undefined ? { v: src.content.version } : {}) };
  }
  const r = blank(src.out);
  return r ? { k: "out", s: r.s, u: r.u, h: [] } : null;
}
