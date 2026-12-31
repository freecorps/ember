// A shard whose code is not its caller's (#1142): right after a deploy a Durable Object still runs the version before it for some
// seconds, and in a gradual deployment for as long as that lasts. Asked for a function that its own version lacks, it says so with an
// answer that may be tried again, and nothing has run. contracts.md "A shard on another version of the app" has every way into a shard.
//
// Who tries again: the Worker, or the object that runs an action, by itself (`BehindWait`), so that a client needs to know nothing. A
// socket's frame is held by the shard for as long (`BEHIND_MS`): the deploy that ends the wait resets the object, and a client sends again
// what had no answer when its socket dropped.

import type { UnavailableData, WireError } from "@freecorps/ember-server";

/**
 * What a client asks for to hear the refusal: which token its socket runs as is known by then, and its writes wait for that (client.ts
 * `marker`). No app has a function of this name, so its answer is never held.
 */
const CLIENT_MARKER = "$auth";

/** Id of the running Worker version (`version_metadata` binding EMBER_VERSION, set by `ember deploy`); null without it. */
export function codeVersionOf(env: object): string | null {
  const v = (env as { EMBER_VERSION?: { id?: unknown } | null }).EMBER_VERSION;
  return v && typeof v.id === "string" && v.id ? v.id : null;
}

/** `{ codeVersion }` for the options of a call into a shard; nothing without the binding. */
export function callerVersion(env: object): { codeVersion?: string } {
  const codeVersion = codeVersionOf(env);
  return codeVersion ? { codeVersion } : {};
}

/** How long a call is tried again, or a socket's frame held, before its caller gets the error. */
export const BEHIND_MS = 10_000;
/** `Retry-After` of that error. */
const RETRY_AFTER_MS = 5_000;
/** The waits between two tries: 250 ms, doubled up to this. */
const MAX_WAIT_MS = 4_000;
/** A job due later than this is taken: the shard will most likely run the caller's version by then. */
export const BEHIND_JOB_MS = 60_000;

/**
 * The answer for `fn`, which this shard does not have, to a caller of another version. Null when the two are the same, or one is
 * unknown (an older runtime, a deploy without the binding): then the function is not there.
 */
export function behindError(env: object, caller: string | undefined, fn: string): WireError | null {
  const own = codeVersionOf(env);
  if (!own || !caller || own === caller || fn === CLIENT_MARKER) return null;
  return {
    code: "Unavailable",
    message: `Function ${fn} is not in the version of the app that this shard runs, which is not its caller's: a deploy has not reached the shard yet, or two versions are in service. Nothing ran: try again`,
    data: { reason: "deploying", retryAfterMs: RETRY_AFTER_MS } satisfies UnavailableData,
  };
}

/** The tries of one request, or of one run of actions (all those of a Queue batch, or of an alarm turn): they share `BEHIND_MS`, counted from the first answer that says so. */
export class BehindWait {
  private until: number | undefined;

  /** `call`'s answer, asked for again while `behind` holds and there is time left (7 tries at most). Nothing may have run by such an answer. */
  async ask<T>(call: () => Promise<T>, behind: (answer: T) => boolean): Promise<T> {
    for (let wait = 250; ; wait = Math.min(wait * 2, MAX_WAIT_MS)) {
      const answer = await call();
      if (!behind(answer)) return answer;
      const now = Date.now();
      this.until ??= now + BEHIND_MS;
      const ms = wait * (0.75 + Math.random() / 2);
      if (now + ms > this.until) return answer;
      await new Promise((r) => setTimeout(r, ms));
    }
  }
}
