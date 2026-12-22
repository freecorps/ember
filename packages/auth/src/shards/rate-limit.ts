/**
 * Better Auth's rate limiter on Auth shards (#217 c4a, D-c9, finishing c1-11): a key's counter lives on the shard
 * `place("rl:" + key) mod N` names, whichever shard the request reached, so one client's budget is one budget at any N.
 * The limiter's `customStorage.consume` (Better Auth 1.7) calls that shard (`consume` RPC); there it runs Better Auth's
 * own database storage (`createDatabaseStorageWrapper`, not exported: ported as is over the shard's local `rateLimit`
 * table). A shard that does not answer fails the request closed, `AUTH_BUSY` (503, `Retry-After: 1`, D-c14: a remote
 * call that cannot finish), never a request let through uncounted.
 */
import { APIError, isAPIError } from "better-auth/api";
import { toResponse } from "better-call";
import { AUTH_MISROUTED, place, type PlaceKey } from "../routing.ts";
import { AUTH_BUSY, authBusy } from "./reservations.ts";

export interface RateLimitRule {
  window: number;
  max: number;
}
export interface RateLimitConsume {
  key: string;
  rule: RateLimitRule;
}
export interface ConsumeAnswer {
  allowed: boolean;
  retryAfter: number | null;
}
/**
 * The `consume` RPC's answer: the count, or the shard's refusal of a key that is not its own (`AuthMisrouted`, §2.1),
 * carried as a value so that it crosses the RPC whatever workerd keeps of a thrown error.
 */
export type ConsumeRpcAnswer = ConsumeAnswer | { misrouted: string };

type Where = { field: string; value: unknown; operator?: "lte" | "gt" | "lt" };
interface RateLimitRow {
  count: number;
  lastRequest: number | string;
}
/** What the port reads of Better Auth's context. */
export interface RateLimitContext {
  adapter: {
    findMany(q: { model: string; where: Where[] }): Promise<unknown[]>;
    create(q: { model: string; data: Record<string, unknown> }): Promise<unknown>;
    incrementOne(q: { model: string; where: Where[]; increment: Record<string, number>; set: Record<string, unknown> }): Promise<unknown>;
    deleteMany(q: { model: string; where: Where[] }): Promise<unknown>;
  };
  rateLimit: { window: number; customRules?: Record<string, unknown> };
  options: { plugins?: Array<{ rateLimit?: Array<{ window: number }> }> };
  runInBackgroundOrAwait(p: Promise<unknown>): unknown;
  logger: { error(message: string, e: unknown): void };
}

const model = "rateLimit";
const retryAfterOf = (lastRequest: number, window: number) => Math.ceil((lastRequest + window * 1000 - Date.now()) / 1000);

/** Better Auth 1.7.28's `createDatabaseStorageWrapper(ctx).consume`, over `ctx.adapter` (the shard's own rows). */
export function localConsume(ctx: RateLimitContext): (key: string, rule: RateLimitRule) => Promise<ConsumeAnswer> {
  const db = ctx.adapter;
  // `getConfiguredRateLimitWindows`: the base window, the default special rules' (10 s, 60 s), plugins', custom rules'.
  // Read at each prune, as the rules are at each request: a window that grew keeps its rows (#497).
  const configured = () => {
    const windows = [ctx.rateLimit.window, 10, 60, ...(ctx.options.plugins ?? []).flatMap((p) => (p.rateLimit ?? []).map((r) => r.window))];
    for (const r of Object.values(ctx.rateLimit.customRules ?? {})) if (r && typeof r === "object" && "window" in r) windows.push(Number(r.window));
    return Math.max(...windows.filter((w) => Number.isFinite(w) && w > 0));
  };
  /** The longest window a rule had when it counted, a function rule's included. */
  let longest = 0;
  const readRow = async (key: string): Promise<{ count: number; lastRequest: number } | undefined> => {
    const row = (await db.findMany({ model, where: [{ field: "key", value: key }] }))[0] as RateLimitRow | undefined;
    return row ? { count: Number(row.count), lastRequest: Number(row.lastRequest) } : undefined;
  };
  const prune = async (now: number) => {
    longest = Math.max(longest, configured());
    await ctx.runInBackgroundOrAwait(
      db
        .deleteMany({ model, where: [{ field: "lastRequest", operator: "lt", value: now - longest * 1000 }] })
        .then(() => undefined)
        .catch((e: unknown) => ctx.logger.error("Error pruning rate limit rows", e)),
    );
  };
  const consume = async (key: string, rule: RateLimitRule): Promise<ConsumeAnswer> => {
    if (rule.window > longest) longest = rule.window;
    const windowMs = rule.window * 1000;
    const data = await readRow(key);
    const now = Date.now();
    if (!data) {
      try {
        await db.create({ model, data: { key, count: 1, lastRequest: now } });
        return { allowed: true, retryAfter: null };
      } catch (e) {
        if (!(await readRow(key))) throw e;
        return consume(key, rule);
      }
    }
    if (now - data.lastRequest >= windowMs) {
      const reset = await db.incrementOne({ model, where: [{ field: "key", value: key }, { field: "lastRequest", operator: "lte", value: data.lastRequest }], increment: {}, set: { count: 1, lastRequest: now } });
      if (!reset) return consume(key, rule);
      await prune(now);
      return { allowed: true, retryAfter: null };
    }
    const counted = await db.incrementOne({
      model,
      where: [{ field: "key", value: key }, { field: "lastRequest", operator: "gt", value: now - windowMs }, { field: "count", operator: "lt", value: rule.max }],
      increment: { count: 1 },
      set: { lastRequest: now },
    });
    if (counted) return { allowed: true, retryAfter: null };
    const fresh = await readRow(key);
    if (!fresh || now - fresh.lastRequest >= windowMs) return consume(key, rule);
    return { allowed: false, retryAfter: retryAfterOf(fresh.lastRequest, rule.window) };
  };
  return consume;
}

/**
 * `localConsume` over a context that resolves later (Better Auth's `$context`), built once per shard: the build's
 * promise is the memo (single flight), so concurrent first calls share one consumer; a failed build is not kept, and
 * the next call builds again (gotcha 2).
 */
export function lazyConsume(ctx: () => Promise<RateLimitContext>, build: (ctx: RateLimitContext) => ReturnType<typeof localConsume> = localConsume): ReturnType<typeof localConsume> {
  let consumer: Promise<ReturnType<typeof localConsume>> | null = null;
  return async (key, rule) => {
    const c = (consumer ??= ctx()
      .then(build)
      .catch((e: unknown) => {
        consumer = null;
        throw e;
      }));
    return (await c)(key, rule);
  };
}

/**
 * The limiter's `customStorage` on an Auth shard: the key's own shard counts it, this one (`local`) or another
 * (`remote`, the `consume` RPC). A remote failure is `AUTH_BUSY`.
 */
export function routedRateLimit(o: {
  n: number;
  self: number;
  placeKey: () => Promise<PlaceKey>;
  local: (m: RateLimitConsume) => Promise<ConsumeAnswer>;
  remote: (shard: number, m: RateLimitConsume) => Promise<ConsumeRpcAnswer>;
}): { consume(key: string, rule: RateLimitRule): Promise<ConsumeAnswer> } {
  return {
    async consume(key, rule) {
      const k = (await place(await o.placeKey(), `rl:${key}`)) % o.n;
      const m = { key, rule: { window: rule.window, max: rule.max } };
      if (k === o.self) return o.local(m);
      let answer: ConsumeRpcAnswer;
      try {
        answer = await o.remote(k, m);
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        console.error(`ember: auth rate limit: Auth shard ${k} could not count ${JSON.stringify(key)}: ${why}`);
        throw authBusy(`the rate limit's Auth shard ${k} did not answer`);
      }
      // A shard that refused the key as not its own is a routing bug (§2.1), never "busy": a 500 naming it, logged.
      if ("misrouted" in answer) {
        console.error(`ember: auth rate limit: ${answer.misrouted}`);
        throw new APIError("INTERNAL_SERVER_ERROR", { code: AUTH_MISROUTED, message: answer.misrouted });
      }
      return answer;
    },
  };
}

/**
 * The limiter runs in Better Auth's router `onRequest`, outside the router's own catch: its `AUTH_BUSY` would escape
 * `auth.handler`. The Auth shard answers it (and the limiter's `AuthMisrouted`) as Better Auth answers an `APIError`;
 * anything else is rethrown.
 */
export function busyAnswer(e: unknown): Response {
  const code = isAPIError(e) ? (e.body as { code?: unknown } | undefined)?.code : undefined;
  if (code === AUTH_BUSY || code === AUTH_MISROUTED) return toResponse(e);
  throw e;
}
