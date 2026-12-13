/**
 * An Auth shard's boot record (#217 c6d, docs/design/auth-sharding.md §11.1): N and the hint are sticky. At its first
 * boot at N > 1 each shard writes `{ n, k, fp, h }` in `_ember_auth_meta` (`fp`: `placeKeyFingerprint` of
 * `EMBER_AUTH_PLACE_KEY`, never the key; `h`: `ember.locationHint`, null without one); a later boot with another N,
 * index, hint or key, or in a Worker whose `EMBER_AUTH_SHARDS` is not the build's, is refused (`AuthShardsChanged`):
 * the shard serves nothing but its status. A record without `h` (only this PR's earlier heads wrote one) reads as no hint.
 * At N = 1 the record is only read (no write: the Auth DO's storage stays as it was).
 */
import { placeKeyFingerprint } from "../routing.ts";

export const AUTH_SHARDS_CHANGED = "AuthShardsChanged";

export interface ShardsBootRecord {
  n: number;
  k: number;
  fp: string;
  h?: string | null;
}

/** What a shard's first boot reads of shard 0's (its status line): its record, or why it serves nothing (m-B3 on #420). */
export interface ShardZero {
  bootShards?: number;
  placeKeyFp?: string;
  bootHint?: string;
  shardsChanged?: string;
}

const hinted = (h: string | null | undefined) => (h ? `ember.locationHint ${h}` : "no ember.locationHint");

type Sql = { exec(query: string, ...bindings: unknown[]): { toArray(): Array<Record<string, unknown>> } };

/**
 * The record, and why this object may not serve (null: it may). A refused boot stops before `migrate()` and writes
 * nothing (no record, no schema): the object then answers its status only, naming why (round 1 on #420).
 * `deployed`: the build's record against the Worker's `EMBER_AUTH_SHARDS` (`deployedMismatch`), checked first.
 * `shardZero`: on a shard k > 0 without a record, shard 0's line, read before this shard records anything: a first boot
 * that does not match shard 0's record refuses (a hand-set var and build over records of another N). Its failure is
 * thrown, nothing written: the object restarts and the next call asks again.
 */
export async function checkBootRecord(sql: Sql, o: { n: number; k: number | null | undefined; h?: string; placeKey: () => string; deployed?: string | null; shardZero?: () => Promise<ShardZero> }): Promise<{ record: ShardsBootRecord | null; refused: string | null }> {
  const meta = sql.exec(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '_ember_auth_meta'`).toArray().length > 0;
  const rows = new Map(meta ? sql.exec(`SELECT "key", "value" FROM "_ember_auth_meta" WHERE "key" IN ('shards', 'schema')`).toArray().map((r) => [String(r.key), String(r.value)] as const) : []);
  const raw = rows.get("shards");
  const record = raw === undefined ? null : (JSON.parse(raw) as ShardsBootRecord);
  const was = (r: ShardsBootRecord) => `this Auth DO first booted as shard ${r.k} of ${r.n}`;
  const no = (refused: string | null) => ({ record, refused });
  if (o.n === 1) return no(record && record.n > 1 ? `${was(record)}, and ember.shards is now 1 (it cannot change on an environment)` : null);
  if (o.deployed) return no(o.deployed);
  // An object that is none of the N: every request to it is refused as misrouted (§2.1), and it records nothing.
  if (typeof o.k !== "number") return no(record ? `${was(record)}, and is none of the ${o.n} Auth shards now (ember.shards cannot change on an environment; see #332)` : null);
  if (record && (record.n !== o.n || record.k !== o.k)) return no(`${was(record)}, and is now shard ${o.k} of ${o.n} (ember.shards cannot change on an environment; see #332)`);
  if (record && (record.h ?? null) !== (o.h ?? null)) return no(`${was(record)} with ${hinted(record.h)}, and runs with ${hinted(o.h)} now (it cannot change on an environment)`);
  // A record is written before the first `migrate()` of a shard, and a refused boot migrates nothing: a schema without a
  // record is an Auth DO that ran at N = 1 (shard 0 is N = 1's object).
  if (!record && rows.has("schema")) return no(`this Auth DO holds data from before ember.shards ${o.n} (an environment at ember.shards 1: moving it to N Auth shards is #332)`);
  let fp: string | null = null;
  try {
    fp = await placeKeyFingerprint(o.placeKey());
  } catch {
    // Named below without the error, which could quote the value.
  }
  if (fp === null) return no("EMBER_AUTH_PLACE_KEY is not set, or is not 32 bytes");
  if (record) return no(record.fp === fp ? null : "EMBER_AUTH_PLACE_KEY is not the key this Auth shard first booted with (`ember auth shards restore-place-key` sets that one again)");
  if (o.k > 0 && o.shardZero) {
    const z = await o.shardZero();
    if (z.shardsChanged !== undefined) return no(`Auth shard 0 serves nothing (${z.shardsChanged}), and a shard's first boot follows shard 0's record`);
    if (z.bootShards !== o.n || z.placeKeyFp !== fp || (z.bootHint ?? null) !== (o.h ?? null)) {
      const theirs = z.bootShards === undefined ? "has no boot record" : `first booted with ember.shards ${z.bootShards} and ${hinted(z.bootHint)}${z.placeKeyFp === fp ? "" : " (another place key)"}`;
      return no(`Auth shard 0 ${theirs}, and this shard's first boot runs ember.shards ${o.n} with ${hinted(o.h)}: it records nothing (ember.shards cannot change on an environment; see #332)`);
    }
  }
  const mine: ShardsBootRecord = { n: o.n, k: o.k, fp, h: o.h ?? null };
  sql.exec(`CREATE TABLE IF NOT EXISTS "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
  sql.exec(`INSERT INTO "_ember_auth_meta" ("key", "value") VALUES ('shards', ?)`, JSON.stringify(mine));
  return { record: mine, refused: null };
}

/** A status line's fields from a boot record (§9): its N, hint and key fingerprint. */
export const bootLines = (r: ShardsBootRecord) => ({ placeKeyFp: r.fp, bootShards: r.n, ...(r.h ? { bootHint: r.h } : {}) });

/** The error every refused call answers with. */
export function shardsChanged(why: string): Error {
  const e = new Error(`${AUTH_SHARDS_CHANGED}: ${why}`);
  e.name = AUTH_SHARDS_CHANGED;
  return e;
}
