// `defineApp({ onError })` (contracts.md "Sentry", "Hook de erros"): the runtime tells the app's handler of every
// unhandled function error, after the caller got its failure. Off (one property read) when the app does not pass it.
//
// Called from: actions and HTTP routes (actions.ts), and the shard's mutations, jobs and one-shot queries (shard.ts),
// with the name and the stack of what was thrown where the runtime has it. Subscription re-runs are not reported (the
// same failure would be reported on every invalidation); the query that first fails is.

import { isReportableError, thrownOf, type FunctionErrorHandler, type FunctionErrorKind } from "@freecorps/ember-server";
import { appEnv } from "./config.ts";

/** An error's message for a log line or a report: its first 300 characters. */
/** Never throws: a thrown value with no usable `message` and no string conversion (`Object.create(null)`) is "?". */
export const messageOf = (e: unknown): string => {
  try {
    return String((e as Error | null)?.message ?? e).slice(0, 300);
  } catch {
    return "?";
  }
};

/**
 * What `labelOf` escapes: C0 and C1 controls and DEL (a line break, a terminal's CSI), the Unicode line and paragraph
 * separators (a line break in some log viewers), and the bidi embeddings, overrides and isolates (text that reads other
 * than it is).
 */
const UNSAFE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/**
 * A name a request chose (a function, a shard, a method and path) as a log line or a report carries it (#424): unsafe
 * characters (`UNSAFE`) and lone surrogates escaped (`\xNN`, `\uNNNN`: no forged or spoofed log line, nothing a sink's
 * `encodeURIComponent` refuses), at most `max` UTF-16 units, cut between code points and never inside an escape (no
 * megabyte of it per failing request).
 */
export function labelOf(s: string, max = 200): string {
  let out = "";
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    const lone = c >= 0xd800 && c <= 0xdfff;
    const piece = UNSAFE.test(ch) || lone ? (c <= 0xff ? `\\x${c.toString(16).padStart(2, "0")}` : `\\u${c.toString(16).padStart(4, "0")}`) : ch;
    if (out.length + piece.length > max) return `${out}…`;
    out += piece;
  }
  return out;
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

/** Never throws: a shard reports what was thrown after it committed the others of the batch. */
function detailOf(thrown: unknown): { name?: string; stack?: string } {
  try {
    if (!(thrown instanceof Error)) return {};
    const { name, stack } = thrown;
    return { ...(typeof name === "string" && name ? { name: labelOf(name, 100) } : {}), ...(typeof stack === "string" ? { stack: stackOf(stack) } : {}) };
  } catch {
    return {};
  }
}

export interface FailedCall {
  fn: string;
  kind: FunctionErrorKind;
  shard: string | null;
  /** The wire error the caller got (`code`, `message`, `kind: "app"` for application errors). */
  error: { code: string; message?: string; kind?: string; data?: unknown };
  /** The thrown value, when the runtime still has it (its name and stack go in the report). Else what `error` was made from. */
  thrown?: unknown;
}

/**
 * Calls `onError` for a failure it should hear about. Returns the handler's promise (already guarded: it never
 * rejects) for the caller to `waitUntil` or await, or undefined when there is nothing to wait for.
 */
export function reportFunctionError(onError: FunctionErrorHandler | undefined, env: Record<string, unknown>, call: FailedCall, now = Date.now()): Promise<void> | undefined {
  if (!onError || !isReportableError(call.error)) return undefined;
  const { name, stack } = detailOf(call.thrown ?? thrownOf(call.error));
  const message = call.error.message ?? "";
  // The function and shard as the request named them: escaped and bounded (`labelOf`), as are the message and stack.
  const report = {
    fn: labelOf(call.fn),
    kind: call.kind,
    shard: labelOf(call.shard ?? ""),
    code: labelOf(call.error.code, 100),
    message: message.length > MAX_REPORT_MESSAGE ? `${message.slice(0, MAX_REPORT_MESSAGE)}…` : message,
    ...(name ? { name } : {}),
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
