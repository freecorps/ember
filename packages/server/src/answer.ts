/**
 * What a mutation answered as it leaves, read inside its own part of the transaction (#520): the shard and `emberTest`
 * share these, so what one refuses the other does too.
 */
import { decodeJson, encodeJson, encodeJsonStable, encodeOrSay, unencodable } from "@freecorps/ember-values";
import { EmberError, type WireData, type WireError } from "./errors.ts";

/**
 * The most an answer may be, as JSON in UTF-8. Outcomes are kept for retries, each in one value of the shard's SQLite,
 * which holds 8 MB (Cloudflare's limits page; `docs/PLAN.md` R5): half of it leaves room for the rest of the row.
 */
export const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
/** An error's message longer than this is cut: it is kept as an answer is. */
const MAX_MESSAGE_UNITS = 64 * 1024;

/** The error of a function whose answer has no JSON, or none that may be kept (`why`). */
export const notEncodable = (fn: string, why: string): EmberError =>
  new EmberError("ResultNotEncodable", `The result of ${fn} cannot be encoded: ${why}`);

/** Throws when what the query or action `fn` answered cannot be sent: a `Date`, a `Map`, a function (`unencodable`). */
export function checkAnswer(fn: string, value: unknown): void {
  const why = unencodable(value);
  if (why) throw notEncodable(fn, why);
}

/** The arguments of a call of `fn` as part of a cache's key: it is asked for before they are validated. */
export function argsKey(fn: string, args: unknown): string {
  try {
    return encodeJsonStable(args);
  } catch (e) {
    const why = unencodable(args);
    throw why ? new EmberError("ValidationError", `Invalid arguments for ${fn}: ${why}`) : e;
  }
}

/** The JSON of an answer. Throws when it has none, or a larger one than `MAX_ANSWER_BYTES`. */
export function answerText(value: unknown): string {
  const text = encodeOrSay(encodeJson, value);
  // 1 to 3 bytes a unit: most are told from the length alone.
  const bytes = text.length * 3 <= MAX_ANSWER_BYTES ? 0 : new TextEncoder().encode(text).byteLength;
  if (bytes > MAX_ANSWER_BYTES) throw new Error(`its JSON has ${bytes} bytes, and the limit is ${MAX_ANSWER_BYTES}`);
  return text;
}

/**
 * An answer and its JSON, both from one copy: a getter is not read again for either, no later read can make it fail, and
 * Durable Object RPC takes the copy (it refuses an instance of a class). Throws as `answerText` does.
 */
export function answerCopy(value: unknown): { text: string; value: unknown } {
  if (typeof value !== "object" || value === null) return { text: answerText(value), value };
  let copy: unknown;
  try {
    copy = structuredClone(value);
  } catch {
    const text = answerText(value);
    return { text, value: decodeJson(text) };
  }
  return { text: answerText(copy), value: copy };
}

/** The functions whose errors were said to lose their `data`, once each. */
const lostData = new Set<string>();

/**
 * The error `e` of the function `fn` as it can travel: a copy of its `data`. When that has no JSON (a `Date`) or is over
 * the limit the error goes without it, `code` and message whole, and a line in the log says so, once per function: the
 * app's client reads a `data` that is not there.
 */
export function sendableError(e: WireError, fn: string): WireError {
  const { data, ...rest } = e;
  if (rest.message.length > MAX_MESSAGE_UNITS) rest.message = `${rest.message.slice(0, MAX_MESSAGE_UNITS)}…`;
  if (data === undefined) return rest;
  try {
    return { ...rest, data: answerCopy(data).value as WireData };
  } catch (why) {
    if (!lostData.has(fn)) {
      lostData.add(fn);
      console.error(`ember: an error of ${fn} reaches its caller without its data, which cannot be sent: ${reason(data, why)}`);
    }
    return rest;
  }
}

/** The path is from the `data`; reading it again may throw (a getter), and then the first failure is all there is. */
function reason(data: unknown, why: unknown): string {
  try {
    return unencodable(data, "data") ?? String((why as Error).message);
  } catch {
    return "it cannot be read";
  }
}
