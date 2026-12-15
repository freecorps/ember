/**
 * Worker-side password hashing (PLAN §9, §20 R7).
 *
 * scrypt costs ~36 ms locally / ~96 ms in production. Running it inside the single `Auth` DO caps
 * the whole app at ~10 sign-ups/s, and Better Auth hashes inside `runWithTransaction` (sign-up),
 * so a call-back hasher (RpcTarget) would hold a storage transaction open across an RPC. Instead:
 *
 * 1. The Worker reads the JSON body of password-bearing endpoints (`PASSWORD_RULES`).
 * 2. New passwords (`hash` fields) are hashed in the Worker.
 * 3. Passwords to check (`verify` field) are verified in the Worker against the stored hash,
 *    fetched with one cheap internal RPC (`Auth.credentialHash`, a SQL read by email, username, phone number or
 *    session). If no hash exists the Worker hashes the password anyway, so Better Auth's anti-enumeration dummy hash
 *    is free and an unknown user costs the same as a known one.
 * 4. The request is forwarded unchanged to the DO over RPC together with a `PasswordPlan`
 *    (`{ hashes, verdicts }`). The DO's `password.hash/verify` hooks answer from the plan with no
 *    CPU work. A verdict only applies to the exact (hash, password) pair it was computed for, so
 *    it can never vouch for a different account.
 *
 * Plans only travel over Worker→DO RPC (never HTTP), so clients cannot forge them. Endpoints not
 * in the table fall back to hashing in the DO (counted in `stats().localHashes`), or fail when
 * `strictHashing` is on.
 */
import { hashPassword, verifyPassword } from "better-auth/crypto";
import type { PasswordHooks } from "./options.ts";

export type PasswordPlan = {
  /** plaintext → hash computed in the Worker. */
  hashes: [password: string, hash: string][];
  /** (stored hash, candidate password) → result computed in the Worker. */
  verdicts: { hash: string; password: string; ok: boolean }[];
  /**
   * Set when the Worker already checked (and consumed once) Better Auth's rate limiter on the Auth DO before hashing
   * (#288). `Auth.handle` skips `onRequestRateLimit` for this request so it is never counted twice.
   */
  rateLimitChecked?: true;
};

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

/** Answer of `Auth.rateLimitCheck(request)`: a serialized refusal response, or null when allowed (counted once). */
export type RateLimitCheckResult = SerializedResponse | null;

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
 * it yet: fall through to `handle` (where Better Auth's own limiter still runs, unskipped). Any other error propagates.
 */
export const isMissingRateLimitCheckRpc = (e: unknown): boolean =>
  e instanceof TypeError && /does not implement.*rateLimitCheck|is not a function/i.test(e.message);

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

/** Build a `PasswordPlanPrecheck` against an N = 1 Auth DO stub (gradual-deploy safe against older DOs). */
export function precheckForStub(stub: PasswordPrecheckStub, alreadyChecked = false): PasswordPlanPrecheck {
  return {
    alreadyChecked,
    async lookupWithRateLimit(by, rl) {
      const res = await stub.credentialHash(by, rl);
      if (res !== null && typeof res === "object") {
        if ("response" in res) return { response: deserializeResponse(res.response) };
        if ("hash" in res) return { hash: res.hash, rateLimitChecked: res.rateLimitChecked };
      }
      // Older Auth DO (ignored the 2nd argument): `handle` must still run Better Auth's limiter.
      return { hash: typeof res === "string" ? res : null, rateLimitChecked: false };
    },
    async checkRateLimit(rl) {
      if (!stub.rateLimitCheck) return { rateLimitChecked: false };
      try {
        const res = await stub.rateLimitCheck(rl);
        if (res) return { response: deserializeResponse(res) };
        return { rateLimitChecked: true };
      } catch (e) {
        if (isMissingRateLimitCheckRpc(e)) return { rateLimitChecked: false };
        throw e;
      }
    },
  };
}

/**
 * What `Auth.credentialHash` looks the stored hash up by. `username` and `phoneNumber` are newer than the others: an
 * `Auth` object from before them (only during a deploy) reads such a lookup as a session lookup with no headers and
 * answers null, so the Worker hashes and the DO verifies locally (or fails under `strictHashing`).
 */
export type CredentialLookup = { email: string } | { username: string } | { phoneNumber: string } | { headers: [string, string][] };

export { assertPasswordRules, CREDENTIAL_KEYS, PASSWORD_RULES, type CredentialKey, type PasswordRule } from "./password-rules.ts";
import { PASSWORD_RULES, type PasswordRule } from "./password-rules.ts";

/** The lookup for a `verify` rule, from the body (or the request's headers), or null when the body has no key. */
function lookupOf(v: NonNullable<PasswordRule["verify"]>, body: Record<string, unknown>, request: Request): CredentialLookup | null {
  if (v.by === "session") return { headers: [...request.headers.entries()] };
  const key = body[v.keyField ?? v.by];
  if (typeof key !== "string" || key.length === 0 || key.length > 1024) return null;
  return v.by === "email" ? { email: key } : v.by === "username" ? { username: key } : { phoneNumber: key };
}

export const defaultHasher: PasswordHooks = {
  hash: (password) => hashPassword(password),
  verify: ({ hash, password }) => verifyPassword({ hash, password }),
};

export const emptyPlan = (): PasswordPlan => ({ hashes: [], verdicts: [] });

/**
 * Build the plan for a request in the Worker. Returns the (re-readable) request to forward and the
 * plan, or `plan: undefined` when the endpoint needs no password work, or `response` when an early
 * rate-limit check refused the request before any scrypt work ran (#288).
 */
export async function preparePasswordPlan(
  request: Request,
  route: string,
  hasher: PasswordHooks,
  lookup: (by: CredentialLookup) => Promise<string | null>,
  rules: Record<string, PasswordRule> = PASSWORD_RULES,
  precheck?: PasswordPlanPrecheck,
): Promise<{ request: Request; plan: PasswordPlan | undefined; response?: Response }> {
  const rule = rules[route];
  if (!rule || request.method !== "POST") return { request, plan: undefined };
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) return { request, plan: undefined };
  const text = await request.text();
  const forward = new Request(request, { body: text });
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object") return { request: forward, plan: undefined };
    body = parsed as Record<string, unknown>;
  } catch {
    return { request: forward, plan: undefined };
  }
  const toHash: string[] = [];
  for (const field of rule.hash ?? []) {
    const pw = body[field];
    if (typeof pw === "string" && pw.length > 0 && pw.length <= 1024) toHash.push(pw);
  }
  const v = rule.verify;
  const candidate = v ? body[v.field] : undefined;
  const hasVerify = !!(v && typeof candidate === "string" && candidate.length <= 1024);
  const key = hasVerify ? lookupOf(v!, body, request) : null;
  const willVerify = hasVerify && (key !== null || (candidate as string).length > 0);
  if (toHash.length === 0 && !willVerify) {
    return { request: forward, plan: precheck?.alreadyChecked ? { ...emptyPlan(), rateLimitChecked: true } : undefined };
  }

  let rateLimitChecked = precheck?.alreadyChecked === true;
  let stored: string | null = null;
  if (key !== null) {
    if (!rateLimitChecked && precheck?.lookupWithRateLimit) {
      const res = await precheck.lookupWithRateLimit(key, rateLimitRequestOf(request, text));
      if ("response" in res) return { request: forward, plan: undefined, response: res.response };
      stored = res.hash;
      rateLimitChecked = res.rateLimitChecked;
    } else {
      stored = await lookup(key);
    }
  } else if (!rateLimitChecked && precheck?.checkRateLimit) {
    const res = await precheck.checkRateLimit(rateLimitRequestOf(request, text));
    if ("response" in res) return { request: forward, plan: undefined, response: res.response };
    rateLimitChecked = res.rateLimitChecked;
  }

  const plan = emptyPlan();
  if (rateLimitChecked) plan.rateLimitChecked = true;
  const jobs: Promise<void>[] = [];
  for (const pw of toHash) {
    jobs.push(hasher.hash(pw).then((h) => void plan.hashes.push([pw, h])));
  }
  if (hasVerify) {
    if (stored) {
      jobs.push(
        hasher.verify({ hash: stored, password: candidate as string }).then((ok) => {
          plan.verdicts.push({ hash: stored, password: candidate as string, ok });
        }),
      );
    } else if ((candidate as string).length > 0) {
      // Better Auth hashes the candidate to equalize timing when the user is unknown.
      jobs.push(hasher.hash(candidate as string).then((h) => void plan.hashes.push([candidate as string, h])));
    }
  }
  await Promise.all(jobs);
  return { request: forward, plan };
}

/** Thrown in the DO when `strictHashing` is on and a hash/verify was not precomputed. */
export class LocalHashError extends Error {
  constructor(what: string) {
    super(`auth: ${what} was not precomputed by the Worker and strictHashing is on`);
    this.name = "LocalHashError";
  }
}
