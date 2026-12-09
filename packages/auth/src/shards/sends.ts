/**
 * RC17 (docs/design/auth-sharding.md §4.2, #217 c3b): the app's send callbacks run once, from the run of a transaction
 * that commits. A run the re-run rolls back has sent nothing; a callback Better Auth calls inside a run is queued in it
 * (the router's `afterCommit`) and runs after its commit. Outside a transaction a callback runs as Better Auth calls it.
 *
 * Better Auth 1.7.28 reads these callbacks from its context's options when it sends (`test/node/send-sites.test.ts`
 * pins every call site and whether it is inside a transaction): the core ones from `ctx.context.options`, the
 * organization plugin's from `ctx.context.orgOptions`, the plugin's own options object. Closure-held senders (email OTP,
 * phone number, magic link, two-factor) are called outside any transaction, so they are not wrapped.
 */
import type { BetterAuthOptions } from "better-auth";

/** What the wrappers need of the router: queue a send in the open run, or answer false outside one. */
export interface SendQueue {
  afterCommit(send: () => Promise<unknown>): boolean;
}

type Send = (...a: never[]) => unknown;
/** The core callbacks: the option object that holds each one, by path in the options. */
const CORE: ReadonlyArray<readonly [section: string, sub: string | null, name: string]> = [
  ["emailVerification", null, "sendVerificationEmail"],
  ["emailAndPassword", null, "sendResetPassword"],
  ["user", "changeEmail", "sendChangeEmailConfirmation"],
  ["user", "deleteUser", "sendDeleteAccountVerification"],
];

const QUEUES = Symbol.for("ember.auth.sendQueues");
type Wrapped = Send & { [QUEUES]?: Set<SendQueue> };

/**
 * `orig`, queued in the open run of whichever queue has one in this context: a shard's router answers only for its own
 * transactions, so several shards may share one wrapper (a plugin's options object is the app's, shared by every
 * shard of an isolate).
 */
function deferring(orig: Send, queues: Set<SendQueue>): Wrapped {
  const w: Wrapped = function (this: unknown, ...a: never[]) {
    const self = this;
    for (const q of queues) if (q.afterCommit(async () => orig.apply(self, a))) return Promise.resolve();
    return orig.apply(self, a);
  };
  Object.defineProperty(w, QUEUES, { value: queues });
  return w;
}

/** Adds `q` to `fn`'s wrapper, or wraps it: the same function once, whatever the number of shards. */
function wrap(fn: unknown, q: SendQueue): Wrapped | undefined {
  if (typeof fn !== "function") return undefined;
  const queues = (fn as Wrapped)[QUEUES];
  if (queues) {
    queues.add(q);
    return fn as Wrapped;
  }
  return deferring(fn as Send, new Set([q]));
}

/**
 * Wraps the send callbacks of Better Auth's resolved options (`(await auth.$context).options`) so that one called
 * inside a transaction run waits for its commit. Its sections are replaced by copies (the context's options are this
 * shard's own object, its sections the app's); the organization plugin's options are its closure's, wrapped in place.
 */
export function deferSends(options: BetterAuthOptions, q: SendQueue): void {
  const o = options as unknown as Record<string, Record<string, unknown> | undefined>;
  for (const [section, sub, name] of CORE) {
    const sec = o[section];
    const holder = sub ? (sec?.[sub] as Record<string, unknown> | undefined) : sec;
    const w = wrap(holder?.[name], q);
    if (!sec || !holder || !w) continue;
    const copy = { ...holder, [name]: w };
    o[section] = sub ? { ...sec, [sub]: copy } : copy;
  }
  for (const p of options.plugins ?? []) {
    if (p.id !== "organization") continue;
    const po = (p as { options?: Record<string, unknown> }).options;
    const w = po && wrap(po.sendInvitationEmail, q);
    if (po && w) po.sendInvitationEmail = w;
  }
}
