// #225. Test-only prototype for direct outcomes. No serving object uses it.
import type { RangeOutcome, RangeRoute } from "@freecorps/ember-server";
import { DEDUP_RETENTION_MS as week } from "../src/shard.ts";
import { rangeMutationTurn } from "../src/ranges.ts";
import type { DoSqlDriver } from "../src/sql-driver.ts";

const currentAt = (now: number) => {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid outcome clock");
  return 1 + Math.floor(now / week);
};

export function plan(pair: number[], now: number) {
  const current = currentAt(now);
  const [a, b] = pair;
  if (pair.length !== 2 || a === undefined || !Number.isSafeInteger(a) || a < 0 || b !== a + 1 || b > current)
    throw new Error("Invalid outcome generations");
  const live = [current - 1, current];
  return { current, read: pair.filter(n => live.includes(n)),
    drop: pair.filter(n => !live.includes(n)), create: live.filter(n => !pair.includes(n)) };
}

const prefix = "_ember_range_results_";
const ddl = (n: number) => `CREATE TABLE ${prefix}${n} (k TEXT PRIMARY KEY, token INTEGER NOT NULL CHECK (token BETWEEN 0 AND 65535), result TEXT NOT NULL) STRICT, WITHOUT ROWID`;
const tables = (db: DoSqlDriver) => db.exec("SELECT name, sql FROM sqlite_master WHERE name GLOB ? LIMIT 3", prefix + "*").rows;

export function stageResults(db: DoSqlDriver, now: number) {
  const current = currentAt(now);
  db.transaction(() => {
    if (tables(db).length) throw new Error("Existing outcome storage");
    db.exec(ddl(current - 1));
    db.exec(ddl(current));
  });
}

// The owner supplies time and admission. All schema and data reads, effects,
// rotation and insertion share the existing guarded mutation transaction.
export function direct(db: DoSqlDriver, name: string | undefined, route: RangeRoute, mid: string,
  now: number, apply: () => string) {
  let rotation: ReturnType<typeof plan>;
  return rangeMutationTurn(db, name, route, { identity: "ann", clientId: "phone", mid, token: route.token }, "fresh", {
    load(key) {
      const pair = tables(db).map(({ name, sql }) => {
        const n = Number(String(name).slice(prefix.length));
        if (!Number.isSafeInteger(n) || n < 0 || name !== prefix + n || sql !== ddl(n))
          throw new Error("Invalid outcome table");
        return n;
      }).sort((a, b) => a - b);
      rotation = plan(pair, now);
      let found: RangeOutcome | null = null;
      for (const n of rotation.read) {
        const row = db.exec(`SELECT token, result FROM ${prefix}${n} WHERE k = ?`, key).rows[0];
        if (!row) continue;
        if (found || typeof row.token !== "number" || typeof row.result !== "string")
          throw new Error("Invalid direct outcome");
        found = { key, token: row.token, result: row.result };
      }
      return found;
    },
    local: () => true,
    apply,
    insert({ key, token, result }) {
      for (const n of rotation.drop) db.exec(`DROP TABLE ${prefix}${n}`);
      for (const n of rotation.create) db.exec(ddl(n));
      db.exec(`INSERT INTO ${prefix}${rotation.current} VALUES (?, ?, ?)`, key, token, result);
      return true;
    },
  });
}

// A static bound range with a synthetic effect counter.
export const route = { shard: "org:retention", generation: 1, version: 1, owner: 1, epoch: 1, lo: 0, hi: 65536, token: 123 };
export function fixture(db: DoSqlDriver, binding = route) {
  db.transaction(() => {
    db.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
    db.exec("INSERT INTO _ember_rt_meta VALUES ('range:binding', ?)", JSON.stringify({ ...binding, state: "serving" }));
    db.exec("CREATE TABLE effects (n INTEGER NOT NULL) STRICT");
    db.exec("INSERT INTO effects VALUES (0)");
    stageResults(db, 0);
  });
}

export function effect(db: DoSqlDriver) {
  return JSON.stringify({ version: db.exec("UPDATE effects SET n = n + 1 RETURNING n").rows[0]!.n });
}
