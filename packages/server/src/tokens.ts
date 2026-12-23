// Routable tokens (docs/design/routing.md §2, #248): a string the app hands out (an invitation, an OAuth `state`, a share
// link) that names its shard, so a request with no session finds the shard with no directory. The shard's name is
// encrypted, and everything is authenticated. A valid token proves only that this deployment minted it for this purpose:
// the row that holds its `hash` decides access (T1).
//
// Synchronous and in pure JS on purpose, both ways: `mint` runs inside a mutation (D6), where WebCrypto's async calls cannot,
// and one implementation is one format. sha256.ts has no table and no branch on its input. test/tokens.test.ts pins the
// format with fixed vectors: never change it under the `et1_` prefix.

import { wellFormed } from "./directory.ts";
import { EmberError } from "./errors.ts";
import { sha256 } from "./sha256.ts";
import { base64, hmacSha256 } from "./sigv4.ts";

export const TOKEN_PREFIX = "et1_";
/** The least bytes a token secret has: a token lets whoever holds it guess the secret offline. */
export const MIN_TOKEN_SECRET_BYTES = 32;

const NEVER = 0xffffffff;
const NONCE = 16;
const TAG = 16;
const HEAD = 2 + 4 + NONCE;
const BLOCK = 32;
/** The longest shard name (`isValidShardName`): a kind of 64 characters, `:`, and 190 UTF-16 units of at most 3 bytes. */
const MAX_NAME_BYTES = 635;
const MAX_BYTES = HEAD + Math.ceil((2 + MAX_NAME_BYTES) / BLOCK) * BLOCK + TAG;
const MAX_CHARS = TOKEN_PREFIX.length + Math.ceil((MAX_BYTES * 4) / 3);
/** The highest generation that fits in a token (`_R<n>`). */
export const MAX_TOKEN_GENERATION = 0xffff;
/** The longest `purpose` and `bind`, in bytes. */
const MAX_TEXT_BYTES = 256;

const enc = new TextEncoder();
/** Strict: invalid bytes throw, and a byte order mark is a character like any other. (Made on use: not in every client's runtime.) */
const decode = (b: Uint8Array): string => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);

/** What `ctx.tokens.mint` takes. */
export interface TokenMintOptions {
  /** What the token is for (`"invite"`). `verify` must name the same; the token does not show it. */
  purpose: string;
  /** How long it is valid (at least 1), or `"never"`: then only its row can end it. */
  ttlMs: number | "never";
  /**
   * A value that `verify` must be given again: a cookie set for this flow (OAuth's `state`), a user's id. At most 256 bytes.
   * Present but `undefined` throws, so that a missing cookie never makes an unbound token.
   */
  bind?: string;
}

export interface MintedToken {
  /** The string to hand out. Never store it. */
  token: string;
  /** What the row stores and is looked up by (`tokenHash(token)`). */
  hash: string;
  /** When it stops being valid (ms), or `null` for `"never"`. */
  expiresAt: number | null;
}

/** What `ctx.tokens.verify` takes. */
export interface TokenVerifyOptions {
  purpose: string;
  /** The shard kinds the caller expects: a token minted in a shard of another kind is `invalid`. */
  kind: string | readonly string[];
  /** The `bind` it was minted with. Anything that is not that string, `undefined` included, is `invalid`. */
  bind?: string | null | undefined;
}

/**
 * `invalid`: not a token of this deployment, purpose, `bind` and kind (which one is not said). `expired`: a token of this
 * deployment, purpose and `bind` whose time is over; the kind of its shard is not looked at.
 */
export type VerifiedToken = { ok: true; shard: string; hash: string; expiresAt: number | null } | { ok: false; reason: "invalid" | "expired" };

/** `ctx.tokens` of a mutation: the token routes to the shard that mints it. */
export interface TokenMinter {
  /** Mints a token that names this shard. Store its `hash` in a row, never the token. */
  mint(options: TokenMintOptions): MintedToken;
}

/** `ctx.tokens` of an action. An HTTP action has no shard of its own: its `mint` throws, and so does that of the actions it runs. */
export interface ActionTokens extends TokenMinter {
  /**
   * Checks a token and reads its shard, with no request of any kind. It proves only that this deployment minted it: ask the
   * row with that `hash`, in that shard, for the rest. `token` may be anything a request holds (`null`, a file).
   */
  verify(token: unknown, options: TokenVerifyOptions): Promise<VerifiedToken>;
}

// ------------------------------------------------------------------------------------------------ keys

interface Subkeys {
  enc: Uint8Array;
  mac: Uint8Array;
}

/** The secrets by generation, checked. `newest` signs, and each one checks what it signed. */
export interface TokenKeys {
  readonly newest: number;
  readonly secrets: ReadonlyMap<number, string>;
}

/**
 * The keys of `EMBER_TOKEN_SECRET[_R<n>]`, as `[generation, secret]`. Throws `TokenSecretMissing` without one, or when the
 * newest is too short, or for a generation that does not fit in a token. An older one that is too short verifies nothing.
 */
export function tokenKeys(generations: Iterable<readonly [number, string]>): TokenKeys {
  const secrets = new Map<number, string>();
  let newest = -1;
  for (const [gen, secret] of generations) {
    if (!Number.isInteger(gen) || gen < 0 || gen > MAX_TOKEN_GENERATION) throw new EmberError("TokenSecretMissing", `ctx.tokens: generation ${gen} of EMBER_TOKEN_SECRET does not fit in a token (0 to ${MAX_TOKEN_GENERATION})`);
    newest = Math.max(newest, gen);
    if (enc.encode(secret).length >= MIN_TOKEN_SECRET_BYTES) secrets.set(gen, secret);
  }
  if (!secrets.has(newest)) {
    const why = newest < 0 ? "EMBER_TOKEN_SECRET is not set" : `the newest EMBER_TOKEN_SECRET (generation ${newest}) is shorter than ${MIN_TOKEN_SECRET_BYTES} bytes`;
    throw new EmberError("TokenSecretMissing", `ctx.tokens: ${why}: set it to at least ${MIN_TOKEN_SECRET_BYTES} random bytes`);
  }
  return { newest, secrets };
}

/** Two HMACs a secret, the same for every token: kept. Bounded: cleared when it holds SUBKEYS entries. */
const subkeys = new Map<string, Subkeys>();
const SUBKEYS = 16;

function subkeysOf(secret: string): Subkeys {
  let k = subkeys.get(secret);
  if (!k) {
    if (subkeys.size >= SUBKEYS) subkeys.clear();
    subkeys.set(secret, (k = { enc: hmacSha256(secret, "ember/token/1/enc"), mac: hmacSha256(secret, "ember/token/1/mac") }));
  }
  return k;
}

// ------------------------------------------------------------------------------------------------ format

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const u32 = (n: number): Uint8Array => Uint8Array.of(n >>> 24, n >>> 16, n >>> 8, n);

/** `data` XOR the key stream of `nonce`: encrypts and decrypts. */
function stream(key: Uint8Array, nonce: Uint8Array, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  for (let at = 0, counter = 0; at < data.length; at += BLOCK, counter++) {
    const pad = hmacSha256(key, concat([nonce, u32(counter)]));
    for (let i = 0; i < BLOCK && at + i < data.length; i++) out[at + i] = data[at + i]! ^ pad[i]!;
  }
  return out;
}

function tagOf(key: Uint8Array, component: string, purpose: string, bind: string | undefined, head: Uint8Array, body: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [];
  const field = (b: Uint8Array) => parts.push(u32(b.length), b);
  field(enc.encode("et1"));
  field(enc.encode(component));
  field(enc.encode(purpose));
  if (bind === undefined) parts.push(u32(0xffffffff));
  else field(enc.encode(bind));
  field(head);
  field(body);
  return hmacSha256(key, concat(parts)).slice(0, TAG);
}

const base64url = (b: Uint8Array): string => base64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Whether two byte strings are equal, in a time that depends only on their lengths. */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** `equalBytes` of two strings: for a signature a request brings. */
export const equalText = (a: string, b: string): boolean => equalBytes(enc.encode(a), enc.encode(b));

/** The bytes after the prefix, or null for a string that is not in the format (in its one spelling). */
function parse(token: unknown): Uint8Array | null {
  if (typeof token !== "string" || token.length > MAX_CHARS || !token.startsWith(TOKEN_PREFIX)) return null;
  const text = token.slice(TOKEN_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) return null;
  const bin = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  const body = bytes.length - HEAD - TAG;
  if (body < BLOCK || body % BLOCK || bytes.length > MAX_BYTES) return null;
  return base64url(bytes) === text ? bytes : null;
}

const hashOf = (token: string): string => base64url(sha256(enc.encode(token)));

/**
 * What a row stores for `token` (as `mint` and `verify` give it), for code that already knows the shard. `null` when the
 * string is not in the token format. It checks no signature.
 */
export const tokenHash = (token: string): string | null => (parse(token) ? hashOf(token) : null);

// ------------------------------------------------------------------------------------------------ mint and verify

const bad = (message: string): EmberError => new EmberError("ValidationError", `ctx.tokens.${message}`);

/** A `purpose`, or a `bind` to mint with. */
const isText = (x: unknown): x is string => typeof x === "string" && x.length <= MAX_TEXT_BYTES && wellFormed(x) === x && enc.encode(x).length <= MAX_TEXT_BYTES;

function checkPurpose(call: string, purpose: unknown): asserts purpose is string {
  if (!isText(purpose) || !purpose) throw bad(`${call}: purpose must be a non-empty string of at most ${MAX_TEXT_BYTES} bytes`);
}

/** Where a token is minted. `component`: the install path, `""` for the app's own functions. */
export interface MintAt {
  shard: string;
  component: string;
  now: number;
  /** 16 bytes; default `crypto.getRandomValues`. Only for tests. */
  nonce?: Uint8Array;
}

export function mintToken(keys: TokenKeys, at: MintAt, o: TokenMintOptions): MintedToken {
  checkPurpose("mint", o?.purpose);
  const { purpose, ttlMs, bind } = o;
  if ("bind" in o && !isText(bind)) throw bad(`mint: bind must be a string of at most ${MAX_TEXT_BYTES} bytes, or left out (is a cookie missing?)`);
  let exp = NEVER;
  if (ttlMs !== "never") {
    exp = typeof ttlMs === "number" && ttlMs >= 1 ? Math.ceil((at.now + ttlMs) / 1000) : NaN;
    if (!(exp < NEVER)) throw bad(`mint: ttlMs must be a number of milliseconds, at least 1, that ends before the year 2106, or "never"`);
  }
  const name = enc.encode(at.shard);
  if (wellFormed(at.shard) !== at.shard || name.length > MAX_NAME_BYTES) throw bad(`mint: the shard's name ${JSON.stringify(at.shard)} does not fit in a token`);
  const plain = new Uint8Array(Math.ceil((2 + name.length) / BLOCK) * BLOCK);
  plain.set([name.length >>> 8, name.length & 0xff]);
  plain.set(name, 2);
  const nonce = at.nonce ?? crypto.getRandomValues(new Uint8Array(NONCE));
  const head = concat([Uint8Array.of(keys.newest >>> 8, keys.newest), u32(exp), nonce]);
  const k = subkeysOf(keys.secrets.get(keys.newest)!);
  const body = stream(k.enc, nonce, plain);
  const token = TOKEN_PREFIX + base64url(concat([head, body, tagOf(k.mac, at.component, purpose, bind, head, body)]));
  return { token, hash: hashOf(token), expiresAt: exp === NEVER ? null : exp * 1000 };
}

/** Where a token is checked. `isShard`: the runtime's `isValidShardName`. */
export interface VerifyAt {
  component: string;
  now: number;
  isShard: (name: string) => boolean;
}

/** `ahead`: signed by a generation newer than this Worker knows, as in the seconds after a rotation. Never told to the caller. */
export type TokenRefusal = "invalid" | "ahead" | "expired";

/** The checks of routing.md §2.3, in its order. */
export function verifyToken(keys: TokenKeys, at: VerifyAt, token: unknown, o: TokenVerifyOptions): Extract<VerifiedToken, { ok: true }> | { ok: false; why: TokenRefusal } {
  checkPurpose("verify", o?.purpose);
  const kinds = typeof o.kind === "string" ? [o.kind] : o.kind;
  if (!Array.isArray(kinds) || !kinds.length || !kinds.every((k) => typeof k === "string" && k)) throw bad(`verify: kind must name the shard kinds you expect ("org")`);
  const no = (why: TokenRefusal) => ({ ok: false, why }) as const;
  const bytes = parse(token);
  if (!bytes || ("bind" in o && !isText(o.bind))) return no("invalid");
  const gen = (bytes[0]! << 8) | bytes[1]!;
  const secret = keys.secrets.get(gen);
  if (secret === undefined) return no(gen > keys.newest ? "ahead" : "invalid");
  const k = subkeysOf(secret);
  const head = bytes.subarray(0, HEAD);
  const body = bytes.subarray(HEAD, bytes.length - TAG);
  if (!equalBytes(tagOf(k.mac, at.component, o.purpose, o.bind ?? undefined, head, body), bytes.subarray(bytes.length - TAG))) return no("invalid");
  const exp = new DataView(bytes.buffer, bytes.byteOffset).getUint32(2);
  if (exp !== NEVER && exp * 1000 <= at.now) return no("expired");
  const plain = stream(k.enc, head.subarray(6), body);
  const end = 2 + ((plain[0]! << 8) | plain[1]!);
  if (end > plain.length || plain.length - end >= BLOCK || plain.subarray(end).some((b) => b !== 0)) return no("invalid");
  let shard: string;
  try {
    shard = decode(plain.subarray(2, end));
  } catch {
    return no("invalid");
  }
  if (!at.isShard(shard) || !kinds.includes(shard.slice(0, shard.indexOf(":")))) return no("invalid");
  return { ok: true, shard, hash: hashOf(token as string), expiresAt: exp === NEVER ? null : exp * 1000 };
}

/** `ctx.tokens` of an action, for its host. `shard`: the action's, or null in an HTTP action (its shard is only its calls' target). */
export function actionTokens(host: {
  keys: () => TokenKeys;
  component: string;
  shard: string | null;
  isShard: (name: string) => boolean;
  now: () => number;
  onRefused?: (why: TokenRefusal) => void;
}): ActionTokens {
  return {
    mint: (o) => {
      if (host.shard === null) throw new EmberError("InvalidFunction", "ctx.tokens.mint: an HTTP action has no shard of its own, nor have the actions it runs: run a mutation in the shard the token must lead to");
      return mintToken(host.keys(), { shard: host.shard, component: host.component, now: host.now() }, o);
    },
    verify: async (token, o) => {
      const r = verifyToken(host.keys(), { component: host.component, now: host.now(), isShard: host.isShard }, token, o);
      if (r.ok) return r;
      host.onRefused?.(r.why);
      return { ok: false, reason: r.why === "expired" ? "expired" : "invalid" };
    },
  };
}
