/**
 * An Auth object in use is not left without activity (#1011). Cloudflare moves the generation of an object's bookmark at
 * nearly every call after about a minute or more in which nothing ran in it, and nothing tells such a move from a
 * point-in-time restore: each costs a resync of all that the object replicates (docs/design/contracts.md, "What moves the
 * generation"). It is the time without activity that does it, not a new instance: an alarm every 30 s kept it from moving
 * through 266 new instances. So the object's alarm comes at least every `STEP_MS` until `LOOK_MS` to `STAY_MS` after the
 * last call, and an app that nobody uses sleeps as before.
 *
 * A restore is still noticed where it was, as the object starts. The first call after a long pause still resyncs.
 */

/** Below the shortest pause that was seen to move it (59 s). */
const STEP_MS = 30_000;
/** How long after a call, at most; and how much of it has to be left for the next calls to write nothing. */
const STAY_MS = 15 * 60_000;
const LOOK_MS = 10 * 60_000;
/** Until when, in the object's `_ember_replication_meta`: most alarms start a new instance, which remembers nothing. */
const AWAKE_KEY = "awake_until";

export interface StayAwakeOptions {
  /** The meta table, made if it is not there. */
  meta(sql: SqlStorage): string;
  /**
   * Whether a move of the generation would cost this object something: it has somebody to tell again. And whether it ever
   * moved: where it does not (workerd on a developer's machine, in `ember dev` and in tests) no alarm is needed.
   */
  worth(sql: SqlStorage): boolean;
  armAt(storage: DurableObjectStorage, at: number): Promise<void>;
}

export function stayAwake({ meta, worth, armAt }: StayAwakeOptions) {
  /** When this instance looks again; before that a call costs nothing. */
  const lookAt = new WeakMap<SqlStorage, number>();
  const until = (sql: SqlStorage) => Number(sql.exec(`SELECT value FROM ${meta(sql)} WHERE key = ?`, AWAKE_KEY).toArray()[0]?.value ?? 0);
  return {
    /** A call ended. One row at most every `STAY_MS - LOOK_MS`. */
    async called(storage: DurableObjectStorage, sql: SqlStorage): Promise<void> {
      const now = Date.now();
      if (now < (lookAt.get(sql) ?? 0)) return;
      if (!worth(sql)) return void lookAt.set(sql, now + STAY_MS - LOOK_MS);
      let end = until(sql);
      if (end < now + LOOK_MS) {
        end = now + STAY_MS;
        sql.exec(`INSERT INTO ${meta(sql)} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`, AWAKE_KEY, String(end));
      }
      lookAt.set(sql, end - LOOK_MS);
      // Also when there was nothing to write: an alarm that failed at every try of the platform's left none.
      await armAt(storage, now + STEP_MS);
    },
    /** The alarm's other work is done: the next one, while the object is in use. */
    async alarmed(storage: DurableObjectStorage, sql: SqlStorage): Promise<void> {
      const now = Date.now();
      if (worth(sql) && until(sql) > now) await armAt(storage, now + STEP_MS);
    },
  };
}
