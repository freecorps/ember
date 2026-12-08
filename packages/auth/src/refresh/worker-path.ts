/**
 * The Worker side of `/token` in `worker` mode (docs/design/auth-refresh.md §2.3–§2.4, §3.4, §3.6, §4.2, §4.4), shared
 * by `emberAuth` and `emberAuthLazy` (which imports it only when its static settings turn the mode on): §2.3's checks
 * in order for bearer requests, the isolate's feed snapshot and pages, its signing key, admission of the requests that
 * fall back, and the transport (`x-ember-grant` in, `set-auth-grant` out). Every failure is the DO path, never a
 * refusal (§3.6). Light: WebCrypto and `jose` (the minter), no Better Auth.
 */
import type { AuthFeedPage, AuthFeedSpill } from "./feed.ts";
import { hash16, openGrant, signGrant, type GrantPayload } from "./grant.ts";
import type { AuthSigningKey } from "./keys.ts";
import { mintJwt, SigningKeyImports, type ImportedSigningKey } from "./mint.ts";
import type { AuthRefreshStaticSettings } from "../settings.ts";
import {
  bearerToken,
  emptyRefreshStats,
  DRIFT_HEADER,
  FILTER_BYTES,
  filterHas,
  filterIndex,
  fromB64url,
  GRANT_HEADER,
  hashRowKey,
  PAGE_SIZE,
  pageMacInput,
  pageOf,
  REFRESH_HEADER,
  RESET_HEADER,
  ROW_BYTES,
  SET_GRANT_HEADER,
  SKEW_MS,
  spillMacInput,
  type RefreshFallbackReason,
} from "./wire.ts";

export { emptyRefreshStats, FALLBACK_REASONS, type RefreshFallbackReason, type RefreshWorkerStats } from "./wire.ts";

/** What the path calls on the Auth DO (`AuthRpc`'s refresh part). */
export interface RefreshStub {
  handle(request: Request, plan?: unknown, opts?: { refresh: boolean; prev?: string }): Promise<Response>;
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
  /** The Worker clock (tests). */
  now?: () => number;
  /** Uniform in [0, 1): refresh and hold jitter (tests). */
  random?: () => number;
  /** A session's rollout turn fraction (tests; default `frac(Kc("cv:" + sid))`). */
  turnFraction?: (sid: string) => number;
  /** Admission's hold, real time (tests; default 10 s + U[0, 5) s). */
  hold?: { ms: number; jitterMs: number };
}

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
/** A fetch older than this is taken as lost (its request ended): a new one may start. */
const STUCK_MS = 10_000;
const POLL_MS = 10;

type Snapshot = Omit<AuthFeedPage, "n" | "closed" | "rows" | "mac">;
type Copy = { n: number; closed: boolean; at: number; rows: Uint8Array };
type Coverage = "missing" | "clean" | "exact" | "spill";
type FeedKeys = { kid: string; kg: CryptoKey; kc: CryptoKey; kf: CryptoKey };
type Key = { imp: ImportedSigningKey; ep: string; seq: number; at: number; p0: number; fetchedAt: number; hk: Uint8Array; hkx: Uint8Array };
type Fallback = { reason: RefreshFallbackReason; sid?: string; prev?: string };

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
  #gen = 0;
  #running: { gen: number; at: number } | null = null;
  settled = 0;
  run(job: () => Promise<unknown>): { gen: number; p: Promise<void> | null } {
    const r = this.#running;
    if (r && Date.now() - r.at < STUCK_MS) return { gen: r.gen, p: null };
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

/** Whether `rows` (one page `n`) hold a row in `(from, head]` for one of `hashes`. */
function rowsHit(c: Copy, from: number, head: number, hashes: Uint8Array[]): boolean {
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
  filter: { ep: string; kid: string; from: number; to: number; bits: Uint8Array } | null = null;
  /** `A/2 + j` for the current P (§3.4). */
  #threshold = 0;
  /** The DO refused the mode (`RefreshDisabled`) at this Worker time. */
  #off = -Infinity;
  /** The last key fetch that left no usable key (failed, no page), and the last one a strange kid asked for. */
  #keyFailedAt = -Infinity;
  /** The key fetch running now, joined by any other (M2). */
  #keyPending: Promise<boolean> | null = null;
  /** The last refresh a stale snapshot waited for that left none within A (paced like a key fetch, b5-9). */
  #feedFailedAt = -Infinity;
  /** The last refresh an epoch mismatch with a fresh P asked for (at most one per A/2, B1). */
  #epochRefreshAt = -Infinity;
  /** The last fill that left the grant it ran for still missing (a failing DO, unverifiable pages): paced (N1). */
  #fillFailedAt = -Infinity;
  #unknownKidAt = -Infinity;
  /** A page under a kid the isolate does not know: the next feed refresh fetches the key (§4.2). */
  #kidChanged = false;
  readonly #keyFlight = new Flight();
  readonly #feedFlight = new Flight();
  #slots = 0;
  readonly #q1: object[] = [];
  readonly #q2: object[] = [];
  readonly #recent = new Map<string, number>();
  readonly #logged = new Set<string>();

  constructor(o: RefreshPathOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
    this.#random = o.random ?? Math.random;
    this.#imports = new SigningKeyImports(o.project);
  }

  get #A() {
    return this.#o.settings.feedMaxAgeMs;
  }

  /** Forwards an auth request to the Auth DO: `/token` (GET) first tries the Worker (§2.3). */
  async send(request: Request, env: Record<string, unknown>, ctx: WaitUntil | undefined, plan: unknown): Promise<Response> {
    const path = new URL(request.url).pathname;
    const route = path.startsWith(this.#o.basePath) ? path.slice(this.#o.basePath.length) : path;
    if (request.method !== "GET" || route !== "/token") return this.answer(await this.#o.stub(env).handle(request, plan, { refresh: false }));
    let fb: Fallback;
    try {
      const r = await this.#refresh(request, env, ctx);
      if (r instanceof Response) {
        this.stats.refreshes++;
        return r;
      }
      fb = r;
    } catch (e) {
      this.#logOnce("error", `ember: auth refresh failed in the Worker (DO path): ${e instanceof Error ? e.message : String(e)}`);
      fb = { reason: "error" };
    }
    this.stats.refreshFallbacks[fb.reason]++;
    const prev = request.headers.get(GRANT_HEADER);
    const opts = { refresh: true, ...(prev && prev !== "none" && prev.length <= 8192 ? { prev } : {}) };
    return this.#admit(fb.sid, async () => this.answer(await this.#o.stub(env).handle(request, plan, opts)));
  }

  /** A DO answer for the client: the internal headers stripped, the grant moved to `set-auth-grant` (§2.4, §5.1). */
  answer(r: Response): Response {
    const headers = new Headers(r.headers);
    const grant = headers.get(REFRESH_HEADER);
    const reset = headers.has(RESET_HEADER);
    if (headers.has(DRIFT_HEADER)) this.stats.claimsDrift++;
    for (const h of [REFRESH_HEADER, RESET_HEADER, DRIFT_HEADER, SET_GRANT_HEADER]) headers.delete(h);
    if (reset) headers.set(SET_GRANT_HEADER, "");
    else if (grant) headers.set(SET_GRANT_HEADER, grant);
    return new Response(r.body, { status: r.status, statusText: r.statusText, headers });
  }

  /** §2.3's checks in order; a `Response` when the Worker mints. */
  async #refresh(request: Request, env: Record<string, unknown>, ctx: WaitUntil | undefined): Promise<Response | Fallback> {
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
    const bearer = await bearerToken(request, { secret: this.#o.secret(env), requireSignature: s.requireSignature });
    // A session cookie alone is b7's (cookie requests); a bearer the session read refuses uses no session at all.
    if (bearer === "none" || bearer.token === null) return { reason: "no-token" };
    // 2. Grant.
    if (!header) return { reason: "no-grant" };
    // Cold isolate (D-b11): checks 1–2 ran first; now the key, whose answer is a snapshot by itself.
    // A grant under a kid the isolate does not know refetches the key too (§4.2), at most once per A/2 (anyone can
    // send one), and so does a key fetch that left no usable key.
    const deadline = Date.now() + COLD_WAIT_MS;
    // Only a header of the grant's shape names a kid: anything else is `bad-grant` below, with no key fetch.
    const kid = GRANT_SHAPE.exec(header)?.[1] ?? null;
    const t0 = this.#now();
    const strange = !!this.feed && kid !== null && kid !== this.feed.kid && t0 - this.#unknownKidAt >= this.#A / 2;
    if (strange || ((!this.feed || this.keyNoPage) && this.#keyFetchable())) {
      if (strange) this.#unknownKidAt = t0;
      await this.#ensure(() => !!this.feed && kid === this.feed.kid && !this.keyNoPage, this.#keyFlight, () => this.#fetchKey(env), deadline);
    }
    if (this.#disabled()) return { reason: "do-disabled" };
    const feed = this.feed;
    // No key, or one without a page (a pre-feed DO, an unreadable feed: §4.1): a keyless request, the DO path.
    if (!feed || this.keyNoPage) return { reason: "no-key" };
    // 3. MAC.
    const opened = await openGrant(header, (k) => (k === feed.kid ? feed.kg : null));
    if (!opened) return { reason: "bad-grant" };
    const g = opened.payload;
    // 4. Binding.
    if (g.th !== (await hash16(bearer.token))) return { reason: "token-mismatch" };
    const fb = (reason: RefreshFallbackReason): Fallback => ({ reason, sid: g.sid });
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
    // waited for, any other request decides at once (B1). Past A/2 + j, refresh in the background. The request decides on the snapshot it has; one a
    // background refresh adopts meanwhile serves the next (§3.4). No await between reading P and its coverage: the
    // page copies are P's (a newer snapshot drops rows below its floor, b5-17).
    let P = this.P;
    if (!P || now - P.at > this.#A) {
      if (now - this.#feedFailedAt >= this.#A / 2) {
        await this.#ensure(() => !!this.P && this.#now() - this.P.at <= this.#A, this.#feedFlight, () => this.#refreshFeed(env), deadline);
        if (!this.P || this.#now() - this.P.at > this.#A) this.#feedFailedAt = this.#now();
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
    } else if (now - P.at > this.#threshold && now - this.#feedFailedAt >= this.#A / 2) {
      // In the background with `ctx.waitUntil`, inline otherwise (§3.4). One that threw or adopted nothing starts none
      // for A/2, as the stale wait (a failing DO is not asked once per request, N1).
      const job = async () => {
        const before = this.P;
        let ok = false;
        try {
          await this.#refreshFeed(env);
          ok = this.P !== before;
        } finally {
          if (!ok) this.#feedFailedAt = this.#now();
        }
      };
      if (ctx) this.#background(this.#feedFlight, job, ctx);
      else {
        await this.#ensure(() => false, this.#feedFlight, job, Date.now() + TIER_WAIT_MS);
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
      // nor for A/2 after one that left the grant it ran for still missing (a failing DO: N1).
      if (cov === "missing" && coverable(P, g.seq) && this.#now() - P.at <= this.#A && this.#fillFetchable()) {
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
      else await this.#ensure(() => false, this.#keyFlight, () => this.#fetchKey(env), Date.now() + TIER_WAIT_MS);
    }
    if (!k.key) {
      if (this.#keyFetchable()) await this.#ensure(() => !!this.P && this.#keyCheck(this.P, this.#now()).key !== null, this.#keyFlight, () => this.#fetchKey(env), deadline);
      // The refetch adopted a newer snapshot: the effective point stays P's (E is a safe point of P, §5).
      k = this.P ? this.#keyCheck(this.P, this.#now()) : { key: null, refetch: false };
      if (!k.key || this.feed !== feed) return fb("no-key");
    }
    // The checks above may have waited (the claims version, the key): the mint is at a Worker time when P and E are
    // still within A (§3.5), never decided on an age read before the wait (M1).
    now = this.#now();
    if (now - P.at > this.#A || now - E.at > this.#A) return fb("feed-stale");
    const key = k.key;
    const jwt = await mintJwt(key, { p: g.p, sub: g.sub, iat, ttl: s.jwtTtlS, issuer });
    const next: GrantPayload = { ...g, seq: E.head, at: E.at, iat };
    const grant = await signGrant(feed.kg, feed.kid, next);
    return new Response(JSON.stringify({ token: jwt }), { status: 200, headers: { "content-type": "application/json", [SET_GRANT_HEADER]: grant } });
  }

  /**
   * Waits until `done()`, at most 250 ms per run and until `deadline`, starting or joining `job` on `flight` (joined:
   * by its published generation). Once a run of its own settles, it stops: one fetch per request at most.
   */
  async #ensure(done: () => boolean, flight: Flight, job: () => Promise<unknown>, deadline: number): Promise<void> {
    for (let i = 0; i < 2 && !done(); i++) {
      const left = Math.min(TIER_WAIT_MS, deadline - Date.now());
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
   * strange-kid wait): one at a time per isolate, a caller during one joins it, and none starts while paced (M2).
   */
  #fetchKey(env: Record<string, unknown>): Promise<boolean> {
    if (this.#keyPending) return this.#keyPending;
    if (!this.#keyFetchable()) return Promise.resolve(false);
    const p = (async () => {
      let ok = false;
      try {
        ok = await this.#loadKey(env);
      } finally {
        if (!ok) this.#keyFailedAt = this.#now();
        this.#keyPending = null;
      }
      return ok;
    })();
    this.#keyPending = p;
    return p;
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
      this.feed = { kid: imp.grant.kid, kg: imp.grant.keys.grant, kc: imp.grant.keys.cache, kf: imp.grant.keys.feed };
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
    this.#adopt(a.page, page);
    return true;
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

  /** Pages from `from` until the answer holds `page(head)` (a truncated answer only adds closed copies, §3.3). */
  async #fetchPages(env: Record<string, unknown>, from: number, upTo: number): Promise<void> {
    for (let n = from, i = 0; i < 64; i++) {
      const pages = await this.#call(() => this.#o.stub(env).invalidations({ from: n }));
      this.stats.feedReads.do++;
      if (!Array.isArray(pages) || pages.length === 0) return;
      for (const p of pages) {
        const rows = await this.#verifyPage(p);
        if (rows) this.#adopt(p, rows);
      }
      const last = pages[pages.length - 1]!;
      if (last.n >= pageOf(last.head) || last.n >= upTo) return;
      n = last.n + 1;
    }
  }

  /**
   * What a grant at `seq` needs and P lacks: closed copies (one ranged read), then the filter P pins. When the DO no
   * longer has them (folded or pruned since P), a newer snapshot first, then what it needs (§2.3 check 7).
   */
  async #fill(env: Record<string, unknown>, seq: number): Promise<void> {
    const P = this.P;
    if (!P) return this.#refreshFeed(env);
    if (!this.#fillFetchable()) return;
    let ok = false;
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
    } finally {
      if (!ok) this.#fillFailedAt = this.#now();
    }
  }

  /** No fill left the grant it ran for still missing less than A/2 ago (a failing DO, N1; as `#keyFetchable`). */
  #fillFetchable(): boolean {
    return this.#now() - this.#fillFailedAt >= this.#A / 2;
  }

  async #fillFor(env: Record<string, unknown>, P: Snapshot, seq: number): Promise<void> {
    const top = pageOf(P.head);
    for (let n = pageOf(Math.max(seq, P.floor)); n <= top; n++) {
      const c = this.pages.get(n);
      if (!c || (n < top && !c.closed)) {
        await this.#fetchPages(env, n, top);
        break;
      }
    }
    const want = P.spill;
    const f0 = this.filter;
    if (seq < P.floor && want && !(f0 && f0.ep === P.ep && f0.kid === P.kid && f0.from === want.from && f0.to === want.to)) {
      const f = await this.#call(() => this.#o.stub(env).invalidations({ spill: want.to }));
      this.stats.feedReads.do++;
      // Kept only for the epoch and kid it was built under, and only while the isolate is still on that epoch (m1).
      if (f && !Array.isArray(f) && this.feed && f.kid === this.feed.kid && f.ep === P.ep && this.P?.ep === f.ep && this.P.kid === f.kid) {
        const { mac, ...rest } = f;
        const bits = fromB64url(f.bits);
        const sig = fromB64url(mac);
        if (bits && sig && bits.length === FILTER_BYTES && (await crypto.subtle.verify("HMAC", this.feed.kf, sig, spillMacInput(rest)))) {
          if (this.P?.ep === f.ep && this.P.kid === f.kid) this.filter = { ep: f.ep, kid: f.kid, from: f.from, to: f.to, bits };
        }
      }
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
    if (!ex || (!ex.closed && (p.closed || p.at >= ex.at))) this.pages.set(p.n, { n: p.n, closed: p.closed, at: p.at, rows });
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
      if (!hit && rowsHit(c, from, P.head, hashes)) hit = "exact";
    }
    if (from < P.floor) {
      const f = this.filter;
      if (!P.spill || from < P.spill.from || !f || f.ep !== P.ep || f.kid !== P.kid || f.from !== P.spill.from || f.to !== P.spill.to) return "missing";
      if (!hit && hashes.some((h) => filterHas(f.bits, filterIndex(h)))) hit = "spill";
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
    return { inFlight: this.#slots, held: this.#q1.length + this.#q2.length };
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
    let slot = false;
    if (this.#slots < SLOTS && !this.#q1.length && !this.#q2.length) {
      this.#slots++;
      slot = true;
    } else {
      this.stats.admissionHeld++;
      const me = {};
      q.push(me);
      const hold = this.#o.hold ?? { ms: HOLD_MS, jitterMs: HOLD_JITTER_MS };
      const holdEnd = t + hold.ms + this.#random() * hold.jitterMs;
      await until(() => {
        const head = this.#q1.length ? this.#q1[0] : this.#q2[0];
        if (head !== me || this.#slots >= SLOTS) return false;
        this.#slots++;
        slot = true;
        return true;
      }, holdEnd - Date.now());
      q.splice(q.indexOf(me), 1);
    }
    if (!slot) return run();
    try {
      return await run();
    } finally {
      this.#slots--;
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
  const id = JSON.stringify([key.binding, key.instance, o.project, o.basePath, o.settings]);
  let p = paths.get(id);
  if (!p) paths.set(id, (p = new RefreshPath(o)));
  return p;
}

/** `frac(Kc("cv:" + sid))`: the first 32 bits of the MAC over 2³² (§2.6, b5-3). */
export async function turnFraction(kc: CryptoKey, sid: string): Promise<number> {
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", kc, utf8.encode(`cv:${sid}`)));
  return (((mac[0]! << 24) >>> 0) + (mac[1]! << 16) + (mac[2]! << 8) + mac[3]!) / 2 ** 32;
}
