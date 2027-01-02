import { dedupTable } from "../../../packages/runtime/src/shard.ts";
import type { DoSqlDriver } from "../../../packages/runtime/src/sql-driver.ts";

// SQL control pinned to dedupDdl in shard.ts at bf5905678. Start with two
// generations, as on a warm shard with known spills. No ring or metadata cache.
const ddl = (n: number) =>
  `CREATE TABLE IF NOT EXISTS ${dedupTable(n)} (identity TEXT NOT NULL, client_id TEXT NOT NULL, mid TEXT NOT NULL, at INTEGER NOT NULL, result TEXT NOT NULL, PRIMARY KEY (identity, client_id, mid)) STRICT, WITHOUT ROWID`;

export class OrdinaryOutcomes {
  private current = 2;
  constructor(private db: DoSqlDriver) {}

  setup() {
    this.db.exec(ddl(1));
    this.db.exec(ddl(2));
  }

  run(who: { identity: string; clientId: string; mid: string }, generation: number, apply: () => string, at: number) {
    const db = this.db;
    const key = [who.identity, who.clientId, who.mid];
    return db.transaction(() => {
      if (generation !== this.current) {
        if (generation !== this.current + 1) throw new Error("Unexpected control rotation");
        db.exec("DROP TABLE IF EXISTS " + dedupTable(generation - 2));
        db.exec(ddl(generation));
        this.current = generation;
      }
      for (const n of [generation, generation - 1]) {
        const hit = db.exec(`SELECT result FROM ${dedupTable(n)} WHERE identity = ? AND client_id = ? AND mid = ?`, ...key).rows[0];
        if (hit) {
          if (typeof hit.result !== "string") throw new Error("Invalid control outcome");
          return hit.result;
        }
      }
      const result = apply();
      db.exec(`INSERT OR IGNORE INTO ${dedupTable(generation)}(identity, client_id, mid, at, result) VALUES (?, ?, ?, ?, ?)`,
        ...key, at, result);
      return result;
    });
  }
}
