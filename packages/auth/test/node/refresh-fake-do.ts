/**
 * A fake Auth DO for the Worker refresh path (`src/refresh/worker-path.ts`) in Node: a feed of `(seq, key)` rows with a
 * safe point, pages and a spill filter MACed exactly as the real DO MACs them (`signPage`, `spillMacInput`), a signing
 * key with its open page (`signingKey()`), and `handle` answering the DO path. Its clock is the test's, plus a skew.
 */
import { exportJWK, generateKeyPair, jwtVerify, type JWK } from "jose";
import { signPage, type AuthFeedPage, type AuthFeedSpill, type ClaimsVersionRecord } from "../../src/refresh/feed.ts";
import { hash16, signGrant, type GrantPayload } from "../../src/refresh/grant.ts";
import type { AuthSigningKey } from "../../src/refresh/keys.ts";
import { grantSubkeys, type GrantSubkeys } from "../../src/refresh/mint.ts";
import { b64url, FILTER_BYTES, filterIndex, hashRowKey, PAGE_SIZE, pageOf, spillMacInput } from "../../src/refresh/wire.ts";
import type { ColoCache } from "../../src/refresh/colo.ts";
import { RefreshPath, type RefreshPathOptions, type RefreshStub, type RefreshWaits } from "../../src/refresh/worker-path.ts";

export const PROJECT = "acme";
export const ISSUER = "https://app.test";
export const SECRET = "test-secret-test-secret-test-secret";
export const A = 10_000;
export const S = 1_000;
export const T0 = 1_800_000_000_000;

export type Clock = { t: number };

/** A pending promise a test settles by hand. */
export function gate<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const p = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
  return { p, resolve, reject };
}

/** The fake DO's claims version: `"0"` with an output schema's version (22 base64url characters). */
export const CV0 = `0~b${"A".repeat(22)}`;

export class FakeAuth implements RefreshStub {
  rows: Array<[number, string]> = [];
  head = 0;
  floor = 0;
  /** `[from, floor)` folded, with the keys the filter holds; null: nothing folded. */
  spill: { from: number; keys: string[] } | null = null;
  ep = "ep1";
  /** With `~b<bv>` (Q12 on at this DO, get-session-worker.md G11): a test of Q12 off at the DO sets one without. */
  cv: ClaimsVersionRecord = { cv: CV0, cvAt: 0, cvW: 0, cv1: null, cvAt1: null, cvW1: null, cv2: null };
  grantKey = { kid: "g1", key: b64url(crypto.getRandomValues(new Uint8Array(32))) };
  jwt!: { kid: string; jwk: JWK; pub: JWK };
  /** DO clock = test clock + skew. */
  skew = 0;
  disabled = false;
  /** `signingKey()` answers without a page (a pre-feed DO). */
  noPage = false;
  /** Pages `invalidations` refuses to serve (a missing page). */
  withhold = new Set<number>();
  /** A filter with another range than the pages announce (an older one). */
  filterFrom: number | null = null;
  /** The spill filter's bytes: (b)'s 2²³ bits, or 2¹⁶·P on an Auth shard k > 0 with a window of P pages (#217 c4b). */
  filterBytes = FILTER_BYTES;
  calls = { signingKey: 0, invalidations: 0, spill: 0, handle: 0 };
  /** Set: `signingKey()` waits for it (a slow or hung key fetch). */
  keyGate: Promise<void> | null = null;
  handleGate: Promise<void> | null = null;
  /** Run by `handle` before it answers (a delay, a throw): the DO path's own timing and failures. */
  handleHook: (() => Promise<void>) | null = null;
  handled: Array<{ refresh?: boolean; prev?: string }> = [];
  subkeys!: GrantSubkeys;
  /** Row hashes by grant kid and key, as the DO keeps recent pages hashed (§3.3). */
  readonly #hashes = new Map<string, Uint8Array>();
  /** Per-page index of `rows` populated by `write()`; bypassed if a test mutates `rows` directly. */
  readonly #byPage = new Map<number, Array<[number, string]>>();
  #indexedLen = 0;

  constructor(readonly clock: Clock) {}

  async init(): Promise<this> {
    this.subkeys = await grantSubkeys(this.grantKey.key, PROJECT);
    await this.newJwt("j1");
    return this;
  }

  async newJwt(kid: string) {
    const { publicKey, privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
    this.jwt = { kid, jwk: { ...(await exportJWK(privateKey)), kid, alg: "EdDSA" }, pub: { ...(await exportJWK(publicKey)), kid, alg: "EdDSA" } };
  }

  async newGrantKey(kid: string) {
    this.grantKey = { kid, key: b64url(crypto.getRandomValues(new Uint8Array(32))) };
    this.subkeys = await grantSubkeys(this.grantKey.key, PROJECT);
  }

  now() {
    return this.clock.t + this.skew;
  }

  /** One committed row (the trigger's write). */
  write(key: string): number {
    this.head++;
    const entry: [number, string] = [this.head, key];
    const synced = this.#indexedLen === this.rows.length;
    this.rows.push(entry);
    if (synced) {
      const p = pageOf(this.head);
      let bucket = this.#byPage.get(p);
      if (!bucket) this.#byPage.set(p, (bucket = []));
      bucket.push(entry);
      this.#indexedLen++;
    }
    return this.head;
  }

  /** Moves the head by `n` rows of an unrelated key. */
  advance(n: number) {
    for (let i = 0; i < n; i++) this.write("s:other");
  }

  async page(n: number): Promise<AuthFeedPage> {
    const head = this.head;
    const kf = this.subkeys.feed;
    let rows: Array<[number, string]>;
    if (this.#indexedLen === this.rows.length) {
      const bucket = this.#byPage.get(n);
      rows = !bucket ? [] : bucket.length === 0 || bucket[bucket.length - 1]![0] <= head ? bucket : bucket.filter(([s]) => s <= head);
    } else {
      rows = this.rows.filter(([s]) => pageOf(s) === n && s <= head);
    }
    const bytes = new Uint8Array(rows.length * 14);
    for (let i = 0; i < rows.length; i++) {
      const [s, k] = rows[i]!;
      const off = s - n * PAGE_SIZE;
      bytes[i * 14] = off >> 8;
      bytes[i * 14 + 1] = off & 0xff;
      const memo = `${this.grantKey.kid} ${k}`;
      let h = this.#hashes.get(memo);
      if (!h) this.#hashes.set(memo, (h = await hashRowKey(kf, k)));
      bytes.set(h, i * 14 + 2);
    }
    return signPage(kf, {
      ep: this.ep,
      kid: this.grantKey.kid,
      n,
      closed: head >= (n + 1) * PAGE_SIZE - 1,
      head,
      at: this.now(),
      floor: this.floor,
      spill: this.spill ? { from: this.spill.from, to: this.floor } : null,
      ...this.cv,
      rows: b64url(bytes),
    });
  }

  async signingKey(): Promise<AuthSigningKey> {
    this.calls.signingKey++;
    if (this.disabled) throw new Error("RefreshDisabled: the Auth DO does not serve Worker-side refresh");
    if (this.keyGate) await this.keyGate;
    const a: AuthSigningKey = { kid: this.jwt.kid, alg: "EdDSA", jwk: this.jwt.jwk as JsonWebKey, grant: { ...this.grantKey } };
    return this.noPage ? a : { ...a, page: await this.page(pageOf(this.head)) };
  }

  async invalidations(q: { from: number } | { spill: number }): Promise<AuthFeedPage[] | AuthFeedSpill | null> {
    if (this.disabled) throw new Error("RefreshDisabled: the Auth DO does not serve Worker-side refresh");
    if ("spill" in q) {
      this.calls.spill++;
      if (!this.spill) return null;
      // A mask needs a power of two: any other width is the test's mistake, never a filter the isolate could read.
      if (!Number.isInteger(this.filterBytes) || this.filterBytes <= 0 || (this.filterBytes & (this.filterBytes - 1)) !== 0) throw new Error(`FakeAuth: a filter of ${this.filterBytes} bytes is not a power of two`);
      const bits = new Uint8Array(this.filterBytes);
      for (const k of this.spill.keys) {
        const i = filterIndex(await hashRowKey(this.subkeys.feed, k)) & (this.filterBytes * 8 - 1);
        bits[i >> 3]! |= 0x80 >> (i & 7);
      }
      const f = { ep: this.ep, kid: this.grantKey.kid, from: this.filterFrom ?? this.spill.from, to: this.floor, bits: b64url(bits) };
      return { ...f, mac: b64url(new Uint8Array(await crypto.subtle.sign("HMAC", this.subkeys.feed, spillMacInput(f)))) };
    }
    this.calls.invalidations++;
    const out: AuthFeedPage[] = [];
    const top = pageOf(this.head);
    for (let n = Math.max(q.from, pageOf(this.floor)); n <= top && out.length < 8; n++) {
      if (this.withhold.has(n)) break;
      out.push(await this.page(n));
    }
    return out;
  }

  /** Extra headers of `handle`'s answer (a grant in `x-ember-refresh`, a reset, cookies), per request. */
  answerHeaders: ((request: Request) => Promise<HeadersInit>) | null = null;

  async handle(request: Request, _plan?: unknown, opts?: { refresh: boolean; prev?: string }): Promise<Response> {
    this.calls.handle++;
    this.handled.push(opts ?? {});
    if (this.handleGate) await this.handleGate;
    if (this.handleHook) await this.handleHook();
    const headers = new Headers({ "content-type": "application/json" });
    for (const [k, v] of this.answerHeaders ? new Headers(await this.answerHeaders(request)) : []) headers.append(k, v);
    return new Response(JSON.stringify({ token: "from-the-do" }), { status: 200, headers });
  }

  /**
   * A grant as the DO issues it at its safe point now (§2.2), for `token`; `request`: the one it answers. To `none`, the
   * grant has the `iat` of the JWT beside it, which is of now: no Worker mints an older one from it (check 9).
   */
  async grant(token: string, over: Partial<GrantPayload> = {}, request?: Request): Promise<string> {
    const at = this.now();
    const fresh = request?.headers.get("x-ember-grant") === "none";
    const payload: GrantPayload = {
      v: 1,
      sid: "s1",
      sub: "u1",
      th: await hash16(token),
      cv: this.cv.cv,
      ep: this.ep,
      seq: this.head,
      at,
      iat: Math.floor((fresh ? at : at - S) / 1000),
      exp: at + 7 * 86_400_000,
      slide: 0,
      conf: at,
      p: { email: "a@example.com" },
      ...over,
    };
    return signGrant(this.subkeys.grant, this.grantKey.kid, payload);
  }

  /** The JWT's verified payload (signature, issuer, audience; the clock is the token's own). */
  async verify(jwt: string) {
    const { importJWK } = await import("jose");
    const key = await importJWK(this.jwt.pub, "EdDSA");
    const { payload, protectedHeader } = await jwtVerify(jwt, key, { issuer: ISSUER, audience: ISSUER, currentDate: new Date((JSON.parse(atob(jwt.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as { iat: number }).iat * 1000) });
    return { payload, protectedHeader };
  }
}

export const TOKEN = "tok0123456789abcdefghijklmnopqrstu";

export function tokenRequest(o: { token?: string | null; grant?: string | null; headers?: Record<string, string> } = {}): Request {
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  const token = o.token === undefined ? TOKEN : o.token;
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (o.grant) headers["x-ember-grant"] = o.grant;
  return new Request(`${ISSUER}/api/auth/token`, { headers });
}

/**
 * The tests' waits (`RefreshPathOptions.waits`, the default of `pathOptions`): a request waits on its fetch until it
 * settles, and a running fetch is never taken as lost, so a test decides by what the fake DO serves, never by how fast
 * a loaded machine answers (production's 250 ms, 500 ms and 10 s are wall-clock).
 */
export const SETTLED: RefreshWaits = { tierMs: 2 ** 31 - 1, coldMs: 2 ** 31 - 1, stuckMs: 2 ** 31 - 1 };

/**
 * `pathOptions`' overrides: `waits` defaults to `SETTLED`; `"production"` leaves it unset, for a test that holds a fetch
 * past production's real-time waits and asserts the fallback that follows.
 */
export type PathOver = Omit<Partial<RefreshPathOptions>, "waits"> & { waits?: RefreshWaits | "production" };

export function makePath(fake: FakeAuth, clock: Clock, over: PathOver = {}): RefreshPath {
  return new RefreshPath(pathOptions(fake, clock, over));
}

/** The options `makePath` builds a path from. */
export function pathOptions(fake: FakeAuth, clock: Clock, over: PathOver = {}): RefreshPathOptions {
  const { waits = SETTLED, ...rest } = over;
  return {
    project: PROJECT,
    basePath: "/api/auth",
    settings: { mode: "worker", feedMaxAgeMs: A, reconfirmAfterMs: 86_400_000, jwtTtlS: 300, requireSignature: false, apiKeyHeaders: ["x-api-key"], apiKeyCustomGetter: false, feedRetentionMs: 3_600_000 },
    issuer: () => ISSUER,
    secret: () => SECRET,
    stub: () => fake,
    now: () => clock.t,
    random: () => 0,
    turnFraction: () => 0.5,
    ...rest,
    ...(waits === "production" ? {} : { waits }),
  };
}

/**
 * How many macrotask turns (`setImmediate`) a test step may take before it fails: a bound in turns, never in time, a few
 * orders of magnitude above the dozens a step takes, so a hang fails at once and names what it waited for.
 */
export const MAX_TURNS = 100_000;

/**
 * Resolves once `cond()` holds, looked at once per macrotask turn, running `step` (a fake-timer advance) between looks;
 * throws after `MAX_TURNS` turns, naming `what`.
 */
export async function turnsUntil(cond: () => boolean, what: string, step?: () => Promise<unknown>): Promise<void> {
  for (let i = 0; !cond(); i++) {
    if (i === MAX_TURNS) throw new Error(`still waiting after ${MAX_TURNS} turns: ${what}`);
    await new Promise((r) => setImmediate(r));
    if (step && !cond()) await step();
  }
}

/** `waitUntil` that keeps what it is handed, for a test to settle. */
export function waitUntil() {
  const handed: Promise<unknown>[] = [];
  return { handed, waitUntil: (p: Promise<unknown>) => void handed.push(p), settle: () => Promise.all(handed.splice(0)) };
}

/** One `/token` through the path: `{ minted, reason, grant, jwt }`. */
export async function refresh(path: RefreshPath, req: Request, ctx?: { waitUntil(p: Promise<unknown>): void }) {
  const before = structuredClone(path.stats);
  const r = await path.send(req, {}, ctx, undefined);
  const body = (await r.json()) as { token: string };
  const grant = r.headers.get("set-auth-grant");
  const minted = path.stats.refreshes > before.refreshes;
  const reason = (Object.keys(path.stats.refreshFallbacks) as Array<keyof typeof before.refreshFallbacks>).find((k) => path.stats.refreshFallbacks[k] > before.refreshFallbacks[k]) ?? null;
  return { minted, reason, grant, jwt: body.token, status: r.status };
}

/**
 * `caches.default` over the test's clock: an entry lives for its `max-age`; `delayMs` makes every read and write take
 * that long (a timer), `failing` makes them throw. `plant` writes an entry as another Worker on the zone could.
 */
export class FakeCache implements ColoCache {
  readonly entries = new Map<string, { body: string; until: number }>();
  readonly calls = { match: 0, hits: 0, put: 0, delete: 0 };
  readonly puts: string[] = [];
  delayMs = 0;
  failing = false;
  constructor(readonly clock: Clock) {}

  async match(key: string): Promise<Response | undefined> {
    this.calls.match++;
    await this.#delay();
    const e = this.entries.get(key);
    if (!e || e.until <= this.clock.t) return undefined;
    this.calls.hits++;
    return new Response(e.body);
  }

  async put(key: string, r: Response): Promise<void> {
    this.calls.put++;
    this.puts.push(key);
    await this.#delay();
    const maxAge = Number(/max-age=(\d+)/.exec(r.headers.get("cache-control") ?? "")?.[1] ?? 0);
    this.entries.set(key, { body: await r.text(), until: this.clock.t + maxAge * 1000 });
  }

  async delete(key: string): Promise<boolean> {
    this.calls.delete++;
    await this.#delay();
    return this.entries.delete(key);
  }

  plant(key: string, body: string, ms = 3_600_000) {
    this.entries.set(key, { body, until: this.clock.t + ms });
  }

  keys(kind: "feed" | "grant") {
    return [...this.entries.keys()].filter((k) => k.includes(`/__ember/auth/${kind}/`));
  }

  async #delay() {
    if (this.failing) throw new Error("cache down");
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
  }
}
