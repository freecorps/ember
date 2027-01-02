// Who may share a query result that depends on the caller (#570): callers with the same whole identity. Its fields that
// belong to the token, not to the caller (`TOKEN_FIELDS`), are left out until a run reads one of them; from then on only
// callers holding the same token share that result.
import { sha256, TOKEN_FIELDS, type Identity } from "@freecorps/ember-server";

let unique = 0;

/**
 * One text per value, never the same for two values a function could tell apart: what is neither JSON, a bigint, bytes
 * nor a Date (an app's own `verify` may return it) equals nothing else.
 */
function canonical(x: unknown, portable = false): string {
  switch (typeof x) {
    case "string":
      return JSON.stringify(x);
    case "number":
      return Object.is(x, -0) ? "-0" : String(x);
    case "boolean":
    case "undefined":
      return String(x);
    case "bigint":
      return `${x}n`;
  }
  if (x === null) return "null";
  if (Array.isArray(x)) {
    if (portable && (Object.keys(x).length !== x.length || !Array.from(x, (_, i) => Object.hasOwn(x, i)).every(Boolean)))
      throw new Error("Unsupported range identity array");
    return `[${Array.from(x, item => canonical(item, portable)).join(",")}]`;
  }
  if (x instanceof Date) return `D${x.getTime()}`;
  if (x instanceof Uint8Array) return `B${Array.from(x).join(".")}`;
  const proto = typeof x === "object" ? (Object.getPrototypeOf(x) as unknown) : undefined;
  if (proto !== null && proto !== Object.prototype) {
    // A process-local unique number cannot travel between isolates.
    if (portable) throw new Error("Unsupported range identity value");
    return `?${++unique}`;
  }
  return `{${pairs(x as Record<string, unknown>, Object.keys(x as object), portable).join(",")}}`;
}

const pairs = (o: Record<string, unknown>, keys: string[], portable = false): string[] =>
  keys.sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k], portable)}`);

/**
 * `caller`: without the token's fields. `shape`: also which of them there are (the names are visible without reading a
 * value: `Object.keys`). `token`: everything.
 */
function identityText(identity: Identity, what: "caller" | "shape" | "token"): string {
  const own = (o: Record<string, unknown>) => Object.keys(o).filter((k) => o[k] !== undefined);
  const level = (o: Record<string, unknown>, skip?: string) => {
    const keys = own(o).filter((k) => k !== skip);
    if (what === "token") return pairs(o, keys).join(",");
    const text = pairs(o, keys.filter((k) => !TOKEN_FIELDS.has(k))).join(",");
    return what === "caller" ? text : `${text};${keys.filter((k) => TOKEN_FIELDS.has(k)).sort().join(",")}`;
  };
  const claims: unknown = identity.claims;
  const plain = typeof claims === "object" && claims !== null && !Array.isArray(claims);
  return `${what}{${level(identity, "claims")}}{${plain ? level(claims as Record<string, unknown>) : canonical(claims)}}`;
}

/**
 * Whether two identities are the same caller with the same claims, apart from the token's own fields (`TOKEN_FIELDS`):
 * what a refreshed JWT of the same session looks like. Two anonymous sockets are the same too.
 */
export function sameIdentityClaims(a: Identity | null, b: Identity | null): boolean {
  if (!a || !b) return a === b;
  return a === b || identityText(a, "caller") === identityText(b, "caller");
}

/**
 * The first 192 bits of the SHA-256, in base64url. Users choose some of their claims (a name), so whoever can make two
 * identities with the same id reads the other's results: a short or non-cryptographic hash is not enough, in memory and
 * in the tag a client echoes (`resume.ik`).
 */
const idOf = (text: string): string =>
  btoa(String.fromCharCode(...sha256(new TextEncoder().encode(text)).subarray(0, 24)))
    .replaceAll("+", "-")
    .replaceAll("/", "_");

/** Compare detached one-shot inputs across isolates. Include even explicitly
 * undefined fields and never memoize an identity supplied by a caller. */
export const rangeIdentityId = (identity: Identity | null): string => idOf(canonical(identity, true));

/** The id of being signed out: no hash has this length. The tag `ik` has always had for it. */
const ANON_ID = "950fm1zb10";

const callers = new WeakMap<Identity, string>();
const tokens = new WeakMap<Identity, string>();
const memoized = (ids: WeakMap<Identity, string>, what: "shape" | "token") => (identity: Identity | null) => {
  if (!identity) return ANON_ID;
  let id = ids.get(identity);
  if (id === undefined) ids.set(identity, (id = idOf(identityText(identity, what))));
  return id;
};

/** Whom a result that read the identity, but none of its token's fields, belongs to. */
export const callerId = memoized(callers, "shape");
/** Whom a result that read a field of the token belongs to. */
export const tokenId = memoized(tokens, "token");
