/**
 * The Worker side of #288's early rate-limit check: the RPC shapes and the precheck `preparePasswordPlan` runs before
 * any hash. Kept apart from `password.ts` (which loads Better Auth's scrypt) so the routing module and the lazy entry
 * can use it without loading the hasher.
 */
import type { CredentialLookup } from "./password.ts";

/**
 * Plain, RPC-serializable snapshot of a password request passed to the Auth DO so Better Auth's own rate limiter runs
 * before Worker-side scrypt hashing (#288).
 */
export type RateLimitRequest = {
  url: string;
  method: string;
  headers: [string, string][];
  body?: string;
};

/** Plain, RPC-serializable HTTP response returned by the Auth DO when an early rate-limit check refuses a request. */
export type SerializedResponse = {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: string;
};

/**
 * Answer of `Auth.credentialHash(lookup, rateLimit?)`:
 * - without `rateLimit`: `string | null | { home: number }`;
 * - with `rateLimit`: `{ response }` when refused before lookup/hashing (429, 404 from `disabledPaths`, 503
 *   `AUTH_BUSY`, 500 `AuthMisrouted`), `{ home, rateLimitChecked: true }` on an N > 1 home redirect, or
 *   `{ hash, rateLimitChecked: true }` when allowed (counted once).
 */
export type CredentialHashResult =
  | string
  | null
  | { home: number; rateLimitChecked?: true }
  | { hash: string | null; rateLimitChecked: true }
  | { response: SerializedResponse };

/**
 * Answer of `Auth.rateLimitCheck(request)`: a serialized refusal response, null when allowed (counted once), or false when
 * the limiter is off (an older object says null then too).
 */
export type RateLimitCheckResult = SerializedResponse | null | false;

/** How long a limiter that said it is off is not asked: another version of the object (a deploy, a rollback) may have it on. */
const OFF_MS = 60_000;

/** What an isolate knows of its app's limiter (`emberAuthLazy`, which cannot read the config): until when it is off. */
export interface LimiterState {
  offUntil: number;
}

export const deserializeResponse = (r: SerializedResponse): Response =>
  new Response(r.body, { status: r.status, statusText: r.statusText, headers: r.headers });

export const rateLimitRequestOf = (request: Request, body?: string): RateLimitRequest => ({
  url: request.url,
  method: request.method,
  headers: [...request.headers.entries()],
  ...(body !== undefined ? { body } : {}),
});

/**
 * During `ember deploy --gradual`, a newer Worker may call `rateLimitCheck` on an older Auth DO that does not implement
 * it yet: fall through to `handle` (where Better Auth's own limiter still runs, unskipped). Only workerd's own refusal
 * of that method matches (`The RPC receiver does not implement the method "rateLimitCheck".`); any other error,
 * including a TypeError thrown inside a newer DO, propagates (Gitar 4933822401).
 */
export const isMissingRateLimitCheckRpc = (e: unknown): boolean =>
  e instanceof Error && /\bdoes not implement the method "?rateLimitCheck"?(?![\w$])/.test(e.message);

export type PasswordPlanPrecheck = {
  /** Combined rate-limit check + credential lookup (one DO RPC on verify paths). */
  lookupWithRateLimit?: (by: CredentialLookup, rl: RateLimitRequest) => Promise<{ response: Response } | { hash: string | null; rateLimitChecked: boolean }>;
  /** Rate-limit check for password paths that make no credential lookup (hash-only or verify with missing key). */
  checkRateLimit?: (rl: RateLimitRequest) => Promise<{ response: Response } | { rateLimitChecked: boolean }>;
  /** Already checked on an earlier shard (N > 1 redirect) or before lazy fallback: never consume a second time. */
  alreadyChecked?: boolean;
};

/** Narrow Auth DO stub methods needed to run the early rate-limit check at N = 1. */
export type PasswordPrecheckStub = {
  credentialHash(lookup: CredentialLookup, rateLimit?: RateLimitRequest): Promise<CredentialHashResult>;
  rateLimitCheck?: (request: RateLimitRequest) => Promise<RateLimitCheckResult>;
};

/**
 * What `precheckForStub`'s caller adds at N > 1 (`routedFetch`): `onChecked` when the DO counted the request (so a
 * re-send after a redirect never counts it again), `onHome` for a directory shard's `{ home }` (it throws the
 * redirect), and `afterLookup` once a lookup answered a hash (A18's pad).
 */
export type PrecheckHooks = {
  onChecked?: () => void;
  onHome?: (home: number) => never;
  afterLookup?: (by: CredentialLookup) => Promise<void>;
  /** Not asked again where it said that it is off, when asking is a call of its own (`checkRateLimit`, #454). */
  limiter?: LimiterState | undefined;
};

/**
 * Build a `PasswordPlanPrecheck` against an Auth DO stub (gradual-deploy safe against older DOs); the one precheck of
 * both entry points and of `routedFetch` at N > 1 (Gitar 4933822162).
 */
export function precheckForStub(stub: PasswordPrecheckStub, alreadyChecked = false, hooks: PrecheckHooks = {}): PasswordPlanPrecheck {
  return {
    alreadyChecked,
    async lookupWithRateLimit(by, rl) {
      const res = await stub.credentialHash(by, rl);
      if (res !== null && typeof res === "object") {
        if ("response" in res) return { response: deserializeResponse(res.response) };
        if ("home" in res && hooks.onHome) {
          if (res.rateLimitChecked) hooks.onChecked?.();
          hooks.onHome(res.home);
        }
        if ("hash" in res) {
          if (res.rateLimitChecked) hooks.onChecked?.();
          await hooks.afterLookup?.(by);
          return { hash: res.hash, rateLimitChecked: res.rateLimitChecked };
        }
      }
      // Older Auth DO (ignored the 2nd argument): `handle` must still run Better Auth's limiter.
      await hooks.afterLookup?.(by);
      return { hash: typeof res === "string" ? res : null, rateLimitChecked: false };
    },
    async checkRateLimit(rl) {
      if (!stub.rateLimitCheck || (hooks.limiter && Date.now() < hooks.limiter.offUntil)) return { rateLimitChecked: false };
      try {
        const res = await stub.rateLimitCheck(rl);
        if (res) return { response: deserializeResponse(res) };
        if (res === false && hooks.limiter) hooks.limiter.offUntil = Date.now() + OFF_MS;
        hooks.onChecked?.();
        return { rateLimitChecked: true };
      } catch (e) {
        if (isMissingRateLimitCheckRpc(e)) return { rateLimitChecked: false };
        throw e;
      }
    },
  };
}
