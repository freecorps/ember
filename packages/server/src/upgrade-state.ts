// What an upgrade of a table to key format 4 (upgrade.ts) leaves in the database, and how it is taken back. Apart from it: what changes a
// table (a migration, an import, an acceptance) stops its upgrade first, and upgrade.ts needs those.

import { q, type SqlDriver } from "./driver.ts";

/** One row for each table that is being upgraded, is to be, or could not be. */
export const UPGRADE_TABLE = "_ember_upgrade";
export const UPGRADE_DDL = `CREATE TABLE IF NOT EXISTS "${UPGRADE_TABLE}" ("tbl" TEXT PRIMARY KEY, "phase" TEXT NOT NULL, "cursor" INTEGER NOT NULL DEFAULT 0, "until" INTEGER NOT NULL DEFAULT 0, "whole" INTEGER NOT NULL DEFAULT 0, "again" INTEGER NOT NULL DEFAULT 0, "note" TEXT) STRICT`;

/** The copy that an upgrade fills, and what the table is called once the copy has its name. */
export const upgradeTables = (table: string): [copy: string, old: string] => [`_ember_up_${table}`, `_ember_old_${table}`];
/** The triggers that write to the copy what is written to the table. */
export const mirrorPrefix = (table: string): string => `_ember_up_${table}__`;

export const hasUpgrades = (driver: SqlDriver): boolean => driver.exec(`SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?`, UPGRADE_TABLE).rows.length > 0;

/**
 * Ends the upgrade of `table`, if there is one: the table is as if it had never begun, and its triggers and the names of the indexes that
 * the upgrade has taken are free. The rows it leaves are deleted by later steps. `again`: it then starts from the beginning.
 * In the caller's transaction. Whether there was one.
 */
export function stopUpgrade(driver: SqlDriver, table: string, again: boolean, known = hasUpgrades(driver)): boolean {
  if (!known || !driver.exec(`SELECT 1 AS x FROM "${UPGRADE_TABLE}" WHERE "tbl" = ?`, table).rows.length) return false;
  const [copy, old] = upgradeTables(table);
  const prefix = mirrorPrefix(table);
  const owned = driver.exec(`SELECT type, name, tbl_name FROM sqlite_master WHERE type IN ('trigger', 'index') AND sql IS NOT NULL`).rows;
  for (const o of owned) if (o.type === "trigger" && String(o.name).startsWith(prefix) && [table, old].includes(String(o.tbl_name))) driver.exec(`DROP TRIGGER ${q(String(o.name))}`);
  for (const o of owned) if (o.type === "index" && [copy, old].includes(String(o.tbl_name))) driver.exec(`DROP INDEX ${q(String(o.name))}`);
  // (One that failed for good stays so, and one that is only ended goes with what its last step may have left.)
  driver.exec(`UPDATE "${UPGRADE_TABLE}" SET "phase" = CASE WHEN "phase" = 'queued' OR ("phase" = 'failed' AND ?1) THEN "phase" ELSE 'clean' END, "note" = CASE WHEN ?1 OR "phase" = 'clean' THEN "note" END, "again" = max("again" * ("phase" = 'clean'), ?1) WHERE "tbl" = ?2`, again ? 1 : 0, table);
  if (!again) driver.exec(`DELETE FROM "${UPGRADE_TABLE}" WHERE "tbl" = ? AND "phase" = 'queued'`, table);
  return true;
}
