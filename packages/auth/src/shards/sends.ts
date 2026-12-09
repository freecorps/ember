/**
 * RC17 (docs/design/auth-sharding.md §4.2, #217 c3b): the app's send callbacks run once, from the run of a transaction
 * that commits. A run the re-run rolls back has sent nothing; a callback Better Auth calls inside a run is queued in it
 * and runs after its commit. Outside a transaction a callback runs as Better Auth calls it.
 *
 * Better Auth 1.7.28 reads these callbacks from its context's options when it sends (`test/node/send-sites.test.ts`
 * pins every call site and whether a transaction can reach it): the core ones from `ctx.context.options`, the
 * organization plugin's from its own options object. Closure-held senders (email OTP, phone number, magic link,
 * two-factor) are called outside any transaction, so they are not wrapped.
 *
 * A wrapper holds no router: the open run's queue is found in `sendScope`, which the router enters for each run of a
 * transaction (and leaves before the run's sends go out). So one wrapper serves every shard of an isolate (the plugin's
 * options object is the app's, shared by them) and keeps none of them alive (Gitar on #376).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { BetterAuthOptions } from "better-auth";

/** The open run's send queue (the router's `transaction`): a send called here is queued, not run. */
export const sendScope = new AsyncLocalStorage<(send: () => Promise<unknown>) => void>();

type Send = (...a: never[]) => unknown;
/** The core callbacks: the option object that holds each one, by path in the options. */
const CORE: ReadonlyArray<readonly [section: string, sub: string | null, name: string]> = [
  ["emailVerification", null, "sendVerificationEmail"],
  ["emailAndPassword", null, "sendResetPassword"],
  ["user", "changeEmail", "sendChangeEmailConfirmation"],
  ["user", "deleteUser", "sendDeleteAccountVerification"],
];

/** Marks a wrapper, so a callback is wrapped once whatever the number of shards that wrap it. */
export const DEFERRED = Symbol.for("ember.auth.deferredSend");

/** `fn`, queued in the open run of a transaction when it is called inside one (or `fn` itself, already wrapped). */
function wrap(fn: unknown): Send | undefined {
  if (typeof fn !== "function") return undefined;
  if ((fn as { [DEFERRED]?: true })[DEFERRED]) return fn as Send;
  const orig = fn as Send;
  const w = function (this: unknown, ...a: never[]) {
    const queue = sendScope.getStore();
    if (!queue) return orig.apply(this, a);
    const self = this;
    queue(async () => orig.apply(self, a));
    return Promise.resolve();
  };
  Object.defineProperty(w, DEFERRED, { value: true });
  return w;
}

/**
 * Wraps the send callbacks of the options an Auth shard hands to `betterAuth()`, before it does: Better Auth's context
 * then holds the wrappers (`test/node/send-sites.test.ts` checks the context's callbacks, and that without the wrap a
 * re-run sends twice). The core sections are replaced by copies (the sections are the app's, shared by every shard of an
 * isolate); the organization plugin's options are its closure's, wrapped in place (idempotent).
 */
export function deferSends(options: BetterAuthOptions): void {
  const o = options as unknown as Record<string, Record<string, unknown> | undefined>;
  for (const [section, sub, name] of CORE) {
    const sec = o[section];
    const holder = sub ? (sec?.[sub] as Record<string, unknown> | undefined) : sec;
    const w = wrap(holder?.[name]);
    if (!sec || !holder || !w) continue;
    const copy = { ...holder, [name]: w };
    o[section] = sub ? { ...sec, [sub]: copy } : copy;
  }
  for (const p of options.plugins ?? []) {
    if (p.id !== "organization") continue;
    const po = (p as { options?: Record<string, unknown> }).options;
    const w = po && wrap(po.sendInvitationEmail);
    if (po && w) po.sendInvitationEmail = w;
  }
}
