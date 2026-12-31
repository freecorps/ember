// The boot of `id-floor.ts` as it was before #1145 (at aa6e1c837), for what a rollback does to an object: a copy, so it is
// not to follow the product. Without the look at what an object from before the floors still shows, which did not change.
import type { BetterAuthOptions } from "better-auth";
import { tableSpecs, type SqlLike } from "../../src/ddl.ts";
import { idFloorDDL } from "../../src/id-floor.ts";

interface Kept {
  field?: string;
  unread?: true;
  steps: number;
}
const [GAP, GAP_MANY, MOST_STEPS] = [2 ** 24, 2 ** 32, 2 ** 40];
const highest = (sql: SqlLike, table: string) => Number(sql.exec(`SELECT MAX("id") AS id FROM "${table}"`).toArray()[0]?.id ?? 0);

function stepsOf(kept: Kept, now: string | null): number {
  if (now === null) return kept.field === undefined || kept.unread ? 0 : 1;
  const by = BigInt(`0x${now}`) - BigInt(`0x${kept.field ?? "0"}`);
  return by === 0n ? 0 : Math.min(Math.max(1, Number(by)), MOST_STEPS);
}

export function bootIdFloorsBefore1145(sql: SqlLike, options: BetterAuthOptions, current: boolean, field: string | null): boolean {
  const specs = tableSpecs(options);
  if (!current) {
    for (const stmt of idFloorDDL(options)) sql.exec(stmt);
    for (const t of specs) sql.exec(`INSERT INTO "_ember_auth_id_floor" ("model", "tbl", "id", "at") VALUES (?, ?, ?, 0) ON CONFLICT ("model") DO UPDATE SET "tbl" = excluded."tbl", "id" = MAX("id", excluded."id")`, t.key, t.name, highest(sql, t.name));
  }
  const [row] = sql.exec(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'id_floor'`).toArray();
  const kept: Kept = row ? JSON.parse(String(row.value)) : { steps: 0 };
  const more = stepsOf(kept, field);
  const next: Kept = { ...(field !== null ? { field } : kept.field !== undefined ? { field: kept.field, unread: true } : {}), steps: kept.steps + more };
  if (JSON.stringify(next) !== row?.value) sql.exec(`INSERT OR REPLACE INTO "_ember_auth_meta" ("key", "value") VALUES ('id_floor', ?)`, JSON.stringify(next));
  if (!next.steps) return false;
  const had = new Map(sql.exec(`SELECT "model", "id", "at" FROM "_ember_auth_id_floor"`).toArray().map((r) => [String(r.model), r] as const));
  for (const t of specs) {
    const r = had.get(t.key);
    if (!r || Number(r.at) >= next.steps) continue;
    const top = Math.max(Number(r.id), highest(sql, t.name));
    const gap = Math.min((next.steps - Number(r.at)) * (["session", "verification"].includes(t.key) ? GAP_MANY : GAP), Math.floor((Number.MAX_SAFE_INTEGER - top) / 2));
    sql.exec(`UPDATE "_ember_auth_id_floor" SET "id" = ?, "at" = ? WHERE "model" = ?`, top + gap, next.steps, t.key);
  }
  return more > 0;
}
