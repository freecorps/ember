// The test hook of the transaction guard (turn-guard.ts, docs/design/partial-writes.md §8, #493): stops a transaction at a
// chosen write and leaves what a kill by the memory limit leaves, which Miniflare has no limit to make. `DoSqlDriver`
// calls it only in the build of the `cut` Vitest project.

declare const __EMBER_CUT_TEST__: boolean | undefined;

/** The test hook that stops a transaction at a write (`cutTest`): a Vitest build-time constant (the `cut` project), folded to `false` in `dist/`. */
export const CUT_TEST_FLAG: boolean = typeof __EMBER_CUT_TEST__ === "boolean" && __EMBER_CUT_TEST__;

/** Thrown at the cut, and by every later statement of the object: nothing it does after the cut reaches the database. */
export class CutSignal extends Error {}

/**
 * @internal Tests only, read only under `CUT_TEST_FLAG`: the state a kill by the memory limit leaves, which Miniflare
 * cannot make. The first `at` writes of `storage`'s driver run; the next one stops the turn. Its open transactions end as
 * if they had succeeded, because a terminated isolate runs no rollback, and the turn is made durable, then the
 * object aborted.
 */
export const cutTest: {
  storage?: DurableObjectStorage | undefined;
  at?: number | undefined;
  abort?: (() => void) | undefined;
  /** No guard: what these tests must catch. */
  unguarded?: boolean | undefined;
  /** Runs once the cut turn's transactions have ended, before what they left is stored. */
  atEnd?: ((storage: DurableObjectStorage) => void) | undefined;
  /** Writes seen. */
  writes: number;
  cut: boolean;
  /** Inside a transaction at the cut, which had written something. */
  inside: boolean;
  /** The state when the outermost transaction now running began. */
  began: string | undefined;
  /** The last state the platform had committed (`dump`) before the write that began the current stretch without a yield. */
  before: string | undefined;
  /** The state at the cut. */
  during: string | undefined;
  /** The stored state the next boot of `bootOf` (an object id) finds, before it writes. */
  booted: string | undefined;
  bootOf?: string | undefined;
  /** The object's id. */
  id?: string | undefined;
  pending: boolean;
} = { writes: 0, cut: false, inside: false, began: undefined, before: undefined, during: undefined, booted: undefined, pending: false };

/** Every table's rows (the guard's own aside), as text. */
export function dumpTables(sql: SqlStorage): string {
  const names = sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT IN ('_ember_guard', '_ember_never') ORDER BY name").toArray();
  return names.map(({ name }) => `${String(name)}: ${JSON.stringify([...sql.exec(`SELECT * FROM "${String(name)}"`).raw()], (_k, x: unknown) => (x instanceof ArrayBuffer ? [...new Uint8Array(x)] : x))}`).join("\n");
}

/** An outermost transaction begins. */
export function cutBegin(storage: DurableObjectStorage): void {
  if (cutTest.storage === storage && !cutTest.cut) cutTest.began = dumpTables(storage.sql);
}

/** The turn was cut. Asked instead of looking at what was thrown: the engine wraps what a handler throws in its own errors. */
export const isCut = (storage: DurableObjectStorage): boolean => cutTest.storage === storage && cutTest.cut;

/** Before any statement of a driver (`write`: not a read). Throws `CutSignal` at the cut and after it. */
export function cutCheck(storage: DurableObjectStorage, write: boolean, depth: number): void {
  if (cutTest.storage !== storage) return;
  if (cutTest.cut) throw new CutSignal("test: the isolate is gone");
  if (!write) return;
  if (!cutTest.pending) {
    cutTest.pending = true;
    cutTest.before = dumpTables(storage.sql);
    void storage.sync().then(() => (cutTest.pending = false), () => undefined);
  }
  if (cutTest.at === undefined || cutTest.writes < cutTest.at) {
    cutTest.writes++;
    return;
  }
  cutTest.cut = true;
  cutTest.during = dumpTables(storage.sql);
  cutTest.inside = depth > 0 && cutTest.during !== cutTest.began;
  cutTest.bootOf = cutTest.id;
  void (async () => {
    // Once the transactions have ended: a `sync()` called inside one has nothing to wait for yet.
    await Promise.resolve();
    cutTest.atEnd?.(storage);
    // Awaited: an abort at once would lose the turn with or without a guard.
    await storage.sync().catch(() => undefined);
    cutTest.abort?.();
  })();
  throw new CutSignal("test: the isolate was killed");
}
