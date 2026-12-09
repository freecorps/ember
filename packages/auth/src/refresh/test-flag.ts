/**
 * The internal test flag of Worker-side refresh (#217, docs/design/auth-refresh.md §10) until slice b5 ships
 * `ember.refresh`: the Auth DO serves `signingKey()` only with it. It is a property under a symbol private to this
 * module, which is no entry point of the package (`package.json` `exports`): no published option type, `ember.json` or
 * `auth.config.ts` can carry it, and only the repo's tests (from source) set it.
 */
import type { BetterAuthOptions } from "better-auth";
import { resolveAuthOptions } from "../options.ts";
import { outputSchemaOf, withBodyVersion } from "./body-version.ts";
import type { FeedSettings } from "./feed.ts";
import { workerRefreshOffReason } from "../disabled-paths.ts";
import { getSessionStaticOf } from "./get-session-static.ts";
import { claimsVersionOf, refreshOptionsOf } from "./options.ts";

const INTERNAL_REFRESH = Symbol("ember.auth.internalRefreshForTests");

/**
 * What the flag may carry until b5's `ember.refresh` (slice b2's feed): each read at every boot, so a test can change it
 * between two boots of the same object (getters allowed). `on: false` boots with the mode off (D-b8).
 */
export interface InternalRefreshForTests {
  on?: boolean;
  claimsVersion?: string | number;
  /** ms, or `"auto"`. */
  claimsRollout?: number | "auto";
  reconfirmAfterMs?: number;
  feedRetentionMs?: number;
  ignoreColumns?: { user?: string[]; session?: string[] };
  /** The feed's clock (prune and safe point times); default `Date.now`. */
  now?: () => number;
  /** Awaited in `signingKey()` between the key and its page (a test interleaves a prune there: b2, B1). */
  beforeKeyPage?: () => Promise<void> | void;
  /** The DO issues grant bodies and folds `bv` into the claims version (get-session-worker.md, Q12). Default off. */
  getSession?: boolean;
}

/** `settings` with the flag on (tests only), optionally with feed settings. */
export function withInternalRefreshForTests<T extends object>(settings: T, feed: InternalRefreshForTests = {}): T {
  return { ...settings, [INTERNAL_REFRESH]: feed };
}

const flagOf = (settings: object): InternalRefreshForTests | null => {
  const v = (settings as { [INTERNAL_REFRESH]?: unknown })[INTERNAL_REFRESH];
  return typeof v === "object" && v !== null ? (v as InternalRefreshForTests) : null;
};

/** The feed settings the flag carries, with b5's defaults (`claimsVersion` 0, `"auto"`, 24 h, 1 h), read now; null when off. */
export function internalRefreshSettings(settings: object): (FeedSettings & { now: () => number; beforeKeyPage?: () => Promise<void> | void; getSession: boolean }) | null {
  const f = flagOf(settings);
  if (f === null || f.on === false) return null;
  return {
    // An empty version is no version: "0", b5's default (an empty `cv` would never compare as a bump).
    claimsVersion: String(f.claimsVersion ?? 0) || "0",
    claimsRollout: f.claimsRollout ?? "auto",
    reconfirmAfterMs: f.reconfirmAfterMs ?? 24 * 3600_000,
    feedRetentionMs: f.feedRetentionMs ?? 3600_000,
    ignoreColumns: f.ignoreColumns ?? {},
    now: f.now ?? Date.now,
    ...(f.beforeKeyPage ? { beforeKeyPage: f.beforeKeyPage } : {}),
    getSession: f.getSession ?? false,
  };
}

/** Whether the Auth DO serves the mode at all (`refreshSettingsOf` is not null), without computing its settings. */
export function refreshOnOf(settings: object, config: unknown): boolean {
  const f = flagOf(settings);
  if (f) return f.on !== false;
  return refreshOptionsOf((config as { ember?: { refresh?: unknown; jwtTtl?: unknown } } | null)?.ember, "auth")?.mode === "worker";
}

/**
 * The feed settings the Auth DO boots with: the test flag's when it is set (`on: false` included, so a test turns the
 * mode off under any config), else `ember.refresh` when its mode is `"worker"`; null: the DO does not serve the mode.
 * Null as well, flag or not, when the config's `disabledPaths` disables `/token` (#358, `workerRefreshOffReason`): no
 * feed, no grant, and `signingKey()` refuses, so even a Worker that built its refresh path never mints.
 * With `/get-session` served by the Worker (`getSession`, get-session-worker.md G11), the claims version carries the
 * output schema's version `bv` of `options` (the config's, resolved, when not given): what `ember deploy` compares.
 */
export function refreshSettingsOf(settings: object, config: unknown, options?: BetterAuthOptions): ReturnType<typeof internalRefreshSettings> {
  if (workerRefreshOffReason((config as { disabledPaths?: unknown } | null)?.disabledPaths, "/token") !== null) return null;
  const r0 = flagOf(settings) ? internalRefreshSettings(settings) : null;
  const r = flagOf(settings) ? null : refreshOptionsOf((config as { ember?: { refresh?: unknown; jwtTtl?: unknown } } | null)?.ember, "auth");
  if (!r0 && r?.mode !== "worker") return null;
  const out = r0 ?? {
    claimsVersion: claimsVersionOf(r!.claimsVersion, config),
    claimsRollout: r!.claimsRollout,
    reconfirmAfterMs: r!.reconfirmAfterMs,
    feedRetentionMs: r!.feedRetentionMs,
    ignoreColumns: r!.ignoreColumns,
    now: Date.now,
    getSession: getSessionStaticOf(config as Parameters<typeof getSessionStaticOf>[0]).on,
  };
  if (!out.getSession) return out;
  // Without the DO's own options (`ember deploy`, codegen): any project name gives the same `bv`, since the project only
  // sets the cookie prefix, which no output schema reads (get-session-units: "bv does not depend on the project").
  const o = options ?? resolveAuthOptions(config as BetterAuthOptions, { project: "ember" });
  return { ...out, claimsVersion: withBodyVersion(out.claimsVersion, outputSchemaOf(o)) };
}

const ROTATION_DELAY = Symbol("ember.auth.rotationDelayForTests");

/**
 * `settings` whose Auth DO waits `ms` inside every key rotation, before it mints (tests only): it yields to other
 * events there, as an async adapter or a `fetch` would, which shows the one-rotation-at-a-time chain is load-bearing.
 */
export function withRotationDelayForTests<T extends object>(settings: T, ms: number): T {
  return { ...settings, [ROTATION_DELAY]: ms };
}

/** The delay `withRotationDelayForTests` set, or 0. */
export function rotationDelayForTests(settings: object): number {
  const ms = (settings as { [ROTATION_DELAY]?: unknown })[ROTATION_DELAY];
  return typeof ms === "number" && ms > 0 ? ms : 0;
}
