import { DurableObject, env } from "cloudflare:workers";
import { emberAuth, type EmberAuthSettings } from "../src/worker.ts";
import { emberAuthLazy } from "../src/lazy.ts";
import { withInternalRefreshForTests, withRotationDelayForTests } from "../src/refresh/test-flag.ts";
import { defineAuth, resolveAuthConfig } from "../src/define.ts";
import { authStaticSettings, staticSettingsOfResolved } from "../src/settings.ts";
import config from "./auth.config.ts";
import passwordsConfig from "./passwords.config.ts";

export const userEvents: { event: string; email: unknown }[] = [];

export const auth = emberAuth(config, {
  project: "acme",
  // Any password hash/verify not precomputed by the Worker throws inside the DO.
  strictHashing: true,
  onUserChange(event, user) {
    userEvents.push({ event, email: user.email });
  },
});

export const Auth = auth.Auth;

/** No profile sync (an app without `users:sync`: the CLI wires no `onUserChange`): no user journal triggers. */
export const noSyncAuth = emberAuth(config, { project: "acme", binding: "AUTH_NOSYNC" });
export const NoSyncAuth = noSyncAuth.Auth;

/** How many times the lazy variant loaded the full implementation (Better Auth + the config). */
export const lazyLoads = { impl: 0, config: 0 };

/**
 * The generated Worker's form (`emberAuthLazy`): the same config, its own Auth DO (`AUTH_LAZY`), and the static
 * settings the CLI would embed (this config is the function form, for which the CLI embeds none: resolved here with
 * the test env instead). Requests with `x-lazy: 1` go through it.
 */
export const knownStatic = staticSettingsOfResolved(resolveAuthConfig(config, env as unknown as Record<string, unknown>));
export const lazyAuth = emberAuthLazy(
  async () => (lazyLoads.config++, { default: config }),
  { project: "acme", strictHashing: true, binding: "AUTH_LAZY", static: knownStatic },
  async () => (lazyLoads.impl++, import("../src/worker.ts")),
);
export const LazyAuth = lazyAuth.Auth;

/**
 * Worker-side refresh's key handoff (#217 b1): the same config with the internal test flag, in its own Auth DOs (full:
 * `AUTH_REFRESH`; lazy, `emberAuthLazy`'s forwarding: `AUTH_REFRESH_LAZY`). `AUTH_REFRESH`'s rotations wait 30 ms before
 * they mint (`withRotationDelayForTests`): two rotations at once would interleave without the DO's one-at-a-time chain.
 */
export const refreshAuth = emberAuth(config, withRotationDelayForTests(withInternalRefreshForTests({ project: "acme", binding: "AUTH_REFRESH" }), 30));
export const RefreshAuth = refreshAuth.Auth;
export const refreshLazy = emberAuthLazy(async () => ({ default: config }), withInternalRefreshForTests({ project: "acme", binding: "AUTH_REFRESH_LAZY", static: knownStatic }));
export const LazyRefreshAuth = refreshLazy.Auth;
/** The same, with a rotated auth secret bound (`EMBER_AUTH_SECRET_R1`): the re-wrap of D-b12 (`AUTH_REFRESH_R1`). */
export const ROTATED_SECRET = "rotated-secret-generation-1-rotated-secret-0123456789";
export const refreshRotatedAuth = emberAuth(config, withInternalRefreshForTests({ project: "acme", binding: "AUTH_REFRESH_R1" }));
export class RotatedRefreshAuth extends refreshRotatedAuth.Auth {
  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, { ...env, EMBER_AUTH_SECRET_R1: ROTATED_SECRET });
  }
}

/**
 * An app that tries to turn the Worker-side refresh on through the public options (#217 A5): the settings key and an
 * `ember` key of the old name do nothing (`AUTH_PUBLIC_FLAG`).
 */
export const publicFlagAuth = emberAuth(
  defineAuth({ emailAndPassword: { enabled: true }, ember: { internalRefreshForTests: true } as never }),
  { project: "acme", binding: "AUTH_PUBLIC_FLAG", internalRefreshForTests: true, refresh: { mode: "worker" } } as unknown as EmberAuthSettings,
);
export const PublicFlagAuth = publicFlagAuth.Auth;

/** What the passwords Auth DO's profile hook received (hidden fields must not be there). */
export const pwUserEvents: { event: string; user: Record<string, unknown> }[] = [];

/**
 * Password endpoints of plugins (`passwords.config.ts`: username, phone number, a third-party plugin declared through
 * `ember.passwordRules`), in their own Auth DO (`AUTH_PW`) with `strictHashing`. Requests with `x-auth: pw` go through
 * `emberAuth`, with `x-auth: pw-lazy` through `emberAuthLazy` with the static settings the CLI would embed (same DO).
 */
export const pwAuth = emberAuth(passwordsConfig, {
  project: "pw",
  binding: "AUTH_PW",
  strictHashing: true,
  onUserChange(event, user) {
    pwUserEvents.push({ event, user });
  },
});
export const PwAuth = pwAuth.Auth;
export const pwStatic = authStaticSettings(passwordsConfig);
export const pwLazy = emberAuthLazy(async () => ({ default: passwordsConfig }), { project: "pw", strictHashing: true, binding: "AUTH_PW", static: pwStatic });

/**
 * Better Auth's rate limiter with Ember's defaults (#285): a config that says nothing about `rateLimit`, in its own Auth
 * DO (`AUTH_RL`, requests with `x-auth: rl`). This harness sets no `EMBER_ENV`, as a Worker that embeds the runtime may
 * not: the deployed default. The same config:
 * - `AUTH_RL_LOCAL` (`x-auth: rl-local`): under `ember dev` (`EMBER_LOCAL_DEV=1`, what `startLocal` sets);
 * - `AUTH_RL_NAMED` (`x-auth: rl-named`): a deployed environment named `local` (`EMBER_ENV=local` and nothing else);
 * - `AUTH_RL_LAZY` (`x-auth: rl-lazy`): the generated Worker's form, `emberAuthLazy`.
 */
const rateLimitConfig = defineAuth({ emailAndPassword: { enabled: true } });
export const rlAuth = emberAuth(rateLimitConfig, { project: "rl", binding: "AUTH_RL" });
export const RateLimitAuth = rlAuth.Auth;
export const rlLocalAuth = emberAuth(rateLimitConfig, { project: "rl", binding: "AUTH_RL_LOCAL" });
export class LocalRateLimitAuth extends rlLocalAuth.Auth {
  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, { ...env, EMBER_LOCAL_DEV: "1" });
  }
}
export const rlNamedAuth = emberAuth(rateLimitConfig, { project: "rl", binding: "AUTH_RL_NAMED" });
export class NamedLocalRateLimitAuth extends rlNamedAuth.Auth {
  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, { ...env, EMBER_ENV: "local" });
  }
}
export const rlLazyAuth = emberAuthLazy(async () => ({ default: rateLimitConfig }), { project: "rl", binding: "AUTH_RL_LAZY" });
export const LazyRateLimitAuth = rlLazyAuth.Auth;

/**
 * Plain SQLite DO for the adapter conformance suite (no Better Auth instance, no boot DDL), and where the config's
 * session hook records what it saw (`record`, `entries`).
 */
export class SqlBox extends DurableObject {
  private seen: string[] = [];
  async record(entry: string): Promise<void> {
    this.seen.push(entry);
  }
  async entries(): Promise<string[]> {
    return [...this.seen];
  }
}

export default {
  async fetch(request: Request) {
    const which = request.headers.get("x-auth");
    const a =
      which === "pw" ? pwAuth
      : which === "pw-lazy" ? pwLazy
      : which === "rl" ? rlAuth
      : which === "rl-local" ? rlLocalAuth
      : which === "rl-named" ? rlNamedAuth
      : which === "rl-lazy" ? rlLazyAuth
      : request.headers.get("x-lazy") === "1" ? lazyAuth
      : auth;
    const handled = await a.fetch(request);
    if (handled) return handled;
    const url = new URL(request.url);
    if (url.pathname === "/__test/signing-key") {
      // A refusal as the Worker sees it across the RPC boundary (b5's caller matches on the name in the message).
      const ns = (env as unknown as Record<string, DurableObjectNamespace>)[url.searchParams.get("ns") ?? "AUTH"]!;
      const stub = ns.get(ns.idFromName(url.searchParams.get("name") ?? "auth")) as unknown as { signingKey(): Promise<unknown> };
      try {
        await stub.signingKey();
        return Response.json({ ok: true });
      } catch (e) {
        return Response.json({ ok: false, name: (e as Error).name, message: (e as Error).message, text: String(e) });
      }
    }
    if (url.pathname === "/whoami") {
      const r = await a.verifyRequestDetailed(request, { sensitive: url.searchParams.has("sensitive") });
      return Response.json(r, { status: r ? 200 : 401 });
    }
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler;
