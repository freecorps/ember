/**
 * The internal `testShards` flag of the sharded Auth (#217 c, docs/design/auth-sharding.md §17), and where N comes
 * from. Production's one source of N is `ember.shards` in auth.config.ts (#217 c6d), embedded by the CLI in the
 * Worker's static settings, with `K_place` read from the `EMBER_AUTH_PLACE_KEY` secret (`withShardsOption`). The flag
 * keeps the test knobs, N and `K_place` among them (a test sets them without a deploy's secret; departure c6d-1): like
 * (b)'s `withInternalRefreshForTests`, it is a property under a symbol private to this module, which is no entry point
 * of the package (`package.json` `exports`): no published option type, `ember.json` or `auth.config.ts` can carry it,
 * and only the repo's tests (from source) set it.
 *
 * Imports nothing heavy (`routing.ts` only): `lazy.ts` reads it.
 */
import { isAuthShardCount } from "../routing.ts";

const TEST_SHARDS = Symbol("ember.auth.testShards");

export interface TestShards {
  /** N: a power of two from 1 to 64. 1 changes nothing (§2.2: no hook is installed). */
  shards: number;
  /** `K_place` (§2.2): 32 bytes as 64 hex characters or base64url. Required when `shards` > 1. */
  placeKey?: string;
  /** The one location hint every shard is created with (D-c17; c6's `ember.locationHint`). */
  locationHint?: string;
  /** Test observer: every transaction a shard's router ran, with its runs (#217 c3b's workerd load, review A2 on #376). */
  observeTransactions?: TransactionObserver;
  /**
   * Test observer: every Auth RPC by method and the shard it reached, from every stub the package makes (the Worker's,
   * and a shard's to another), next to the runtime's count per operation (#217 c4a, review A2 on #376).
   */
  observeRpc?: RpcObserver;
  /**
   * Test knob: the Worker refresh paths' waits on a fetch (`RefreshPathOptions.waits`, #217 c4b), so a test drives them
   * instead of its machine's load; `stuckMs`, when set, how long a running fetch is taken as live (production: 10 s),
   * at least 1 ms: at 0 or below every fetch would be taken as lost at once, so no request would ever join one;
   * `coloMs`, when set, how long a call of the colo cache may take (production: 250 ms). At every N, N = 1 included
   * (#330): `refreshKnobsOf`.
   */
  refreshWaits?: { tierMs: number; coldMs: number; stuckMs?: number; coloMs?: number };
  /**
   * Test knob: the Worker refresh paths' clock (`RefreshPathOptions.now`), at every N, N = 1 included (#330): a test
   * moves a snapshot's age past A itself instead of sleeping. Production's is `Date.now`.
   */
  refreshNow?: () => number;
  /**
   * Test knob (N > 1): a promise that ends a membership flush (§6.4), a wait for D-96's lock, one Auth shard's call in
   * the admin replicas fan-out (D-95), the status or user-list fan-out (§9), a key rotation's or the JWKS's (§7.3), the
   * invitations scatter (§4.4), a `refAdd` (§6.2), a reserve (§5.2), or a routed operation on one other shard (`call`, §4.2);
   * absent: their 2 s (a rotation's 10 s).
   */
  deadline?: (of: AuthDeadline) => Promise<unknown> | undefined;
  /** Test observer (#217 c5b3, §6.9's walk): every adapter operation a shard's router routed, and where it went. */
  observeRoutes?: RouteObserver;
  /** Test seam (#407): `busy-no-reset` answers a recorded AUTH_BUSY without the refresh reset its writes set. */
  seeded?: () => "busy-no-reset" | undefined;
}

/** The bounded waits a test's `deadline` can end. */
export type AuthDeadline = "flush" | "lock" | "replicas" | "scatter" | "refAdd" | "sso" | "status" | "users" | "keys" | "reserve" | "call";

/** Where the router sent one operation: shards, the scatter, a key's directory, a refusal, or an answer it held. */
export interface RouteTrace {
  op: string;
  model: string;
  to: number[] | "scatter" | "directory" | "refused" | "copy" | "joined" | "index";
}
export type RouteObserver = (shard: number, t: RouteTrace) => void;

export type RpcObserver = (shard: number, method: string) => void;

/** What a shard's router reports of each transaction it ran (`RouterHost.onTransaction`), with the shard's index. */
export type TransactionObserver = (shard: number, t: { flow: string | undefined; runs: number; committed: boolean }) => void;

/** `settings` with the flag (tests only). */
export function withTestShards<T extends object>(settings: T, flag: TestShards): T {
  return { ...settings, [TEST_SHARDS]: flag };
}

/** What N > 1 turns on. `placeKey`: the flag's `K_place`; absent, the `EMBER_AUTH_PLACE_KEY` secret is read. */
export interface ShardLayout {
  n: number;
  placeKey?: string;
  locationHint?: string;
  /** From `ember.shards` only: the deploy's record (`EMBER_AUTH_SHARDS`, `"<n>"` or `"<n>@<hint>"`) this Worker must carry. */
  record?: string;
  observeTransactions?: TransactionObserver;
  observeRpc?: RpcObserver;
  deadline?: (of: AuthDeadline) => Promise<unknown> | undefined;
  observeRoutes?: RouteObserver;
  seeded?: () => "busy-no-reset" | undefined;
}

/** The Worker refresh paths' test knobs (`RefreshPathOptions`' `waits` and `now`). */
export type RefreshKnobs = { waits?: { tierMs: number; coldMs: number; stuckMs?: number; coloMs?: number }; now?: () => number };

/**
 * The flag, read and validated once (each `emberAuth`/`emberAuthLazy` construction reads it here only):
 * - `layout`: what it asks for, or null when it is absent or N = 1 (§2.2: at N = 1 none of the hooks is installed, so
 *   ids, tokens, keys and DDL stay exactly as they are);
 * - `refreshKnobs`: the Worker refresh paths' test knobs (`refreshWaits`, `refreshNow`) at every N, N = 1 included,
 *   where nothing else of the flag applies (#330); none without the flag or either knob, so production's options are
 *   exactly today's.
 * Throws on a malformed flag, knobs included, at any N.
 */
export function testShardsOf(settings: object): { layout: ShardLayout | null; refreshKnobs: RefreshKnobs } {
  const f = (settings as { [TEST_SHARDS]?: unknown })[TEST_SHARDS];
  if (f === undefined) return { layout: null, refreshKnobs: {} };
  const { shards, placeKey, locationHint, observeTransactions, observeRpc, refreshWaits, refreshNow, deadline, observeRoutes, seeded } = (f ?? {}) as Partial<TestShards>;
  if (!isAuthShardCount(shards)) throw new Error(`auth: testShards.shards must be a power of two from 1 to 64 (got ${String(shards)})`);
  if (refreshWaits !== undefined && !(Number.isSafeInteger(refreshWaits?.tierMs) && Number.isSafeInteger(refreshWaits?.coldMs) && (refreshWaits?.stuckMs === undefined || (Number.isSafeInteger(refreshWaits.stuckMs) && refreshWaits.stuckMs > 0)) && (refreshWaits?.coloMs === undefined || Number.isSafeInteger(refreshWaits.coloMs)))) throw new Error("auth: testShards.refreshWaits must be { tierMs, coldMs, stuckMs? > 0, coloMs? } in ms");
  if (refreshNow !== undefined && typeof refreshNow !== "function") throw new Error("auth: testShards.refreshNow must be a clock (() => ms)");
  if (deadline !== undefined && typeof deadline !== "function") throw new Error("auth: testShards.deadline must be a function (() => Promise | undefined)");
  if (observeRoutes !== undefined && typeof observeRoutes !== "function") throw new Error("auth: testShards.observeRoutes must be a function ((shard, trace) => void)");
  const refreshKnobs: RefreshKnobs = {
    ...(refreshWaits ? { waits: { tierMs: refreshWaits.tierMs, coldMs: refreshWaits.coldMs, ...(refreshWaits.stuckMs !== undefined ? { stuckMs: refreshWaits.stuckMs } : {}), ...(refreshWaits.coloMs !== undefined ? { coloMs: refreshWaits.coloMs } : {}) } } : {}),
    ...(refreshNow ? { now: refreshNow } : {}),
  };
  if (shards === 1) return { layout: null, refreshKnobs };
  if (typeof placeKey !== "string" || !placeKey) throw new Error("auth: testShards with shards > 1 needs placeKey (K_place, 32 bytes)");
  if (locationHint !== undefined && (typeof locationHint !== "string" || !locationHint)) throw new Error("auth: testShards.locationHint must be a Cloudflare location hint");
  const layout: ShardLayout = {
    n: shards,
    placeKey,
    ...(locationHint ? { locationHint } : {}),
    ...(typeof observeTransactions === "function" ? { observeTransactions } : {}),
    ...(typeof observeRpc === "function" ? { observeRpc } : {}),
    ...(deadline ? { deadline } : {}),
    ...(observeRoutes ? { observeRoutes } : {}),
    ...(typeof seeded === "function" ? { seeded } : {}),
  };
  return { layout, refreshKnobs };
}

/** `testShardsOf(settings).layout`. Throws on a malformed flag. */
export const shardLayoutOf = (settings: object): ShardLayout | null => testShardsOf(settings).layout;

/** `testShardsOf(settings).refreshKnobs`. Throws on a malformed flag. */
export const refreshKnobsOf = (settings: object): RefreshKnobs => testShardsOf(settings).refreshKnobs;

/**
 * The layout with `ember.shards` (#217 c6d): the flag's when it sets N > 1, else N and the hint of `option` (the config's
 * `ember`, or the build's static settings), with no test knob, and the deploy's record it needs (`record`). Throws when
 * the flag and an explicit option disagree on N or on the hint.
 */
export function withShardsOption(t: { layout: ShardLayout | null; refreshKnobs: RefreshKnobs }, option: { shards?: number; locationHint?: string } | null | undefined): { layout: ShardLayout | null; refreshKnobs: RefreshKnobs } {
  const n = option?.shards ?? 1;
  if (!isAuthShardCount(n)) throw new Error(`auth: ember.shards must be a power of two from 1 to 64 (got ${String(n)})`);
  if (t.layout && ((option?.shards !== undefined && n !== t.layout.n) || (option?.locationHint !== undefined && option.locationHint !== t.layout.locationHint))) {
    throw new Error(`auth: testShards (${t.layout.n}${t.layout.locationHint ? ` ${t.layout.locationHint}` : ""}) and ember.shards (${n}${option?.locationHint ? ` ${option.locationHint}` : ""}) disagree`);
  }
  if (t.layout || n === 1) return t;
  return { ...t, layout: { n, ...(option?.locationHint ? { locationHint: option.locationHint } : {}), record: shardsRecord(n, option?.locationHint) } };
}

/** The deploy's record of `ember.shards` (the `EMBER_AUTH_SHARDS` var `ember deploy` writes): `"<n>"` or `"<n>@<hint>"`. */
export const shardsRecord = (n: number, hint?: string): string => `${n}${hint ? `@${hint}` : ""}`;

/**
 * Why this Worker may not run `layout` (null: it may). B-1 on #420: N is sticky only when every deploy goes through
 * `ember deploy`'s check, which writes `EMBER_AUTH_SHARDS`; a Worker deployed otherwise (an older CLI, wrangler) does
 * not carry the build's record, and serves nothing at N > 1.
 */
export function deployedMismatch(layout: ShardLayout | null, env: Record<string, unknown>): string | null {
  if (layout?.record === undefined || env.EMBER_AUTH_SHARDS === layout.record) return null;
  const got = env.EMBER_AUTH_SHARDS;
  // The value is the operator's (not a secret), quoted at most 32 characters long.
  const is = typeof got === "string" ? `is ${got.length > 32 ? `${got.slice(0, 32)}…` : got}` : got === undefined ? "is not set" : "is not a string";
  return `this Worker runs ember.shards ${layout.record}, but its EMBER_AUTH_SHARDS ${is}: deploy it with \`ember deploy\`, which records ember.shards and refuses to change it (see #332)`;
}

/** `K_place` (§2.2): the flag's, else the `EMBER_AUTH_PLACE_KEY` secret. Never logged, never in an error. */
export function placeKeyIn(layout: ShardLayout, env: Record<string, unknown>): string {
  const skew = deployedMismatch(layout, env);
  if (skew !== null) throw new Error(`AuthShardsChanged: ${skew}`);
  const k = layout.placeKey ?? env.EMBER_AUTH_PLACE_KEY;
  if (typeof k !== "string" || !k) throw new Error("auth: ember.shards > 1 needs the EMBER_AUTH_PLACE_KEY secret, which this Worker does not have (ember auth shards restore-place-key sets it again)");
  return k;
}
