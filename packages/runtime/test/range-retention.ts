// Static owner fixture. Run the same storage and decision code as the owner.
import type { RangeRoute } from "@freecorps/ember-server";
import { directRangeMutation, stageRangeOutcomes } from "../src/range-outcomes.ts";
import type { DoSqlDriver } from "../src/sql-driver.ts";

export function direct(db: DoSqlDriver, name: string | undefined, route: RangeRoute, mid: string,
  now: number, apply: () => string) {
  const request = { identity: "ann", clientId: "phone", mid, token: route.token };
  return directRangeMutation(db, name, route, request, "fresh", { local: () => true, apply }, () => now);
}

// A static bound range with a synthetic effect counter.
export const route = { shard: "org:retention", generation: 1, version: 1, owner: 1, epoch: 1, lo: 0, hi: 65536, token: 123 };
export function fixture(db: DoSqlDriver, binding = route) {
  db.transaction(() => {
    db.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
    db.exec("INSERT INTO _ember_rt_meta VALUES ('range:binding', ?)", JSON.stringify({ ...binding, state: "serving" }));
    db.exec("CREATE TABLE effects (n INTEGER NOT NULL) STRICT");
    db.exec("INSERT INTO effects VALUES (0)");
    stageRangeOutcomes(db, 0);
  });
}

export function effect(db: DoSqlDriver) {
  return JSON.stringify({ version: db.exec("UPDATE effects SET n = n + 1 RETURNING n").rows[0]!.n });
}
