// The guard against half-saved transactions (docs/design/partial-writes.md §4, §5, #493). A Durable Object killed by the
// memory limit keeps the writes its transaction had made so far: the platform still commits them. So a transaction
// violates a DEFERRED foreign key before its first write and satisfies it after its last one. SQLite does not commit in
// between: the platform then rolls the whole turn back and resets the object, as after a CPU kill.
//
// Everything the guard is lives here; `DoSqlDriver` calls it. If the platform's behaviour changes, this file goes.

import { EmberError, type EmberErrorCode } from "@freecorps/ember-server";
import { CUT_TEST_FLAG, cutTest, dumpTables } from "./cut-test.ts";

/**
 * `_ember_never` never has a row, so `open` set to anything violates the key until it is NULL again. Created on the first
 * guarded write, without a new `rt_schema` (older runtimes ignore both tables). The guard's table comes last: seeing it
 * means both exist.
 */
export const GUARD_DDL =
  "CREATE TABLE IF NOT EXISTS _ember_never (id INTEGER PRIMARY KEY); " +
  "CREATE TABLE IF NOT EXISTS _ember_guard (one INTEGER PRIMARY KEY, open INTEGER REFERENCES _ember_never(id) DEFERRABLE INITIALLY DEFERRED)";
const OPEN = "INSERT INTO _ember_guard(one, open) VALUES (1, 1) ON CONFLICT(one) DO UPDATE SET open = 1";
const CLOSE = "UPDATE _ember_guard SET open = NULL WHERE one = 1";

/** One driver's guard. `depth`: 1 is the outermost transaction, more are savepoints. */
export class TurnGuard {
  /** The depth the guard was opened at in the transaction now running (0: closed). A savepoint's rollback closes it again. */
  private open = 0;
  /** The tables exist: seen at boot (`known`), or created at this depth of the transaction now running. */
  private made: "no" | "yes" | number = "no";

  /** `run`: executes one statement and counts its rows. */
  constructor(private readonly run: (sql: string) => void) {}

  get isOpen(): boolean {
    return this.open > 0;
  }

  /** The boot found the tables. */
  known(exists: boolean): void {
    this.made = exists ? "yes" : "no";
  }

  /** Before a write inside a transaction. */
  beforeWrite(depth: number): void {
    if (CUT_TEST_FLAG && cutTest.unguarded) return;
    if (this.made === "no") {
      this.run(GUARD_DDL);
      this.made = depth;
    }
    this.run(OPEN);
    this.open = depth;
  }

  /** The outermost transaction's last statement. */
  beforeCommit(): void {
    if (this.open) this.run(CLOSE);
  }

  /** The outermost transaction ended well. */
  committed(): void {
    this.open = 0;
    if (this.made !== "no") this.made = "yes";
  }

  /** The savepoint at `depth` was released: what it opened and created is its parent's now, and only the parent's rollback undoes it. */
  released(depth: number): void {
    if (this.open >= depth) this.open = depth - 1;
    if (typeof this.made === "number" && this.made >= depth) this.made = depth - 1;
  }

  /** The transaction or savepoint at `depth` rolled back, with what was written in it. */
  rolledBack(depth: number): void {
    if (this.open >= depth) this.open = 0;
    if (typeof this.made === "number" && this.made >= depth) this.made = "no";
  }
}

/** The codes of a shard that stopped at boot and only reads (`refuseReadOnly` in shard.ts). */
export const READ_ONLY_CODES: readonly string[] = ["RuntimeSchemaTooNew", "PartialWrite", "TransactionGuardOff"] satisfies EmberErrorCode[];

/**
 * The boot's check, before anything is written: the next guarded transaction would close a stored guard, and with it
 * the only evidence. `stop`: why this shard must not run. `exists`: the guard's tables are there. `read`:
 * the rows it read (it goes around the driver, which counts them).
 */
export function guardAtBoot(sql: SqlStorage, id: string): { exists: boolean; stop: EmberError | null; read: number } {
  if (CUT_TEST_FLAG && cutTest.bootOf === id) {
    cutTest.bootOf = undefined;
    cutTest.booted = dumpTables(sql);
  }
  let row: Record<string, SqlStorageValue> | undefined;
  let exists = true;
  try {
    row = sql.exec("SELECT open FROM _ember_guard WHERE one = 1").toArray()[0];
  } catch (e) {
    if (!/no such table/i.test(String((e as Error | null)?.message ?? e))) throw e;
    exists = false;
  }
  const read = row ? 1 : 0;
  if (row && row.open !== null) return { exists, stop: partialWrite(), read };
  return { exists, stop: sql.exec("PRAGMA foreign_keys").toArray()[0]?.foreign_keys === 1 ? null : guardOff(), read };
}

const partialWrite = (): EmberError =>
  new EmberError(
    "PartialWrite",
    "A transaction of this shard was saved halfway: the object was stopped while it ran, possibly by its memory limit. Its data may be " +
      "inconsistent, so the shard runs nothing and writes nothing. Restore it to a bookmark taken before (`ember restore --list` names " +
      "them); what was written after the bookmark is lost, and the undo bookmark brings it back.",
  );

const guardOff = (): EmberError =>
  new EmberError(
    "TransactionGuardOff",
    "This platform does not check foreign keys (PRAGMA foreign_keys = 0), and Ember needs them so that a transaction cut by a memory " +
      "limit is not saved halfway. The shard runs nothing and writes nothing.",
  );

/**
 * What to tell the caller of an object the platform reset for refusing a commit (null: another error). It cannot name the
 * cause: a deferred key of the app's own SQL tables ends the same way.
 */
export function refusedCommit(message: string): string | null {
  return /constraints? (?:were|was) violated: FOREIGN KEY constraint failed/i.test(message)
    ? "was reset before a transaction finished, possibly by its memory limit: nothing of that transaction was saved"
    : null;
}
