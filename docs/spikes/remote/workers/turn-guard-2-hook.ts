// R25 (#493): the hook of the app that ../scripts/turn-guard-2.ts deploys. Plan and rules: ../turn-guard-r25.md. It is R24's
// (turn-guard-hook.ts), and saves more: every state in full, as the tables that differ from the armed one; every boot and
// kill once more in the isolate, for the instance that answers next; and a shard that is killed on every try by its name.
//
// It wraps `DoSqlDriver`, the one place Ember's writes go through, from the app's side: the runtime's own source is not
// changed. It kills the isolate at a chosen write of a chosen transaction, reads every table as a boot finds it, and logs
// what the driver of this experiment needs to tell a half-written state from a whole one. The driver copies this file into
// the app and replaces the constants.
import { DoSqlDriver } from "__RUNTIME__/sql-driver.ts";
import { GUARD_DDL, RING_GUARD_DDL } from "__RUNTIME__/turn-guard.ts";

/** The guard is off (the control). */
const OFF = ("__OFF__" as string) === "yes";
/** Miniflare: no memory limit, so the kill is a stand-in (`leave`). */
const LOCAL = ("__LOCAL__" as string) === "yes";
/** Local, a planted fault: once its job is no longer killed, a stuck shard cannot set an alarm. */
const NO_ARM = ("__NOARM__" as string) === "yes";

/** The part of a Durable Object's storage that is used here (the app has no Workers types). */
type Storage_ = {
  sql: { exec(sql: string): { raw(): Iterable<unknown[]>; toArray(): unknown[] } };
  getAlarm(): Promise<number | null>;
  sync(): Promise<void>;
  transactionSync(fn: () => unknown): unknown;
};
export type How = "heap" | "buffer" | "cpu";
/** `at`: before the n-th write (from 0) since the transaction was marked; `sql`: only at a statement that starts so. */
export type Arm = { id: string; how: How | "dry"; at: number | "end" | "after"; sql?: string; match?: string };
type Boot = { boot: string; isolate: string; at: number; digest: string; dump: string; alarm: number | null | undefined; guardOpen: boolean };
/** A database: its digest, and the tables (lines of the dump) that differ from the armed one; all of them at a boot. */
type State = { digest: string; tables: string[]; gone?: string[] };
type Tx = { writes: string[]; target: boolean; from: number; items: number };

const g = ((globalThis as any).__r25 ??= { boots: new Map(), arms: new Map(), armed: new Map(), between: new Map(), plans: new Map(), dead: new Set(), kept: new Map(), alarms: new Map(), current: null, isolate: "", byId: new Set() }) as {
  boots: Map<any, Boot>;
  arms: Map<any, Arm>;
  /** The dump the shard was armed with. */
  armed: Map<any, string>;
  /** Every moment without an open transaction since then. */
  between: Map<any, State[]>;
  plans: Map<any, string[]>;
  /** Local: drivers whose object is being killed. */
  dead: Set<any>;
  /** What the tail is told of a shard, kept while the isolate lives: a second way for a line to arrive. */
  kept: Map<string, string[]>;
  /** The alarm as last read. */
  alarms: Map<any, number | null>;
  current: any;
  /** This isolate's own mark: whether an instance is in the isolate of the one that was killed. */
  isolate: string;
  /** Local: the maps from an object's id to a schema version. */
  byId: Set<Map<unknown, unknown>>;
};
if (LOCAL) {
  // A kill ends the isolate, and with it what the runtime remembers of the object there (`verifiedInIsolate` in shard.ts, which
  // cannot be imported here). The stand-in resets the object alone, so `die` makes the isolate forget it.
  const isId = (x: unknown) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
  const set = Map.prototype.set;
  Map.prototype.set = function (this: Map<unknown, unknown>, k: unknown, v: unknown) {
    if (isId(k) && isId(v)) g.byId.add(this);
    return set.call(this, k, v);
  };
}
let tx: Tx | null = null;

const isWrite = (sql: string) => !/^\s*(?:SELECT|PRAGMA)\b/i.test(sql) && !(/^\s*WITH\b/i.test(sql) && !/\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql));
const storageOf = (d: any) => (d.__real ?? d.storage) as Storage_;

/** cyrb53: a digest that needs no `await`. */
function digest(s: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}
/** The whole database, schema and guard included, as text. */
function dump(d: any): string {
  const { sql } = storageOf(d);
  const all = [...sql.exec("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY type, name").raw()] as [string, string, string | null][];
  const out = [`#schema ${JSON.stringify(all)}`];
  for (const [type, name] of all) if (type === "table") out.push(`${name} ${JSON.stringify([...sql.exec(`SELECT * FROM "${name}"`).raw()], (_k, x) => (x instanceof ArrayBuffer ? [...new Uint8Array(x)] : x))}`);
  return out.join("\n");
}
const say = (shard: string | null, line: string) => {
  if (shard) g.kept.set(shard, [...(g.kept.get(shard) ?? []).slice(-60), line]);
  console.log(line);
};
/** What of `text` is not in `base`. */
function against(base: string, text: string): State {
  const was = new Set(base.split("\n"));
  const tables = text.split("\n").filter((l) => !was.has(l));
  const names = new Set(text.split("\n").map((l) => l.split(" ")[0]));
  const gone = [...was].map((l) => l.split(" ")[0]!).filter((n) => !names.has(n));
  return { digest: digest(text), tables, ...(gone.length ? { gone } : {}) };
}
const between = (d: any) => {
  const s = against(g.armed.get(d)!, dump(d));
  const all = g.between.get(d)!;
  if (all.at(-1)!.digest !== s.digest) all.push(s);
};
const nameIn = (text: string) => /\["shard","([^"]*)"\]/.exec(text)?.[1] ?? null;

/** The first statement of an instance's driver: its boot, which has written nothing yet. */
function seen(d: any): void {
  if (g.boots.has(d)) return;
  const real = d.storage as Storage_;
  const text = dump(d);
  const b: Boot = { boot: crypto.randomUUID().slice(0, 8), isolate: (g.isolate ||= crypto.randomUUID().slice(0, 8)), at: Date.now(), digest: digest(text), dump: text, alarm: undefined, guardOpen: /^_ember_guard \[\[1,1\]\]$/m.test(text) || openSlot(real) };
  g.boots.set(d, b);
  const name = nameIn(text);
  void real.getAlarm().then((alarm: number | null) => {
    b.alarm = alarm;
    g.alarms.set(d, alarm);
    // A shard's first boot is not a boot after a kill: no name, no line.
    if (name) say(name, `r25 boot ${JSON.stringify({ shard: name, boot: b.boot, isolate: b.isolate, at: b.at, digest: b.digest, alarm, guardOpen: b.guardOpen, dump: text })}`);
  });
  if (LOCAL) {
    // `leave`: the open transactions end as if they had succeeded, because a terminated isolate runs no rollback.
    d.__real = real;
    d.storage = {
      get sql() {
        return real.sql;
      },
      transactionSync: (fn: () => unknown) =>
        real.transactionSync(() => {
          try {
            return fn();
          } catch (e) {
            if (g.dead.has(d)) return undefined;
            throw e;
          }
        }),
    };
  }
  // A shard named `stuck-<until>-<n>` is killed at every try of its job, while the clock is before `until`.
  const stuck = name ? /^org:stuck-(\d+)-/.exec(name) : null;
  if (stuck && Date.now() < Number(stuck[1])) arm(d, { id: name!, how: "heap", at: 1 });
  else if (stuck && NO_ARM) (real as any).setAlarm = async () => {};
}
function openSlot(s: Storage_): boolean {
  try {
    return s.sql.exec("SELECT 1 FROM _ember_changes WHERE open IS NOT NULL").toArray().length > 0;
  } catch {
    return false; // the column was never added
  }
}

function arm(d: any, a: Arm): void {
  g.arms.set(d, a);
  const text = dump(d);
  g.armed.set(d, text);
  g.between.set(d, [{ digest: digest(text), tables: [] }]);
}

/** Never returns on Cloudflare. */
function die(d: any, a: Arm, where: Record<string, unknown>): never {
  g.arms.delete(d);
  const now = dump(d);
  say(nameIn(now), `r25 dying ${JSON.stringify({ id: a.id, how: a.how, boot: g.boots.get(d)!.boot, isolate: g.isolate, at: Date.now(), ...where, kill: against(g.armed.get(d)!, now), between: g.between.get(d) })}`);
  if (LOCAL) {
    g.dead.add(d);
    // The local isolate holds few objects, and forgetting the others too is what the end of an isolate does.
    for (const m of g.byId) m.clear();
    const real = storageOf(d);
    const refuse = () => real.sql.exec("CREATE TABLE IF NOT EXISTS r24_never (id INTEGER PRIMARY KEY); CREATE TABLE IF NOT EXISTS r24_open (x INTEGER REFERENCES r24_never(id) DEFERRABLE INITIALLY DEFERRED); INSERT INTO r24_open VALUES (1)");
    // CPU: nothing of the turn stays. Memory: the turn commits what it has, if the guard lets it; then the object is reset.
    if (a.how === "cpu") refuse();
    else void Promise.resolve().then(() => real.sync()).then(refuse).catch(() => undefined);
    throw new Error("r25: the local stand-in for a kill");
  }
  try {
    if (a.how === "cpu") for (let x = 0; ; ) x = (x + 1) | 0;
    if (a.how === "heap") for (const keep: unknown[] = []; ; ) keep.push({ n: keep.length, a: [keep.length, keep.length + 0.5], s: `x${keep.length}` });
    for (const keep: Uint8Array[] = []; ; ) keep.push(new Uint8Array(new ArrayBuffer(8 << 20)).fill(keep.length + 1));
  } catch (e) {
    // An allocation that throws is not a kill: the repeat is not counted.
    console.log(`r25 survived ${a.id}`);
    throw e;
  }
}

/** The handler that runs is the one to kill (from its `items`-th run in the transaction on). */
export function mark(items = 1): void {
  if (!tx) return;
  tx.items++;
  if (!tx.target && tx.items >= items) {
    tx.target = true;
    tx.from = tx.writes.length;
  }
}
/** `ctx.db` was just read, so `current` is this shard's driver. */
export const here = {
  arm(a: Arm) {
    const d = g.current;
    arm(d, a);
    return { boot: g.boots.get(d)!.boot, dump: g.armed.get(d)!, alarm: g.alarms.get(d) ?? null };
  },
  look() {
    const d = g.current;
    const text = dump(d);
    // Read again for the next look: a query cannot wait for it.
    void storageOf(d).getAlarm().then((x: number | null) => g.alarms.set(d, x));
    return { ...g.boots.get(d)!, alarm: g.boots.get(d)!.alarm ?? null, alarmNow: g.alarms.get(d) ?? null, now: digest(text), nowDump: text, plan: g.plans.get(d) ?? null, kept: g.kept.get(nameIn(text) ?? "") ?? [] };
  },
};

const P = DoSqlDriver.prototype as any;
const cursor = P.cursor;
P.cursor = function (this: any, sql: string, params: unknown[]) {
  seen(this);
  g.current = this;
  if (g.dead.has(this)) throw new Error("r25: the isolate is gone");
  if (!isWrite(sql)) return cursor.call(this, sql, params);
  const a = g.arms.get(this);
  if (this.depth === 0) {
    const c = cursor.call(this, sql, params);
    if (a) between(this);
    return c;
  }
  if (tx && a) {
    if (!tx.target && a.match && new RegExp(a.match).test(sql)) {
      tx.target = true;
      tx.from = tx.writes.length;
    }
    if (tx.target && a.how !== "dry" && typeof a.at === "number" && tx.writes.length - tx.from >= a.at && (!a.sql || sql.startsWith(a.sql))) die(this, a, { write: tx.writes.length - tx.from, next: sql.slice(0, 90), items: tx.items });
  }
  tx?.writes.push(sql.replace(/\s+/g, " ").slice(0, 90));
  return cursor.call(this, sql, params);
};
const transaction = P.transaction;
P.transaction = function (this: any, fn: () => unknown) {
  if (this.depth > 0) return transaction.call(this, fn);
  seen(this);
  g.current = this;
  const a = g.arms.get(this);
  if (a) between(this);
  const mine: Tx = (tx = { writes: [], target: false, from: 0, items: 0 });
  try {
    const out = transaction.call(this, fn);
    if (g.dead.has(this)) throw new Error("r25: the isolate is gone");
    if (a && mine.target) {
      if (a.how === "dry") {
        g.arms.delete(this);
        g.plans.set(this, mine.writes.slice(mine.from));
      } else if (a.at === "after") die(this, a, { write: "after", items: mine.items });
    }
    return out;
  } finally {
    tx = null;
  }
};
const T = Object.getPrototypeOf(new DoSqlDriver({} as never).guard);
const beforeCommit = T.beforeCommit;
T.beforeCommit = function (this: any) {
  const d = g.current;
  const a = g.arms.get(d);
  if (a?.at === "end" && tx?.target) die(d, a, { write: "end", items: tx.items });
  return beforeCommit.call(this);
};
if (OFF) {
  // As `cutTest.unguarded` (cut-test.ts): the places of the guard exist, and nothing is marked.
  T.beforeWrite = function (this: any, depth: number) {
    const kind = this.slot === null ? "row" : "ring";
    if (this.made[kind] !== "no") return;
    this.run(kind === "row" ? GUARD_DDL : RING_GUARD_DDL);
    this.made[kind] = depth;
  };
}
