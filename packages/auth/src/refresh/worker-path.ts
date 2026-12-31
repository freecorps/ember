/**
 * The Worker side of `/token` in `worker` mode (docs/design/auth-refresh.md §2.3–§2.4, §3.4, §3.6, §4.2, §4.4), shared
 * by `emberAuth` and `emberAuthLazy` (which imports it only when its static settings turn the mode on): §2.3's checks
 * in order for bearer requests, the isolate's feed snapshot and pages, its signing key, admission of the requests that
 * fall back, and the transport (`x-ember-grant` in, `set-auth-grant` out). Every failure is the DO path, never a
 * refusal (§3.6). `GET /get-session` takes the same decision and answers from the grant's body
 * (docs/design/get-session-worker.md, #217 Q12). Light: WebCrypto and `jose` (the minter), no Better Auth.
 */
import { cacheContentOf, hasBodyVersion, openBody, sessionAnswerOf, type GrantBody } from "./body.ts";
import { ColoTier, defaultColoCache, type ColoCache } from "./colo.ts";
import { compactHit, compactRows, type CompactRows } from "./compact.ts";
import { authCookiesOf, chunkedCookie, cleanSetCookies, decodeSessionData, expires, MAX_GRANT_COOKIE, parseCookies, reissueSessionData, serializeCookie, sessionDataDigest, signedCookie, type AuthCookies } from "./cookie.ts";
import type { AuthFeedPage, AuthFeedSpill } from "./feed.ts";
import { hash16, openGrant, signGrant, type GrantPayload } from "./grant.ts";
import type { AuthSigningKey } from "./keys.ts";
import { mintJwt, SigningKeyImports, type ImportedSigningKey } from "./mint.ts";
import type { AuthRefreshStaticSettings } from "../settings.ts";
import { shardOf, type AuthRouteOptions } from "../routing.ts";
import {
  b64url,
  bearerToken,
  emptyRefreshStats,
  type RefreshWorkerStats,
  DRIFT_HEADER,
  FILTER_BYTES,
  filterHas,
  filterIndex,
  fromB64url,
  GRANT_HEADER,
  hashRowKey,
  kcOf,
  MAX_PAGES,
  PAGE_SIZE,
  pageMacInput,
  pageOf,
  REFRESH_HEADER,
  RESET_HEADER,
  resetKcOf,
  ROW_BYTES,
  SET_GRANT_HEADER,
  SKEW_MS,
  spillMacInput,
  type GetSessionFallbackReason,
  type RefreshFallbackReason,
} from "./wire.ts";

export { emptyRefreshStats, FALLBACK_REASONS, GET_SESSION_FALLBACK_REASONS, type GetSessionFallbackReason, type RefreshFallbackReason, type RefreshWorkerStats } from "./wire.ts";

/** What the path calls on the Auth DO (`AuthRpc`'s refresh part). */
export interface RefreshStub {
  handle(request: Request, plan?: unknown, opts?: { refresh?: boolean; prev?: string } & Partial<AuthRouteOptions>): Promise<Response>;
  signingKey(): Promise<AuthSigningKey>;
  invalidations(q: { from: number } | { spill: number }): Promise<AuthFeedPage[] | AuthFeedSpill | null>;
}

export type WaitUntil = { waitUntil(p: Promise<unknown>): void };

export interface RefreshPathOptions {
  project: string;
  basePath: string;
  settings: AuthRefreshStaticSettings;
  /** The static issuer (§4.4); null: the path is off (`no-issuer`). */
  issuer: (env: Record<string, unknown>) => string | null;
  /** The secret the bearer plugin signs with (the newest generation). */
  secret: (env: Record<string, unknown>) => string;
  stub: (env: Record<string, unknown>) => RefreshStub;
  /** The Worker clock (tests: a Node test's options, or the internal `testShards` flag's `refreshNow`). */
  now?: () => number;
  /** Uniform in [0, 1): refresh and hold jitter (tests). */
  random?: () => number;
  /** A session's rollout turn fraction (tests; default `frac(Kc("cv:" + sid))`). */
  turnFraction?: (sid: string) => number;
  /** Admission's hold, real time (tests; default 10 s + U[0, 5) s). */
  hold?: { ms: number; jitterMs: number };
  /** The colo cache (§3.4; default `caches.default` when the runtime has the Cache API). Null: no colo tier. */
  cache?: () => ColoCache | null;
  /** The Auth DO the colo keys name (`sharedRefreshPath` passes `<binding>/<instance name>`). */
  instance?: string;
  /**
   * Auth shards (#217 c4b, docs/design/auth-sharding.md §7.2): accept a shard k > 0's scaled spill filter of
   * 2¹⁹·P bits (P = 4 or 8) read at its own width, and the per-shard refused colo cap. Despite its name (from c4b, when
   * it also chose the page index) it no longer touches pages: every path keeps them in the compact index (`compact.ts`, #384).
   */
  compact?: boolean;
  /**
   * Of how many sessions, after a reset, this path refuses the older colo grants at once (b6-22): 10,000 per isolate, so `shardedRefresh`
   * gives each of its N paths 10,000 / N (#217 c4b, review A m4).
   */
  refusedColoCap?: number;
  /**
   * Tests only (the internal `testShards` flag's `refreshWaits`, or a Node test's options): how long a request waits
   * on a fetch it needs, per tier and for a cold request's whole wait, so a test drives them instead of its machine's
   * load. Absent in production at every N: 250 ms and 500 ms (§3.6, D-b11), and a fetch is taken as lost after 10 s.
   */
  waits?: RefreshWaits;
}

/** A request's waits on a fetch (`RefreshPathOptions.waits`), in ms. */
export interface RefreshWaits {
  tierMs: number;
  coldMs: number;
  /**
   * Tests only: how long a running fetch is taken as live, so another request joins it instead of starting its own.
   * Absent: 10 s (`STUCK_MS`), as in production.
   */
  stuckMs?: number;
  /** Tests only: how long a call of the colo cache may take before it is skipped. Absent: 250 ms, as in production (`colo.ts`). */
  coloMs?: number;
}

/** What an isolate knows of a session after a reset: `from`: a point after the write, once the DO has issued a grant since. */
interface ColoRefusal {
  until: number;
  reset: number;
  from: { ep: string; seq: number } | null;
}

/** Resets this isolate has answered, over all its paths: a request that began before one may carry the state from before it. */
let resets = 0;

/** The sessions whose older colo grants an isolate refuses at once (b6-22), whatever its number of Auth shards. */
export const REFUSED_COLO_CAP = 10_000;

/**
 * `ShardedRefresh`'s reader of the caller's session's shard (#217 c4b): the path of the shard named by the token the DO
 * reads (bearer, then the session cookie; `token` when the caller has read it already), shard 0 for none or a legacy one.
 */
type Via = (request: Request, env: Record<string, unknown>, token?: string | null) => Promise<RefreshPath>;

/** Per tier (§3.6), and a cold request's whole wait (D-b11). */
const TIER_WAIT_MS = 250;
const COLD_WAIT_MS = 500;
/** K (§4.2). */
const KEY_REFETCH_MS = 10 * 60_000;
/** Admission (§2.3). */
const SLOTS = 4;
const HOLD_MS = 10_000;
const HOLD_JITTER_MS = 5_000;
const CLASS1_WINDOW_MS = 10_000;
/** A held request looks for its turn every `POLL_MS`: one that did not for this long is gone (it ended, its object was reset). */
const HELD_LOST_MS = 1_000;
/** A fetch older than this is taken as lost (its request ended): a new one may start. */
const STUCK_MS = 10_000;
const POLL_MS = 10;
/** A key fetch: `ok`, whether it left a usable key (null: it runs). `next`: once this one was lost, the one made instead. */
type KeyFetch = { at: number; ok: boolean | null; next: KeyFetch | null };

type Snapshot = Omit<AuthFeedPage, "n" | "closed" | "rows" | "mac">;
/** A page copy: its wire rows sorted by key in the compact index (`compact`, whose `rows` they are), at every N (#384). */
type Copy = { n: number; closed: boolean; at: number; rows: Uint8Array; compact: CompactRows };
type Coverage = "missing" | "clean" | "exact" | "spill";
type FeedKeys = { kid: string; kg: CryptoKey; kc: CryptoKey; kf: CryptoKey; kb: CryptoKey };
type Key = { imp: ImportedSigningKey; ep: string; seq: number; at: number; p0: number; fetchedAt: number; hk: Uint8Array; hkx: Uint8Array };
type Fallback = { reason: GetSessionFallbackReason; sid?: string };
/** What a `/token` request carried (check 1): its session token and transport, and whether it sent a grant itself. */
type Carried = { token: string | null; kind: "bearer" | "cookie" | null; grant: boolean; began: number };
/** A request held by admission: `seen`, when it last looked for its turn; `out`, taken off its queue by another. */
type Held = { seen: number; out: boolean };
type Filter = { ep: string; kid: string; from: number; to: number; bits: Uint8Array };
const NO_COOKIES = new Map<string, string>();

const utf8 = new TextEncoder();

/** Waits for `p` (its outcome ignored), at most `ms`. */
async function settledWithin(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([p.catch(() => undefined), new Promise<void>((r) => (timer = setTimeout(r, Math.max(0, ms))))]);
  clearTimeout(timer);
}

/** Resolves once `done()` holds, looked at every `POLL_MS`, at most `ms` later: never another request's promise. */
function until(done: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + Math.max(0, ms);
  return new Promise<void>((resolve) => {
    const look = () => (done() || Date.now() >= deadline ? resolve() : void setTimeout(look, POLL_MS));
    look();
  });
}

/** One fetch at a time per isolate; another request joins it by its published generation (`settled`), never its promise. */
class Flight {
  readonly #stuckMs: number;
  #gen = 0;
  #running: { gen: number; at: number } | null = null;
  settled = 0;
  constructor(stuckMs: number) {
    this.#stuckMs = stuckMs;
  }
  run(job: () => Promise<unknown>): { gen: number; p: Promise<void> | null } {
    const r = this.#running;
    if (r && Date.now() - r.at < this.#stuckMs) return { gen: r.gen, p: null };
    const gen = ++this.#gen;
    this.#running = { gen, at: Date.now() };
    const p = job()
      .then(() => undefined)
      .catch((e: unknown) => console.error(`ember: auth refresh fetch failed: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => {
        if (this.#running?.gen === gen) this.#running = null;
        this.settled = Math.max(this.settled, gen);
      });
    return { gen, p };
  }
  wait(t: { gen: number; p: Promise<void> | null }, ms: number): Promise<void> {
    return t.p ? settledWithin(t.p, ms) : until(() => this.settled >= t.gen, ms);
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array, off: number) => {
  for (let i = 0; i < 12; i++) if (a[off + i] !== b[i]) return false;
  return true;
};

/**
 * Whether `rows` (one page `n`, in `seq` order) hold a row in `(from, head]` for one of `hashes`: (b)'s linear scan, no
 * longer on any path since #384; the reference `refresh-compact.test.ts` checks `compactHit` against.
 */
export function rowsHit(c: { n: number; rows: Uint8Array }, from: number, head: number, hashes: Uint8Array[]): boolean {
  for (let o = 0; o + ROW_BYTES <= c.rows.length; o += ROW_BYTES) {
    const seq = c.n * PAGE_SIZE + ((c.rows[o]! << 8) | c.rows[o + 1]!);
    if (seq <= from || seq > head) continue;
    for (const h of hashes) if (sameBytes(c.rows, h, o + 2)) return true;
  }
  return false;
}

/** `eg1.<kid>.<payload>.<mac>` (§2.1): the kid of a header of that shape. */
const GRANT_SHAPE = /^eg1\.([A-Za-z0-9_-]{1,64})\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** Whether some fetch can still cover a grant at `seq` under P: the floor and `spill.from` only rise (B1). */
const coverable = (P: Snapshot, seq: number) => seq >= P.floor || (!!P.spill && seq >= P.spill.from);

const isDisabled = (e: unknown) => e instanceof Error && e.message.startsWith("RefreshDisabled");

/** The isolate's refresh state and the `/token` path over it (one per `emberAuth`/`emberAuthLazy` per isolate). */
export class RefreshPath {
  readonly stats = emptyRefreshStats();
  readonly #o: RefreshPathOptions;
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #imports: SigningKeyImports;
  /** The grant key's subkeys (§2.1), from the last `signingKey()` answer. */
  feed: FeedKeys | null = null;
  key: Key | null = null;
  /** The last key answer carried no page: the key has no `(seq, at)` (§4.1). */
  keyNoPage = false;
  /** The snapshot P (§3.3), its page copies, and the spill filter it pins. */
  P: Snapshot | null = null;
  readonly pages = new Map<number, Copy>();
  /** Bound to the epoch and grant kid it was fetched under: `#cover` uses it only for a P of the same. */
  filter: Filter | null = null;
  /** `A/2 + j` for the current P (§3.4). */
  #threshold = 0;
  /** The DO refused the mode (`RefreshDisabled`) at this Worker time. */
  #off = -Infinity;
  /** The last key fetch that left no usable key (failed, no page), and the last one a strange kid asked for. */
  #keyFailedAt = -Infinity;
  /** The key fetch running now, joined by any other (M2) by what it publishes in `ok`, never by its promise. */
  #keyPending: KeyFetch | null = null;
  /** The last refresh a stale snapshot waited for that left none within A (paced like a key fetch, b5-9). */
  #staleFailedAt = -Infinity;
  /** The last refresh past the threshold (P still within A) that threw or adopted nothing: a clock of its own (#331). */
  #thresholdFailedAt = -Infinity;
  /** The last refresh an epoch mismatch with a fresh P asked for (at most one per A/2, B1). */
  #epochRefreshAt = -Infinity;
  /**
   * The last fill that left the grant it ran for still missing (a failing DO, unverifiable pages): paced (N1), for the
   * grants at a `seq` under `below`, which need what it could not get too; Infinity: every grant (#331).
   */
  #fillFailed = { at: -Infinity, below: Infinity };
  #unknownKidAt = -Infinity;
  /** A page under a kid the isolate does not know: the next feed refresh fetches the key (§4.2). */
  #kidChanged = false;
  readonly #keyFlight: Flight;
  readonly #feedFlight: Flight;
  /** Slots in use, the oldest first. */
  readonly #slots = new Set<{ at: number }>();
  readonly #q1: Held[] = [];
  readonly #q2: Held[] = [];
  readonly #recent = new Map<string, number>();
  readonly #logged = new Set<string>();
  /** The colo tier for the static issuer (§3.4), set by the first `/token` that knows it; null: no Cache API. */
  #colo: ColoTier | null = null;
  #coloIssuer: string | null = null;
  #cookies: { issuer: string; c: AuthCookies } | null = null;

  constructor(o: RefreshPathOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
    this.#random = o.random ?? Math.random;
    this.#imports = new SigningKeyImports(o.project);
    const stuckMs = o.waits?.stuckMs ?? STUCK_MS;
    this.#keyFlight = new Flight(stuckMs);
    this.#feedFlight = new Flight(stuckMs);
  }

  get #A() {
    return this.#o.settings.feedMaxAgeMs;
  }

  get #tierMs() {
    return this.#o.waits?.tierMs ?? TIER_WAIT_MS;
  }

  /**
   * Forwards an auth request to the Auth DO: `GET /token` first tries the Worker (§2.3; not with `disableCookieCache=true`), and so does `GET /get-session`
   * with no query string when the app's static settings allow it (get-session-worker.md G1, G5). A `/get-session` the
   * Worker can never serve is one plain DO call with no admission (M3): the path off, a `POST`, a query string, no
   * static issuer, an API key request (one of the api-key plugin's headers, or any request when it has a
   * `customAPIKeyGetter`: its session has no grant, R8).
   */
  async send(request: Request, env: Record<string, unknown>, ctx: WaitUntil | undefined, plan: unknown, via?: Via, routing?: AuthRouteOptions): Promise<Response> {
    const url = new URL(request.url);
    const route = url.pathname.startsWith(this.#o.basePath) ? url.pathname.slice(this.#o.basePath.length) : url.pathname;
    const gs = route === "/get-session";
    const s = this.#o.settings;
    const never: GetSessionFallbackReason | null = !gs
      ? null
      : !s.getSession?.on
        ? "off"
        : request.method !== "GET"
          ? "method"
          : url.search !== ""
            ? "query"
            : !this.#o.issuer(env)
              ? "no-issuer"
              : s.apiKeyCustomGetter || s.apiKeyHeaders.some((h) => request.headers.has(h))
                ? "api-key"
                : null;
    if (never) {
      this.stats.getSessionFallbacks[never]++;
      const why = s.getSession?.why;
      if (never === "off" && why) this.#logOnce("get-session-off", `ember: auth refresh mode "worker": the Worker does not answer /get-session (${why}): every /get-session takes the Auth DO`);
      if (never === "no-issuer") this.#logOnce("get-session-no-issuer", 'ember: auth refresh mode "worker" needs a static issuer (EMBER_AUTH_URL or a string baseURL): every /get-session takes the Auth DO');
      if (never === "api-key" && s.apiKeyCustomGetter) this.#logOnce("get-session-api-key", 'ember: auth refresh mode "worker": the api-key plugin has a customAPIKeyGetter, so the Worker cannot tell an API key request: every /get-session takes the Auth DO');
    }
    // Auth shards (#217 c4b, D-84): every DO answer is read by `via`'s path, the caller's session's shard (the token the
    // DO reads, never the routing credential), whose grant key names its colo grant: a remote write's reset comes from
    // that shard (§7.2), and a request a bad bearer routed elsewhere still resets its session's own entry (review A m1).
    const pickRouting = (): Partial<AuthRouteOptions> =>
      routing
        ? {
            shard: routing.shard,
            ...(routing.routeKey !== undefined ? { routeKey: routing.routeKey } : {}),
            ...(routing.activeOrg !== undefined ? { activeOrg: routing.activeOrg } : {}),
            ...(routing.bodyFields !== undefined ? { bodyFields: routing.bodyFields } : {}),
          }
        : {};
    // `?disableCookieCache=true` asks for the session as it is now (`remoteAuth`, #651): one plain DO call too.
    const now = route === "/token" && url.searchParams.get("disableCookieCache") === "true";
    if (never || now || request.method !== "GET" || (route !== "/token" && !gs)) {
      const r = await this.#o.stub(env).handle(request, plan, routing ? { ...pickRouting(), refresh: false } : { refresh: false });
      return (via ? await via(request, env) : this).answer(r, request, env);
    }
    let fb: Fallback;
    const carried: Carried = { token: null, kind: null, grant: (request.headers.get(GRANT_HEADER) ?? "none") !== "none", began: resets };
    try {
      const r = await this.#refresh(request, env, ctx, carried, gs);
      if (r instanceof Response) {
        if (gs) this.stats.getSessions++;
        else this.stats.refreshes++;
        return r;
      }
      fb = r;
    } catch (e) {
      this.#logOnce("error", `ember: auth refresh failed in the Worker (DO path): ${e instanceof Error ? e.message : String(e)}`);
      fb = { reason: "error" };
    }
    if (gs) this.stats.getSessionFallbacks[fb.reason]++;
    else this.stats.refreshFallbacks[fb.reason as RefreshFallbackReason]++;
    const prev = request.headers.get(GRANT_HEADER);
    const opts = { ...pickRouting(), refresh: true, ...(prev && prev !== "none" && prev.length <= 8192 ? { prev } : {}) };
    return this.#admit(fb.sid, async () => {
      const r = await this.#o.stub(env).handle(request, plan, opts);
      return (via ? await via(request, env, carried.kind ? carried.token : undefined) : this).answer(r, request, env, carried);
    });
  }

  /**
   * A DO answer for the client (§2.4, §5.1): the internal headers stripped, the grant moved to `set-auth-grant`, and for
   * the cookie transport (b7) to the grant cookie, which goes whenever the answer expires the session cookie; a reset
   * deletes the caller's colo grant, and a grant for a request that sent none is put there (b6).
   */
  async answer(r: Response, request?: Request, env: Record<string, unknown> = {}, carried?: Carried): Promise<Response> {
    const headers = new Headers(r.headers);
    const grant = headers.get(REFRESH_HEADER);
    const reset = headers.has(RESET_HEADER);
    const resetKc = resetKcOf(headers.get(RESET_HEADER));
    if (headers.has(DRIFT_HEADER)) this.stats.claimsDrift++;
    for (const h of [REFRESH_HEADER, RESET_HEADER, DRIFT_HEADER, SET_GRANT_HEADER]) headers.delete(h);
    if (reset) headers.set(SET_GRANT_HEADER, "");
    else if (grant) headers.set(SET_GRANT_HEADER, grant);
    const issuer = request ? this.#o.issuer(env) : null;
    if (!request || !issuer) return new Response(r.body, { status: r.status, statusText: r.statusText, headers });
    const ck = this.#cookiesFor(issuer);
    // The request's token and transport, read only when an answer needs them (outside `/token`, or before check 1 set them).
    const who = async (): Promise<Carried> => (carried?.kind ? carried : { ...(await this.#carried(request, env, ck)), grant: carried?.grant ?? true, began: carried?.began ?? 0 });
    if (ck && (reset || expires(headers.getSetCookie(), ck.sessionToken.name))) headers.append("set-cookie", serializeCookie(ck.grant.name, "", { ...ck.grant.attributes, maxAge: 0 }));
    else if (ck && grant && (await who()).kind === "cookie") this.#grantCookie(headers, ck, grant, undefined, await this.#forgets(request, env, ck, headers));
    const tier = this.#tierFor(issuer, request);
    // A reset deletes the caller's colo grant whatever the route and whether or not this isolate holds a key (§5.1):
    // the DO names it (`Kc(token)` in the reset header; an older DO's `"1"` needs the key). A delete that fails or
    // times out leaves the entry, and the put of an answer from before the write can land after the delete: this isolate
    // refuses such a grant until the snapshot must cover the write (A + S), and other isolates within that bound may
    // still mint from it (b6-22).
    if (tier && reset) {
      const feed = this.feed;
      const token = resetKc ? null : (await who()).token;
      const kc = resetKc ?? (feed && token ? await kcOf(feed.kc, token) : null);
      if (kc) {
        this.#refuseColoGrants(kc); // (Before the delete, which others of this isolate do not wait for.)
        await tier.delete(tier.grantKey(kc));
      }
    }
    // A grant goes to the colo cache only from a `/token` or `/get-session` answer to a request that sent no grant (an
    // older SDK, a jar that drops the grant cookie; get-session-worker.md §3.3), or `none`: what a launch then finds is the
    // newest.
    const feed = this.feed;
    if (tier && feed && !reset && grant && carried && !carried.grant) {
      const c = await who();
      const g = c.token ? (await openGrant(grant, (k) => (k === feed.kid ? feed.kg : null)))?.payload : null;
      const kc = g && (await kcOf(feed.kc, c.token!));
      // Not one whose request was on its way when a reset came: the DO may have read the session before that write.
      if (kc && this.#afterReset(kc, g, carried.began)) await tier.put(tier.grantKey(kc), grant, Math.min(g.conf + this.#o.settings.reconfirmAfterMs, g.exp) - this.#now());
    }
    return new Response(r.body, { status: r.status, statusText: r.statusText, headers });
  }

  /** The session token a request carries (bearer, else the session cookie), as the DO reads it; null: none (#217 c4b). */
  async tokenOf(request: Request, env: Record<string, unknown>): Promise<string | null> {
    const issuer = this.#o.issuer(env);
    return (await this.#carried(request, env, issuer ? this.#cookiesFor(issuer) : null)).token;
  }

  /** The cookies Better Auth names for this app (b7), or null without the static `cookie` settings. */
  #cookiesFor(issuer: string): AuthCookies | null {
    const s = this.#o.settings;
    if (!s.cookie) return null;
    if (this.#cookies?.issuer !== issuer) this.#cookies = { issuer, c: authCookiesOf(s.cookie, { prefix: this.#o.project, issuer, basePath: this.#o.basePath, cookieCacheMaxAge: s.cookieCache?.maxAge }) };
    return this.#cookies.c;
  }

  /**
   * The colo tier for `issuer`, or null without a cache, and for a request served on `*.workers.dev`, where
   * `caches.default` exists but stores nothing (b6-6 and its key wait would cost a DO call and save none).
   */
  #tierFor(issuer: string, request: Request): ColoTier | null {
    if (new URL(request.url).hostname.endsWith(".workers.dev")) return null;
    if (this.#coloIssuer !== issuer) {
      this.#coloIssuer = issuer;
      const cache = (this.#o.cache ?? defaultColoCache)();
      this.#colo = cache ? new ColoTier(cache, { issuer, instance: `${this.#o.project}/${this.#o.instance ?? "auth"}`, ...(this.#o.waits?.coloMs !== undefined ? { coloMs: this.#o.waits.coloMs } : {}) }) : null;
    }
    return this.#colo;
  }

  /** The session token and transport of a request outside `/token` (a reset, a grant, an expired session cookie). */
  async #carried(request: Request, env: Record<string, unknown>, ck: AuthCookies | null): Promise<Carried> {
    const s = this.#o.settings;
    const secret = this.#o.secret(env);
    const bearer = await bearerToken(request, { secret, requireSignature: s.requireSignature });
    if (bearer !== "none") return { token: bearer.token, kind: "bearer", grant: true, began: 0 };
    const t = ck ? await signedCookie(parseCookies(request.headers.get("cookie") ?? ""), ck.sessionToken.name, secret) : null;
    return { token: t, kind: t ? "cookie" : null, grant: true, began: 0 };
  }

  /**
   * `Set-Cookie: <prefix>.session_grant` (§2.4): `Max-Age` up to the session's expiry; none past 3,800 bytes. For a
   * session that is not remembered (`forget`), a browser-session cookie with no `Max-Age`, as Better Auth sets its
   * session cookie then: the grant carries the user's claims and must not outlive the browser either (b6-16).
   */
  #grantCookie(headers: Headers, ck: AuthCookies, grant: string, exp: number | undefined, forget: boolean): void {
    if (grant.length > MAX_GRANT_COOKIE) return;
    const at = exp ?? grantExp(grant);
    if (at === null) return;
    headers.append("set-cookie", serializeCookie(ck.grant.name, grant, forget ? ck.grant.attributes : { ...ck.grant.attributes, maxAge: Math.max(0, Math.floor((at - this.#now()) / 1000)) }));
  }

  /**
   * Whether the session is not remembered: the answer sets `dont_remember` (a sign-in with `rememberMe: false`), or it
   * does not expire it and the request carries a valid one.
   */
  async #forgets(request: Request, env: Record<string, unknown>, ck: AuthCookies, answer?: Headers): Promise<boolean> {
    const set = answer?.getSetCookie().filter((c) => c.startsWith(`${ck.dontRemember.name}=`)) ?? [];
    if (set.length) return !expires(set, ck.dontRemember.name);
    return !!(await signedCookie(parseCookies(request.headers.get("cookie") ?? ""), ck.dontRemember.name, this.#o.secret(env)));
  }

  /**
   * A reset came for the session of `kc`: until the snapshot must cover its write (A + S), this isolate refuses every
   * colo grant of it that may be from before the write, however it got there (a delete that failed, a put that landed
   * after it), but takes those the DO issued since (b6-22).
   */
  #refuseColoGrants(kc: string): void {
    const now = this.#now();
    // (In the order in which they end.)
    for (const [k, r] of this.#refusedColo) {
      if (r.until > now) break;
      this.#refusedColo.delete(k);
    }
    this.#refusedColo.delete(kc);
    // Full: the oldest goes, whose put is the least likely to be still on its way.
    if (this.#refusedColo.size >= (this.#o.refusedColoCap ?? REFUSED_COLO_CAP)) for (const [k] of this.#refusedColo) if (this.#refusedColo.delete(k)) break;
    this.#refusedColo.set(kc, { until: now + this.#A + SKEW_MS, reset: ++resets, from: null });
  }

  #refusal(kc: string): ColoRefusal | null {
    const r = this.#refusedColo.get(kc);
    return r && r.until > this.#now() ? r : null;
  }

  /**
   * Whether `g`, which the DO has just issued to a request of this isolate that began at `began`, was read after the last
   * reset of `kc`: then it is the oldest that the refusal lets pass.
   */
  #afterReset(kc: string, g: GrantPayload, began: number): boolean {
    const r = this.#refusal(kc);
    if (!r) return true;
    if (began < r.reset) return false;
    if (r.from?.ep !== g.ep || g.seq < r.from.seq) r.from = { ep: g.ep, seq: g.seq };
    return true;
  }

  readonly #refusedColo = new Map<string, ColoRefusal>();

  /**
   * §2.3's checks in order; a `Response` when the Worker answers: `/token`'s, or `/get-session`'s (`gs`) from the grant's
   * body (get-session-worker.md §1.3), on the same decision.
   */
  async #refresh(request: Request, env: Record<string, unknown>, ctx: WaitUntil | undefined, carried: Carried, gs: boolean): Promise<Response | Fallback> {
    const s = this.#o.settings;
    const S = SKEW_MS;
    const header = request.headers.get(GRANT_HEADER);
    // 1. Token.
    if (header === "none") return { reason: "client-fresh" };
    const issuer = this.#o.issuer(env);
    if (!issuer) {
      this.#logOnce("no-issuer", "ember: auth refresh mode \"worker\" needs a static issuer (EMBER_AUTH_URL or a string baseURL): every /token takes the Auth DO");
      return { reason: "no-issuer" };
    }
    if (s.apiKeyCustomGetter) {
      this.#logOnce("api-key", "ember: auth refresh mode \"worker\": the api-key plugin has a customAPIKeyGetter, so the Worker cannot tell an API key request: every /token takes the Auth DO");
      return { reason: "api-key" };
    }
    if (s.apiKeyHeaders.some((h) => request.headers.has(h))) return { reason: "api-key" };
    const secret = this.#o.secret(env);
    const bearer = await bearerToken(request, { secret, requireSignature: s.requireSignature });
    // A bearer the session read refuses uses no session at all, whatever cookies the request carries (b5-2).
    if (bearer !== "none" && bearer.token === null) return { reason: "no-token" };
    const ck = this.#cookiesFor(issuer);
    const jar = ck && request.headers.has("cookie") ? parseCookies(request.headers.get("cookie")!) : NO_COOKIES;
    // A bearer that verifies makes a bearer request whatever cookies it carries (D-b18); else the session cookie under
    // its exact name, read as better-call's `getSignedCookie` reads it (b7).
    const token = bearer !== "none" ? bearer.token! : ck ? await signedCookie(jar, ck.sessionToken.name, secret) : null;
    if (!token) return { reason: "no-token" };
    const kind = bearer !== "none" ? "bearer" : "cookie";
    carried.token = token;
    carried.kind = kind;
    const cookieGrant = kind === "cookie" && ck ? (jar.get(ck.grant.name) ?? null) : null;
    carried.grant ||= cookieGrant !== null;
    // `session_data` (§2.4, b7): a cookie request's, or one a bearer request carries next to the session cookie. Not
    // for a session that is not remembered: the DO path sets none then (`dont_remember`, b6-n). `/get-session` never
    // reads the one carried: its answer creates `session_data` from the grant's body (`wantsData`, get-session-worker.md
    // §1.1), except for a bearer request without the session cookie, as on `/token` (D-b18; Better Auth sets one, §1.3).
    // A `/token` request that carries none is served from a `"cc"` body too (G10), decided after check 4.
    const cc = s.cookieCache;
    const forget = !!ck && !!(await signedCookie(jar, ck.dontRemember.name, secret));
    const wantsData = !!cc && !!ck && (kind === "cookie" || jar.has(ck.sessionToken.name)) && !forget;
    let sd: string | null = null;
    let missing = false;
    if (!gs && wantsData) {
      sd = chunkedCookie(jar, ck!.sessionData.name);
      // G10 serves it from a `"cc"` body, which only a DO with Q12 on issues: otherwise b6's decision, at check 1.
      if (!sd && (cc!.version === null || !s.getSession?.on)) return { reason: "cookie-cache-missing" };
      if (!sd) missing = true;
      else if (cc!.version === null) {
        if (kind === "cookie") return { reason: "cookie-cache" };
        sd = null;
      }
    }
    // 2. Grant: the header, the grant cookie, else the colo grant `Kc(token)`, which needs the key (below).
    const tier = this.#tierFor(issuer, request);
    const sent = header ?? cookieGrant;
    if (!sent && !tier) return { reason: "no-grant" };
    // Cold isolate (D-b11): checks 1–2 ran first; now the key, whose answer is a snapshot by itself.
    // A grant under a kid the isolate does not know refetches the key too (§4.2), at most once per A/2 (anyone can
    // send one), and so does a key fetch that left no usable key.
    const deadline = Date.now() + (this.#o.waits?.coldMs ?? COLD_WAIT_MS);
    // Only a grant of the grant's shape names a kid: anything else is `bad-grant` below, with no key fetch.
    const kid = sent ? (GRANT_SHAPE.exec(sent)?.[1] ?? null) : null;
    const t0 = this.#now();
    const strange = !!this.feed && kid !== null && kid !== this.feed.kid && t0 - this.#unknownKidAt >= this.#A / 2;
    if (strange || ((!this.feed || this.keyNoPage) && this.#keyFetchable())) {
      if (strange) this.#unknownKidAt = t0;
      await this.#ensure(() => !!this.feed && (kid === null || kid === this.feed.kid) && !this.keyNoPage, this.#keyFlight, () => this.#fetchKey(env), deadline);
    }
    if (this.#disabled()) return { reason: "do-disabled" };
    const feed = this.feed;
    // No key, or one without a page (a pre-feed DO, an unreadable feed: §4.1): a keyless request, the DO path.
    if (!feed || this.keyNoPage) return { reason: sent ? "no-key" : "no-grant" };
    let fromColo = false;
    let text = sent;
    if (!text) {
      // A colo entry that does not open (another app's, planted, an old grant key) is ignored: the tier is skipped.
      const kc = await kcOf(feed.kc, token);
      text = this.#refusal(kc)?.from === null ? null : await tier!.text(tier!.grantKey(kc));
      const found = text ? await openGrant(text, (k) => (k === feed.kid ? feed.kg : null)) : null;
      // (Asked again: a reset may have come during the read.)
      const refused = this.#refusal(kc);
      if (!text || !found || (refused && !(refused.from?.ep === found.payload.ep && found.payload.seq >= refused.from.seq))) return { reason: "no-grant" };
      fromColo = true;
    }
    // 3. MAC.
    const opened = await openGrant(text, (k) => (k === feed.kid ? feed.kg : null));
    if (!opened) return { reason: "bad-grant" };
    const g = opened.payload;
    // 4. Binding.
    if (g.th !== (await hash16(token))) return { reason: "token-mismatch" };
    const fb = (reason: GetSessionFallbackReason): Fallback => ({ reason, sid: g.sid });
    // The body (get-session-worker.md §2), decided from the MACed payload before any wait: `/get-session` needs one,
    // and a `"cc"` one when its answer sets `session_data`; so does a `/token` that carries no `session_data` (G10).
    // Without cookie settings the Worker cannot tell which cookies a request carries (`session_data` to expire, a
    // session cookie next to a bearer, `dont_remember`): such a `/get-session` with cookies takes the DO.
    const create = gs ? wantsData : missing;
    if (gs && (!g.b || !g.bk || (create && g.bk !== "cc") || (!ck && request.headers.has("cookie")))) return fb("no-body");
    if (missing && (!g.b || g.bk !== "cc")) return fb("cookie-cache-missing");
    // The `session_data` this answer re-issues: its content must be what the DO set with this grant (`cd`). A cookie
    // request's that does not match takes the DO path (`cookie-cache`, class 2); a bearer request's is left alone.
    let reissue: Awaited<ReturnType<typeof decodeSessionData>> = null;
    if (sd && cc) {
      const d = await decodeSessionData(sd, { strategy: cc.strategy, secret, version: cc.version!, now: this.#now() });
      if (d && g.cd && (await sessionDataDigest(d)) === g.cd) reissue = d;
      else if (kind === "cookie") return { reason: "cookie-cache" };
    }
    // 5–6. Session time, reconfirmation.
    let now = this.#now();
    if (!(g.exp > now + S)) return fb("expired");
    if (g.slide !== 0 && !(g.slide > now + S)) return fb("slide-due");
    if (now - g.conf > s.reconfirmAfterMs) return fb("reconfirm");
    const hashes = [await hashRowKey(feed.kf, `s:${g.sid}`), await hashRowKey(feed.kf, `u:${g.sub}`)];
    // 7. The snapshot. None, or older than A: wait for the isolate's refresh (D-b20), unless the last such wait left
    // none within A less than A/2 ago (a failing DO is not asked once per request). Within A but of another epoch
    // than the grant: a grant the DO issued before P (`g.at` and `P.at` are both DO times) is from an older feed, and
    // no refresh can serve it: `feed-epoch` at once, so after a gap the old-epoch herd costs the DO one call each, as
    // today (§3.6). A grant issued after P may come from a feed re-created since: one refresh per A/2 per isolate is
    // waited for, any other request decides at once (B1). Past A/2 + j, refresh in the background; one that failed holds
    // the wait back for A/4 only: failed at the latest threshold (3A/4), it leaves no gap after A (#331). The request
    // decides on the snapshot it has; one a background refresh adopts meanwhile serves the next (§3.4). No await between
    // reading P and its coverage: the page copies are P's (a newer snapshot drops rows below its floor, b5-17).
    let P = this.P;
    if (!P || now - P.at > this.#A) {
      const may = () => this.#now() - this.#staleFailedAt >= this.#A / 2 && this.#now() - this.#thresholdFailedAt >= this.#A / 4;
      if (may()) {
        const fresh = () => !!this.P && this.#now() - this.P.at <= this.#A;
        const failed = () => void (this.#staleFailedAt = this.#now());
        await this.#ensure(fresh, this.#feedFlight, () => this.#pacedRefresh(env, may, fresh, failed), deadline);
        // (Nor did one that is still out when the wait ends.)
        if (!fresh()) failed();
      }
      P = this.P;
    } else if (g.ep !== P.ep) {
      if (g.at >= P.at && now - this.#epochRefreshAt >= this.#A / 2) {
        this.#epochRefreshAt = now;
        // The key answer: a snapshot of the DO's epoch by itself, and the key re-bound to it (a key is bound to the
        // epoch whose `k:`/`kx:` rows it is checked against, §4.2): one DO call where pages, then the key, made two.
        await this.#ensure(() => !!this.P && this.P.ep === g.ep, this.#keyFlight, () => this.#fetchKey(env), deadline);
        P = this.P;
      }
    } else if (now - P.at > this.#threshold && this.#thresholdMay()) {
      // In the background with `ctx.waitUntil`, inline otherwise (§3.4). One that threw or adopted nothing starts none
      // for A/2, nor does one within A/2 of a failed stale wait (a failing DO is not asked once per request, N1).
      const before = P;
      const job = () => this.#pacedRefresh(env, () => this.P === before && this.#thresholdMay(), () => this.P !== before, () => void (this.#thresholdFailedAt = this.#now()));
      if (ctx) this.#background(this.#feedFlight, job, ctx);
      else {
        await this.#ensure(() => false, this.#feedFlight, job, Date.now() + this.#tierMs);
        P = this.P;
      }
    }
    if (this.#disabled()) return fb("do-disabled");
    let cov: Coverage = "clean";
    if (P && P.ep === g.ep && P.kid === opened.kid && g.seq <= P.head) {
      cov = this.#cover(P, g.seq, hashes);
      // A page or the matching filter is missing: fetch it, within the wait (§3.3, §3.6), when a fetch can still bring
      // it. A grant below the spill range (or below the floor with no spill) never becomes coverable (the floor and
      // `spill.from` only rise): `feed-floor` at once, with no feed read (B1). A fill that finds the DO has folded
      // what P lacks adopts the DO's newer snapshot, under which such a grant is not coverable either. No fill for a P
      // past A (the answer is `feed-stale` whatever it brings, and its head-page refetch would be an unpaced refresh),
      // nor for A/2 after one that left the grant it ran for still missing, where this one needs what that lacked (N1).
      if (cov === "missing" && coverable(P, g.seq) && this.#now() - P.at <= this.#A && this.#fillFetchable(g.seq)) {
        await this.#ensure(() => !!this.P && this.#cover(this.P, g.seq, hashes) !== "missing", this.#feedFlight, () => this.#fill(env, g.seq), deadline);
        P = this.P;
        cov = P && g.seq <= P.head ? this.#cover(P, g.seq, hashes) : "clean";
      }
    }
    now = this.#now();
    if (!P) return fb("feed-stale");
    if (P.ep !== g.ep || P.kid !== opened.kid) return fb("feed-epoch");
    if (now - P.at < -S || now - P.at > this.#A) return fb("feed-stale");
    if (cov === "missing") return fb("feed-floor");
    const E = g.seq > P.head ? { head: g.seq, at: g.at } : { head: P.head, at: Math.max(g.at, P.at) };
    if (now - E.at > this.#A) return fb("feed-stale");
    if (!(await this.#cvPasses(g, P, now, feed))) return fb("claims-version");
    // A claims version without `~b<bv>`: Q12 is off at the Auth DO (a G5 condition only it sees, a plugin's `init`, a
    // rollback): no body is used, not even one an older grant carries (review A of #364, B2).
    if ((gs || missing) && !hasBodyVersion(P.cv)) return fb(gs ? "no-body" : "cookie-cache-missing");
    // 8. Invalidations.
    if (cov === "exact") return fb("invalidated");
    if (cov === "spill") return fb("spilled");
    // 9. iat (R5).
    const iat = Math.floor((E.at - S) / 1000);
    if (iat < g.iat) return fb("iat-behind");
    // 10. Key. Against the newest snapshot (a background refresh may have adopted one since): it sees every `k:` row
    // P does. Every key fetch is paced: none for A/2 after one that left no usable key (b5-9, M2); the K or grace
    // refetch runs in the background with `ctx.waitUntil`, inline otherwise (§3.4).
    let k = this.#keyCheck(this.P ?? P, now);
    if (k.refetch && this.#keyFetchable()) {
      if (ctx) this.#background(this.#keyFlight, () => this.#fetchKey(env), ctx);
      else await this.#ensure(() => false, this.#keyFlight, () => this.#fetchKey(env), Date.now() + this.#tierMs);
    }
    if (!k.key) {
      if (this.#keyFetchable()) await this.#ensure(() => !!this.P && this.#keyCheck(this.P, this.#now()).key !== null, this.#keyFlight, () => this.#fetchKey(env), deadline);
      // The refetch adopted a newer snapshot: the effective point stays P's (E is a safe point of P, §5).
      k = this.P ? this.#keyCheck(this.P, this.#now()) : { key: null, refetch: false };
      if (!k.key || this.feed !== feed) return fb("no-key");
    }
    // The body, opened only now that the grant passed (§2): one that does not open, or whose ids are not the grant's,
    // is the DO path (never expected: the grant's MAC covers it).
    let body: GrantBody | null = null;
    if (gs || missing) {
      body = await openBody(feed.kb, { sid: g.sid, th: g.th }, g.b!);
      if (!body || body.s.id !== g.sid || body.s.userId !== g.sub || body.u.id !== g.sub || (create && body.k !== "cc")) return fb(gs ? "no-body" : "cookie-cache-missing");
    }
    // The checks above may have waited (the claims version, the key, the body): the mint is at a Worker time when P and
    // E are still within A (§3.5), never decided on an age read before the wait (M1).
    now = this.#now();
    if (now - P.at > this.#A || now - E.at > this.#A) return fb("feed-stale");
    const key = k.key;
    const jwt = await mintJwt(key, { p: g.p, sub: g.sub, iat, ttl: s.jwtTtlS, issuer });
    const next: GrantPayload = { ...g, seq: E.head, at: E.at, iat };
    const grant = await signGrant(feed.kg, feed.kid, next);
    // `/get-session`: Better Auth's non-sliding answer (get-session-worker.md §1.3), its JWT plugin's headers included.
    const headers = new Headers(gs ? { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache", "set-auth-jwt": jwt, "access-control-expose-headers": "set-auth-jwt" } : { "content-type": "application/json", "cache-control": "no-store" });
    headers.set(SET_GRANT_HEADER, grant);
    // The cookie transport (b7): the grant cookie, and `session_data` re-issued with a fresh `maxAge`, or created from
    // the body (G3, G10). With the cookie cache off, a `/get-session` expires the `session_data` it carried.
    if (ck && kind === "cookie") this.#grantCookie(headers, ck, grant, next.exp, forget);
    const data = body && create ? cacheContentOf(body, token) : reissue;
    if (ck && cc && data) for (const c of await reissueSessionData(data, { strategy: cc.strategy, secret, spec: ck.sessionData, cookies: jar, now: this.#now() })) headers.append("set-cookie", c);
    if (gs && ck && !cc) for (const c of cleanSetCookies(ck.sessionData, jar)) headers.append("set-cookie", c);
    // A colo grant is put again only once its point is in the older half of the feed's retention (§2.4): it stays
    // coverable, without a put per refresh.
    if (fromColo && tier && now - g.at > s.feedRetentionMs / 2) {
      const kc = await kcOf(feed.kc, token);
      if (this.#afterReset(kc, next, carried.began)) await tier.put(tier.grantKey(kc), grant, Math.min(next.conf + s.reconfirmAfterMs, next.exp) - now);
    }
    return new Response(gs ? sessionAnswerOf(body!, token) : JSON.stringify({ token: jwt }), { status: 200, headers });
  }

  /**
   * Waits until `done()`, at most 250 ms per run and until `deadline`, starting or joining `job` on `flight` (joined:
   * by its published generation). Once a run of its own settles, it stops: one fetch per request at most.
   */
  async #ensure(done: () => boolean, flight: Flight, job: () => Promise<unknown>, deadline: number): Promise<void> {
    for (let i = 0; i < 2 && !done(); i++) {
      const left = Math.min(this.#tierMs, deadline - Date.now());
      if (left <= 0) return;
      const t = flight.run(job);
      await flight.wait(t, left);
      if (t.p) return;
    }
  }

  /** Starts `job` unless one runs; `ctx.waitUntil` keeps it alive past the request (§3.4). */
  #background(flight: Flight, job: () => Promise<unknown>, ctx: WaitUntil | undefined): void {
    const t = flight.run(job);
    if (t.p) ctx?.waitUntil(t.p);
  }

  /** The DO refused the mode within the last A/2: no feed call meanwhile, every request `do-disabled`. */
  #disabled(): boolean {
    return this.#now() - this.#off < this.#A / 2;
  }

  async #call<T>(fn: () => Promise<T>): Promise<T | null> {
    if (this.#disabled()) return null;
    try {
      return await fn();
    } catch (e) {
      if (!isDisabled(e)) throw e;
      this.#off = this.#now();
      return null;
    }
  }

  /** No key fetch left the isolate without a usable key less than A/2 ago (b5-9, M2). */
  #keyFetchable(): boolean {
    return this.#now() - this.#keyFailedAt >= this.#A / 2;
  }

  /**
   * `signingKey()` (§4.1): the key, the grant subkeys, and its open page, a snapshot by itself. Whether it left a
   * usable key; one that did not (it failed, the DO refused, no page) starts no key fetch for A/2 (b5-9). Every key
   * fetch goes through here, whichever flight runs it (the feed refresh's K refetch, the key check's, a cold or
   * strange-kid wait): one at a time per isolate, a caller during one joins it, and none starts while paced (M2). One that began
   * `STUCK_MS` ago is lost, as in `Flight`: the request that ran it ended, or its object was reset, and nothing of it
   * runs any more; one of those that waited fetches for all of them (`next`: also for one whose timer fires after it).
   */
  async #fetchKey(env: Record<string, unknown>): Promise<boolean> {
    let lost: KeyFetch | null = null;
    for (let k = this.#keyPending; k; k = k.next) {
      const running = k;
      await until(() => running.ok !== null, running.at + (this.#o.waits?.stuckMs ?? STUCK_MS) - Date.now());
      if (running.ok !== null) return running.ok;
      lost = running;
    }
    if (!this.#keyFetchable()) return false;
    const mine: KeyFetch = { at: Date.now(), ok: null, next: null };
    if (lost) lost.next = mine;
    this.#keyPending = mine;
    let ok = false;
    try {
      ok = await this.#loadKey(env);
    } finally {
      if (!ok) this.#keyFailedAt = this.#now();
      mine.ok = ok;
      if (this.#keyPending === mine) this.#keyPending = null;
    }
    return ok;
  }

  async #loadKey(env: Record<string, unknown>): Promise<boolean> {
    const a = await this.#call(() => this.#o.stub(env).signingKey());
    if (!a) return false;
    const imp = await this.#imports.get(a);
    this.#kidChanged = false;
    if (!this.feed || this.feed.kid !== imp.grant.kid) {
      // A new grant key (an emergency rotation): everything under the old `Kf` goes. The kid the isolate held is now
      // a strange one, and asking the DO again within A/2 would answer this same key (N2).
      if (this.feed) this.#unknownKidAt = this.#now();
      this.feed = { kid: imp.grant.kid, kg: imp.grant.keys.grant, kc: imp.grant.keys.cache, kf: imp.grant.keys.feed, kb: imp.grant.keys.body };
      this.P = null;
      this.pages.clear();
      this.filter = null;
      this.key = null;
    }
    const kf = this.feed.kf;
    const page = a.page && (await this.#verifyPage(a.page));
    if (!a.page || !page) {
      this.key = null;
      this.keyNoPage = true;
      return false;
    }
    this.keyNoPage = false;
    const [hk, hkx] = await Promise.all([hashRowKey(kf, `k:${a.kid}`), hashRowKey(kf, `kx:${a.kid}`)]);
    this.key = { imp, ep: a.page.ep, seq: a.page.head, at: a.page.at, p0: a.page.at, fetchedAt: this.#now(), hk, hkx };
    await this.#adoptFeed(env, a.page, page);
    await this.#putPage(a.page);
    return true;
  }

  /** No feed refresh failed less than A/2 ago, whichever asked for it: one past the threshold may start. */
  #thresholdMay(): boolean {
    return this.#now() - Math.max(this.#staleFailedAt, this.#thresholdFailedAt) >= this.#A / 2;
  }

  /**
   * `#refreshFeed`, as a job that requests share. What it was is written before anyone who joined it goes on, and `may` is
   * asked again here: who comes from one that has just ended starts another only if it still may (#331).
   */
  async #pacedRefresh(env: Record<string, unknown>, may: () => boolean, ok: () => boolean, failed: () => void): Promise<void> {
    if (!may()) return;
    let done = false;
    try {
      await this.#refreshFeed(env);
      done = ok();
    } finally {
      if (!done) failed();
    }
  }

  /**
   * The isolate's feed refresh (§3.4): the key when it is missing, due (K) or under a new grant kid, else the pages
   * from P's head on. Key fetches are paced (b5-9): a key that fails to refresh leaves the pages to refresh on the
   * key the isolate holds, whose validity rests on the feed, not on K (§4.2, M2).
   */
  async #refreshFeed(env: Record<string, unknown>): Promise<void> {
    if (!this.feed || !this.key || this.keyNoPage || !this.P) {
      await this.#fetchKey(env);
      return;
    }
    if (this.#keyFetchable() && (this.#kidChanged || this.#now() - this.key.fetchedAt > KEY_REFETCH_MS)) {
      const ok = await this.#fetchKey(env).catch((e: unknown) => {
        console.error(`ember: auth refresh fetch failed: ${e instanceof Error ? e.message : String(e)}`);
        return false;
      });
      if (ok || !this.P) return;
    }
    await this.#fetchPages(env, pageOf(this.P.head), Infinity);
    // Pages under a grant kid the isolate does not know (an emergency rotation): the key, in the same refresh.
    if (this.#kidChanged) await this.#fetchKey(env);
  }

  /**
   * Pages from `from` until the answer holds `page(head)` (a truncated answer only adds closed copies, §3.3): from the
   * colo cache first (§3.4), then the Auth DO from the first page the colo could not give, and the DO's answer is put.
   */
  async #fetchPages(env: Record<string, unknown>, from: number, upTo: number, enough?: () => boolean): Promise<void> {
    let n = await this.#coloPages(from, upTo);
    if (n === null || enough?.()) return;
    for (let i = 0; i < 64; i++) {
      const pages = await this.#call(() => this.#o.stub(env).invalidations({ from: n! }));
      this.stats.feedReads.do++;
      if (!Array.isArray(pages) || pages.length === 0) return;
      for (const p of pages) {
        const rows = await this.#verifyPage(p);
        if (!rows) continue;
        await this.#adoptFeed(env, p, rows);
        await this.#putPage(p);
      }
      const last = pages[pages.length - 1]!;
      if (last.n >= pageOf(last.head) || last.n >= upTo) return;
      n = last.n + 1;
    }
  }

  /**
   * The colo tier's part of a page fetch (§3.4): closed copies from `from` on, then the copy that holds its head, which
   * ends the fetch when it is newer than P and within P's threshold (`A/2 + j`). A copy of another epoch or grant kid,
   * one that fails its MAC, or a miss skips the tier. The page the DO must still serve, or null when none.
   */
  async #coloPages(from: number, upTo: number): Promise<number | null> {
    const tier = this.#colo;
    const P = this.P;
    const feed = this.feed;
    if (!tier || !P || !feed) return from;
    let n = from;
    /** The page of a stale head copy: the DO is read from it if the next page does not end the fetch. */
    let stale: number | null = null;
    for (let i = 0; n <= upTo && i < MAX_PAGES; n++, i++) {
      const p = asPage(await tier.get(tier.pageKey(P.ep, n)));
      if (!p || p.n !== n || p.ep !== P.ep || p.kid !== feed.kid) return stale ?? n;
      const rows = await this.#verifyPage(p);
      const head = n === pageOf(p.head);
      if (!rows || (!head && !p.closed)) return stale ?? n;
      // Only the copy that holds its head ends the fetch: a closed copy newer than P says nothing of the pages after it.
      const fresh = head && p.at > P.at && this.#now() - p.at <= this.#threshold;
      // A copy is adopted whenever it is newer (it is authentic); only a closed one, or a fresh head, saves a DO read.
      await this.#adoptFeed(null, p, rows);
      if (fresh) {
        // A fresh head past a stale one: that page is closed now, and only the DO may have its closed copy, unless
        // the new snapshot's floor folded it (§3.3).
        const c = stale === null ? undefined : this.pages.get(stale);
        if (stale !== null && stale >= pageOf(this.P!.floor) && !c?.closed) return stale;
        this.stats.feedReads.colo++;
        return null;
      }
      if (!head) this.stats.feedReads.colo++;
      // A stale head copy: the head may have left this page without a closed copy put (a fold skips it, §3.3), so
      // the next page is looked at once before the DO is read.
      if (head && (stale !== null || n >= upTo)) return stale ?? n;
      if (head) stale = n;
    }
    return stale ?? (n > upTo ? null : n);
  }

  /** Puts a page the DO answered into the colo cache: the open one for A, a closed one for `feedRetention` (§3.4). */
  async #putPage(p: AuthFeedPage): Promise<void> {
    const tier = this.#colo;
    if (tier) await tier.put(tier.pageKey(p.ep, p.n), JSON.stringify(p), p.closed ? this.#o.settings.feedRetentionMs : this.#A);
  }

  /**
   * Adopts a verified page; one that holds its head with a spill other than the filter the isolate holds is adopted
   * with the matching filter fetched first (colo first), so a fold sends no grant to `feed-floor` (§3.4). Without
   * `env` (a colo copy), or when the fetch brings none, it is adopted alone, as before: grants below the floor fill.
   */
  async #adoptFeed(env: Record<string, unknown> | null, p: AuthFeedPage, rows: Uint8Array): Promise<void> {
    const f = this.filter;
    const P = this.P;
    let next: Filter | null = null;
    if (p.n === pageOf(p.head) && p.spill && f && P && f.ep === P.ep && f.kid === P.kid && p.ep === P.ep && p.kid === P.kid && (f.from !== p.spill.from || f.to !== p.spill.to) && p.at > P.at) {
      next = await this.#filterFor(env, p.ep, p.spill);
    }
    this.#adopt(p, rows);
    const Q = this.P;
    if (next && Q && Q.ep === next.ep && Q.kid === next.kid && Q.spill?.from === next.from && Q.spill.to === next.to) this.filter = next;
  }

  /**
   * The spill filter `spill` names, verified under the current `Kf` for epoch `ep`: from the colo cache, else (with
   * `env`) the Auth DO, whose answer is put. Null when neither gives one.
   */
  async #filterFor(env: Record<string, unknown> | null, ep: string, spill: { from: number; to: number }): Promise<Filter | null> {
    const tier = this.#colo;
    if (tier) {
      const f = await this.#verifyFilter(await tier.get(tier.spillKey(ep, spill.from, spill.to)), ep);
      if (f && f.from === spill.from && f.to === spill.to) {
        this.stats.feedReads.colo++;
        return f;
      }
    }
    if (!env) return null;
    const raw = await this.#call(() => this.#o.stub(env).invalidations({ spill: spill.to }));
    this.stats.feedReads.do++;
    const f = await this.#verifyFilter(raw, ep);
    if (f && tier) await tier.put(tier.spillKey(f.ep, f.from, f.to), JSON.stringify(raw), this.#o.settings.feedRetentionMs);
    return f;
  }

  /** A spill filter answer when it is one of epoch `ep` under the current grant kid with a valid MAC (§3.3). */
  async #verifyFilter(v: unknown, ep: string): Promise<Filter | null> {
    const feed = this.feed;
    if (!feed || typeof v !== "object" || v === null || Array.isArray(v)) return null;
    const f = v as AuthFeedSpill;
    if (f.kid !== feed.kid || f.ep !== ep || typeof f.bits !== "string" || typeof f.mac !== "string" || !Number.isSafeInteger(f.from) || !Number.isSafeInteger(f.to)) return null;
    const { mac, ...rest } = f;
    const bits = fromB64url(f.bits);
    const sig = fromB64url(mac);
    if (!bits || !sig || !this.#filterWidth(bits.length) || !(await crypto.subtle.verify("HMAC", feed.kf, sig, spillMacInput(rest)))) return null;
    return { ep: f.ep, kid: f.kid, from: f.from, to: f.to, bits };
  }

  /** (b)'s 2²³ bits; at N > 1 also a shard k > 0's 2¹⁹·P bits for P = 4 or 8 (§7.2), which its MAC vouches for. */
  #filterWidth(bytes: number): boolean {
    return bytes === FILTER_BYTES || (!!this.#o.compact && (bytes === FILTER_BYTES / 4 || bytes === FILTER_BYTES / 2));
  }

  /**
   * What a grant at `seq` needs and P lacks: closed copies (one ranged read), then the filter P pins. When the DO no
   * longer has them (folded or pruned since P), a newer snapshot first, then what it needs (§2.3 check 7).
   */
  async #fill(env: Record<string, unknown>, seq: number): Promise<void> {
    const P = this.P;
    if (!P) return this.#refreshFeed(env);
    if (!this.#fillFetchable(seq)) return;
    let ok = false;
    /** The next fills that wait: all of them, unless the DO answered and only some page is not there. */
    let below = Infinity;
    try {
      // Pages under a grant kid the isolate does not know (an emergency rotation) verify under no key it holds: no
      // further page read, the key now, through the paced `#fetchKey` (N2). Old-kid grants are then `bad-grant`.
      if (!this.#kidChanged) {
        await this.#fillFor(env, P, seq);
        if (!this.#kidChanged && this.P === P && seq <= P.head && this.#cover(P, seq, []) === "missing") {
          await this.#fetchPages(env, pageOf(P.head), Infinity);
          const Q = this.P;
          if (!this.#kidChanged && Q && Q !== P && coverable(Q, seq)) await this.#fillFor(env, Q, seq);
        }
      }
      if (this.#kidChanged) {
        ok = await this.#fetchKey(env);
        return;
      }
      // Done when the grant is covered, or no snapshot can cover it any more (the DO pruned or folded it).
      const Q = this.P;
      ok = !Q || seq > Q.head || !coverable(Q, seq) || this.#cover(Q, seq, []) !== "missing";
      // A second one within A/2 holds back every grant: a DO that keeps back page after page is a failing one (#331).
      if (!ok && this.#now() - this.#fillFailed.at >= this.#A / 2) below = this.#needing(Q!, seq);
    } finally {
      if (!ok) this.#fillFailed = { at: this.#now(), below };
    }
  }

  /** The `seq` under which a grant needs the first thing that one at `seq` needs and P lacks: a page, else the filter. */
  #needing(P: Snapshot, seq: number): number {
    const top = pageOf(P.head);
    for (let n = pageOf(Math.max(seq, P.floor)); n <= top; n++) {
      const c = this.pages.get(n);
      if (!c || (n < top && !c.closed)) return (n + 1) * PAGE_SIZE;
    }
    return P.floor;
  }

  /** No fill failed less than A/2 ago for want of something that a grant at `seq` needs too (N1, #331; as `#keyFetchable`). */
  #fillFetchable(seq: number): boolean {
    return seq >= this.#fillFailed.below || this.#now() - this.#fillFailed.at >= this.#A / 2;
  }

  async #fillFor(env: Record<string, unknown>, P: Snapshot, seq: number): Promise<void> {
    const top = pageOf(P.head);
    const has = (from: number) => {
      for (let n = from; n <= top; n++) {
        const c = this.pages.get(n);
        if (!c || (n < top && !c.closed)) return false;
      }
      return true;
    };
    for (let n = pageOf(Math.max(seq, P.floor)); n <= top; n++) {
      const c = this.pages.get(n);
      if (!c || (n < top && !c.closed)) {
        // The closed copies from the colo cache may be all the grant needs: then no DO read.
        await this.#fetchPages(env, n, top, () => has(n));
        break;
      }
    }
    const want = P.spill;
    const f0 = this.filter;
    if (seq < P.floor && want && !(f0 && f0.ep === P.ep && f0.kid === P.kid && f0.from === want.from && f0.to === want.to)) {
      const f = await this.#filterFor(env, P.ep, want);
      // Kept only for the epoch and kid it was built under, and only while the isolate is still on that epoch (m1).
      if (f && this.P?.ep === f.ep && this.P.kid === f.kid) this.filter = f;
    }
  }

  /** The page's rows when its MAC holds under the current `Kf`; a page under another kid refetches the key. */
  async #verifyPage(p: AuthFeedPage): Promise<Uint8Array | null> {
    const feed = this.feed;
    if (!feed || p.kid !== feed.kid) {
      this.#kidChanged = true;
      return null;
    }
    const { mac, ...rest } = p;
    const sig = fromB64url(mac);
    const rows = fromB64url(p.rows);
    if (!sig || !rows || rows.length % ROW_BYTES !== 0) return null;
    return (await crypto.subtle.verify("HMAC", feed.kf, sig, pageMacInput(rest))) ? rows : null;
  }

  /** Adopts a verified page (§3.3, R9): P only from an answer that contains `page(head)`. */
  #adopt(p: AuthFeedPage, rows: Uint8Array): void {
    const containsHead = p.n === pageOf(p.head);
    const P = this.P;
    const other = !!P && P.ep !== p.ep;
    if (other && !containsHead) return;
    if (!P || other) {
      if (!containsHead) return;
      this.pages.clear();
      this.filter = null;
    }
    const ex = this.pages.get(p.n);
    if (!ex || (!ex.closed && (p.closed || p.at >= ex.at))) {
      // Every copy is kept sorted in the compact index (`compact.ts`, #384); a newer copy of the open page merges only its new rows into the older.
      const compact = compactRows(rows, ex?.compact);
      this.pages.set(p.n, { n: p.n, closed: p.closed, at: p.at, rows: compact.rows, compact });
    }
    if (containsHead && (!P || other || p.at > P.at || (p.at === P.at && p.head > P.head))) {
      const { n: _n, closed: _c, rows: _r, mac: _m, ...snap } = p;
      this.P = snap;
      this.#threshold = this.#A / 2 + this.#random() * (this.#A / 4);
      for (const n of this.pages.keys()) if (n > pageOf(p.head) || n < pageOf(p.floor)) this.pages.delete(n);
      // P₀ (§4.2): the newest snapshot without the key's `k:` row.
      const k = this.key;
      if (k && k.ep === snap.ep && (k.seq > snap.head || this.#cover(snap, k.seq, [k.hk]) === "clean")) k.p0 = Math.max(k.p0, snap.at);
    }
  }

  /** Whether P covers `from` (§3.3, check 7) and whether a row of `hashes` lies in `(from, P.head]` (check 8). */
  #cover(P: Snapshot, from: number, hashes: Uint8Array[]): Coverage {
    const top = pageOf(P.head);
    let hit: Coverage | null = null;
    for (let n = pageOf(Math.max(from, P.floor)); n <= top; n++) {
      const c = this.pages.get(n);
      if (!c || (n < top && !c.closed)) return "missing";
      if (!hit && compactHit(c.compact, c.n, from, P.head, hashes)) hit = "exact";
    }
    if (from < P.floor) {
      const f = this.filter;
      if (!P.spill || from < P.spill.from || !f || f.ep !== P.ep || f.kid !== P.kid || f.from !== P.spill.from || f.to !== P.spill.to) return "missing";
      // Read at its own width (§7.2): the low bits of the 23-bit index; all 23 at (b)'s 2²³ bits.
      if (!hit && hashes.some((h) => filterHas(f.bits, filterIndex(h) & (f.bits.length * 8 - 1)))) hit = "spill";
    }
    return hit ?? "clean";
  }

  /** Check 7's claims version (§2.6): the current one, or an older one whose turn has not come. */
  async #cvPasses(g: GrantPayload, P: Snapshot, now: number, feed: FeedKeys): Promise<boolean> {
    if (g.cv === P.cv) return true;
    if (g.cv !== P.cv1 && g.cv !== P.cv2) return false;
    const f = this.#o.turnFraction ? this.#o.turnFraction(g.sid) : await turnFraction(feed.kc, g.sid);
    const turn = (at: number | null, w: number | null) => (w === null || at === null ? Infinity : at + f * w);
    if (g.cv === P.cv1) return now < turn(P.cvAt, P.cvW);
    return now < turn(P.cvAt1, P.cvW1) && now < turn(P.cvAt, P.cvW);
  }

  /**
   * The signing key when §4.2 lets it sign under P, and whether to refetch it: K elapsed, or a `k:` row (a planned
   * retirement: it signs on while P₀ is within A). A `kx:` row (an emergency deletion) drops it at once.
   */
  #keyCheck(P: Snapshot, now: number): { key: ImportedSigningKey | null; refetch: boolean } {
    const k = this.key;
    if (!k || this.keyNoPage || k.ep !== P.ep || this.feed?.kid !== P.kid) return { key: null, refetch: false };
    const due = now - k.fetchedAt > KEY_REFETCH_MS;
    if (k.seq > P.head) return { key: now - k.at <= this.#A ? k.imp : null, refetch: due };
    const kx = this.#cover(P, k.seq, [k.hkx]);
    if (kx === "missing") return { key: null, refetch: due };
    if (kx !== "clean") {
      this.key = null;
      return { key: null, refetch: false };
    }
    if (this.#cover(P, k.seq, [k.hk]) === "clean") return { key: k.imp, refetch: due };
    return { key: now - k.p0 <= this.#A ? k.imp : null, refetch: true };
  }

  /** Admission's state (for tests): slots in use and requests held. */
  admission(): { inFlight: number; held: number } {
    return { inFlight: this.#slots.size, held: this.#q1.length + this.#q2.length };
  }

  /** The held request whose turn it is; those before it that stopped looking are gone and leave the line. */
  #turn(): Held | undefined {
    const t = Date.now();
    for (const q of [this.#q1, this.#q2]) {
      while (q.length && t - q[0]!.seen > HELD_LOST_MS) q.shift()!.out = true;
      if (q.length) return q[0];
    }
    return undefined;
  }

  /**
   * A slot, or null. One is given back by its request, which cannot when it ended early or its object was reset: after
   * the longest hold it counts no more, as nobody waits for a slot longer than that either.
   */
  #takeSlot(hold: { ms: number; jitterMs: number }): { at: number } | null {
    const t = Date.now();
    for (const s of this.#slots) {
      if (t - s.at <= hold.ms + hold.jitterMs) break;
      this.#slots.delete(s);
    }
    if (this.#slots.size >= SLOTS) return null;
    const slot = { at: t };
    this.#slots.add(slot);
    return slot;
  }

  /**
   * Admission (§2.3): 4 slots per isolate; class 1 (a grant that passed checks 3–4, once per session per 10 s) before
   * class 2; a request with no slot waits up to 10 s + U[0, 5) s, then goes to the DO anyway.
   */
  async #admit(sid: string | undefined, run: () => Promise<Response>): Promise<Response> {
    const t = Date.now();
    for (const [k, at] of this.#recent) {
      if (t - at < CLASS1_WINDOW_MS) break;
      this.#recent.delete(k);
    }
    // The session's class-1 turn is taken on entry, slot or not: §2.3 bounds what a session puts into the queue (k
    // sessions, at most k class-1 requests per 10 s), and a request that waits out its hold still reaches the DO.
    const first = sid !== undefined && !this.#recent.has(sid);
    if (first) this.#recent.set(sid, t);
    const q = first ? this.#q1 : this.#q2;
    // A slot is taken in the same synchronous step that finds it free (and this request at the head), and given back
    // once, in the `finally` below: none is taken after the request left the queue.
    const hold = this.#o.hold ?? { ms: HOLD_MS, jitterMs: HOLD_JITTER_MS };
    let slot = this.#turn() ? null : this.#takeSlot(hold);
    if (!slot) {
      this.stats.admissionHeld++;
      const me: Held = { seen: t, out: false };
      q.push(me);
      const holdEnd = t + hold.ms + this.#random() * hold.jitterMs;
      await until(() => {
        me.seen = Date.now();
        // Taken for gone (the isolate was busy for that long): in line again.
        if (me.out) {
          me.out = false;
          q.push(me);
        }
        if (this.#turn() === me) slot = this.#takeSlot(hold);
        return slot !== null;
      }, holdEnd - Date.now());
      if (!me.out) q.splice(q.indexOf(me), 1);
    }
    if (!slot) return run();
    try {
      return await run();
    } finally {
      this.#slots.delete(slot);
    }
  }

  #logOnce(what: string, message: string): void {
    if (this.#logged.has(what)) return;
    this.#logged.add(what);
    console.error(message);
  }
}

const paths = new Map<string, RefreshPath>();

/**
 * The isolate's path for one Auth DO: `emberAuthLazy` and the `emberAuth` it loads share it (one snapshot, one key, one
 * set of counters per isolate), keyed by everything the path reads.
 */
export function sharedRefreshPath(key: { binding: string; instance: string }, o: RefreshPathOptions): RefreshPath {
  const id = JSON.stringify([key.binding, key.instance, o.project, o.basePath, o.settings, ...(o.compact ? ["compact", o.refusedColoCap ?? REFUSED_COLO_CAP] : []), ...(o.waits ? ["waits", o.waits] : [])]);
  let p = paths.get(id);
  // The colo keys name the binding too: two Auth namespaces of one app with the same instance name never share entries.
  if (!p) paths.set(id, (p = new RefreshPath({ instance: `${key.binding}/${key.instance}`, ...o })));
  return p;
}

/** What `shardedRefresh` builds the shards' paths from: every path option but its stub, which names a shard. */
export type ShardedRefreshOptions = Omit<RefreshPathOptions, "stub" | "compact" | "instance" | "refusedColoCap"> & { stub: (env: Record<string, unknown>, shard: number) => RefreshStub };

/** The isolate's refresh at N > 1: one path per Auth shard, and the send that picks it (`shardedRefresh`). */
export interface ShardedRefresh {
  /** Shard `k`'s path: its own snapshot, pages, filter, keys, admission and colo keys (§7.2, D-c7). */
  pathOf(k: number): RefreshPath;
  /**
   * A request routed to shard `k`: `/token` and `/get-session` served on `k`'s path (the router sends them to the
   * routing credential's shard); every DO answer read by the caller's session's shard's path (the tag of the token the
   * DO reads; a legacy token or none: shard 0), which is `k`'s unless a bad bearer routed the request (review A m1).
   */
  send(request: Request, k: number, env: Record<string, unknown>, ctx: WaitUntil | undefined, plan: unknown, routing?: AuthRouteOptions): Promise<Response>;
  /** The counters of every path built, summed. */
  stats(): RefreshWorkerStats;
}

/**
 * Per-shard refresh (#217 c4b, docs/design/auth-sharding.md §7, D-c7): shard 0's path is named as at N = 1
 * (`<binding>/<instance>`), shard k's `<binding>/<instance>:<k>`, the Auth DO it reads, so each shard has its own colo
 * entries; every path keeps its pages in the compact index, and remembers up to 10,000 / N sessions whose older colo
 * grants it refuses after a reset (an isolate's 10,000, as at N = 1). A path is built at its shard's first request. One
 * per isolate and key, as `sharedRefreshPath`: `emberAuthLazy` and the `emberAuth` it loads count every shard's path
 * (review A m3).
 */
export function shardedRefresh(key: { binding: string; instance: string }, n: number, o: ShardedRefreshOptions): ShardedRefresh {
  const id = JSON.stringify([key.binding, key.instance, n, o.project, o.basePath, o.settings, ...(o.waits ? [o.waits] : [])]);
  let s = sharded.get(id);
  if (!s) sharded.set(id, (s = buildSharded(key, n, o)));
  return s;
}

const sharded = new Map<string, ShardedRefresh>();

function buildSharded(key: { binding: string; instance: string }, n: number, o: ShardedRefreshOptions): ShardedRefresh {
  const paths = new Map<number, RefreshPath>();
  const refusedColoCap = Math.max(1, Math.floor(REFUSED_COLO_CAP / n));
  const pathOf = (k: number): RefreshPath => {
    let p = paths.get(k);
    if (!p) paths.set(k, (p = sharedRefreshPath({ binding: key.binding, instance: k === 0 ? key.instance : `${key.instance}:${k}` }, { ...o, stub: (env) => o.stub(env, k), compact: true, refusedColoCap })));
    return p;
  };
  // The token the DO itself reads (bearer, then the session cookie): a forged tag only names another shard's entry for
  // that same token, which holds no grant of it (the reset's value is the DO's `Kc(token)`). A request with neither
  // header carries none: shard 0's path, with no parse.
  const viaFrom =
    (k: number): Via =>
    async (request, env, token) => {
      const t = token !== undefined ? token : request.headers.has("authorization") || request.headers.has("cookie") ? await pathOf(k).tokenOf(request, env) : null;
      return pathOf(shardOf(t, n));
    };
  return {
    pathOf,
    send: (request, k, env, ctx, plan, routing) => pathOf(k).send(request, env, ctx, plan, viaFrom(k), routing),
    stats: () => {
      const out = emptyRefreshStats();
      const add = (to: Record<string, unknown>, from: Record<string, unknown>) => {
        for (const [f, v] of Object.entries(from)) {
          if (typeof v === "number") to[f] = (to[f] as number) + v;
          else add(to[f] as Record<string, unknown>, v as Record<string, unknown>);
        }
      };
      for (const p of paths.values()) add(out as unknown as Record<string, unknown>, p.stats as unknown as Record<string, unknown>);
      return out;
    },
  };
}

/** A feed page's shape (its MAC is checked by `#verifyPage`), or null: what a colo entry must be to be read. */
function asPage(v: unknown): AuthFeedPage | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const p = v as AuthFeedPage;
  return typeof p.ep === "string" && typeof p.kid === "string" && Number.isSafeInteger(p.n) && Number.isSafeInteger(p.head) && Number.isFinite(p.at) && typeof p.rows === "string" && typeof p.mac === "string" ? p : null;
}

/** A grant's `exp` (its session's expiry), read unverified (the DO just issued it), or null. */
function grantExp(grant: string): number | null {
  const body = fromB64url(grant.split(".")[2] ?? "");
  try {
    const exp = body ? (JSON.parse(new TextDecoder().decode(body)) as { exp?: unknown }).exp : null;
    return typeof exp === "number" ? exp : null;
  } catch {
    return null;
  }
}

/** `frac(Kc("cv:" + sid))`: the first 32 bits of the MAC over 2³² (§2.6, b5-3). */
export async function turnFraction(kc: CryptoKey, sid: string): Promise<number> {
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", kc, utf8.encode(`cv:${sid}`)));
  return (((mac[0]! << 24) >>> 0) + (mac[1]! << 16) + (mac[2]! << 8) + mac[3]!) / 2 ** 32;
}
