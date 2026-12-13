/**
 * An Auth shard's boot record (#217 c6d, docs/design/auth-sharding.md §11.1): N is sticky. At its first boot at N > 1
 * each shard writes `{ n, k, fp }` in `_ember_auth_meta` (`fp`: `placeKeyFingerprint` of `EMBER_AUTH_PLACE_KEY`, never
 * the key); a later boot with another N, index or key is refused (`AuthShardsChanged`), and the shard serves nothing.
 * At N = 1 the record is only read (no write: the Auth DO's storage stays as it was).
 */
import { placeKeyFingerprint } from "../routing.ts";

export const AUTH_SHARDS_CHANGED = "AuthShardsChanged";

export interface ShardsBootRecord {
  n: number;
  k: number;
  fp: string;
}

type Sql = { exec(query: string, ...bindings: unknown[]): { toArray(): Array<Record<string, unknown>> } };

/**
 * The record, and why this object may not serve (null: it may). `halt`: its data belongs to another layout, so the
 * boot stops before `migrate()`; a key that is missing or differs refuses without stopping the boot (the status, and
 * `ember auth shards restore-place-key`, still read the record).
 */
export async function checkBootRecord(sql: Sql, o: { n: number; k: number | null | undefined; placeKey: () => string }): Promise<{ record: ShardsBootRecord | null; refused: string | null; halt: boolean }> {
  const meta = sql.exec(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '_ember_auth_meta'`).toArray().length > 0;
  const rows = new Map(meta ? sql.exec(`SELECT "key", "value" FROM "_ember_auth_meta" WHERE "key" IN ('shards', 'schema')`).toArray().map((r) => [String(r.key), String(r.value)] as const) : []);
  const raw = rows.get("shards");
  const record = raw === undefined ? null : (JSON.parse(raw) as ShardsBootRecord);
  const was = (r: ShardsBootRecord) => `this Auth DO first booted as shard ${r.k} of ${r.n}`;
  if (o.n === 1) return record && record.n > 1 ? { record, refused: `${was(record)}, and ember.shards is now 1 (it cannot change on an environment)`, halt: true } : { record, refused: null, halt: false };
  // An object that is none of the N: every request to it is refused as misrouted (§2.1), and it records nothing.
  if (typeof o.k !== "number") return { record, refused: null, halt: false };
  if (record && (record.n !== o.n || record.k !== o.k)) return { record, refused: `${was(record)}, and is now shard ${o.k} of ${o.n} (ember.shards cannot change on an environment; see #332)`, halt: true };
  if (!record && rows.has("schema")) return { record, refused: `this Auth DO holds data from before ember.shards ${o.n} (an environment at ember.shards 1: moving it to N Auth shards is #332)`, halt: true };
  let fp: string | null = null;
  try {
    fp = await placeKeyFingerprint(o.placeKey());
  } catch {
    // Named below without the error, which could quote the value.
  }
  if (fp === null) return { record, refused: "EMBER_AUTH_PLACE_KEY is not set, or is not 32 bytes", halt: record === null };
  if (record) return { record, refused: record.fp === fp ? null : "EMBER_AUTH_PLACE_KEY is not the key this Auth shard first booted with (`ember auth shards restore-place-key` sets that one again)", halt: false };
  const mine: ShardsBootRecord = { n: o.n, k: o.k, fp };
  sql.exec(`CREATE TABLE IF NOT EXISTS "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
  sql.exec(`INSERT INTO "_ember_auth_meta" ("key", "value") VALUES ('shards', ?)`, JSON.stringify(mine));
  return { record: mine, refused: null, halt: false };
}

/** The error every refused call answers with. */
export function shardsChanged(why: string): Error {
  const e = new Error(`${AUTH_SHARDS_CHANGED}: ${why}`);
  e.name = AUTH_SHARDS_CHANGED;
  return e;
}
