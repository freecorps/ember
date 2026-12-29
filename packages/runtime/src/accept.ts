// The operator's way out of a shard stopped by `PartialWrite` that loses nothing written since: the data stays as the
// half-saved transaction left it, and what the shard computes from it is made to agree again (docs/design/partial-writes.md
// §5, #493). The other way out is a restore (restore.ts).
//
// One transaction, `acceptHalfSaved`, whose last statements close the stored marks. A kill inside it leaves the shard
// stopped, and accepting again ends the same.

import { AUTH_COMMANDS_DDL, BLOBS_DDL, DUE_DDL, EmberError, FILES_DDL, forgetProjectionTargets, forgetReplicas, hasUpgrades, PROJECTION_TARGET_DDL, rebuildDerived, type IndexKind, type RebuildReport, type SqlDriver } from "@freecorps/ember-server";
import { BOOKMARK_MARKS_DDL, INBOX_DDL, SKIPS_DDL } from "./auth-inbox.ts";
import { SESSION_INBOX_DDL } from "./auth-session-inbox.ts";
import { BROADCAST_DDL } from "./replicated.ts";
import { PUBLISH_DDL } from "./replicated-publish.ts";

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
/**
 * How far the first start with accepted data got (`_ember_rt_meta`): `TRIAL_DUE` from the acceptance, `TRIAL_RUNNING` once
 * that start began, or why it failed. Gone once it finished; due again when its migration was refused, for the deploy that
 * fixes that to be the first start. A boot that finds anything but `TRIAL_DUE` stops the shard again (`acceptedUnusable`):
 * whatever the checks here missed must not cost the operator the restore.
 */
export const ACCEPT_TRIAL = "accept_trial";
export const TRIAL_DUE = "due";
/** `_ember_rt_meta`: tables are being upgraded to the storage format of new ones (`Shard.upgradeTurn`). */
export const UPGRADE = "upgrade";
export const TRIAL_RUNNING = "running";
/** Set by an acceptance: the next boot checks every table's objects against the schema, though its version did not change. */
export const VERIFY_SCHEMA = "verify_schema";

/** The acceptances of a shard, oldest first. */
export const acceptedOf = (value: string | null): PartialWriteAccepted[] => (value === null ? [] : (JSON.parse(value) as PartialWriteAccepted[]));

/** Who accepted: a name an operator would recognize, on one line. */
export const isAcceptedBy = (x: unknown): x is string => typeof x === "string" && x.trim() !== "" && x.length <= 200 && !/\p{Cc}/u.test(x);

export interface AcceptHost {
  driver: SqlDriver;
  kinds: ReadonlyMap<string, IndexKind>;
  shard: string | null;
  /** The runtime's own tables (shard.ts): their DDL, and the outcomes' generation tables by number. */
  runtimeDdl: string;
  dedupDdl(generation: number): string;
  getMeta(k: string): string | null;
  setMeta(k: string, v: string): void;
  /** What other shards hold of this one's data, and the alarm that starts the backfill: in the same transaction. */
  also(): void;
}

/** Why a shard with accepted data stopped again. `trial`: its `ACCEPT_TRIAL`. */
export const acceptedUnusable = (trial: string): EmberError =>
  new EmberError(
    "PartialWrite",
    `The data of a half-saved transaction was accepted, and the shard could not start with it (${trial === TRIAL_RUNNING ? "the object was stopped before its first start finished" : trial}). It ` +
      "runs nothing and writes nothing again. Restore it to a bookmark (`ember restore --list` names them), or accept the data once more (`ember shards accept`) if the cause is gone.",
  );

/** In one guarded transaction. The guard's own row is closed after this, by the driver. Throws when only a restore can help. */
export function acceptHalfSaved(host: AcceptHost, accepted: PartialWriteAccepted): RebuildReport {
  const { driver } = host;
  completeTables(host);
  const rebuilt = rebuildDerived(driver, host.kinds, { shard: host.shard });
  if (rebuilt.staged.length) host.setMeta("backfill", "1");
  // Of a table's storage: it starts again.
  if (hasUpgrades(driver)) host.setMeta(UPGRADE, "1");
  forgetReplicas(driver);
  forgetProjectionTargets(driver);
  host.setMeta(VERIFY_SCHEMA, "1");
  host.setMeta(ACCEPT_TRIAL, TRIAL_DUE);
  // No client may resume from a version that no longer describes the data.
  host.setMeta("epoch", crypto.randomUUID());
  host.also();
  host.setMeta(ACCEPTED, JSON.stringify([...acceptedOf(host.getMeta(ACCEPTED)), accepted].slice(-KEPT)));
  // The marks may sit in the change log too (turn-guard.ts).
  if (driver.exec("SELECT 1 AS x FROM pragma_table_info('_ember_changes') WHERE name = 'open'").rows.length) driver.exec("UPDATE _ember_changes SET open = NULL WHERE open IS NOT NULL");
  return rebuilt;
}

/**
 * Tables that a transaction makes when they are first needed, several at once. The code that uses them looks for one and
 * takes the rest for granted, so what a cut left of a group is made whole here.
 */
const GROUPS: ReadonlyArray<readonly string[]> = [INBOX_DDL, SESSION_INBOX_DDL, AUTH_COMMANDS_DDL, DUE_DDL, BROADCAST_DDL, PUBLISH_DDL, BLOBS_DDL, PROJECTION_TARGET_DDL];
/** In two groups, so neither tells which one a cut left. */
const SHARED: ReadonlySet<string> = new Set([BOOKMARK_MARKS_DDL, SKIPS_DDL]);
const tableOf = (ddl: string): string | undefined => /^CREATE TABLE IF NOT EXISTS "?(\w+)/.exec(ddl)?.[1];

function completeTables(host: AcceptHost): void {
  const { driver } = host;
  // A brand-new shard stopped while it made its tables has none.
  driver.exec("CREATE TABLE IF NOT EXISTS _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
  const have = new Set(driver.exec("SELECT name FROM sqlite_master WHERE type = 'table'").rows.map((r) => String(r.name)));
  // An upgrade of `_jobs` fills its new copy before it drops the old table.
  if (have.has("_jobs_v3")) driver.exec(have.has("_jobs") ? "DROP TABLE _jobs_v3" : "ALTER TABLE _jobs_v3 RENAME TO _jobs");
  else if (host.getMeta("rt_schema") !== null && !have.has("_jobs")) {
    throw new EmberError("PartialWrite", "The jobs of this shard are gone: accepting the data would lose them. Only a restore brings the shard back.");
  }
  driver.exec(host.runtimeDdl);
  for (const s of FILES_DDL) driver.exec(s);
  for (const group of GROUPS) {
    if (group.some((s) => !SHARED.has(s) && have.has(tableOf(s) ?? ""))) for (const s of group) driver.exec(s);
  }
  // A rotation drops the previous generation before it makes the next one.
  const n = Number(host.getMeta("dedup_gen") ?? "0");
  if (n) driver.exec(host.dedupDdl(n));
  if (n > 1 && host.getMeta("dedup_has_prev") === "1") driver.exec(host.dedupDdl(n - 1));
}
