// The guard against half-saved transactions (docs/design/partial-writes.md §4, #493), for an object that uses its own
// SQLite: a Durable Object killed by the memory limit keeps the writes its transaction had made so far. A transaction
// that violates a DEFERRED foreign key before its first write, and satisfies it after its last one, is rolled back whole
// instead. An app shard's guard is the runtime's `DoSqlDriver`, over the same two tables.
//
// No Cloudflare API: `ctx.storage` is taken by its shape. Imports nothing, so `@freecorps/ember-auth` can use it alone.

/** Always empty, so `open` set to anything violates the key until it is NULL again. */
export const NEVER_DDL = "CREATE TABLE IF NOT EXISTS _ember_never (id INTEGER PRIMARY KEY); ";
export const GUARD_KEY = "open INTEGER REFERENCES _ember_never(id) DEFERRABLE INITIALLY DEFERRED";
const GUARD_TABLE = `CREATE TABLE IF NOT EXISTS _ember_guard (one INTEGER PRIMARY KEY, ${GUARD_KEY})`;
/** The guard's table comes last: seeing it means both exist. */
export const GUARD_DDL = NEVER_DDL + GUARD_TABLE;
export const GUARD_OPEN = "INSERT INTO _ember_guard(one, open) VALUES (1, 1) ON CONFLICT(one) DO UPDATE SET open = 1";
export const GUARD_CLOSE = "UPDATE _ember_guard SET open = NULL WHERE one = 1";
export const GUARD_READ = "SELECT open FROM _ember_guard WHERE one = 1";
/** Turns the mark into a record of when it was found: a row of its own, `one` the time (ms), which no transaction touches. One statement, so a kill cannot split it. */
const GUARD_RECORD = "UPDATE OR REPLACE _ember_guard SET one = ?, open = NULL WHERE one = 1";
const GUARD_RECORDED = "SELECT MIN(one) AS first, MAX(one) AS last, COUNT(*) AS times FROM _ember_guard WHERE one > 1";

/** One `SELECT` and nothing else. A doubt counts as a write, which only costs the guard's two rows. */
const READS = /^\s*SELECT\b[^;]*;?\s*$/i;

export interface GuardableSql {
  exec(query: string, ...params: never[]): { toArray(): unknown[] };
}
/** What is used of a Durable Object's `ctx.storage`. */
export interface GuardableStorage<S extends GuardableSql> {
  readonly sql: S;
  transactionSync<T>(fn: () => T): T;
}
/** Half-saved transactions an object found when it started: when the first and the last were found (ms), and how many. */
export interface SavedHalfway {
  first: number;
  last: number;
  times: number;
}
export interface GuardedStorage<S extends GuardableSql> {
  /** The storage's SQL. Inside `transaction`, its first write opens the guard: what runs on the storage's own `sql` there does not. */
  readonly sql: S;
  /** `transactionSync`, saved whole or not at all: 2 rows more when it writes, nothing when it only reads. Nested calls are savepoints. */
  transaction<T>(fn: () => T): T;
  /** Null: none was ever found. What the object reports in its status. */
  readonly savedHalfway: SavedHalfway | null;
}

/**
 * One per SQLite: a transaction inside another one, through a second call, must see that the guard is open. Kept on
 * `globalThis`, since a bundle may hold this module twice (two versions of the package): two guards over one storage would
 * close each other's.
 */
const GUARDS = Symbol.for("ember.turn-guard.guards");
const guards = ((globalThis as { [GUARDS]?: WeakMap<object, unknown> })[GUARDS] ??= new WeakMap());

/** One key for a storage, whichever of its handles is given: the object's own `sql`, or the guarded one. */
export const storageKey = (sql: object): object => (guards.get(sql) as object | undefined) ?? sql;

/**
 * The storage of an object that is not an app shard, guarded. A half-saved transaction is looked for here, before anything
 * is written, since the next guarded transaction would erase the mark. The object goes on, unlike an app shard: nobody
 * could get in, or register a shard, and no command repairs it. What it found stays recorded, is logged at every start
 * (`who` names the object) and is in `savedHalfway`. An object that must stop instead asks `isSavedHalfway` first.
 */
export function guarded<S extends GuardableSql>(storage: GuardableStorage<S>, who: string): GuardedStorage<S> {
  const raw = storage.sql;
  const before = guards.get(raw) as GuardedStorage<S> | undefined;
  if (before) return before;
  const savedHalfway = recordHalfway(raw, who);
  let depth = 0;
  /** The depth the guard was opened at (0: closed). A savepoint's rollback closes it again. */
  let open = 0;
  const exec = (query: string, ...params: never[]) => {
    if (depth > 0 && open === 0 && !READS.test(query)) {
      openGuard(raw);
      open = depth;
    }
    return raw.exec(query, ...params);
  };
  const sql = {
    exec,
    get databaseSize() {
      return (raw as { databaseSize?: number }).databaseSize;
    },
  } as unknown as S;
  const transaction = <T>(fn: () => T): T => {
    const at = depth + 1;
    try {
      const out = storage.transactionSync(() => {
        depth = at;
        try {
          const r = fn();
          if (at === 1 && open > 0) raw.exec(GUARD_CLOSE);
          return r;
        } finally {
          depth = at - 1;
        }
      });
      // A savepoint's guard is its parent's now.
      open = Math.min(open, at - 1);
      return out;
    } catch (e) {
      if (open >= at) open = 0;
      throw e;
    }
  };
  const out: GuardedStorage<S> = { sql, transaction, savedHalfway };
  guards.set(raw, out);
  // `guarded` of what this returned is the same guard.
  guards.set(sql, out);
  return out;
}

/** Creates the tables when they are missing, and does not remember it: a rollback around the transaction (Better Auth's) takes them away. */
function openGuard(sql: GuardableSql): void {
  try {
    sql.exec(GUARD_OPEN);
  } catch (e) {
    if (!noTable(e)) throw e;
    // One statement a call: the witness may run on an SQLite that takes no more.
    for (const s of [NEVER_DDL, GUARD_TABLE, GUARD_OPEN]) sql.exec(s);
  }
}

/** Whether a transaction of this SQLite was saved halfway, now or before. For an object that must not go on with such data. */
export function isSavedHalfway(sql: GuardableSql): boolean {
  try {
    return sql.exec("SELECT 1 FROM _ember_guard WHERE open IS NOT NULL OR one > 1 LIMIT 1").toArray().length > 0;
  } catch (e) {
    if (noTable(e)) return false;
    throw e;
  }
}

/** Never throws: an object that cannot record what it found still starts, and says so. */
function recordHalfway(sql: GuardableSql, who: string): SavedHalfway | null {
  let found: SavedHalfway | null = null;
  try {
    if (((sql.exec(GUARD_READ).toArray()[0] as { open?: unknown } | undefined)?.open ?? null) !== null) {
      const now = Date.now();
      found = { first: now, last: now, times: 1 };
      sql.exec(GUARD_RECORD, now as never);
    }
    const kept = sql.exec(GUARD_RECORDED).toArray()[0] as SavedHalfway | undefined;
    if (kept && kept.times > 0) found = { first: kept.first, last: kept.last, times: kept.times };
  } catch (e) {
    if (noTable(e)) return null;
    console.error(`ember: ${who} could not read or record whether a transaction of it was saved halfway`, e);
  }
  if (found) {
    const earlier = found.times > 1 ? `, ${found.times} times since ${new Date(found.first).toISOString()}` : "";
    console.error(`ember: a transaction of ${who} was saved halfway (found ${new Date(found.last).toISOString()}${earlier}): the object was stopped while it ran, possibly by its memory limit. Its data may be inconsistent`);
  }
  return found;
}

const noTable = (e: unknown) => /no such table/i.test(String((e as Error | null)?.message ?? e));
