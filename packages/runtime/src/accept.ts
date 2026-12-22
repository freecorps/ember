// The operator's way out of a shard stopped by `PartialWrite` that loses nothing written since: the data stays as the
// half-saved transaction left it, and what the shard computes from it is made to agree again (docs/design/partial-writes.md
// §5, #493). The other way out is a restore (restore.ts).
//
// One transaction, `acceptHalfSaved`, whose last statements close the stored marks. A kill inside it leaves the shard
// stopped, and accepting again ends the same.

import { EmberError, rebuildDerived, type IndexKind, type RebuildReport, type SqlDriver } from "@freecorps/ember-server";

/** One acceptance, as the shard keeps it (`_ember_rt_meta` `accepted`, `GET /api/_ember/status`). */
export interface PartialWriteAccepted {
  at: number;
  /** Who accepted, as they named themselves: the admin token does not tell people apart. */
  by: string;
  /** Bookmark of the stopped shard just before (null: no point-in-time recovery here). */
  undo: string | null;
}

export interface AcceptResult extends RebuildReport {
  accepted: PartialWriteAccepted;
}
export type AcceptAnswer = { ok: true; value: AcceptResult } | { ok: false; code: string; message: string };

const ACCEPTED = "accepted";
const KEPT = 20;
/** Set by an acceptance: the next boot checks every table's objects against the schema, though its version did not change. */
export const VERIFY_SCHEMA = "verify_schema";

/** The acceptances of a shard, oldest first. */
export const acceptedOf = (value: string | null): PartialWriteAccepted[] => (value === null ? [] : (JSON.parse(value) as PartialWriteAccepted[]));

/** Who accepted: a name an operator would recognize, on one line. */
export const isAcceptedBy = (x: unknown): x is string => typeof x === "string" && x.trim() !== "" && x.length <= 200 && !/\p{Cc}/u.test(x);

export interface AcceptHost {
  driver: SqlDriver;
  kinds: ReadonlyMap<string, IndexKind>;
  /** The marks may sit in the change log too (turn-guard.ts). */
  ring: boolean;
  getMeta(k: string): string | null;
  setMeta(k: string, v: string): void;
  /** What other shards hold of this one's data, and the alarm that starts the backfill: in the same transaction. */
  also(): void;
}

/** In one guarded transaction. The guard's own row is closed after this, by the driver. Throws when only a restore can help. */
export function acceptHalfSaved(host: AcceptHost, accepted: PartialWriteAccepted): RebuildReport {
  const { driver } = host;
  const has = (table: string) => driver.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", table).rows.length > 0;
  // A brand-new shard stopped while it made its tables.
  driver.exec("CREATE TABLE IF NOT EXISTS _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
  if (host.getMeta("rt_schema") !== null && !has("_jobs")) {
    throw new EmberError("PartialWrite", "The transaction saved halfway was upgrading the shard's runtime tables, and its jobs are gone: accepting the data would lose them. Only a restore brings the shard back.");
  }
  const rebuilt = rebuildDerived(driver, host.kinds);
  if (rebuilt.staged.length) host.setMeta("backfill", "1");
  host.setMeta(VERIFY_SCHEMA, "1");
  // No client may resume from a version that no longer describes the data.
  host.setMeta("epoch", crypto.randomUUID());
  host.also();
  host.setMeta(ACCEPTED, JSON.stringify([...acceptedOf(host.getMeta(ACCEPTED)), accepted].slice(-KEPT)));
  if (host.ring) driver.exec("UPDATE _ember_changes SET open = NULL WHERE open IS NOT NULL");
  return rebuilt;
}
