// R8's calibration workload (D-107, docs/spikes/remote/auth-shards-r8.md "Calibration and colo"): one fixed unit of
// work, run on every Auth shard by the shim's `benchBurn` in otherwise idle minutes, so Cloudflare's per-object CPU
// for those minutes is CPU per unit per shard. No imports: the shim (bundled into the app) and the orchestrator (for
// the evidence's record of the unit) share it.

/** One unit: this many xorshift steps (pure JS), then one recursive CTE of this many rows (SQLite, no table, no write). */
export const BURN_JS_STEPS = 500_000;
export const BURN_SQL_ROWS = 1_000;
const BURN_SQL = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) SELECT sum(x) AS s FROM c";

/** What `burn` needs of a Durable Object's `ctx.storage.sql`. */
export interface BurnSql {
  exec(query: string, ...bindings: unknown[]): { one(): Record<string, unknown> };
}

/** `units` calibration units; answers a checksum, so no step can be optimized away. */
export function burn(sql: BurnSql, units: number): number {
  let x = 0x2545f491;
  let acc = 0;
  for (let u = 0; u < units; u++) {
    for (let j = 0; j < BURN_JS_STEPS; j++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      acc = (acc + (x & 0xff)) | 0;
    }
    acc = (acc + Number(sql.exec(BURN_SQL, BURN_SQL_ROWS).one().s)) | 0;
  }
  return acc;
}
