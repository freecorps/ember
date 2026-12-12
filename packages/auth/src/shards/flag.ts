/**
 * The internal `testShards` flag of the sharded Auth (#217 c, docs/design/auth-sharding.md §17) until c6 ships
 * `ember.shards`: N Auth shards exist only under it. Like (b)'s `withInternalRefreshForTests`, it is a property under a
 * symbol private to this module, which is no entry point of the package (`package.json` `exports`): no published
 * option type, `ember.json` or `auth.config.ts` can carry it, and only the repo's tests (from source) set it.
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
   * at least 1 ms: at 0 or below every fetch would be taken as lost at once, so no request would ever join one.
   */
  refreshWaits?: { tierMs: number; coldMs: number; stuckMs?: number };
}

export type RpcObserver = (shard: number, method: string) => void;

/** What a shard's router reports of each transaction it ran (`RouterHost.onTransaction`), with the shard's index. */
export type TransactionObserver = (shard: number, t: { flow: string | undefined; runs: number; committed: boolean }) => void;

/** `settings` with the flag (tests only). */
export function withTestShards<T extends object>(settings: T, flag: TestShards): T {
  return { ...settings, [TEST_SHARDS]: flag };
}

/** What the flag turns on: N > 1 and the placement key. */
export interface ShardLayout {
  n: number;
  placeKey: string;
  locationHint?: string;
  observeTransactions?: TransactionObserver;
  observeRpc?: RpcObserver;
  refreshWaits?: { tierMs: number; coldMs: number; stuckMs?: number };
}

/**
 * The layout the flag asks for, or null when it is absent or N = 1 (§2.2: at N = 1 none of the hooks is installed,
 * so ids, tokens, keys and DDL stay exactly as they are). Throws on a malformed flag.
 */
export function shardLayoutOf(settings: object): ShardLayout | null {
  const f = (settings as { [TEST_SHARDS]?: unknown })[TEST_SHARDS];
  if (f === undefined) return null;
  const { shards, placeKey, locationHint, observeTransactions, observeRpc, refreshWaits } = (f ?? {}) as Partial<TestShards>;
  if (!isAuthShardCount(shards)) throw new Error(`auth: testShards.shards must be a power of two from 1 to 64 (got ${String(shards)})`);
  if (shards === 1) return null;
  if (typeof placeKey !== "string" || !placeKey) throw new Error("auth: testShards with shards > 1 needs placeKey (K_place, 32 bytes)");
  if (locationHint !== undefined && (typeof locationHint !== "string" || !locationHint)) throw new Error("auth: testShards.locationHint must be a Cloudflare location hint");
  if (refreshWaits !== undefined && !(Number.isSafeInteger(refreshWaits?.tierMs) && Number.isSafeInteger(refreshWaits?.coldMs) && (refreshWaits?.stuckMs === undefined || (Number.isSafeInteger(refreshWaits.stuckMs) && refreshWaits.stuckMs > 0)))) throw new Error("auth: testShards.refreshWaits must be { tierMs, coldMs, stuckMs? > 0 } in ms");
  return {
    n: shards,
    placeKey,
    ...(locationHint ? { locationHint } : {}),
    ...(typeof observeTransactions === "function" ? { observeTransactions } : {}),
    ...(typeof observeRpc === "function" ? { observeRpc } : {}),
    ...(refreshWaits ? { refreshWaits: { tierMs: refreshWaits.tierMs, coldMs: refreshWaits.coldMs, ...(refreshWaits.stuckMs !== undefined ? { stuckMs: refreshWaits.stuckMs } : {}) } } : {}),
  };
}
