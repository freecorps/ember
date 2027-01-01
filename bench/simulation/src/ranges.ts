// #225: exercise the real router and guarded admission between two static snapshots. No move
// algorithm here. The transport is synchronous apart from the router's own awaits.
import type { RangeEntry, RangeMap, RangeRoute, SqlDriver } from "@freecorps/ember-server";
import { Disk } from "./storage.ts";
import type { World } from "./world.ts";

type Reply = { ok: true; value: string } | { ok: false; code: "WrongRange" };
type Send = (name: string, route: RangeRoute, input: string) => Promise<Reply>;

// Only the bundle sees Worker types (entry-runtime.ts).
export interface RangeRuntime {
  RangeRouter: new (load: (name: string, shard: string) => Promise<RangeMap>, now: () => number) => {
    call(shard: string, token: number, input: string, send: Send): Promise<Reply>;
  };
  DoSqlDriver: new (storage: { sql: Disk; transactionSync: Disk["transactionSync"] }) => SqlDriver;
  rangeDirectoryName(shard: string): string;
  rangeOwnerName(entry: { shard: string; generation: number; owner: number }): string;
  readRangeMap(db: SqlDriver, name: string, shard: string): RangeMap;
  runOnRange(db: SqlDriver, name: string, route: RangeRoute, run: () => string): Reply;
}

const shard = "t:four";
const END = 65536;
type ObjectState = { disk: Disk; db: SqlDriver; expected: string[] };

export async function checkRanges(world: World, rt: RangeRuntime): Promise<string | null> {
  const r = world.random("range routing");
  const objects = new Map<string, ObjectState>();
  const open = (name: string) => {
    let found = objects.get(name);
    if (!found) {
      const disk = new Disk();
      const db = new rt.DoSqlDriver({ sql: disk, transactionSync: disk.transactionSync.bind(disk) });
      found = { disk, db, expected: [] };
      objects.set(name, found);
      disk.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
      disk.exec("CREATE TABLE receipts (input TEXT NOT NULL) STRICT");
    }
    return found;
  };
  const directory = rt.rangeDirectoryName(shard);
  const nameOf = (e: RangeEntry) => rt.rangeOwnerName({ shard, generation: 1, owner: e.owner });
  const publish = (entries: RangeEntry[], version: number) => {
    const { disk } = open(directory);
    const put = (key: string, value: unknown) => disk.exec("INSERT OR REPLACE INTO _ember_rt_meta VALUES (?, ?)", key, JSON.stringify(value));
    put("range:head", { shard, generation: 1, version });
    entries.forEach((e, i) => {
      put("range:entry:" + String(i).padStart(5, "0"), e);
      const owner = open(nameOf(e)).disk;
      owner.exec("INSERT OR REPLACE INTO _ember_rt_meta VALUES ('range:binding', ?)", JSON.stringify({ shard, generation: 1, ...e, state: "serving" }));
      owner.flush();
    });
    disk.flush();
    world.note(`range snapshot ${version} ${JSON.stringify(entries)}`);
  };

  // A point crossing one boundary, or a new epoch at the same object. Other owners
  // must accept an older directory version. Keep one token on both sides of every cut.
  const cuts = [0, 1 + r.int(21844), 21846 + r.int(21844), 43691 + r.int(21844), END];
  const before = cuts.slice(1).map((hi, i) => ({ lo: cuts[i]!, hi, owner: 11 + i, epoch: 1 }));
  const after = before.map((e) => ({ ...e }));
  const i = r.int(3);
  const left = after[i]!, right = after[i + 1]!;
  const epochOnly = r.chance(0.25);
  left.epoch++;
  let token = left.hi - 1;
  if (!epochOnly) {
    right.epoch++;
    // At least one side has room to give up a token.
    if (left.hi - left.lo > 1 && (right.hi - right.lo === 1 || r.chance(0.5))) {
      left.hi -= 1 + r.int(left.hi - left.lo - 1);
      right.lo = left.hi;
    } else {
      token = right.lo;
      right.lo += 1 + r.int(right.hi - right.lo - 1);
      left.hi = right.lo;
    }
  }
  const path: string[] = [];
  const router = new rt.RangeRouter(async (name, logical) => {
    path.push(name);
    if (name !== directory || logical !== shard) throw new Error("wrong directory");
    return rt.readRangeMap(objects.get(name)!.db, name, logical);
  }, () => world.now);
  // Judge actual object selection by linear containment, independent of the runtime's cut search.
  const at = (entries: RangeEntry[], t: number) => entries.find((e) => e.lo <= t && t < e.hi)!;
  let serial = 0;
  async function call(t: number, current: RangeEntry[], kind: "cold" | "warm" | "stale") {
    const home = at(current, t);
    const target = nameOf(home);
    const want = kind === "cold" ? [directory, target] : kind === "warm" ? [target] : [nameOf(at(before, t)), directory, target];
    const input = JSON.stringify({ id: serial++, time: world.now, seed: world.seed, token: t, identity: "a" });
    const result = await router.call(shard, t, input, async (name, ask, sent) => {
      path.push(name);
      world.note(`range ${kind} ${name} ${JSON.stringify(ask)} ${sent}`);
      if (sent !== input || ask.token !== t) throw new Error("range dispatch changed the operation");
      const { db, disk } = objects.get(name)!;
      const reply = rt.runOnRange(db, name, ask, () => {
        if (name !== target || ask.epoch !== home.epoch || ask.lo !== home.lo || ask.hi !== home.hi)
          throw new Error("stale range entered the handler");
        db.exec("INSERT INTO receipts VALUES (?)", sent);
        return sent;
      });
      if (!reply.ok && disk.dirty) throw new Error("refused range wrote data");
      disk.flush();
      return reply;
    });
    world.note(`range result ${JSON.stringify({ path, result })}`);
    if (JSON.stringify(path) !== JSON.stringify(want)) throw new Error(`range path ${path} expected ${want}`);
    path.length = 0;
    if (!result.ok || result.value !== input) throw new Error("range answer lost or changed");
    objects.get(target)!.expected.push(input);
    world.count("range " + kind);
  }

  try {
    publish(before, 1);
    if (objects.size !== 5) throw new Error("range object names collided");
    for (const e of before) await call(r.pick([e.lo, e.hi - 1, e.lo + r.int(e.hi - e.lo)]), before, e === before[0] ? "cold" : "warm");
    publish(after, 2);
    await call(after[(i + 2) % 4]!.lo, after, "warm");
    await call(token, after, "stale");
    await call(token, after, "warm");
    for (const { disk, expected } of objects.values()) {
      const actual = disk.exec("SELECT input FROM receipts ORDER BY rowid").toArray().map((row) => row.input);
      if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("range receipts differ from the requested effects");
    }
    world.count(epochOnly ? "range epoch change" : "range boundary change");
    return null;
  } catch (e) {
    return `routing: ${(e as Error).message}`;
  } finally {
    for (const { disk } of objects.values()) disk.close();
  }
}
