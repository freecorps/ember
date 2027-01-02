// Private, one-shot point calls only. No public mount or fallback to an ordinary shard.
import { errorInfo, isEmberError, type FunctionErrorHandler } from "@freecorps/ember-server";
import { isPlainObject } from "@freecorps/ember-values";
import { CREDENTIAL_CONTROL, type EmberEnv } from "./config.ts";
import { ADMISSION_RETRY_S, bearer, error, failedCall, json, PlatformFailure, postBody, retryLater, stubFailure, type PlatformCall } from "./http-call.ts";
import { AdmissionLimited } from "./organizations.ts";
import { isValidShardName } from "./shard-name.ts";
import { RangeAppError, RangeOperationError } from "./range-query.ts";
import type { RangeAnswer } from "./ranges.ts";
import { parse, stringify } from "./wire.ts";

export type HttpContext = { request: Request; env: EmberEnv; ctx: ExecutionContext };
type Input = { fn: string; args: string; shard?: string; generation: number; time: number };

export function rangeHttpCall(kind: "query" | "mutation", registry: ReadonlyMap<string, unknown>, generation: number, now: () => number,
  onError: FunctionErrorHandler | undefined,
  dispatch: (input: Input, token: string, context: HttpContext, call: PlatformCall) => Promise<RangeAnswer<string | null>>) {
  const endpoint = "/api/" + kind;
  return async (request: Request, env: EmberEnv, ctx: ExecutionContext): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname.startsWith(endpoint + "/") ? url.pathname.slice(endpoint.length + 1) : "";
    if ((!path && url.pathname !== endpoint) || url.pathname === "/api/query/batch")
      return error(404, "not_found", "not found");
    if (request.method !== "POST") return error(405, "method_not_allowed", "use POST");
    const token = bearer(request, url);
    if (!token || CREDENTIAL_CONTROL.test(token)) return error(401, "unauthenticated", "invalid token");
    const header = request.headers.get("x-ember-shard");
    const names = url.searchParams.getAll("shard");
    const body = await postBody(request, !!path);
    if (body instanceof Response) return body;
    if (!isPlainObject(body)) return error(400, "bad_request", "expected an object");
    let fn: unknown, shard: unknown, args: unknown;
    if (path) {
      try {
        fn = decodeURIComponent(path);
      } catch {
        return error(400, "bad_request", "malformed function name");
      }
      if (names.length > 1 || (names.length && header !== null && header !== names[0]))
        return error(400, "bad_shard", "ambiguous shard");
      shard = names[0] ?? header ?? undefined;
      args = body;
    } else {
      // Construct a new call. The envelope cannot supply peer fields, a
      // publication, a clock or a client cache/resumption instruction.
      if (names.length || header !== null || Object.keys(body).some(k => k !== "fn" && k !== "args" && k !== "shard"))
        return error(400, "bad_request", kind === "mutation" ? "expected fn, args and shard" : "expected fn, args and optional shard");
      ({ fn, shard, args = {} } = body);
    }
    if (typeof fn !== "string" || !registry.has(fn)) return error(400, "bad_request", `expected a registered point ${kind}`);
    if (!isPlainObject(args)) return error(400, "bad_request", "args must be an object");
    if (shard !== undefined && (typeof shard !== "string" || !isValidShardName(shard)))
      return error(400, "bad_shard", "shard must be <kind>:<key>");
    const call: PlatformCall = { kind, fn, shard: shard ?? null };
    try {
      const input = { fn, args: stringify(args), ...(shard !== undefined && { shard }), time: now(), generation };
      const result = await dispatch(input, token, { request, env, ctx }, call);
      if (!result.ok) return retryLater("unavailable", "range map changed, retry");
      // Only the encoded string "null" is a successful null result.
      if (result.value === null) return error(500, "internal", "internal error");
      return json({ ok: true, value: parse(result.value) });
    } catch (e) {
      if (e instanceof AdmissionLimited) return retryLater("shard_rate_limited", "too many shard lookups", 429, ADMISSION_RETRY_S);
      if (e instanceof RangeAppError || e instanceof RangeOperationError) return json({ ok: false, error: errorInfo(e) }, 400);
      if (isEmberError(e)) {
        switch (e.code) {
          case "unauthenticated": return error(401, e.code, "invalid token");
          case "shard_refused": return error(403, e.code, "shard refused");
          case "WrongShard": case "bad_shard": case "bad_request":
            return error(400, e.code, `invalid point ${kind} or shard`);
        }
      }
      try {
        return failedCall(onError, request, env, ctx, e instanceof PlatformFailure ? e : new PlatformFailure(stubFailure(e), call, e));
      } catch {
        return error(500, "internal", "internal error");
      }
    }
  };
}
