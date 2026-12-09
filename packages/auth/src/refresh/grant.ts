/**
 * The refresh grant (docs/design/auth-refresh.md §2.1): `eg1.<kid>.<payload>.<mac>`, base64url without padding, `mac`
 * = HMAC-SHA256(`Kg`, `"eg1." + kid + "." + payload`). The Auth DO issues it (§2.2, slice b3) and reads the one a DO
 * renewal carried (`prev`, §2.5); the Worker refreshes it (slice b5). WebCrypto only: no Better Auth, no Cloudflare API.
 */

/** The grant's payload (§2.1). Times in DO ms unless stated. */
export interface GrantPayload {
  v: 1;
  /** Session id and user id, from the session row Better Auth loaded (§2.2). */
  sid: string;
  sub: string;
  /** base64url of the first 16 bytes of SHA-256 of that row's `token`. */
  th: string;
  /** base64url of the first 16 bytes of SHA-256 of the `session_data` content the same DO answer set (§2.4). */
  cd?: string;
  /** The claims version the DO signed `p` under (D-b10). */
  cv: string;
  /** Feed epoch. */
  ep: string;
  /** Safe point `(seq, at)`: liveness and claims held at `seq`, every row above it commits at or after `at`. */
  seq: number;
  at: number;
  /** Seconds: the floor for Worker mints (§5). */
  iat: number;
  /** Session `expiresAt`. */
  exp: number;
  /** When the session is next due to slide; 0: never on a GET (§2.2 step 4). */
  slide: number;
  /** The last DO confirmation; the Worker never moves it. */
  conf: number;
  /** The JWT payload the DO signed, minus registered claims (§2.6). */
  p: Record<string, unknown>;
  /**
   * The session and user rows of the answer that issued it, encrypted (`body.ts`, get-session-worker.md §1.2), and `bk`,
   * its kind in the clear: what the Worker answers `/get-session` with. Absent from a DO without Q12, and when the grant
   * with it would not fit in its cookie. A Worker refresh carries both unchanged. The DO sets both or neither; the
   * parse here does not tie them (a signed payload with one of them is still a valid grant for `/token`): the Worker
   * path uses a body only with both, and `b`'s own sealed `k` decides the kind (`bk` is a hint for the routing).
   */
  b?: string;
  bk?: "cc" | "out";
}

const PREFIX = "eg1";
const utf8 = new TextEncoder();

export const b64url = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};

function fromB64url(s: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/"));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** base64url of the first 16 bytes of SHA-256 of `value` (`th`, `cd`). */
export async function hash16(value: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(value)), 0, 16));
}

/** The grant for `payload` under the grant key `kid` (its `Kg`). */
export async function signGrant(kg: CryptoKey, kid: string, payload: GrantPayload): Promise<string> {
  const body = `${PREFIX}.${kid}.${b64url(utf8.encode(JSON.stringify(payload)))}`;
  return `${body}.${b64url(new Uint8Array(await crypto.subtle.sign("HMAC", kg, utf8.encode(body))))}`;
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
const isStr = (v: unknown): v is string => typeof v === "string";

/** Every field of §2.1 with its type, `v` = 1; anything else is not a grant. */
function asPayload(v: unknown): GrantPayload | null {
  if (typeof v !== "object" || v === null) return null;
  const g = v as Record<string, unknown>;
  const ok =
    g.v === 1 &&
    isStr(g.sid) &&
    isStr(g.sub) &&
    isStr(g.th) &&
    (g.cd === undefined || isStr(g.cd)) &&
    (g.b === undefined || isStr(g.b)) &&
    (g.bk === undefined || g.bk === "cc" || g.bk === "out") &&
    isStr(g.cv) &&
    isStr(g.ep) &&
    [g.seq, g.at, g.iat, g.exp, g.slide, g.conf].every(isInt) &&
    typeof g.p === "object" &&
    g.p !== null &&
    !Array.isArray(g.p);
  return ok ? (g as unknown as GrantPayload) : null;
}

/**
 * The grant's payload when its MAC is valid under `kid`'s `Kg` (`keyOf` answers null for an unknown `kid`) and it is
 * well formed; null otherwise (a `bad-grant`, never an error).
 */
export async function openGrant(grant: string, keyOf: (kid: string) => CryptoKey | null): Promise<{ kid: string; payload: GrantPayload } | null> {
  if (typeof grant !== "string" || grant.length > 8192) return null;
  const parts = grant.split(".");
  if (parts.length !== 4 || parts[0] !== PREFIX) return null;
  const [, kid, body, mac] = parts as [string, string, string, string];
  const kg = keyOf(kid);
  const sig = fromB64url(mac);
  const raw = fromB64url(body);
  if (!kg || !sig || !raw) return null;
  if (!(await crypto.subtle.verify("HMAC", kg, sig, utf8.encode(`${PREFIX}.${kid}.${body}`)))) return null;
  try {
    const payload = asPayload(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw)));
    return payload ? { kid, payload } : null;
  } catch {
    return null;
  }
}
