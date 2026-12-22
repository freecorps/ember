// Stops a turn of an object that has its own transactions (every one but an app shard: `guarded` of the server package) at
// its k-th write, and leaves what a kill by the memory limit leaves (docs/design/partial-writes.md §8, #493). The app
// shards' hook is in their driver (src/cut-test.ts); here the storage itself is taken over. Imports nothing of the runtime:
// the Auth package's sweep uses it too.
import { runInDurableObject } from "cloudflare:test";

type Exec = (this: SqlStorage, query: string, ...params: unknown[]) => SqlStorageCursor<Record<string, SqlStorageValue>>;

/** Every table's rows but the guard's, the triggers and indexes, and the alarm. */
export function dump(s: DurableObjectStorage, alarm: number | null): string {
  const objects = s.sql.exec("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT IN ('_ember_guard', '_ember_never') ORDER BY name").toArray();
  return [...objects.map((o) => `${String(o.sql)}${o.type === "table" ? ` ${JSON.stringify([...s.sql.exec(`SELECT * FROM "${String(o.name)}"`).raw()])}` : ""}`), `alarm ${alarm}`].join("\n");
}

const isWrite = (q: string) => !/^\s*(?:SELECT|PRAGMA)\b/i.test(q);
const GUARD = /_ember_guard/;
/** The guard's own tables: until its mark is set nothing is open, and what the turn had committed before stays. */
const GUARD_TABLES = /^CREATE TABLE IF NOT EXISTS _ember_(?:guard|never)\b/;

export interface CutResult {
  /** Writes made, the guard's included. */
  writes: number;
  cut: boolean;
  /** The turn stopped inside a transaction that had written. */
  inside: boolean;
  /** What the platform had committed, what the turn had written when it stopped, and what the object starts with next. */
  before: string;
  during: string;
  found: string;
}

/** An alarm armed "now" does not run while the state is made, cut or read. */
const ahead = (now: () => number) => () => now() + 3_600_000;

/**
 * `run` on `stub`'s object, stopped before its write number `at` (undefined: runs to its end). The open transactions end as
 * if they had succeeded, since a killed isolate runs no rollback; the turn is made durable, then the object reset.
 */
export async function cutObject(stub: () => DurableObjectStub, run: (i: any, s: DurableObjectState) => unknown, at?: number, unguarded = false): Promise<CutResult> {
  const out: CutResult = { writes: 0, cut: false, inside: false, before: "", during: "", found: "" };
  const now = Date.now;
  let restore = () => {};
  await runInDurableObject(stub(), async (i, state) => {
    const s = state.storage;
    await s.sync();
    let alarm = await s.getAlarm();
    const sqlProto = Object.getPrototypeOf(s.sql) as { exec: Exec };
    const proto = Object.getPrototypeOf(s) as Pick<DurableObjectStorage, "transactionSync" | "setAlarm" | "deleteAlarm">;
    const { exec } = sqlProto;
    const { transactionSync, setAlarm, deleteAlarm } = proto;
    restore = () => {
      sqlProto.exec = exec;
      Object.assign(proto, { transactionSync, setAlarm, deleteAlarm });
      Date.now = now;
    };
    let depth = 0;
    /** Something was written in the outermost transaction now running. */
    let wrote = false;
    let pending = false;
    const gone = () => {
      if (out.cut) throw new Error("test: the isolate is gone");
    };
    // `dump` reads through the patched `exec`: it only reads, and nothing is cut yet.
    const beforeWrite = () => {
      if (!pending) {
        pending = true;
        out.before = dump(s, alarm);
        void s.sync().then(() => (pending = false), () => undefined);
      }
      if (at === undefined || out.writes < at) {
        out.writes++;
        return;
      }
      out.during = dump(s, alarm);
      out.inside = depth > 0 && wrote;
      out.cut = true;
      void (async () => {
        await Promise.resolve();
        await s.sync().catch(() => undefined);
        state.abort("test: the memory limit");
      })();
      gone();
    };
    sqlProto.exec = function (q, ...p) {
      if (this !== s.sql) return exec.call(this, q, ...p);
      gone();
      if (unguarded && GUARD.test(q) && isWrite(q)) return exec.call(this, "SELECT 1");
      if (!isWrite(q)) return exec.call(this, q, ...p);
      beforeWrite();
      const r = exec.call(this, q, ...p); // throws when the guard finds its tables missing: nothing written
      if (!GUARD_TABLES.test(q)) wrote = true;
      return r;
    };
    proto.transactionSync = function <T>(this: DurableObjectStorage, fn: () => T): T {
      if (this !== s) return transactionSync.call(this, fn) as T;
      gone();
      if (depth === 0) wrote = false;
      const alarmBefore = alarm;
      try {
        const r = transactionSync.call(this, () => {
          depth++;
          try {
            return fn();
          } catch (e) {
            if (out.cut) return undefined;
            throw e;
          } finally {
            depth--;
          }
        }) as T;
        gone();
        return r;
      } catch (e) {
        if (!out.cut) alarm = alarmBefore;
        throw e;
      }
    };
    proto.setAlarm = function (this: DurableObjectStorage, t, ...o) {
      if (this === s) {
        gone();
        alarm = Number(t);
      }
      return setAlarm.call(this, t, ...o);
    };
    proto.deleteAlarm = function (this: DurableObjectStorage, ...o) {
      if (this === s) {
        gone();
        alarm = null;
      }
      return deleteAlarm.call(this, ...o);
    };
    Date.now = ahead(now);
    await run(i, state);
    if (out.cut) await new Promise((r) => setTimeout(r, 5_000)); // the turn swallowed the error: the object goes all the same
    else out.found = dump(s, alarm);
  }).catch((e: unknown) => {
    if (!out.cut) throw e;
  });
  restore();
  // The first calls may still meet the object that is going away.
  for (let n = 0; out.cut && !out.found && n < 200; n++) {
    await runInDurableObject(stub(), async (_i, s) => void (out.found = dump(s.storage, await s.storage.getAlarm()))).catch(() => new Promise((r) => setTimeout(r, 2)));
  }
  return out;
}

export interface OwnTurn {
  /** A new object. */
  stub: () => () => DurableObjectStub;
  setup?: (i: any, s: DurableObjectState) => unknown;
  run: (i: any, s: DurableObjectState) => unknown;
  /** Two things that must agree in any state the object may start with. */
  pair?: (found: string) => boolean;
  /** The object arms its alarm when it starts: whether the alarm was kept does not show (`pair` still looks at it). */
  armsAtStart?: true;
}

/**
 * The turn stopped at every one of its writes, each time in a new object. `torn`: the cuts after which the object holds
 * neither what it held before the transaction nor, where the turn stopped between two of them, what they had written. `apart`: those that broke `pair`.
 */
export async function sweepObject(t: OwnTurn, unguarded = false): Promise<{ cuts: number; inside: number; torn: number[]; apart: number[] }> {
  const torn: number[] = [];
  const apart: number[] = [];
  let inside = 0;
  for (let k = 0; ; k++) {
    const stub = t.stub();
    if (t.setup) {
      const now = Date.now;
      Date.now = ahead(now);
      await runInDurableObject(stub(), async (i, s) => void (await t.setup!(i, s))).finally(() => (Date.now = now));
    }
    const r = await cutObject(stub, t.run, k, unguarded);
    if (!r.cut) return { cuts: k, inside, torn, apart };
    if (r.inside) inside++;
    if (t.pair && !t.pair(r.found)) apart.push(k);
    const want = r.inside ? r.before : r.during;
    const [a, b] = t.armsAtStart ? [r.found, want].map((d) => d.slice(0, d.lastIndexOf("\nalarm "))) : [r.found, want];
    if (a !== b) {
      torn.push(k);
    }
  }
}

let n = 0;
/** A new object of `ns`, a new stub each time: one that met the reset stays broken. */
export function freshOf(ns: DurableObjectNamespace): () => DurableObjectStub {
  const id = ns.idFromName(`cut-${n++}-${crypto.randomUUID()}`);
  return () => ns.get(id);
}
