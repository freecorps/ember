/**
 * The options that `todo("…")` marks as missing in ember/auth.config.ts, in a test (`./test-auth.ts`): a suite runs before
 * each one is ported. The file is read as `ember codegen` reads it, and what the test's Better Auth lacks is told once.
 * What a missing option would decide is refused with their names, and never quietly absent: Better Auth itself (its hooks
 * may refuse a write), the tables and fields they may add, and the `ember` options that say who has what.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { AuthSession, EmberAuthConfig } from "./define.ts";
import { type AuthTodoAdds, missingOption } from "./todo.ts";

export interface MissingOption {
  what: string;
  adds?: AuthTodoAdds | undefined;
}
type Recorder = (what: string, adds: AuthTodoAdds | undefined) => number;

/**
 * Who reads the file now. Only what that reading runs is recorded: a callback of another test that comes to its `todo()`
 * meanwhile throws, as it always does.
 */
const reading = new AsyncLocalStorage<Recorder>();
const record: Recorder = (what, adds) => {
  const to = reading.getStore();
  if (!to) throw missingOption(what);
  return to(what, adds);
};

/** By the file's default export: a module is evaluated once, however many tests load it, and has the holes from then on. */
const known = new WeakMap<object, MissingOption[]>();
const recorderOf = (list: MissingOption[]): Recorder => {
  let calls = 0;
  return (what, adds) => {
    if (!list.some((t) => t.what === what && t.adds === adds)) list.push({ what, adds });
    return ++calls;
  };
};

/** One file at a time: who waits for one that another began finds what was recorded. */
let turn: Promise<unknown> = Promise.resolve();
/** Loads ember/auth.config.ts, and answers its default export. */
export function loadAuthConfig(load: () => Promise<unknown>): Promise<unknown> {
  const own = turn.then(async () => {
    (globalThis as { __EMBER_AUTH_TODO__?: Recorder }).__EMBER_AUTH_TODO__ = record;
    const missing: MissingOption[] = [];
    const config = ((await reading.run(recorderOf(missing), load)) as { default?: unknown } | undefined)?.default;
    if (typeof config === "object" && config !== null && missing.length) known.set(config, missing);
    return config;
  });
  turn = own.catch(() => {});
  return own;
}

/** Runs `fn`, which may call the function of `defineAuth((env) => …)`. `missing`: complete once it has run. */
export function readingConfig<T>(config: object, fn: (missing: MissingOption[]) => T): T {
  const missing = known.get(config) ?? [];
  // (A config that `loadAuthConfig` did not load throws at its first `todo()`, or has none.)
  const recorded = (globalThis as { __EMBER_AUTH_TODO__?: Recorder }).__EMBER_AUTH_TODO__ === record;
  if (recorded) known.set(config, missing);
  return recorded ? reading.run(recorderOf(missing), () => fn(missing)) : fn(missing);
}

const list = (missing: readonly MissingOption[]): string => missing.map((t) => `\n  - ${t.what}`).join("");
export const missingOptions = (missing: readonly MissingOption[]): string => `ember/auth.config.ts is missing:${list(missing)}`;

/** Options of `ember` that a test without Better Auth's own endpoints does not go by. The others say what is copied where, and who the caller is. */
const NOT_OF_A_TEST = new Set(["jwtTtl", "cookieCacheMaxAge", "fetchTimeoutMs", "prewarm", "refresh", "locationHint", "passwordRules"]);
const holes = (x: unknown, at: string): string[] => {
  if (x === undefined) return [at];
  if (typeof x !== "object" || x === null) return [];
  return Object.entries(x).flatMap(([k, v]) => (at === "ember" && NOT_OF_A_TEST.has(k) ? [] : holes(v, `${at}.${k}`)));
};
/** Throws when one of them is an `ember` option that decides which shard has what, or who the caller is. */
export function refuseHoles(config: EmberAuthConfig, missing: readonly MissingOption[]): void {
  if (!missing.length || !Object.hasOwn(config, "ember")) return;
  const at = holes(config.ember, "ember");
  if (at.length) throw new Error(`@freecorps/ember-auth/test: ${at.join(", ")} ${at.length === 1 ? "is" : "are"} still to write, and a test cannot go on without: it says which shard has what, or who the caller is. ${missingOptions(missing)}`);
}

const told = new WeakSet<object>();
export function tellMissing(config: object, missing: readonly MissingOption[]): void {
  if (!missing.length || told.has(config)) return;
  told.add(config);
  const adds = missing.some((t) => t.adds) ? " The tables and the fields that they may add are not there: what names one is refused, but a field that one would add to auth:user (or another copied table) reads as absent, and a rule of such a field (required, unique) is not checked in what the test writes." : "";
  console.warn(`convexTest: ${missingOptions(missing)}\nThe test runs without them, so Better Auth itself does not start: ctx.authCommands and ctx.authAdmin fail in it.${adds} (Said once.)`);
}

/** The user and the session as `ember.claims` gets them, where a field that a missing option may add is an error, and no absent claim. */
export function guardedClaims<T>(claims: (session: AuthSession) => T, fields: Record<"user" | "session", ReadonlySet<string>>, missing: readonly MissingOption[]): (session: AuthSession) => T {
  if (!missing.some((t) => t.adds)) return claims;
  const guard = (of: "user" | "session", row: Record<string, unknown>) =>
    new Proxy(row, {
      get(to, key, self) {
        if (typeof key === "string" && !(key in to) && !fields[of].has(key)) throw new Error(`ember.claims reads ${of}.${key}, which the test's auth database does not have. ${missingOptions(missing)}`);
        return Reflect.get(to, key, self) as unknown;
      },
    });
  return (s) => claims({ user: guard("user", s.user), session: guard("session", s.session) } as AuthSession);
}
