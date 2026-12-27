/**
 * Ember's side of the session lookup (`remoteAuth({ sessionLookup })`, PLAN §22 L14): turns the origin's answer into
 * the verifier's `sessionCheck`. Fail closed: a timeout, a network error, a non-200 or a malformed answer denies the
 * sensitive call and logs one line; it throws `AuthUnavailable` (could not check, #424: the Worker answers 503
 * `auth_unavailable`), never false (an ended session, a 401). Answers are cached per session: positive ones for `cacheMs` (default 0, none),
 * negative ones until the JWT expires (a dead session does not come back). No Cloudflare APIs here.
 */
import type { JWTPayload } from "jose";
import { authUnavailable, until } from "./verify-core.ts";
import {
  isSessionAlive,
  parseSessionLookupAnswer,
  SESSION_LOOKUP_HEADER,
  SESSION_LOOKUP_SECRET_ENV,
  signSessionLookup,
  type SessionLookupAnswer,
} from "./session-lookup.ts";

export type SessionLookupClaims = JWTPayload & { sub: string; sid: string };

/** A custom integration: answer whether the session in these (verified) claims is alive. */
export type SessionLookupFn = (claims: SessionLookupClaims) => Promise<SessionLookupAnswer> | SessionLookupAnswer;

interface SessionLookupCommon {
  /** Longest wait for the origin before failing closed. Default 2000 ms. */
  timeoutMs?: number;
  /**
   * How long an `active` answer is reused for the same session. Default 0: every sensitive call asks the origin (a
   * session revoked there is refused on the next call). Any value is capped by the session's and the JWT's expiry.
   */
  cacheMs?: number;
}

export type SessionLookupSettings =
  | SessionLookupFn
  | (SessionLookupCommon & {
      /** The origin's endpoint (`POST`, signed `{ sid, sub }`). */
      url: string;
      /** Env var holding the shared secret. Default `SESSION_LOOKUP_SECRET` (`ember env set`). */
      secretEnv?: string;
      /** The secret itself (tests, or a Worker that resolves it otherwise); wins over `secretEnv`. */
      secret?: string;
    })
  | (SessionLookupCommon & { check: SessionLookupFn });

export const DEFAULT_SESSION_LOOKUP_TIMEOUT_MS = 2000;
/** A lookup that got no answer (logged): why. */
type Failed = { failed: string };
/** How long after its deadline a lookup without an answer counts as lost. */
const LOST_SLACK_MS = 250;
/** A lookup under way. `answer`: what the one that asks publishes. `next`: once this one was lost, the one asked instead. */
type Asked = { at: number; answer: SessionLookupAnswer | Failed | null; next: Asked | null };
/** Most cached answers per isolate. */
export const MAX_CACHED_SESSIONS = 10_000;
const MAX_CACHED = MAX_CACHED_SESSIONS;

export interface SessionCheckDeps {
  fetch: typeof fetch;
  env: () => Record<string, unknown>;
  now?: () => number;
  log?: (line: string) => void;
}

/** Where the lookup goes, for log lines and the dashboard's message. */
export const sessionLookupTarget = (s: SessionLookupSettings): string => (typeof s === "function" || "check" in s ? "custom sessionLookup" : s.url);

export function createSessionCheck(settings: SessionLookupSettings, deps: SessionCheckDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.warn(line));
  const common: SessionLookupCommon = typeof settings === "function" ? {} : settings;
  const timeoutMs = Math.max(1, common.timeoutMs ?? DEFAULT_SESSION_LOOKUP_TIMEOUT_MS);
  const cacheMs = Math.max(0, common.cacheMs ?? 0);
  const target = sessionLookupTarget(settings);
  const cache = new Map<string, { alive: boolean; until: number }>();
  /** The lookups under way, by session. */
  const inflight = new Map<string, Asked>();
  const stats = { lookups: 0, failures: 0, cacheHits: 0 };

  const fail = (why: string): Failed => {
    stats.failures++;
    log(`ember auth: session lookup (${target}) failed: ${why}; sensitive call denied (fail closed)`);
    return { failed: why };
  };

  /**
   * One deadline per lookup (one timer): it aborts the request and bounds the request, the answer's body and a custom
   * check together, whether or not the `fetch` honours the signal. `done` clears the timer, so a quick answer leaves
   * none pending (`AbortSignal.timeout` cannot be cleared).
   */
  const deadline = () => {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctl.abort();
        reject(new Error(`no answer within ${timeoutMs} ms`));
      }, timeoutMs);
    });
    // Never an unhandled rejection: every use races it.
    expired.catch(() => undefined);
    const within = <T>(p: Promise<T>): Promise<T> => Promise.race([p, expired]);
    return { signal: ctl.signal, within, done: () => clearTimeout(timer) };
  };

  async function ask(claims: SessionLookupClaims): Promise<SessionLookupAnswer | Failed> {
    stats.lookups++;
    const d = deadline();
    try {
      if (typeof settings === "function" || "check" in settings) {
        const fn = typeof settings === "function" ? settings : settings.check;
        return parseSessionLookupAnswer(await d.within(Promise.resolve(fn(claims)))) ?? fail("the custom check returned no { active: boolean }");
      }
      const secret = settings.secret ?? deps.env()[settings.secretEnv ?? SESSION_LOOKUP_SECRET_ENV];
      if (typeof secret !== "string" || !secret) return fail(`no secret (set ${settings.secretEnv ?? SESSION_LOOKUP_SECRET_ENV} with \`ember env set\`)`);
      const body = JSON.stringify({ sid: claims.sid, sub: claims.sub });
      const res = await d.within(
        (async () =>
          deps.fetch(settings.url, {
            method: "POST",
            headers: { "content-type": "application/json", [SESSION_LOOKUP_HEADER]: await signSessionLookup(body, secret, now()) },
            body,
            // A redirect fails the lookup: the signed request goes to `url` and nowhere else.
            redirect: "manual",
            signal: d.signal,
          }))(),
      );
      if (res.status !== 200) {
        // Bounded too: a cancel that never settles must not hold the lookup (and its inflight entry) forever.
        await d.within(res.body?.cancel() ?? Promise.resolve()).catch(() => undefined);
        return fail(`HTTP ${res.status}${res.status >= 300 && res.status < 400 ? ", a redirect, which is not followed: set sessionLookup.url to the address that answers" : ""}`);
      }
      const answer = parseSessionLookupAnswer(await d.within(res.json() as Promise<unknown>).catch(() => null));
      return answer ?? fail("the answer is not { active: boolean }");
    } catch (e) {
      return fail((e as Error)?.message ?? String(e));
    } finally {
      d.done();
    }
  }

  /**
   * One question at a time per session: a call during one joins it by its answer, looked at on the call's own timers,
   * never by its promise. A request that ends (or an object that is reset) while it asks runs nothing any more, not
   * even its deadline, and its entry would hold every later sensitive call of that session. Past the deadline it is
   * lost, and one of those that waited asks for them: the others find its lookup by `next`, however late their timers
   * fire, also when it has been answered (and left the map) by then.
   */
  async function askOnce(key: string, claims: SessionLookupClaims): Promise<SessionLookupAnswer | Failed> {
    let lost: Asked | null = null;
    for (let r = inflight.get(key) ?? null; r; r = r.next) {
      const running = r;
      await until(() => running.answer !== null, running.at + timeoutMs + LOST_SLACK_MS - Date.now());
      if (running.answer) return running.answer;
      lost = running;
    }
    const mine: Asked = { at: Date.now(), answer: null, next: null };
    if (lost) lost.next = mine;
    inflight.set(key, mine);
    try {
      return (mine.answer = await ask(claims));
    } finally {
      if (inflight.get(key) === mine) inflight.delete(key);
    }
  }

  /**
   * Bounded cache, O(1) per insert: a full cache drops its oldest entry (Map order is insertion order; a renewed entry
   * moves to the end). Expired entries are dropped when read.
   */
  const remember = (key: string, alive: boolean, until: number) => {
    if (until <= now()) return;
    if (cache.has(key)) cache.delete(key);
    else if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(key, { alive, until });
  };

  async function check(claims: SessionLookupClaims): Promise<boolean> {
    const key = `${claims.sub}\u0000${claims.sid}`;
    const hit = cache.get(key);
    if (hit && hit.until > now()) {
      stats.cacheHits++;
      return hit.alive;
    }
    if (hit) cache.delete(key);
    const answer = await askOnce(key, claims);
    // An error: never cached (the next call asks again), and never an ended session: the check could not be made.
    if ("failed" in answer) throw authUnavailable(`session lookup (${target}) failed: ${answer.failed}`);
    const t = now();
    const jwtExp = typeof claims.exp === "number" ? claims.exp * 1000 : t;
    const alive = isSessionAlive(answer, t);
    if (alive) {
      if (cacheMs > 0) remember(key, true, Math.min(t + cacheMs, answer.expiresAt ?? Infinity, jwtExp));
    } else {
      remember(key, false, jwtExp);
    }
    return alive;
  }

  return { check, stats: () => ({ ...stats }), clear: () => cache.clear() };
}
