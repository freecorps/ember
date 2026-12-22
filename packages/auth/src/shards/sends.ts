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
 * transaction (and leaves before the run's sends go out), so it keeps no shard alive (Gitar on #376). The app's options
 * are never written: each shard has its own view of them (`overlay.ts`, #497), which reads the callback at each send.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { BetterAuthOptions } from "better-auth";
import { overlay, viewOf, wrapped } from "../overlay.ts";

/** The open run's send queue (the router's `transaction`): a send called here is queued, not run. */
export const sendScope = new AsyncLocalStorage<(send: () => Promise<unknown>) => void>();

/** The core callbacks: the option object that holds each one, by path in the options. */
const CORE: ReadonlyArray<readonly [section: string, sub: string | null, name: string]> = [
  ["emailVerification", null, "sendVerificationEmail"],
  ["emailAndPassword", null, "sendResetPassword"],
  ["user", "changeEmail", "sendChangeEmailConfirmation"],
  ["user", "deleteUser", "sendDeleteAccountVerification"],
];

/** Marks a wrapper, so a callback is wrapped once. */
export const DEFERRED = Symbol.for("ember.auth.deferredSend");

/**
 * `fn`, a callback of the options `holder` (its `this`, as Better Auth calls it), queued in the open run of a transaction
 * when it is called inside one (or `fn` itself: already wrapped, or no function).
 */
export function deferSend<F>(fn: F, holder: object): F {
  if (typeof fn !== "function" || (fn as { [DEFERRED]?: true })[DEFERRED]) return fn;
  const send = (...a: unknown[]): unknown => {
    const run = () => Reflect.apply(fn, holder, a) as unknown;
    const queue = sendScope.getStore();
    if (!queue) return run();
    queue(async () => run());
    return Promise.resolve();
  };
  return Object.defineProperty(send, DEFERRED, { value: true }) as F;
}

/**
 * Wraps the core send callbacks of the options an Auth shard hands to `betterAuth()`, before it does: Better Auth's
 * context then holds the wrappers (`test/node/send-sites.test.ts` checks the context's callbacks, and that without the
 * wrap a re-run sends twice). Each section becomes a view of the app's. The organization plugin's `sendInvitationEmail`
 * is wrapped where Ember rebuilds that plugin (`options.ts` `rebuildOrganization`).
 */
export function deferSends(options: BetterAuthOptions): void {
  type Section = Record<string, unknown>;
  const o = options as unknown as Record<string, Section | undefined>;
  for (const [section, sub, name] of CORE) {
    const sec = o[section];
    if (!sec) continue;
    const deferred = (h: Section): Section => overlay(h, name in h ? wrapped<Section, string>({}, name, () => h[name], (send) => deferSend(send, h)) : {});
    if (!sub) o[section] = deferred(sec);
    else if (sub in sec) {
      const view = viewOf(() => sec[sub] as Section | undefined, deferred);
      o[section] = overlay(sec, { get [sub]() { return sec[sub] && view(); } });
    }
  }
}
