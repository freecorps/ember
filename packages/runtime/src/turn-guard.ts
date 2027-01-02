// The guard against half-saved transactions (docs/design/partial-writes.md §4, §5, #493). A Durable Object killed by the
// memory limit keeps the writes its transaction had made so far: the platform still commits them. So a transaction
// violates a DEFERRED foreign key before its first write and satisfies it after its last one. SQLite does not commit in
// between: the platform then rolls the whole turn back and resets the object, as after a CPU kill.
//
// The guard of an app shard; `DoSqlDriver` calls it. Its two tables, created on the first guarded write without a new
// `rt_schema` (older runtimes ignore both), and the guard of every other object are in the server package's turn-guard.ts.
// If the platform's behaviour changes, both files go.

import { EmberError, type EmberErrorCode, type SqlDriver } from "@freecorps/ember-server";
import { GUARD_CLOSE, GUARD_DDL, GUARD_KEY, GUARD_OPEN, GUARD_READ, NEVER_DDL } from "@freecorps/ember-server/turn-guard";
import { CUT_TEST_FLAG, cutTest, dumpTables } from "./cut-test.ts";

declare const __EMBER_GUARD_TEST__: boolean | undefined;

/** A write after a commit's change record, or after a `loneWrite`, throws, so the suite fails (a Vitest build-time constant of every runtime project; `false` in `dist/`, where it only counts). */
const GUARD_TEST_FLAG: boolean = typeof __EMBER_GUARD_TEST__ === "boolean" && __EMBER_GUARD_TEST__;

/**
 * A commit marks the change-log slot its version will take instead, and its change record, written last, clears the mark:
 * 1 row instead of 2 (docs/design/partial-writes.md §4). A slot never used gets version 0, which no reader of the log takes
 * for a version. An older runtime names the columns it writes, so it leaves this one NULL.
 */
export const RING_GUARD_DDL = `${NEVER_DDL}ALTER TABLE _ember_changes ADD COLUMN ${GUARD_KEY}`;
const OPEN_SLOT = "INSERT INTO _ember_changes(slot, version, at, changes, open) VALUES (?, 0, 0, '', 1) ON CONFLICT(slot) DO UPDATE SET open = 1";
const CLOSE_SLOT = "UPDATE _ember_changes SET open = NULL WHERE slot = ?";

/** A guard's place in the database exists: seen at boot, or created at this depth of the transaction now running. */
type Made = "no" | "yes" | number;

/** One driver's guard. `depth`: 1 is the outermost transaction, more are savepoints. */
export class TurnGuard {
  /** The depth the guard was opened at in the transaction now running (0: closed). A savepoint's rollback closes it again. */
  private open = 0;
  /** The slot it was opened on (null: the guard's own row). */
  private at: number | null = null;
  private readonly made: { row: Made; ring: Made } = { row: "no", ring: "no" };
  /** While a commit runs (`Shard.committing`): the slot its change record goes to. */
  private slot: number | null = null;
  /** The change record of the transaction now running closed the guard: it had to be its last write. */
  private recorded = false;
  /** The transaction now running is one write (`loneWrite`): declared, then done. */
  private lone: "no" | "declared" | "done" = "no";
  /** Writes that came after a change record or a `loneWrite`, where nothing should: the guard opens for them, at 2 more rows each. */
  reopened = 0;
  /** Such a write throws instead (the runtime's suite; never the build that ships). */
  strict = GUARD_TEST_FLAG;

  /** `run`: executes one statement and counts its rows. */
  constructor(private readonly run: (sql: string, ...params: number[]) => void) {}

  get isOpen(): boolean {
    return this.open > 0;
  }

  /** What the boot found. */
  known(exists: { row: boolean; ring: boolean }): void {
    this.made.row = exists.row ? "yes" : "no";
    this.made.ring = exists.ring ? "yes" : "no";
  }

  /** `fn` runs the transaction of a commit whose change record goes to `slot`. */
  commit<T>(slot: number, fn: () => T): T {
    this.slot = slot;
    try {
      return fn();
    } finally {
      this.slot = null;
    }
  }

  /**
   * The next write is the only one of the transaction now running: no guard, since a kill does not split a statement.
   * Ignored once something was written. A second write opens the guard late: a cut before it leaves the first one whole, as
   * declared, and from there on nothing commits until the end.
   */
  loneWrite(): void {
    if (!this.open && !this.recorded && this.lone === "no") this.lone = "declared";
  }

  /** Before a write inside a transaction, while the guard is closed. */
  beforeWrite(depth: number): void {
    if (this.lone === "declared") {
      this.lone = "done";
      return;
    }
    if (this.recorded || this.lone === "done") {
      this.reopened++;
      if (this.strict) throw new Error(this.recorded ? "a commit wrote after its change record (recordCommit)" : "a transaction declared as a single write (loneWrite) wrote again");
    }
    const kind = this.slot === null ? "row" : "ring";
    if (this.made[kind] === "no") {
      this.run(kind === "row" ? GUARD_DDL : RING_GUARD_DDL);
      this.made[kind] = depth;
    }
    if (CUT_TEST_FLAG && cutTest.unguarded) return;
    this.at = this.slot;
    if (this.at === null) this.run(GUARD_OPEN);
    else this.run(OPEN_SLOT, this.at);
    this.open = depth;
  }

  /** The change record of `slot` was written, clearing the mark. In a savepoint its rollback would bring it back: closed at the end instead. */
  recordWritten(slot: number, depth: number): void {
    if (depth !== 1 || !this.open || this.at !== slot) return;
    this.open = 0;
    this.recorded = true;
  }

  /** The outermost transaction's last statement. */
  beforeCommit(): void {
    if (!this.open) return;
    if (this.at === null) this.run(GUARD_CLOSE);
    else this.run(CLOSE_SLOT, this.at);
  }

  /** The outermost transaction ended well. */
  committed(): void {
    this.ended();
    if (this.made.row !== "no") this.made.row = "yes";
    if (this.made.ring !== "no") this.made.ring = "yes";
  }

  /** The savepoint at `depth` was released: what it opened and created is its parent's now, and only the parent's rollback undoes it. */
  released(depth: number): void {
    if (this.open >= depth) this.open = depth - 1;
    for (const k of ["row", "ring"] as const) {
      const at = this.made[k];
      if (typeof at === "number" && at >= depth) this.made[k] = depth - 1;
    }
  }

  /** The transaction or savepoint at `depth` rolled back, with what was written in it. */
  rolledBack(depth: number): void {
    if (this.open >= depth) this.open = 0;
    for (const k of ["row", "ring"] as const) {
      const at = this.made[k];
      if (typeof at === "number" && at >= depth) this.made[k] = "no";
    }
    if (depth === 1) this.ended();
  }

  private ended(): void {
    this.open = 0;
    this.recorded = false;
    this.lone = "no";
  }
}

const CHECK_KEYS = "PRAGMA foreign_keys";

/** Verify enforcement before a maintenance turn, outside the transaction.
 * A pragma inside the driver transaction would open the guard before inspection. */
export function requireTurnGuard(db: SqlDriver) {
  if (db.exec(CHECK_KEYS).rows[0]?.foreign_keys !== 1) throw guardOff();
}

/** The codes of a shard that stopped at boot and only reads (`refuseReadOnly` in shard.ts). */
export const READ_ONLY_CODES: readonly string[] = ["RuntimeSchemaTooNew", "PartialWrite", "TransactionGuardOff"] satisfies EmberErrorCode[];

/**
 * The boot's check, before anything is written: the next guarded transaction would close a stored guard, and with it
 * the only evidence. `stop`: why this shard must not run. `exists`: which guards' places are there. `newest`: the change
 * log's newest version, which the boot needs and this reads on its way (undefined: not read). `statements` and `read`: what
 * it ran and the rows it read (it goes around the driver, which counts them).
 */
export function guardAtBoot(sql: SqlStorage, id: string): { exists: { row: boolean; ring: boolean }; stop: EmberError | null; newest: number | undefined; statements: number; read: number } {
  if (CUT_TEST_FLAG && cutTest.bootOf === id) {
    cutTest.bootOf = undefined;
    cutTest.booted = dumpTables(sql);
  }
  let read = 0;
  let statements = 1;
  /** The row of `query`, or null where its table or column was never created. */
  const first = (query: string): Record<string, SqlStorageValue> | null => {
    statements++;
    try {
      const c = sql.exec(query);
      const row = c.toArray()[0] ?? {};
      read += c.rowsRead;
      return row;
    } catch (e) {
      if (!/no such (?:table|column)/i.test(String((e as Error | null)?.message ?? e))) throw e;
      return null;
    }
  };
  const row = first(GUARD_READ);
  const ring = first("SELECT MAX(version) AS v, MAX(open) AS open FROM _ember_changes");
  const stop = (row?.open ?? null) !== null || (ring?.open ?? null) !== null ? partialWrite() : sql.exec(CHECK_KEYS).toArray()[0]?.foreign_keys === 1 ? null : guardOff();
  return { exists: { row: row !== null, ring: ring !== null }, stop, newest: ring === null ? undefined : Number(ring.v ?? 0), statements, read };
}

const partialWrite = (): EmberError =>
  new EmberError(
    "PartialWrite",
    "A transaction of this shard was saved halfway: the object was stopped while it ran, possibly by its memory limit. Its data may be " +
      "inconsistent, so the shard runs nothing and writes nothing. Restore it to a bookmark taken before (`ember restore --list` names " +
      "them); what was written after the bookmark is lost, and the undo bookmark brings it back. Or accept the data as it is " +
      "(`ember shards accept`): nothing is lost, and whatever that transaction had not written yet stays missing.",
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

/** Whether a stub threw `refusedCommit`'s error. The platform does not mark it `retryable`, though the call may be sent again. */
export function isRefusedCommit(e: unknown): boolean {
  const message = (e as { message?: unknown } | null | undefined)?.message;
  return typeof message === "string" && refusedCommit(message) !== null;
}

/**
 * Cloudflare's own failure of a call, whole and alone. A stub throws it as if the object's code had (`remote`, not
 * `retryable`). Seen in the first seconds of a deployment, where the call passes some seconds later (#1062).
 */
const PLATFORM_ERROR = /^internal error; reference = \w+$/;

/** Whether a stub threw one of the errors that may be sent again though the platform does not mark them: a refused commit, or its own failure. */
export function isUnmarkedFailure(e: unknown): boolean {
  const message = (e as { message?: unknown } | null | undefined)?.message;
  return isRefusedCommit(e) || (typeof message === "string" && PLATFORM_ERROR.test(message));
}
