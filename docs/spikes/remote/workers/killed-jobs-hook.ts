// R26 (#505): the hook of the app that ../scripts/killed-jobs.ts deploys (plan: ../killed-jobs-r26.md). It logs each alarm
// turn, each alarm it sets, what each boot read from `getAlarm()`, and how long each marker's `sync()` took. The driver copies it into the app and replaces the
// constants. (It cannot wrap `Shard`: the app is also read outside workerd, where that file cannot be imported.)
import { FileStore } from "@freecorps/ember-server";
import { JobKills } from "__RUNTIME__/killed-jobs.ts";
import { DoSqlDriver } from "__RUNTIME__/sql-driver.ts";

/** Miniflare has no limits. A kill there is a commit that SQLite refuses, which resets the object. */
const LOCAL = ("__LOCAL__" as string) === "yes";
const g = ((globalThis as any).__r26 ??= { kept: new Map(), current: null, marked: 0, dead: null }) as { kept: Map<string, string[]>; current: any; marked: number; dead: object | null };
const say = (kind: string, shard: string, more: Record<string, unknown> = {}) => {
  const line = `r26 ${kind} ${JSON.stringify({ shard, at: Date.now(), ...more })}`;
  g.kept.set(shard, [...(g.kept.get(shard) ?? []), line]); // local: there is no tail
  if (!LOCAL) console.log(line);
};
/** Local: a refused commit lets the turn go on until it commits. What it does by then never happens on Cloudflare. */
const dead = () => g.dead !== null && g.dead === g.current?.storage;
const nameOf = (host: any): string | null => host.getMeta("shard");

const D = DoSqlDriver.prototype as any;
const transaction = D.transaction;
D.transaction = function (this: any, fn: () => unknown) {
  g.current = this;
  return transaction.call(this, fn);
};
/** Any statement tells whose turn it is: `nameOf` reads the shard's own storage just before `watch` and the rest use it. */
const exec = D.exec;
D.exec = function (this: any, ...a: unknown[]) {
  g.current = this;
  return exec.apply(this, a);
};
const booted = new WeakSet<object>();
/** Called by the shard's constructor, before its boot. The boot's `getAlarm()` is the object's first: `alarm` is null, or ms from now (negative: overdue). */
const ofDriver = FileStore.ofDriver;
(FileStore as any).ofDriver = function (this: any, driver: any, ...rest: any[]) {
  const { storage } = driver;
  if (!booted.has(storage)) {
    booted.add(storage);
    const real = storage.getAlarm.bind(storage);
    let first = true;
    storage.getAlarm = async (...a: unknown[]) => {
      const at: number | null = await real(...a);
      if (first) {
        first = false;
        // An object that has no name yet is booted by its first request: nothing to tell.
        const named = storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = '_ember_rt_meta'").toArray().length > 0;
        const shard = named ? storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'shard'").toArray()[0]?.v : undefined;
        if (typeof shard === "string") say("boot", shard, { alarm: at === null ? null : at - Date.now() });
      }
      return at;
    };
  }
  return (ofDriver as any).call(this, driver, ...rest);
};
const armed = new WeakSet<object>();
/** Whether an instance is between the start of an alarm turn and the alarm it sets at the end. */
const turning = new WeakMap<object, boolean>();
const watch = (kills: any, shard: string) => {
  const storage = g.current?.storage;
  if (!storage || armed.has(storage)) return;
  armed.add(storage);
  for (const m of ["setAlarm", "deleteAlarm"]) {
    const real = storage[m].bind(storage);
    storage[m] = (...a: unknown[]) => {
      turning.set(kills, false);
      if (!dead()) say("arm", shard, { target: a[0] ?? null });
      if (LOCAL && m === "setAlarm" && shard.startsWith("org:act")) a[0] = Math.min(Number(a[0]), Date.now() + 1_000);
      return real(...a);
    };
  }
};
const K = JobKills.prototype as any;
const mark = K.mark;
K.mark = function (this: any, ...args: unknown[]) {
  g.marked = Date.now();
  return mark.apply(this, args);
};
const read = K.read;
/** Only alarm turns read it, and each does so first. */
K.read = function (this: any) {
  const st = read.call(this);
  const shard = nameOf(this.host);
  if (!shard) return st;
  watch(this, shard);
  if (!turning.get(this)) {
    turning.set(this, true);
    // The action's 2 attempts instead of 5: each is found lost 5 minutes after it began. Locally at once: no action runs as a turn begins.
    if (shard.startsWith("org:act")) {
      g.current.storage.sql.exec("UPDATE _jobs SET max_attempts = 2 WHERE kind = 'action' AND max_attempts <> 2");
      if (LOCAL) g.current.storage.sql.exec("UPDATE _jobs SET run_at = 1 WHERE state = 'running'");
    }
    say("turn", shard, { found: st?.run ? (st.run.alone ? "alone" : st.run.jobs.length) : null, suspects: st?.suspects.length ?? 0 });
  }
  return st ?? (shard.startsWith("org:timed") ? { suspects: [[0, "none"]] } : null);
};

/** A handler starts. The clock of a Worker moves only at I/O: since the marker was written, that is its `sync()`. */
export function started(shard: string, fn: string, n: number): void {
  if (!dead()) say("try", shard, { fn, n, wait: g.marked ? Date.now() - g.marked : null });
  g.marked = 0;
}
export const kept = (shard: string): string[] => g.kept.get(shard) ?? [];
/** Never returns on Cloudflare. */
export function die(how: "cpu" | "mem"): void {
  if (LOCAL && dead()) return;
  if (LOCAL) g.dead = g.current.storage;
  if (LOCAL) return void g.current.storage.sql.exec("CREATE TABLE IF NOT EXISTS r26_never (id INTEGER PRIMARY KEY); CREATE TABLE IF NOT EXISTS r26_open (x INTEGER REFERENCES r26_never(id) DEFERRABLE INITIALLY DEFERRED); INSERT INTO r26_open VALUES (1)");
  if (how === "cpu") for (let x = 0; ; ) x = (x + 1) | 0;
  for (const keep: unknown[] = []; ; ) keep.push({ n: keep.length, a: [keep.length, keep.length + 0.5], s: `x${keep.length}` });
}
/** About 100 ms of CPU. The clock stands still, so it is counted in rounds, set by a measurement (the driver's `burn`). */
export function burn(rounds: number): number {
  let x = 1;
  for (let i = 0; i < rounds; i++) x = Math.imul(x ^ i, 2654435761) ^ (x >>> 13);
  return x;
}
