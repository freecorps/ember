// `defineApp({ onError })` (contracts.md "Sentry", "Hook de erros"): the runtime tells the app's handler of every
// unhandled function error, after the caller got its failure. Off (one property read) when the app does not pass it.
//
// Called from: actions and HTTP routes (actions.ts, with the thrown value's stack), and the shard's mutations, jobs
// and one-shot queries (shard.ts, from the wire error: no stack there). Subscription re-runs are not reported (the
// same failure would be reported on every invalidation); the query that first fails is.

import { isReportableError, type FunctionErrorHandler, type FunctionErrorKind } from "@freecorps/ember-server";
import { appEnv } from "./config.ts";

/** An error's message for a log line or a report: its first 300 characters. */
export const messageOf = (e: unknown): string => String((e as Error | null)?.message ?? e).slice(0, 300);

/**
 * A name a request chose (a function, a shard, a method and path) as a log line or a report carries it (#424): control
 * characters escaped (no forged log line), at most `max` characters (no megabyte of it per failing request).
 */
export function labelOf(s: string, max = 200): string {
  const clean = s.replace(/[\x00-\x1f\x7f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** What a report carries of a message and a stack: bounded, whatever the thrower put in them. */
const MAX_REPORT_MESSAGE = 1_000;
const MAX_REPORT_STACK = 4_096;

/** A stack for a report: its first line (which repeats the message) cut like the message, the whole bounded. */
function stackOf(stack: string): string {
  const nl = stack.indexOf("\n");
  const head = nl === -1 ? stack : stack.slice(0, nl);
  return ((head.length > MAX_REPORT_MESSAGE ? `${head.slice(0, MAX_REPORT_MESSAGE)}…` : head) + (nl === -1 ? "" : stack.slice(nl))).slice(0, MAX_REPORT_STACK);
}

export interface FailedCall {
  fn: string;
  kind: FunctionErrorKind;
  shard: string | null;
  /** The wire error the caller got (`code`, `message`, `kind: "app"` for application errors). */
  error: { code: string; message?: string; kind?: string };
  /** The thrown value, when the runtime still has it (its stack goes in the report). */
  thrown?: unknown;
}

/**
 * Calls `onError` for a failure it should hear about. Returns the handler's promise (already guarded: it never
 * rejects) for the caller to `waitUntil` or await, or undefined when there is nothing to wait for.
 */
export function reportFunctionError(onError: FunctionErrorHandler | undefined, env: Record<string, unknown>, call: FailedCall, now = Date.now()): Promise<void> | undefined {
  if (!onError || !isReportableError(call.error)) return undefined;
  const stack = call.thrown instanceof Error && typeof call.thrown.stack === "string" ? stackOf(call.thrown.stack) : undefined;
  const message = call.error.message ?? "";
  // The function and shard as the request named them: escaped and bounded (`labelOf`), as are the message and stack.
  const report = {
    fn: labelOf(call.fn),
    kind: call.kind,
    shard: labelOf(call.shard ?? ""),
    code: labelOf(call.error.code, 100),
    message: message.length > MAX_REPORT_MESSAGE ? `${message.slice(0, MAX_REPORT_MESSAGE)}…` : message,
    ...(stack ? { stack } : {}),
    at: now,
  };
  const failed = (e: unknown) => console.error(`ember: onError failed for ${report.fn}: ${messageOf(e)}`);
  try {
    const out = onError(report, appEnv(env));
    return out && typeof (out as Promise<void>).then === "function" ? Promise.resolve(out).then(() => undefined, failed) : undefined;
  } catch (e) {
    failed(e);
    return undefined;
  }
}
