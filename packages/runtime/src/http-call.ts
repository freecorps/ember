// Shared POST parsing and failure responses. No handler or routing decisions here.
import { MAX_HTTP_BODY_BYTES, type FunctionErrorHandler, type FunctionErrorKind } from "@freecorps/ember-server";
import { readLimitedText } from "./body.ts";
import type { EmberEnv } from "./config.ts";
import { labelOf, messageOf, reportFunctionError } from "./on-error.ts";
import { heldBack, unreported } from "./token-checks.ts";
import { isUnmarkedFailure, refusedCommit } from "./turn-guard.ts";
import { parse, stringify } from "./wire.ts";

export const json = (body: unknown, status = 200) =>
  new Response(stringify(body), { status, headers: { "content-type": "application/json" } });

export const error = (status: number, code: string, message: string) => json({ ok: false, error: { code, message } }, status);

/** `Retry-After` (seconds) of a 503 the platform caused (`unavailable`, `auth_unavailable`; #424). */
export const PLATFORM_RETRY_AFTER_S = 1;

/**
 * The call a platform failure interrupted, as `onError` hears of it and the log names it (never the URL's query: it
 * may carry `?token=`). `silent`: no function ran (a socket's upgrade): logged, not told to `onError`.
 */
export type PlatformCall = { fn: string; kind: FunctionErrorKind; shard: string | null; silent?: true };

/**
 * The platform, not the caller, failed a request (#424): the auth hook threw while checking its token
 * (`auth_unavailable`: the Auth DO's session lookup failed, so the token was neither found valid nor invalid), or a
 * Durable Object stub's RPC threw (`unavailable`: an overloaded, reset or unreachable object). Thrown by `verify` and
 * `rpc`, answered by `fetch`'s catch: 503 with `Retry-After`, told to `onError`. Never an application error: those
 * are outcomes of the RPC, answered as before.
 */
export class PlatformFailure extends Error {
  constructor(
    readonly code: "unavailable" | "auth_unavailable" | "internal",
    readonly call: PlatformCall,
    readonly thrown: unknown,
  ) {
    super(`${code}: ${messageOf(thrown)}`);
    this.name = "PlatformFailure";
  }
}

/**
 * Whether what a Durable Object stub threw is worth retrying: Cloudflare marked it (`retryable` / `overloaded`), or it
 * is one that Cloudflare does not mark: a commit the transaction guard had refused (turn-guard.ts, #493), or its own
 * internal error.
 */
const retryableThrow = (e: unknown): boolean => {
  if (isUnmarkedFailure(e)) return true;
  const x = e as { retryable?: unknown; overloaded?: unknown } | null;
  return typeof x === "object" && x !== null && (x.retryable === true || x.overloaded === true);
};

/**
 * What an exception out of a Durable Object stub's RPC is: `unavailable` (503, retry) when the platform raised it (the
 * stub marked it retryable or overloaded, it is a refused commit or the platform's own internal error, or it did not come from the object's own code: no `remote`), `internal`
 * (500) when the object's own code threw it without such a mark (a bug or a deliberate refusal: retrying cannot help).
 */
export const stubFailure = (e: unknown): "unavailable" | "internal" => (retryableThrow(e) || (e as { remote?: unknown } | null)?.remote !== true ? "unavailable" : "internal");

/** `f()`, or a `PlatformFailure` when the Durable Object stub's RPC throws (#424; `stubFailure` says which). */
export async function rpc<T>(call: PlatformCall, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    throw new PlatformFailure(stubFailure(e), call, e);
  }
}

/** 503 `{ ok: false, error: { code, message } }` with `Retry-After`: the same call may be sent again (#424). */
export function retryLater(code: string, message: string, status = 503, afterS = PLATFORM_RETRY_AFTER_S): Response {
  const res = error(status, code, message);
  res.headers.set("retry-after", String(afterS));
  res.headers.set("cache-control", "no-store");
  return res;
}

/** When a caller over `admitShard`'s limit may try again (a Rate Limiting binding counts by 10 or 60 seconds). */
export const ADMISSION_RETRY_S = 10;

/** A request's path for a log line (`failed`), never its query; "?" for a URL that does not parse. */
function pathOf(request: Request): string {
  try {
    return new URL(request.url).pathname;
  } catch {
    return "?";
  }
}

export function bearer(request: Request, url: URL): string | null {
  const h = request.headers.get("authorization");
  if (h?.toLowerCase().startsWith("bearer ")) return h.slice(7).trim() || null;
  return url.searchParams.get("token");
}

export const tooLarge = () => error(413, "too_large", `the request body is at most ${MAX_HTTP_BODY_BYTES} bytes`);

export async function postBody(request: Request, perFn: boolean): Promise<Record<string, unknown> | Response> {
  try {
    // Read before the token is checked (the body may name the shard): bounded, so no caller, signed in or not,
    // makes the Worker buffer more than `MAX_HTTP_BODY_BYTES` (a `content-length` over it is refused unread).
    const text = await readLimitedText(request, MAX_HTTP_BODY_BYTES);
    if (text === null) return tooLarge();
    const b = text || !perFn ? parse(text) : {};
    if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error();
    return b as Record<string, unknown>;
  } catch {
    return error(400, "bad_request", perFn ? "body must be a JSON object (the arguments)" : "body must be a JSON object {fn, args, shard}");
  }
}

/**
 * What `fetch` answers for an exception that reached it. A `PlatformFailure` (#424): 503 with `Retry-After`,
 * `auth_unavailable` or `unavailable`, or 500 `internal` for a stub's permanent failure (`stubFailure`), told to
 * `onError` with the platform's message and stack (the caller gets a fixed message). Anything else escaped by
 * mistake (defence in depth: never Cloudflare's bare 1101): 503 `unavailable` when it is worth retrying
 * (`retryableThrow`), else 500 `internal`; told to `onError` as the request's (`kind: "http"`). The log names the call (method
 * and path, the shard), never the URL's query.
 */
export function failedCall(onError: FunctionErrorHandler | undefined, request: Request, env: EmberEnv, ctx: ExecutionContext, e: unknown): Response {
  const known = e instanceof PlatformFailure ? e : null;
  const thrown = known ? known.thrown : e;
  const code = known?.code ?? (retryableThrow(e) ? "unavailable" : "internal");
  // The hook holds this client's tokens back for now (#674): no failure, and as many as the client sends, so neither logged nor told to `onError`.
  const held = code === "auth_unavailable" ? heldBack(thrown) : null;
  if (held !== null) return retryLater(code, `too many session tokens from this address were refused: retry in ${held} s`, 429, held);
  if (code === "auth_unavailable" && unreported(thrown)) return retryLater(code, "the session could not be checked: retry");
  const { silent, ...call }: PlatformCall = known ? known.call : { fn: `${labelOf(request.method, 16)} ${labelOf(pathOf(request))}`, kind: "http", shard: null };
  // Names a request chose (the function, the shard) escaped and bounded, as `reportFunctionError` reports them.
  console.error(`ember: ${call.kind} ${labelOf(call.fn)}${call.shard ? ` on ${labelOf(call.shard)}` : ""}: ${code}: ${labelOf(messageOf(thrown), 300)}`);
  const report = silent ? undefined : reportFunctionError(onError, env, { ...call, error: { code, message: messageOf(thrown) }, thrown });
  if (report && typeof ctx?.waitUntil === "function") ctx.waitUntil(report);
  if (code === "internal") return error(500, code, "internal error");
  if (code === "auth_unavailable") return retryLater(code, "the session could not be checked: retry");
  const where = call.shard ?? "the shard";
  // Over HTTP a mutation carries no id the shard deduplicates: one that failed on the way may have committed. The
  // reset fails every pending call, one whose own transaction was saved in an earlier turn included.
  const refused = refusedCommit(messageOf(thrown));
  if (refused) return retryLater(code, call.kind === "mutation" ? `${where} ${refused}; this mutation may have run if it had finished before: retry` : `${where} ${refused}: retry`);
  return retryLater(code, call.kind === "mutation" ? `${where} did not answer; the mutation may have run: retry` : `${where} could not be reached: retry`);
}
