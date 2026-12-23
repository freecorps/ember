// R24 (#493): the hook of the app that ../scripts/turn-guard.ts deploys. Plan and rules: ../turn-guard-r24.md.
//
// It wraps `DoSqlDriver`, the one place Ember's writes go through, from the app's side: the runtime's own source is not
// changed. It kills the isolate at a chosen write of a chosen transaction, reads every table as a boot finds it, and logs
// what the driver of this experiment needs to tell a half-written state from a whole one. The driver copies this file into
// the app and replaces the three constants.
import { DoSqlDriver } from "__RUNTIME__/sql-driver.ts";
import { GUARD_DDL, RING_GUARD_DDL } from "__RUNTIME__/turn-guard.ts";

/** The guard is off (the control). */
const OFF = "__OFF__" === "yes";
/** Miniflare: no memory limit, so the kill is a stand-in (`leave`). */
const LOCAL = "__LOCAL__" === "yes";
/** The second version of the app (`migration`). */
const V2 = "__V2__" === "yes";

export type How = "heap" | "buffer" | "cpu";
/** `at`: before the n-th write (from 0) since the transaction was marked; `sql`: only at a statement that starts so. */
export type Arm = { id: string; how: How | "dry"; at: number | "end" | "after"; sql?: string; match?: string };
type Boot = { boot: string; at: number; digest: string; dump: string; alarm: number | null | undefined; guardOpen: boolean };
type Tx = { writes: string[]; target: boolean; from: number; items: number };

const g = ((globalThis as any).__r24 ??= { boots: new Map(), arms: new Map(), between: new Map(), plans: new Map(), dead: new Set(), log: [], current: null }) as {
  boots: Map<any, Boot>;
  arms: Map<any, Arm>;
  /** The digest of every moment without an open transaction since the case was armed. */
  between: Map<any, string[]>;
  plans: Map<any, string[]>;
  /** Local: drivers whose object is being killed. */
  dead: Set<any>;
  /** Local: what the tail gives on Cloudflare. */
  log: string[];
  current: any;
};
let tx: Tx | null = null;

const isWrite = (sql: string) => !/^\s*(?:SELECT|PRAGMA)\b/i.test(sql) && !(/^\s*WITH\b/i.test(sql) && !/\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql));
const storageOf = (d: any) => (d.__real ?? d.storage) as DurableObjectStorage;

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
const say = (line: string) => {
  if (LOCAL) g.log.push(line);
  console.log(line);
};

/** The first statement of an instance's driver: its boot, which has written nothing yet. */
function seen(d: any): void {
  if (g.boots.has(d)) return;
  const real = d.storage as DurableObjectStorage;
  const text = dump(d);
  const b: Boot = { boot: crypto.randomUUID().slice(0, 8), at: Date.now(), digest: digest(text), dump: text, alarm: undefined, guardOpen: /^_ember_guard \[\[1,1\]\]$/m.test(text) || openSlot(real) };
  g.boots.set(d, b);
  const name = /\["shard","([^"]*)"\]/.exec(text)?.[1] ?? null;
  void real.getAlarm().then((alarm) => {
    b.alarm = alarm;
    say(`r24 boot ${JSON.stringify({ shard: name, boot: b.boot, at: b.at, digest: b.digest, alarm, guardOpen: b.guardOpen })}`);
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
  // A shard named `mig-<how>-<at>-<until>-<n>` dies in its migration, while the clock is before `until`.
  const mig = V2 && name ? /^org:mig-(heap|buffer|cpu|dry)-(\d+)-(\d+)-/.exec(name) : null;
  if (mig && (mig[1] === "dry" || Date.now() < Number(mig[3]))) arm(d, { id: name!, how: mig[1] as How, at: Number(mig[2]), match: "bench|CREATE|ALTER" });
}
function openSlot(s: DurableObjectStorage): boolean {
  try {
    return s.sql.exec("SELECT 1 FROM _ember_changes WHERE open IS NOT NULL").toArray().length > 0;
  } catch {
    return false; // the column was never added
  }
}

function arm(d: any, a: Arm): void {
  g.arms.set(d, a);
  g.between.set(d, [digest(dump(d))]);
}

/** Never returns on Cloudflare. */
function die(d: any, a: Arm, where: Record<string, unknown>): never {
  g.arms.delete(d);
  const now = dump(d);
  say(`r24 dying ${JSON.stringify({ id: a.id, how: a.how, boot: g.boots.get(d)!.boot, at: Date.now(), ...where, digest: digest(now), between: g.between.get(d) })}`);
  if (LOCAL) {
    g.dead.add(d);
    const real = storageOf(d);
    const refuse = () => real.sql.exec("CREATE TABLE IF NOT EXISTS r24_never (id INTEGER PRIMARY KEY); CREATE TABLE IF NOT EXISTS r24_open (x INTEGER REFERENCES r24_never(id) DEFERRABLE INITIALLY DEFERRED); INSERT INTO r24_open VALUES (1)");
    // CPU: nothing of the turn stays. Memory: the turn commits what it has, if the guard lets it; then the object is reset.
    // A boot that throws is rolled back here whatever is done: only its cut and its lines can be checked.
    if (a.match?.startsWith("bench")) throw new Error("r24: the local stand-in for a kill");
    if (a.how === "cpu") refuse();
    else void Promise.resolve().then(() => real.sync()).then(refuse).catch(() => undefined);
    throw new Error("r24: the local stand-in for a kill");
  }
  try {
    if (a.how === "cpu") for (let x = 0; ; ) x = (x + 1) | 0;
    if (a.how === "heap") for (const keep: unknown[] = []; ; ) keep.push({ n: keep.length, a: [keep.length, keep.length + 0.5], s: `x${keep.length}` });
    for (const keep: Uint8Array[] = []; ; ) keep.push(new Uint8Array(new ArrayBuffer(8 << 20)).fill(keep.length + 1));
  } catch (e) {
    // An allocation that throws is not a kill: the repeat is not counted.
    console.log(`r24 survived ${a.id}`);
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
    return { boot: g.boots.get(d)!.boot, digest: g.between.get(d)![0]! };
  },
  look() {
    const d = g.current;
    const text = dump(d);
    return { ...g.boots.get(d)!, alarm: g.boots.get(d)!.alarm ?? null, now: digest(text), nowDump: text, plan: g.plans.get(d) ?? null, armed: g.arms.has(d), log: LOCAL ? g.log : [] };
  },
};

const P = DoSqlDriver.prototype as any;
const cursor = P.cursor;
P.cursor = function (this: any, sql: string, params: unknown[]) {
  seen(this);
  g.current = this;
  if (g.dead.has(this)) throw new Error("r24: the isolate is gone");
  if (!isWrite(sql)) return cursor.call(this, sql, params);
  const a = g.arms.get(this);
  if (this.depth === 0) {
    const c = cursor.call(this, sql, params);
    if (a) g.between.get(this)!.push(digest(dump(this)));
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
  if (a) g.between.get(this)!.push(digest(dump(this)));
  const mine: Tx = (tx = { writes: [], target: false, from: 0, items: 0 });
  try {
    const out = transaction.call(this, fn);
    if (g.dead.has(this)) throw new Error("r24: the isolate is gone");
    if (a && mine.target) {
      if (a.how === "dry") {
        g.arms.delete(this);
        g.plans.set(this, mine.writes.slice(mine.from));
        say(`r24 plan ${JSON.stringify({ id: a.id, writes: mine.writes.slice(mine.from) })}`);
      } else if (a.at === "after") die(this, a, { write: "after", items: mine.items });
    }
    return out;
  } finally {
    tx = null;
  }
};
const T = Object.getPrototypeOf(new DoSqlDriver({} as DurableObjectStorage).guard);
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
