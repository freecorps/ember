// #225. Internal static owners only. Use the owner clock, never a request's
// creation timestamp. The caller must verify logical access and initial token.
import { rangeOutcomeGeneration, rangeOutcomePlan, type RangeOutcome, type RangePrior, type RangeRoute } from "@freecorps/ember-server";
import { DEDUP_RETENTION_MS as week } from "./shard.ts";
import { rangeMutationTurn, type RangeMutationRequest } from "./ranges.ts";
import type { DoSqlDriver } from "./sql-driver.ts";

const prefix = "_ember_range_results_";
const columns = "(k TEXT PRIMARY KEY, token INTEGER NOT NULL CHECK (token BETWEEN 0 AND 65535), result TEXT NOT NULL) STRICT, WITHOUT ROWID";
const ddl = (n: number) => `CREATE TABLE ${prefix}${n} ${columns}`;
// Return only the names. Keep mismatches as NULL rows, including triggers with
// unrelated names that could suppress an insert with RAISE(IGNORE).
const inspect = `SELECT CASE WHEN sql = 'CREATE TABLE ' || name || ' ${columns}' THEN name END
  FROM sqlite_master WHERE name GLOB '${prefix}*' OR tbl_name GLOB '${prefix}*' LIMIT 3`;
const tables = (db: DoSqlDriver) => db.execRaw(inspect).rows;

export function stageRangeOutcomes(db: DoSqlDriver, now: number) {
  const current = rangeOutcomeGeneration(now, week);
  db.transaction(() => {
    if (tables(db).length) throw new Error("Existing outcome storage");
    db.exec(ddl(current - 1));
    db.exec(ddl(current));
  });
}

/** Reopening or activating an owner must never repair its outcome history. */
export function inspectRangeOutcomes(db: DoSqlDriver, now: number) {
  const pair = tables(db).map(([name]) => {
    if (typeof name !== "string") throw new Error("Invalid outcome table");
    const n = Number(name.slice(prefix.length));
    if (!Number.isSafeInteger(n) || n < 0 || name !== prefix + n)
      throw new Error("Invalid outcome table");
    return n;
  }).sort((a, b) => a - b);
  return rangeOutcomePlan(pair, now, week);
}

/** All reads, rotation, effect and result insertion share one guarded turn.
 * The transport supplies validated history and a synchronous local operation. */
export function directRangeMutation(db: DoSqlDriver, name: string | undefined, route: RangeRoute,
  request: RangeMutationRequest, prior: RangePrior,
  turn: { admit?(): void; local(): boolean; apply(): string }, clock: () => number = Date.now) {
  let rotation: ReturnType<typeof rangeOutcomePlan>;
  return rangeMutationTurn(db, name, route, request, prior, {
    load(key) {
      // A retained answer must pass the same admission as a new effect.
      turn.admit?.();
      rotation = inspectRangeOutcomes(db, clock());
      const [a, b] = rotation.read;
      if (a === undefined) return null;
      // UNION ALL preserves even byte-identical duplicates, which must stop execution.
      const select = (n: number) => `SELECT token, result FROM ${prefix}${n} WHERE k = ?`;
      const { rows } = b === undefined ? db.execRaw(select(a), key)
        : db.execRaw(select(a) + " UNION ALL " + select(b), key, key);
      if (!rows.length) return null;
      const [token, result] = rows[0]!;
      if (rows.length !== 1 || typeof token !== "number" || typeof result !== "string")
        throw new Error("Invalid direct outcome");
      const found: RangeOutcome = { key, token, result };
      return found;
    },
    local: () => turn.local(),
    apply: () => turn.apply(),
    insert({ key, token, result }) {
      for (const n of rotation.drop) db.exec(`DROP TABLE ${prefix}${n}`);
      for (const n of rotation.create) db.exec(ddl(n));
      db.exec(`INSERT INTO ${prefix}${rotation.current} VALUES (?, ?, ?)`, key, token, result);
      return true;
    },
  });
}
