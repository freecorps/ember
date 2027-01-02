// #225: exercise the real router and guarded admission between two static snapshots. No move
// algorithm here. The host also controls the order of overlapping directory replies.
import { RangeTable, type CatalogScope, type CreationJournal, type FrozenReply, type RangeRestart, type FrozenRange, type RangePrior, type PointProof, type PointSource, type RangePoint, type RangeEntry, type RangeMap, type RangeRoute, type SqlDriver } from "@freecorps/ember-server";
import { stableHash } from "../../../packages/server/src/hash.ts";
import { makeIdMicros } from "../../../packages/server/src/ids.ts";
import type { RangeHistory } from "../../../packages/server/src/range-signals.ts";
import * as RangeIds from "../../../packages/server/src/range-ids.ts";
import { checkCreation, localObject, rangeNamespace, type InventoryPage, type JournalRuntime } from "./range-creation.ts";
import type { Program } from "./isolate.ts";
import { checkRangeClient } from "./range-client.ts";
import { checkFrozen } from "./range-history.ts";
import { Disk } from "./storage.ts";
import { settled, START, type World } from "./world.ts";

export type Invocation = { shard: string; generation: number; fn: string; args: string; mid: string;
  identity: string; clientId: string; time: number; seed: number };
type Reply<T = string> = { ok: true; value: T } | { ok: false; code: "WrongRange" };
type Send = (name: string, route: RangeRoute, input: string) => Promise<Reply>;

type HttpCall = { request: Request; env: object; ctx: { waitUntil(): void } };
type Query = Pick<Invocation, "shard" | "generation" | "fn" | "time" | "args">;
type QueryRequest = Query & { identity: string };
type Actor = { subject: string; issuer?: string; claims: { rev: number } };
type Published = { op: Invocation; actor: string; publication: string; placement: string };
interface RootWriter {
  dispatch(router: InstanceType<RangeRuntime["RangeRouter"]>, input: Omit<Invocation, "identity">, identity: Actor,
    send: (name: string, route: RangeRoute, request: Published) => Promise<Reply<string | null>>): Promise<Reply<string | null>>;
  receive(db: SqlDriver, name: string, route: RangeRoute, request: Published, verified: Actor): Reply<string | null>;
}
interface RootQuery {
  dispatch(router: InstanceType<RangeRuntime["RangeRouter"]>, input: Query, identity: { subject: string },
    send: (name: string, route: RangeRoute, request: QueryRequest) => Promise<Reply>): Promise<Reply>;
  receive(db: SqlDriver, name: string, route: RangeRoute, request: QueryRequest, verified: { subject: string }): Reply;
}

type RouteCounts = { calls: number; loads: number; joins: number; hits: number;
  refreshes: number; refreshLoads: number; lastRanges: number | null };

interface Peer {
  publishedMap(expected: { codeVersion: string; publication: string }): Promise<RangeMap>;
  publishedCall(call: { codeVersion: string; credential: string; route: RangeRoute } & (
    | { kind: "mutation"; request: Published } | { kind: "query"; request: QueryRequest })): Promise<Reply<string | null>
    | { ok: false; code: "unauthenticated" | "shard_refused" }
    | { ok: false; code: "RangeRefused"; refusal: import("@freecorps/ember-server").RangeRefusal }
    | { ok: false; code: "QueryError" | "MutationError"; error: import("@freecorps/ember-server").WireError }>;
}

type Target = string | { shard: string; generation: number; owner: number };
type Installation = {
  targets(): Iterable<Target>;
  boot(state: ReturnType<typeof localObject>, namespace: typeof rangeNamespace, target: Target): Peer & { inspectRange(): Promise<string> };
  inspection(id: string): string;
};

// Only the bundle sees Worker types (entry-runtime.ts).
export interface RangeRuntime extends JournalRuntime {
  rpc(pin: CreationJournal | readonly CreationJournal[], auth: {
    verifier: { verify(credential: string, opts?: { sensitive?: boolean }): Promise<{ subject: string; exp: number } | null> };
    admit(): Promise<boolean>;
  }, now: () => number, changed?: boolean, admitShard?: import("@freecorps/ember-server").AdmitShard): Installation & {
    inspectCatalog(pins: readonly CatalogScope[], read: (scope: CatalogScope, after: string | null) =>
      Promise<InventoryPage>, root: { id: string; read(kind: string): Promise<{
        id: string; kind: string; record: CatalogScope; buckets: number[];
      }> }): Promise<{ split: number; ordinary: number; pages: number }>;
    installations(): Installation[];
    preflight(state: ReturnType<typeof localObject>, namespace: typeof rangeNamespace,
      target: Target): void;
    object(db: SqlDriver, name: string): Peer;
    worker(peer: (name: string) => Peer): {
      metrics(): Record<"query" | "mutation", RouteCounts & { ownerCalls: number }>;
      fetch(request: Request, env: object, ctx: HttpCall["ctx"]): Promise<Response>;
      query(input: Omit<Query, "shard"> & { shard?: string }, credential: string, http?: HttpCall): Promise<Reply>;
      mutation(input: Omit<Invocation, "identity">, credential: string, http?: HttpCall): Promise<Reply<string | null>>;
    };
  };
  rangeBoot(install: () => readonly Installation[]): (
    state: ReturnType<typeof localObject>, namespace: typeof rangeNamespace,
  ) => Peer & { inspectRange(): Promise<string> };
  inspectRangeDeployment(installations: readonly Installation[],
    namespace: typeof rangeNamespace & { get(id: ReturnType<typeof rangeNamespace.idFromName>): { inspectRange(): Promise<string> } }): Promise<number>;
  groupRpc: RangeRuntime["fixedRpc"];
  groupEngine: typeof import("./range-storage.ts").groupEngine;
  fixedRpc(map: RangeMap | readonly RangeMap[], clock: () => number): Omit<ReturnType<RangeRuntime["rpc"]>, "inspectCatalog"> & { stamp: string };
  fixed(map: RangeMap, clock: () => number): { stamp: string; writer: RootWriter };
  writer(pin: CreationJournal, changed?: boolean): RootWriter;
  reader(pin: CreationJournal): RootQuery;
  queryWorker: RootQuery;
  queryOwner: RootQuery;
  patchRoot: typeof import("./range-storage.ts").patchRoot;
  txnActivation(pin: FrozenRange): RangeRuntime["patchDispatch"];
  patchActivation(pin: FrozenRange): RangeRuntime["patchDispatch"];
  patchDispatch: {
    dispatch(router: InstanceType<RangeRuntime["RangeRouter"]>, input: Invocation,
      send: (name: string, route: RangeRoute, request: Invocation, history: FrozenReply | "fresh") => Promise<Reply<string | null>>,
      lookup?: (pin: FrozenRange, token: number, request: Invocation) => Promise<FrozenReply | null>): Promise<Reply<string | null>>;
    receive(db: SqlDriver, name: string, route: RangeRoute, request: Invocation, prior: FrozenReply | "fresh" | null,
      turn: { local(): boolean; apply(args: unknown, request: Invocation): string }, clock: () => number): Reply<string | null>;
  };
  checkPoint: typeof import("./range-storage.ts").checkPoint;
  probeGroup: typeof import("./range-storage.ts").probeGroup;
  writeGroup: typeof import("./range-storage.ts").writeGroup;
  writeRoot: typeof import("./range-storage.ts").writeRoot;
  locate: typeof import("./range-arguments.ts").locate;
  signals: typeof import("../../../packages/server/src/range-signals.ts");
  checkRangeSql: typeof import("./range-sql.ts").checkRangeSql;
  rangeIds: typeof RangeIds;
  RangeRouter: new (load: (name: string, shard: string) => Promise<RangeMap>, now: () => number) => {
    measured(): { call(shard: string, token: number, input: string, send: Send): Promise<Reply>; snapshot(): RouteCounts };
    call(shard: string, token: number, input: string, send: Send): Promise<Reply>;
    readPoint(shard: string, point: RangePoint, input: string,
      send: (name: string, route: RangeRoute, input: string, source: PointSource) => Promise<Reply<PointProof<string>>>): Promise<Reply<string | null>>;
  };
  DoSqlDriver: new (storage: { sql: Disk; transactionSync: Disk["transactionSync"] }) => SqlDriver & { readOnly: { code: string; message: string } | null };
  rangeDirectoryName(shard: string): string;
  rangeOwnerName(entry: { shard: string; generation: number; owner: number }): string;
  readRangeMap(db: SqlDriver, name: string, shard: string): RangeMap;
  sealRangeTurn(db: SqlDriver, name: string, pin: FrozenRange, instance: string, entries: string[][], now: number): void;
  confirmSealedRange(db: SqlDriver, name: string, pin: FrozenRange, instance: string): RangeRestart;
  verifyRangeRestart(pin: FrozenRange, receipt: RangeRestart | null): boolean;
  readSealedRange(db: SqlDriver, name: string, pin: FrozenRange, instance: string, route: RangeRoute,
    request: { identity: string; clientId: string; mid: string }): FrozenReply;
  stageRangeOutcomes(db: SqlDriver, now: number): void;
  directRangeMutation(db: SqlDriver, name: string, route: RangeRoute,
    request: { identity: string; clientId: string; mid: string; token: number }, prior: RangePrior,
    turn: { local(): boolean; apply(): string }, clock: () => number,
  ): Reply<string | null>;
  runOnRange<T>(db: SqlDriver, name: string, route: RangeRoute, run: () => T): Reply<T>;
}

const shard = "t:four";
const END = 65536;
type ObjectState = { disk: Disk; db: SqlDriver; expected: string[] };

export async function checkRanges(world: World, rt: RangeRuntime, program: Program): Promise<string | null> {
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
    const { db, disk } = objects.get(name)!;
    const map = rt.readRangeMap(db, name, logical);
    if (disk.dirty) throw new Error("directory read wrote data");
    return map;
  }, () => world.now);
  const measured = router.measured();
  // Judge actual object selection by linear containment, independent of the runtime's cut search.
  const at = (entries: RangeEntry[], t: number) => entries.find((e) => e.lo <= t && t < e.hi)!;
  const childRandom = world.random("range children");
  const otherRandom = world.random("range other ids");
  const children = new Map<number, string>();
  let serial = 0;
  let refreshed = false;
  async function call(t: number, current: RangeEntry[], kind: "cold" | "warm" | "stale") {
    const home = at(current, t);
    const target = nameOf(home);
    const want = kind === "cold" ? [directory, target] : kind === "warm" ? [target] : [nameOf(at(before, t)), directory, target];
    const docId = children.get(t) ?? rt.rangeIds.makeRangeChild("line", world.now * 1000 + serial, childRandom.next, t);
    children.set(t, docId);
    if (rt.rangeIds.initialLocator(docId, "child") !== t) throw new Error("child locator differs from assigned parent token");
    const other = rt.rangeIds.makeRangeChild("line", world.now * 1000 + serial, otherRandom.next, t ^ 32768);
    const request = { shard, identity: "a", clientId: "device", mid: String(serial) };
    const args = { other, target: docId };
    const first = rt.locate(args, request);
    const replay = rt.locate({ target: docId, other }, request);
    if (!first.ok || !replay.ok || first.token !== t || replay.token !== t || first.point?.id !== docId || replay.point?.id !== docId)
      throw new Error("argument order changed the initial locator");
    const locator = first.token;
    world.count("range argument replay");
    const input = JSON.stringify({ id: serial++, time: world.now, seed: world.seed, args, identity: "a" });
    const attempts: { route: RangeRoute; sent: string; runs: number; reply?: Reply; dirty?: boolean }[] = [];
    const result = await measured.call(shard, locator, input, async (name, ask, sent) => {
      path.push(name);
      // Keep observations outside the runtime's transaction, including a call it rolls back or catches.
      const attempt: (typeof attempts)[number] = { route: { ...ask }, sent, runs: 0 };
      attempts.push(attempt);
      world.note(`range ${kind} ${name} ${JSON.stringify(ask)} ${sent}`);
      const { db, disk } = objects.get(name)!;
      const reply = rt.runOnRange(db, name, ask, () => {
        attempt.runs++;
        db.exec("INSERT INTO receipts VALUES (?)", sent);
        return sent;
      });
      attempt.reply = { ...reply };
      attempt.dirty = disk.dirty;
      disk.flush();
      return reply;
    });
    world.note(`range result ${JSON.stringify({ path, attempts, result })}`);
    for (const [index, { route, sent, runs, reply, dirty }] of attempts.entries()) {
      const stale = kind === "stale" && index === 0;
      const fresh = refreshed || index === 1;
      const expected = at(fresh ? after : before, t);
      if (sent !== input || route.token !== t) throw new Error("range dispatch changed the operation");
      if (route.shard !== shard || route.generation !== 1 || route.version !== (fresh ? 2 : 1) ||
          route.lo !== expected.lo || route.hi !== expected.hi || route.epoch !== expected.epoch || route.owner !== expected.owner)
        throw new Error("wrong range observation");
      if (stale) {
        if (runs) throw new Error("stale range entered the handler");
        if (dirty || reply?.ok !== false || reply.code !== "WrongRange") throw new Error("missing clean refusal");
      } else if (runs !== 1 || !reply?.ok || reply.value !== input) throw new Error("range did not execute exactly once");
    }
    if (kind === "stale") refreshed = true;
    if (JSON.stringify(path) !== JSON.stringify(want)) throw new Error(`range path ${path} expected ${want}`);
    path.length = 0;
    if (!result.ok || result.value !== input) throw new Error("range answer lost or changed");
    objects.get(target)!.expected.push(input);
    world.count("range " + kind);
  }

  // Generate complete reference ids outside the faulted bundle, including every rejected candidate.
  function checkRoot(stream: string, micros: number, interval: Pick<RangeEntry, "lo" | "hi">, budget: number,
    accepts: (token: number) => boolean) {
    const source = world.random(stream);
    let digits = 0;
    const root = rt.rangeIds.drawRangeRoot("order", micros, () => {
      if (++digits > 16 * budget) throw new Error("root draw budget exceeded");
      return source.next();
    }, { ...interval }, budget);
    const reference = world.random(stream);
    let first: typeof root = null;
    let draws = 0;
    while (draws < budget && !first) {
      draws++;
      const id = makeIdMicros("order", micros, reference.next);
      const token = stableHash(id) >>> 16;
      if (accepts(token)) first = { id, token, draws };
    }
    const matches = first === null ? root === null : root?.id === first.id && root.token === first.token &&
      root.draws === first.draws && rt.rangeIds.initialLocator(root.id, "root") === root.token;
    if (!matches || digits !== 16 * draws || source.next() !== reference.next())
      throw new Error(`wrong root candidate in ${stream} ${JSON.stringify({ first, root, draws, digits })}`);
    return { root, draws, budget };
  }

  try {
    // The request and the new root can have different tokens in one interval.
    const mid = String(world.seed);
    const placement = rt.locate({}, { shard, identity: "a", clientId: "device", mid });
    if (!placement.ok || placement.point || placement.token === null) throw new Error("missing mutation home");
    const home = placement.token;
    if (home !== (stableHash(`6:t:four1:a6:device${mid.length}:${mid}`) >>> 16)) throw new Error("wrong mutation home");
    const owner = at(before, home);
    const micros = world.now * 1000;
    // Some turns have already spent all but one draw. Exercise exhaustion even on broad intervals.
    const budget = world.seed % 8 === 1 ? 1 : 64;
    const { root, draws } = checkRoot("range root", micros, owner, budget, t => at(before, t) === owner);
    world.note(`range root ${JSON.stringify({ home, root, draws, budget })}`);
    world.count(root ? "root placed" : "root budget exhausted");
    if (world.seed % 16 === 0) {
      // One of 1,024 equal intervals. Keep this clock independent of the application history.
      const lo = home - home % 64, hi = lo + 64;
      const time = START * 1000 + world.seed % 1000;
      const probe = checkRoot("range narrow root", time, { lo, hi }, 128, t => lo <= t && t < hi);
      world.note(`range narrow root ${JSON.stringify({ home, lo, hi, ...probe })}`);
      world.count("range narrow root");
    }
    // Keep the engine probe separate from the directory and the application history.
    if (world.seed % 16 === 0) {
      const disk = new Disk();
      try {
        const db = new rt.DoSqlDriver({ sql: disk, transactionSync: disk.transactionSync.bind(disk) });
        const op = ["ctx.db.sql", "ctx.sql.exec", "ctx.sql.transaction"][(world.seed / 16) % 3]!;
        const mode = (["direct", "getter", "batch"] as const)[Math.floor(world.seed / 48) % 3]!;
        const refusal = rt.checkRangeSql(db, op, mode);
        disk.flush();
        const rows = disk.exec("SELECT count(*) AS n FROM marks").one().n;
        world.note(`range SQL ${op} ${mode} ${JSON.stringify(refusal)} rows=${rows}`);
        if (rows !== 0) throw new Error("caught SQL committed rows in " + mode);
        if (refusal?.code !== "SplitSql" || refusal.operation !== op) throw new Error("wrong range SQL refusal");
        world.count("range SQL " + op);
        world.count("range SQL " + mode);
      } finally {
        disk.close();
      }
    }
    if (world.seed % 16 === 0) {
      const disk = new Disk();
      const driver = () => new rt.DoSqlDriver({ sql: disk, transactionSync: disk.transactionSync.bind(disk) });
      const id = makeIdMicros("root", micros, world.random("stored root").next);
      const check = (n: number) => {
        const row = disk.exec("SELECT _id, _token, n FROM roots INDEXED BY _ember_range_token_roots").one();
        world.note(`stored root ${JSON.stringify(row)}`);
        if (row._id !== id || row._token !== (stableHash(id) >>> 16) || row.n !== n)
          throw new Error("wrong stored root or token");
      };
      try {
        rt.writeRoot(driver(), world.now, id, 1);
        disk.flush();
        check(1);
        rt.writeRoot(driver(), world.now, id, 2);
        disk.lose();
        check(1);
        rt.writeRoot(driver(), world.now, id, 3);
        disk.flush();
        check(3);
        world.count("range stored root");
      } finally {
        disk.close();
      }
    }
    if (world.seed % 32 === 0) {
      const disk = new Disk();
      const random = world.random("stored group").next;
      const a = makeIdMicros("root", micros, random);
      const b = makeIdMicros("root", micros + 1, random);
      const one = stableHash(a) >>> 16, two = stableHash(b) >>> 16;
      const initial = [0, 1, 65535].find(n => n !== one && n !== two)!;
      const item = rt.rangeIds.makeRangeChild("item", micros, random, initial);
      const write = (step: "create" | "attach" | "delete") =>
        rt.writeGroup(new rt.DoSqlDriver({ sql: disk, transactionSync: disk.transactionSync.bind(disk) }), world.now, [a, b, item], step);
      const check = (token: number, deleted = false) => {
        const rows = [...disk.exec("SELECT _token FROM items")];
        const part = disk.exec("SELECT _token FROM parts").one();
        const f = disk.exec("SELECT assigned, deleted FROM _ember_range_forwards WHERE tbl = 'items' AND id = ?", item).one();
        world.note(`stored group ${JSON.stringify({ rows, part, f })}`);
        if ((deleted ? rows.length !== 0 : rows.length !== 1 || rows[0]!._token !== token) ||
            part._token !== token || f.assigned !== token || f.deleted !== Number(deleted))
          throw new Error("wrong stored group or forward");
      };
      try {
        write("create");
        disk.flush();
        check(one);
        write("attach");
        disk.lose();
        check(one);
        write("attach");
        disk.flush();
        check(two);
        write("delete");
        disk.flush();
        check(two, true);
        world.count("range stored group");
      } finally {
        disk.close();
      }
    }
    if (world.seed % 16 === 0) {
      const disk = new Disk();
      const random = world.random("static point").next;
      const id = makeIdMicros("root", micros, random);
      const hash = stableHash(id) >>> 16;
      const entry = at(before, hash);
      let other: string;
      do { other = makeIdMicros("root", micros + 1, random); } while (at(before, stableHash(other) >>> 16) === entry);
      const write = world.seed % 32 === 0;
      try {
        const db = new rt.DoSqlDriver({ sql: disk, transactionSync: disk.transactionSync.bind(disk) });
        const refused = rt.checkPoint(db, world.now, id, other, entry.lo, entry.hi, write);
        disk.flush();
        const rows = [...disk.exec("SELECT _id, _token, n FROM roots")];
        world.note(`static point ${JSON.stringify({ entry, id, other, write, refused, rows })}`);
        if (!refused || rows.length !== 1 || rows[0]!._id !== id || rows[0]!._token !== hash || rows[0]!.n !== 1)
          throw new Error("nonlocal point did not abort");
        world.count(write ? "range nonlocal insert" : "range nonlocal get");
      } finally {
        disk.close();
      }
    }
    checkSignals(world, rt.signals, before);
    publish(before, 1);
    if (objects.size !== 5) throw new Error("range object names collided");
    for (const e of before) await call(r.pick([e.lo, e.hi - 1, e.lo + r.int(e.hi - e.lo)]), before, e === before[0] ? "cold" : "warm");
    publish(after, 2);
    await call(after[(i + 2) % 4]!.lo, after, "warm");
    await call(token, after, "stale");
    await call(token, after, "warm");
    const counts = measured.snapshot();
    if (counts.calls !== 7 || counts.loads !== 1 || counts.hits !== 5 || counts.joins !== 0 ||
        counts.refreshes !== 1 || counts.refreshLoads !== 1 || counts.lastRanges !== 4)
      throw new Error("wrong four-range counters");
    const group = world.seed % 32 === 0 ? checkStaticGroup(world, rt, before) : undefined;
    // Four distinct roles. The host knows the placement independently of the Worker's hint.
    // Change the assignment between completed reads, never during an operation.
    const pr = world.random("point placement");
    const start = pr.int(4);
    const pickToken = (offset: number) => {
      const e = after[(start + offset) % 4]!;
      return e.lo + pr.int(e.hi - e.lo);
    };
    const locator = pickToken(0), stale = pickToken(1), firstOwner = pickToken(2), newOwner = pickToken(3);
    const id = rt.rangeIds.makeRangeChild("line", micros, pr.next, locator);
    const point = { table: "lines", id, token: locator };
    const input = JSON.stringify({ id, time: world.now });
    async function read(assigned: number, expected: number[], { candidate, deleted = false }: { candidate?: number; deleted?: boolean } = {}) {
      const visited: number[] = [];
      const result = await router.readPoint(shard, { ...point, candidate }, input, async (name, ask, sent, source) => {
        visited.push(ask.token);
        if (sent !== input || name !== nameOf(at(after, ask.token))) throw new Error("point read changed request or owner");
        world.note(`point ${source} ${name} ${ask.token} assigned=${assigned} deleted=${deleted}`);
        return rt.runOnRange<PointProof<string>>(objects.get(name)!.db, name, ask, () => {
          if (ask.token === assigned) return deleted ? { kind: "deleted" } : { kind: "found", value: id };
          if (ask.token === locator) return { kind: "forward", token: assigned };
          return { kind: "missing" };
        });
      });
      if (!result.ok || result.value !== (deleted ? null : id)) throw new Error("point read returned false absence or wrong value");
      if (path.length || JSON.stringify(visited) !== JSON.stringify(expected)) throw new Error("unexpected point read path");
      world.count("range point read");
    }
    if (world.seed % 16 === 0) {
      const entry = at(after, locator), name = nameOf(entry);
      const route = { shard, generation: 1, version: 2, ...entry, token: locator };
      checkFrozen(world, rt, route);
      checkRetry(world, rt, objects.get(name)!.disk, name, route, id);
    }
    await read(firstOwner, [stale, locator, firstOwner], { candidate: stale });
    await read(firstOwner, [firstOwner]);
    await read(newOwner, [firstOwner, locator, newOwner]);
    // Deletion retains the locator entry. Only its assigned owner proves the tombstone.
    await read(newOwner, [newOwner, locator, newOwner], { deleted: true });
    await read(newOwner, [locator, newOwner]);
    for (const { disk, expected } of objects.values()) {
      const actual = disk.exec("SELECT input FROM receipts ORDER BY rowid").toArray().map((row) => row.input);
      if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("range receipts differ from the requested effects");
    }
    // Both probes exercise runOnRange. Keep the stale-route witness first for
    // controls that remove the admission check from every owner.
    if (world.seed % 16 === 0) {
      await checkCreation(world, rt);
      await checkDispatch(world, rt, before);
      if (group) await checkStaticGroupRpc(world, rt, before, group, program);
    }
    world.count(epochOnly ? "range epoch change" : "range boundary change");
    return null;
  } catch (e) {
    return `routing: ${(e as Error).message}`;
  } finally {
    for (const { disk } of objects.values()) disk.close();
  }
}

// A private disk on the widest interval (at least a quarter of the space).
// Choose a remote child whose root hash would misleadingly place it here.
function checkStaticGroup(world: World, rt: RangeRuntime, entries: RangeEntry[]) {
  const bounds = entries.reduce((a, b) => a.hi - a.lo >= b.hi - b.lo ? a : b);
  const { lo, hi } = bounds;
  const random = world.random("static group").next;
  const micros = world.now * 1000;
  const token = (id: string) => stableHash(id) >>> 16;
  const local = (t: number) => lo <= t && t < hi;
  const choose = (draw: () => string, accept: (t: number) => boolean) => {
    for (let n = 0; n < 128; n++) {
      const id = draw();
      if (accept(token(id))) return id;
    }
    throw new Error("could not draw static group fixture");
  };
  const root = () => makeIdMicros("root", micros, random);
  const a = choose(root, local);
  const b = choose(root, t => local(t) && t !== token(a));
  const parent = choose(root, t => !local(t));
  const locator = [lo, hi - 1, lo + 1].find(t => t !== token(a) && t !== token(b))!;
  const remote = hi === END ? lo - 1 : hi;
  const item = choose(() => RangeIds.makeRangeChild("item", micros, random, locator), t => !local(t));
  const other = choose(() => RangeIds.makeRangeChild("item", micros, random, remote), local);
  const disk = new Disk();
  const driver = () => new rt.DoSqlDriver({ sql: disk, transactionSync: disk.transactionSync.bind(disk) });
  const write = (step: "create" | "attach") => {
    rt.writeGroup(driver(), world.now, [a, b, item], step, bounds);
    disk.flush();
  };
  const refused = (run: () => unknown, reason = "nonlocal id") => {
    try { run(); } catch (e) {
      if ((e as Error).message === "Static range refused " + reason) return true;
      throw e;
    }
    return false;
  };
  try {
    world.note(`static group ${JSON.stringify({ bounds, a, b, item, other, parent })}`);
    write("create");
    const probe = rt.probeGroup(driver(), world.now, bounds, [b, item, other, parent]);
    const check = (root: string) => {
      const row = disk.exec("SELECT _id, _token, root FROM items").one();
      const part = disk.exec("SELECT _id, _token FROM parts").one();
      const forwards = disk.exec("SELECT tbl, id, assigned, deleted FROM _ember_range_forwards ORDER BY tbl").toArray();
      world.note(`static group rows ${JSON.stringify({ row, part, forwards })}`);
      if (disk.exec("SELECT _id FROM roots").one()._id !== b || row._id !== item || row.root !== root ||
          row._token !== token(root) || part._token !== token(root) || RangeIds.initialLocator(String(part._id), "child") !== token(a) ||
          forwards.length !== (root === a ? 1 : 2) || forwards[0]?.tbl !== "items" || forwards[0].id !== item ||
          (root === b && (forwards[1]?.tbl !== "parts" || forwards[1].id !== part._id)) ||
          forwards.some(f => f.assigned !== token(root) || f.deleted !== 0))
        throw new Error("wrong static group or partial effect");
    };
    check(a);
    if (probe.read(item) !== a) throw new Error("local child did not resolve");
    if (!refused(() => probe.read(other))) throw new Error("remote child locator answered locally");
    for (const op of ["get", "insert", "patch", "parent"] as const) {
      const failed = refused(() => probe.attempt(op));
      disk.flush();
      world.note(`static group ${op} refused=${failed}`);
      check(a);
      if (!failed) throw new Error("remote group operation did not abort: " + op);
    }
    disk.exec("DELETE FROM _ember_range_forwards WHERE tbl = 'items'");
    if (!refused(() => probe.read(item), "child placement")) throw new Error("accepted contradictory child placement");
    disk.lose();
    disk.exec("UPDATE items SET _token = ?", remote);
    disk.exec("UPDATE _ember_range_forwards SET assigned = ? WHERE tbl = 'items'", remote);
    if (!refused(() => probe.read(item))) throw new Error("accepted remote child assignment");
    disk.lose();
    write("attach");
    check(b);
    world.count("range static group");
    return { bounds, a, b, item, parent, locator, remote };
  } finally {
    disk.close();
  }
}

function publishFixed(directory: Disk, { shard, generation, version, entries }: RangeMap, staticStamp: string) {
  const put = (key: string, row: unknown) =>
    directory.exec("INSERT OR REPLACE INTO _ember_rt_meta VALUES (?, ?)", key, JSON.stringify(row));
  put("range:head", { shard, generation, version, staticStamp });
  entries.forEach((row, i) => put("range:entry:" + String(i).padStart(5, "0"), row));
  directory.flush();
}

// The same orphan as the local engine probe, now behind four serving objects.
// Only the host knows which locator each request must use.
async function checkStaticGroupRpc(world: World, rt: RangeRuntime, entries: RangeEntry[],
  { bounds, a, b, item, parent, locator, remote }: ReturnType<typeof checkStaticGroup>, program: Program) {
  const head = { shard: "org:a", generation: 1, version: 1 };
  const map = { ...head, entries }, clock = () => world.now;
  const worker = rt.groupRpc(map, clock), peer = rt.groupRpc(map, clock);
  const boot = rt.rangeBoot(() => [peer]);
  const directory = new Disk(), dir = rt.rangeDirectoryName(head.shard);
  const name = (entry: RangeEntry) => rt.rangeOwnerName({ ...head, owner: entry.owner });
  const owners = new Map(entries.map(entry => [name(entry), new Disk()]));
  try {
    directory.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
    publishFixed(directory, map, peer.stamp);
    for (const entry of entries) {
      const sql = owners.get(name(entry))!;
      const db = new rt.DoSqlDriver({ sql, transactionSync: sql.transactionSync.bind(sql) });
      if (entry === bounds) rt.writeGroup(db, world.now, [a, b, item], "create", entry);
      else rt.groupEngine(db, world.now, "create", entry);
      sql.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
      sql.exec("INSERT INTO _ember_rt_meta VALUES ('range:binding', ?)",
        JSON.stringify({ ...head, ...entry, staticStamp: peer.stamp, state: "serving" }));
      rt.stageRangeOutcomes(db, world.now);
      sql.flush();
    }
    const disk = owners.get(name(bounds))!;
    let expected = locator;
    const client = worker.worker(target => ({
      publishedMap(version) {
        if (target !== dir) throw new Error("wrong group directory");
        return boot(localObject(dir, directory), rangeNamespace).publishedMap(version);
      },
      publishedCall(call) {
        const entry = entries.find(e => e.lo <= expected && expected < e.hi)!;
        world.note(`static group RPC ${target} token=${call.route.token} expected=${expected}`);
        if (target !== name(entry) || call.route.token !== expected) throw new Error("wrong fixed child locator");
        return boot(localObject(target, owners.get(target)!), rangeNamespace).publishedCall(call);
      },
    }));
    const request = { shard: head.shard, generation: head.generation, time: world.now };
    const query = (id: string, skip = false) => client.query({ ...request, fn: "items:parent",
      args: JSON.stringify({ id, skip }) }, "reader");
    const attach = (mid: string, root: string, skip = false) => client.mutation({ ...request, fn: "items:attach",
      args: JSON.stringify({ root, id: item, skip }), mid, clientId: "tab", seed: world.seed }, "writer");
    const refuse = async (call: Promise<unknown>, message: string, symptom: string) => {
      try { await call; } catch (e) {
        if ((e as Error).message === message) return;
        throw e;
      }
      throw new Error(symptom);
    };
    const random = world.random("static group RPC").next;
    for (const entry of entries) {
      expected = entry === bounds ? locator : entry.lo;
      const id = entry === bounds ? item : RangeIds.makeRangeChild("item", world.now * 1000, random, expected);
      const result = await query(id);
      if (!result.ok || result.value !== JSON.stringify(entry === bounds ? a : null) || owners.get(name(entry))!.dirty)
        throw new Error("wrong fixed child read");
    }
    expected = locator;
    try {
      await attach("remote", parent);
      throw new Error("attached to remote parent");
    } catch (e) {
      const error = e as { code?: string; message?: string; data?: { operation?: string } };
      if (error.message !== "Static range refused nonlocal id") throw e;
      if (error.code !== "RangeCoordinatorRequired" || error.data?.operation !== "nonlocal id")
        throw new Error("missing nonlocal mutation refusal");
    }
    disk.flush();
    const lost = await attach("local", b);
    disk.flush();
    const current = await query(item);
    const token = stableHash(b) >>> 16;
    const forwards = disk.exec("SELECT assigned, deleted FROM _ember_range_forwards").toArray();
    if (!lost.ok || lost.value !== JSON.stringify(a) || !current.ok || current.value !== JSON.stringify(b) ||
        disk.exec("SELECT _token FROM items").one()._token !== token || disk.exec("SELECT _token FROM parts").one()._token !== token ||
        forwards.length !== 2 || forwards.some(f => f.assigned !== token || f.deleted !== 0) || disk.dirty)
      throw new Error("wrong fixed reattachment");

    await checkRangeClient(world, program, client, disk, head.shard, item, parent);

    // A candidate checks each disk locally, including the one with a retained result.
    // The installation stamp and directory version alone cannot prove the epochs.
    const inspect = (candidate: typeof peer, entry?: RangeEntry, refusal?: string) => {
      const key = entry ? name(entry) : dir;
      const sql = entry ? owners.get(key)! : directory;
      const target = entry ? { shard: head.shard, generation: head.generation, owner: entry.owner } : head.shard;
      world.note(`fixed preflight ${key} expect=${refusal ?? "pass"}`);
      try {
        candidate.preflight(localObject(key, sql), rangeNamespace, target);
      } catch (e) {
        if (refusal && (e as Error).message === refusal) return;
        throw e;
      } finally {
        if (sql.dirty) throw new Error("fixed preflight wrote data");
      }
      if (refusal) throw new Error("fixed preflight missed stale " + (entry ? "owner" : "directory") + " epoch");
    };
    inspect(peer);
    for (const entry of entries) inspect(peer, entry);
    const changed = world.random("fixed preflight").pick(entries);
    const candidate = rt.groupRpc({ ...map, entries: entries.map(entry =>
      entry === changed ? { ...entry, epoch: entry.epoch + 1 } : entry) }, clock);
    if (candidate.stamp !== peer.stamp) throw new Error("epoch changed fixed installation stamp");
    inspect(candidate, undefined, "Stale fixed range directory");
    inspect(candidate, changed, "Wrong fixed range owner");
    world.count("range fixed preflight");

    // The inspector receives real booted peers. Track the expected physical
    // addresses from the host's disks independently of the candidate's targets.
    const stores = new Map([[dir, directory] as const, ...owners]);
    const addresses = new Map([...stores.keys()].map(key => [String(rangeNamespace.idFromName(key)), key]));
    const seen = new Set<string>();
    const sweep = (install: typeof peer, fault?: "swap" | "lose") => rt.inspectRangeDeployment([install], {
      ...rangeNamespace,
      get(id) {
        const key = addresses.get(String(id));
        if (!key || seen.has(key)) throw new Error("unexpected range inspection target");
        const actual = fault === "swap" && key === name(changed) ? name(entries.find(e => e !== changed)!) : key;
        return { async inspectRange() {
          world.note(`inspect range ${key} at ${actual}`);
          seen.add(key);
          const reply = await boot(localObject(actual, stores.get(actual)!), rangeNamespace).inspectRange();
          if (fault === "lose" && seen.size === stores.size) throw new Error("lost final inspection");
          return reply;
        } };
      },
    });
    await refuse(sweep(worker, "lose"), "lost final inspection", "accepted incomplete range inspection");
    seen.clear();
    if (await sweep(worker) !== stores.size || seen.size !== stores.size) throw new Error("incomplete range inspection");
    seen.clear();
    await refuse(sweep(worker, "swap"), "Wrong range inspection reply", "inspection accepted another owner");
    seen.clear();
    await refuse(sweep(candidate), "Wrong range inspection reply", "inspection accepted another epoch");
    if ([...stores.values()].some(sql => sql.dirty)) throw new Error("range inspection wrote data");
    world.count("range deployment inspection");

    // A retained outcome precedes placement. A new mid and a query must
    // prove placement even when their handlers would skip the child.
    const checkReplay = async () => {
      const replay = await attach("local", b).catch(error => {
        throw new Error("fixed child replay rejected: " + error.message);
      });
      if (!replay.ok || replay.value !== lost.value || disk.dirty) throw new Error("wrong fixed child replay");
    };
    const removed = disk.exec("DELETE FROM _ember_range_forwards WHERE tbl = 'items' AND id = ?", item);
    disk.flush();
    if (removed.rowsWritten !== 1 || disk.exec("SELECT _token FROM items WHERE _id = ?", item).one()._token !== token ||
        disk.exec("SELECT 1 FROM _ember_range_forwards WHERE tbl = 'items' AND id = ?", item).rowsRead !== 0)
      throw new Error("missing-forward fixture did not keep the reattached child alone");
    await checkReplay();
    await refuse(query(item, true), "Inconsistent initial child placement", "ignored fixed child proof on query");
    await refuse(attach("fresh", b, true), "Inconsistent initial child placement", "ignored fixed child proof on mutation");
    disk.exec("UPDATE items SET _token = ?", remote);
    disk.exec("INSERT INTO _ember_range_forwards VALUES ('items', ?, ?, 0)", item, remote);
    disk.flush();
    await checkReplay();
    await refuse(query(item, true), "Nonlocal child placement", "accepted remote fixed child forward");
    await refuse(attach("remote-proof", b, true), "Nonlocal child placement", "accepted remote fixed child mutation");
    world.count("range static group RPC");
  } finally {
    directory.close();
    for (const disk of owners.values()) disk.close();
  }
}

function checkSparseCut(world: World, { observeRange, rangeProposals }: RangeRuntime["signals"], table: RangeTable) {
  const { shard, generation, version, entries } = table.map;
  const entry = entries.reduce((a, b) => a.hi - a.lo >= b.hi - b.lo ? a : b);
  const { lo, hi, owner } = entry;
  const r = world.random("range sparse cut");
  // One edge token weighs exactly as much as the other two together. Alternate
  // that edge independently of which outer third holds the interior token.
  const distance = 3 + r.int(Math.floor((hi - lo) / 3) - 3);
  const token = world.seed % 4 < 2 ? hi - distance : lo + distance;
  const heavy = world.seed % 2 === 0 ? hi - 1 : lo;
  const a = 1000 + r.int(1000), b = 1000 + r.int(1000);
  const weights = [[heavy, a], [token, b], [r.int(hi - lo) + lo, 0], [heavy === lo ? hi - 1 : lo, a], [heavy, b]] as const;
  const sample = observeRange(undefined, { shard, generation, version, ...entry,
    minute: 0, subscribers: 2 * (a + b), bytes: 1, commits: 0, ceiling: null });
  const plans = rangeProposals(table, 0, new Map([[owner, sample]]), () => weights);
  world.note(`range sparse cut ${JSON.stringify({ entry, weights, plans })}`);
  const p = plans[0];
  if (plans.length !== 1 || p?.kind !== "split" || p.signal !== "subscribers" || p.entry.owner !== owner)
    throw new Error("missing sparse split");
  const balanced = (cut: number) => Number.isInteger(cut) && lo < cut && cut < hi &&
    weights.reduce((sum, [t, w]) => sum + (t < cut ? w : 0), 0) === a + b;
  if (!balanced(p.cut)) throw new Error("sparse cut changed weighted sides");
  // The heavy edge must stand apart from the interior token. Its side can span
  // at most their distance. The narrower side also cannot exceed half the owner.
  const best = Math.min(Math.abs(heavy - token), Math.floor((hi - lo) / 2));
  if (Math.min(p.cut - lo, hi - p.cut) !== best) throw new Error("sparse cut missed a better boundary");
  // Only lo + best and hi - best attain that width. Prefer the latter if legal.
  if (p.cut < hi - best && balanced(hi - best)) throw new Error("sparse cut chose the smaller tied boundary");
  world.count("range sparse cut");
}

// Compare the incremental decision with the original minutes, without reading its counters.
function checkSignals(world: World, signals: RangeRuntime["signals"], entries: RangeEntry[]) {
  const { observeRange, rangeProposals } = signals;
  const stamp = { shard, generation: 1, version: 1 };
  const table = new RangeTable(shard, { ...stamp, entries });
  const r = world.random("range signals");
  const entry = r.pick(entries.filter((e) => e.hi - e.lo > 1));
  const history = new Map<number, RangeHistory>();
  const minutes: (number | null)[] = [];
  const load = { ...stamp, ...entry, bytes: 1, subscribers: 0, ceiling: 1000 };
  const cut = entry.lo + 1 + r.int(entry.hi - entry.lo - 1);
  for (let minute = 0; minute < 8; minute++) {
    const commits = world.seed % 4 === 0 ? 601 : r.pick([null, 600, 601, 750, 990]);
    minutes.push(commits);
    if (commits !== null) history.set(entry.owner, observeRange(history.get(entry.owner), { ...load, minute, commits }));
    const expected = minute >= 4 && minutes.slice(-5).every((n) => n !== null && n > 600);
    const plans = rangeProposals(table, minute, history, () => [[cut - 1, 1], [cut, 1]]);
    const p = plans[0];
    world.note(`range signal ${entry.owner} ${minute} commits=${commits} cut=${cut} ${JSON.stringify(plans)}`);
    if (!expected && plans.length) throw new Error("premature rate split");
    if (expected && (plans.length !== 1 || p?.kind !== "split" || p.signal !== "commits" || p.entry.owner !== entry.owner || p.cut !== cut))
      throw new Error("missing or wrong rate split");
  }
  world.count("range rate history");
  checkSparseCut(world, signals, table);

  if (world.seed % 128 !== 0) return;
  history.clear();
  const left = r.int(3);
  const pair = entries.slice(left, left + 2);
  const gap = world.seed % 256 === 0 ? -1 : r.int(1439);
  for (let minute = 0; minute < 1440; minute++) {
    for (const e of pair) {
      if (minute === gap && e === pair[1]) continue;
      history.set(e.owner, observeRange(history.get(e.owner), { ...load, ...e, minute, commits: 0 }));
    }
    if (minute < 1438) continue;
    const plans = rangeProposals(table, minute, history, () => []);
    const p = plans[0];
    world.note(`range cold ${left} ${minute} gap=${gap} ${JSON.stringify(plans)}`);
    if (minute < 1439 || gap !== -1) {
      if (plans.length) throw new Error("premature cold merge");
    } else if (plans.length !== 1 || p?.kind !== "merge" || p.left.owner !== pair[0]!.owner || p.right.owner !== pair[1]!.owner)
      throw new Error("missing or wrong cold merge");
  }
  world.count(gap === -1 ? "range cold pair" : "range cold gap");
}

// The host owns the effect counter and the expected lookup key. Reopen the
// driver on every delivery. A returned value cannot get out before flush.
function checkRetry(world: World, rt: RangeRuntime, disk: Disk, name: string, route: RangeRoute, id: string) {
  disk.exec("CREATE TABLE effects (answer TEXT NOT NULL) STRICT");
  const driver = () => new rt.DoSqlDriver({ sql: disk, transactionSync: disk.transactionSync.bind(disk) });
  const week = 7 * 86_400_000;
  rt.stageRangeOutcomes(driver(), 0);
  disk.flush();
  const request = { shard, identity: "a", clientId: "tab", mid: JSON.stringify(world.seed), token: route.token };
  const key = JSON.stringify([shard, 1, "a", "tab", request.mid]);
  const miss = { key, token: route.token, result: null };
  const answer = JSON.stringify({ value: id, version: world.seed + 7 });
  const prior = world.seed % 32 ? "fresh" : miss;
  let checks = 0, runs = 0;
  const deliver = (history: RangePrior, local: boolean, who = request) => {
    const db = driver();
    const placement = rt.locate({ target: id }, who);
    if (!placement.ok || placement.token !== route.token) throw new Error("rerouted range retry");
    const reply = rt.directRangeMutation(db, name, route, who, history, {
      local() { checks++; return local; },
      apply() {
        if (++runs > 2) throw new Error("duplicate range effect");
        db.exec("INSERT INTO effects VALUES (?)", answer);
        return answer;
      },
    }, () => week - 1);
    if (!reply.ok) throw new Error("refused admitted range");
    return reply.value;
  };
  // Same row, distinct restored call. A frozen answer cannot become a miss.
  const restored = { ...request, mid: JSON.stringify("old") };
  const frozen = { key: JSON.stringify([shard, 1, "a", "tab", restored.mid]), token: route.token, result: "old" };
  if (deliver(null, true, restored) !== null || disk.dirty) throw new Error("unavailable history executed");
  if (deliver(frozen, false, restored) !== "old" || disk.dirty || checks) throw new Error("missed frozen result");
  if (deliver(prior, false) !== null || disk.dirty) throw new Error("nonlocal mutation executed");
  deliver(prior, true);
  disk.lose();
  if (disk.exec("SELECT * FROM effects").toArray().length || disk.exec("SELECT * FROM _ember_range_results_1").toArray().length)
    throw new Error("unflushed decision survived");
  const lost = deliver(prior, true);
  disk.flush(); // Only the oracle sees this reply. The client retries.
  if (lost !== answer) throw new Error("wrong first range answer");
  const row = disk.exec("SELECT * FROM _ember_range_results_1").toArray();
  if (row.length !== 1 || row[0]?.k !== key || row[0].token !== route.token || row[0].result !== answer)
    throw new Error("missing durable range outcome");
  const before = checks;
  for (const local of [true, false]) {
    const replay = deliver(prior, local);
    if (checks !== before) throw new Error("consulted placement before replay");
    if (replay !== lost || disk.dirty) throw new Error("wrong range retry");
  }
  if (runs !== 2 || disk.exec("SELECT answer FROM effects").one().answer !== answer) throw new Error("wrong durable range effect");
  world.count("range mutation replay");

  // Use an independent clock and count committed effects on the host, including
  // a lost turn and a lost reply at each kind of table rotation.
  const attempt = (now: number, mid: string, next: string | null) => {
    const db = driver();
    const history = prior === "fresh" ? prior : { ...miss, key: JSON.stringify([shard, 1, "a", "tab", mid]) };
    const reply = rt.directRangeMutation(db, name, route, { ...request, mid }, history, {
      local: () => next !== null,
      apply() {
        if (next === null) throw new Error("reapplied retained mutation");
        db.exec("INSERT INTO effects VALUES (?)", next);
        return next;
      },
    }, () => now);
    if (!reply.ok) throw new Error("refused rollover route");
    return reply.value;
  };
  const durable = (first: number, answers: string[]) => {
    const tables = disk.exec("SELECT name FROM sqlite_master WHERE name GLOB '_ember_range_results_*'").toArray();
    const names = tables.map(row => row.name);
    if (names.length !== 2 || ![first, first + 1].every(n => names.includes("_ember_range_results_" + n)))
      throw new Error("incomplete range outcome pair");
    const effects = disk.exec("SELECT answer FROM effects ORDER BY rowid").toArray().map(row => row.answer);
    if (JSON.stringify(effects) !== JSON.stringify(answers)) throw new Error("wrong rollover effects");
  };
  const second = JSON.stringify("second");
  if (attempt(week, request.mid, null) !== answer || disk.dirty) throw new Error("premature range expiry");
  if (attempt(week, second, "2") !== "2") throw new Error("wrong second answer");
  disk.lose();
  durable(0, [answer]);
  if (attempt(week, second, "2") !== "2") throw new Error("wrong second retry");
  disk.flush();
  durable(1, [answer, "2"]);
  if (attempt(week, second, null) !== "2" || attempt(2 * week - 1, request.mid, null) !== answer || disk.dirty)
    throw new Error("lost retained answer");
  if (attempt(2 * week, request.mid, "3") !== "3") throw new Error("stale range outcome");
  disk.flush();
  durable(2, [answer, "2", "3"]);
  if (attempt(2 * week, second, null) !== "2" || disk.dirty) throw new Error("lost predecessor");
  const idle = 5 + world.random("range retention").int(24);
  world.note(`range retention idle until week ${idle}`);
  if (attempt(idle * week, second, "4") !== "4") throw new Error("stale idle answer");
  disk.lose();
  durable(2, [answer, "2", "3"]);
  if (attempt(idle * week, second, "4") !== "4") throw new Error("wrong idle retry");
  disk.flush();
  durable(idle, [answer, "2", "3", "4"]);
  if (attempt(idle * week, second, null) !== "4" || disk.dirty) throw new Error("lost idle answer");
  world.count("range outcome rollover");
}

// After a committed patch and an epoch change, read the same root with a
// stale map and then a warm one. Each attempt opens a new owner driver.
async function checkRootQuery(world: World, rt: RangeRuntime, disk: Disk, driver: () => SqlDriver,
  name: string, entries: RangeEntry[], current: RangeEntry, token: number, op: Query) {
  const { shard, generation, args, time } = op;
  const subject = "reader:" + world.seed;
  let loads = 0, sends = 0;
  const router = new rt.RangeRouter(async () => ({ shard, generation, version: ++loads,
    entries: loads === 1 ? entries : entries.map(e => e.owner === current.owner ? current : e) }), () => world.now);
  const send = async (target: string, route: RangeRoute, request: QueryRequest) => {
    sends++;
    if (target !== name || route.token !== token || request.args !== args || request.time !== time)
      throw new Error("changed root query");
    const receive = (ask: RangeRoute, actor: string) => rt.queryOwner.receive(driver(), name, ask, request, { subject: actor });
    if (sends === 2) {
      const reject = (ask: RangeRoute, actor: string, what: string) => {
        try { receive(ask, actor); } catch (error) {
          if (error instanceof Error && error.message === "Mismatched range query") return;
          throw error;
        }
        throw new Error("accepted wrong query " + what);
      };
      reject(route, "other", "identity");
      if (current.hi - current.lo > 1)
        reject({ ...route, token: token === current.lo ? token + 1 : token - 1 }, subject, "token");
    }
    const answer = receive(route, subject);
    if (disk.dirty || (sends === 1 && (answer.ok || answer.code !== "WrongRange")))
      throw new Error("wrong query admission");
    return answer;
  };
  for (const expected of [2, 3]) {
    const input = { shard, generation, args, time, fn: "roots:get" };
    const result = rt.queryWorker.dispatch(router, input, { subject }, send);
    input.time++;
    const answer = await result;
    if (!answer.ok || answer.value !== JSON.stringify({ n: 2, time, subject }) || loads !== 2 || sends !== expected)
      throw new Error("wrong routed query");
  }
  world.count("range root query");
}

// Same physical disk and result history as the callback probe. Install the
// registered handler independently at each end and retry through a stale map.
async function checkFixedWriter(world: World, rt: RangeRuntime, disk: Disk, driver: () => SqlDriver,
  map: RangeMap, current: RangeEntry, token: number, original: Invocation, value: () => unknown) {
  const clock = () => world.now;
  const { shard, generation } = map;
  const updated = { shard, generation, version: 2, entries: map.entries.map(e => e.owner === current.owner ? current : e) };
  const sender = rt.fixed(map, clock).writer, owner = rt.fixed(updated, clock).writer;
  const actor = { subject: original.identity, claims: { rev: 1 } };
  const { fn, args, clientId, seed, time } = original;
  const op = { shard, generation, fn, args, clientId, seed, time, mid: "fixed:" + original.mid };
  let loads = 0, sends = 0;
  const router = new rt.RangeRouter(async () => ++loads === 1 ? map : updated, clock);
  const run = (from: RootWriter, to: RootWriter) => from.dispatch(router, op, actor, async (name, route, request) => {
    sends++;
    if (route.owner !== current.owner || route.token !== token || name !== rt.rangeOwnerName({ shard, generation, owner: current.owner }))
      throw new Error("wrong registered patch destination");
    const answer = to.receive(driver(), name, route, request, actor);
    if (sends === 1 && (answer.ok || answer.code !== "WrongRange" || disk.dirty))
      throw new Error("wrong registered patch refusal");
    return answer;
  });
  const pending = await run(sender, owner);
  if (!pending.ok || pending.value !== "3" || !disk.dirty || value() !== 3) throw new Error("missing registered patch");
  disk.lose();
  if (value() !== 2) throw new Error("unflushed registered patch survived");
  const committed = await run(sender, owner);
  disk.flush();
  const replay = await run(sender, owner);
  if (!committed.ok || committed.value !== "3" || !replay.ok || replay.value !== committed.value ||
      value() !== 3 || disk.dirty || loads !== 2 || sends !== 4) throw new Error("wrong registered patch replay");

  // Same token, same owner. Change two other owners at both peers and
  // prove the on-disk stamp is checked even on a dedup hit.
  const drift = updated.entries.map(e => ({ ...e }));
  const [a, b] = drift.filter(e => e.owner !== current.owner);
  [a!.owner, b!.owner] = [b!.owner, a!.owner];
  const changed = rt.fixed({ ...updated, entries: drift }, clock).writer;
  try {
    await run(changed, changed);
    throw new Error("replayed under changed fixed installation");
  } catch (e) {
    if ((e as Error).message !== "Wrong fixed range installation") throw e;
  }
  const selected = drift.find(e => e.owner === current.owner)!;
  [selected.owner, a!.owner] = [a!.owner, selected.owner];
  const misplaced = rt.fixed({ ...updated, entries: drift }, clock).writer;
  try {
    await misplaced.dispatch(router, op, actor, async () => { throw new Error("sent to changed fixed owner"); });
    throw new Error("accepted changed fixed owner");
  } catch (e) {
    if ((e as Error).message !== "Changed fixed range route") throw e;
  }
  if (value() !== 3 || disk.dirty) throw new Error("changed fixed installation wrote data");
  world.count("range registered patch");
  await checkFixedRpc(world, rt, disk, map, updated, current, original, value);
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

// The first tenant just committed the same mutation id and has n=4.
// The second starts at n=1 on a different generation with the same document id.
async function checkFixedTenants(world: World, rt: RangeRuntime, map: RangeMap, selected: RangeEntry,
  first: Disk, directory: Disk, op: Invocation) {
  const second = new Disk(), otherDirectory = new Disk();
  try {
    const clock = () => world.now;
    const other = { ...map, shard: "org:b", generation: 7,
      entries: map.entries.map(e => ({ ...e, owner: e.owner + 100 })) };
    const { identity, args, ...write } = op;
    const { id } = JSON.parse(args);
    const b = rt.fixedRpc(other, clock);
    const transport = rt.fixedRpc([map, other], clock);
    const roles = transport.installations();
    const expected = [map, other].flatMap(m => [rt.rangeDirectoryName(m.shard),
      ...m.entries.map(e => rt.rangeOwnerName({ ...m, owner: e.owner }))]);
    const actual = roles.flatMap(role => [...role.targets()].map(target =>
      typeof target === "string" ? rt.rangeDirectoryName(target) : rt.rangeOwnerName(target)));
    if (roles.length !== 2 || JSON.stringify(actual) !== JSON.stringify(expected))
      throw new Error("incomplete fixed tenant inventory");
    const boot = rt.rangeBoot(transport.installations);
    const name = rt.rangeOwnerName({ ...map, owner: selected.owner });
    const entry = other.entries.find(e => e.lo === selected.lo)!;
    const owner = rt.rangeOwnerName({ ...other, owner: entry.owner });
    const driver = new rt.DoSqlDriver({ sql: second, transactionSync: second.transactionSync.bind(second) });
    rt.writeRoot(driver, world.now, id, 1, { ...entry, draws: 8 }, "b");
    for (const disk of [second, otherDirectory])
      disk.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
    second.exec("INSERT INTO _ember_rt_meta VALUES ('range:binding', ?)", JSON.stringify({
      shard: other.shard, generation: other.generation, ...entry, state: "serving", staticStamp: b.stamp }));
    rt.stageRangeOutcomes(driver, world.now);
    second.flush();
    publishFixed(otherDirectory, other, b.stamp);
    const dirA = rt.rangeDirectoryName(map.shard), dirB = rt.rangeDirectoryName(other.shard);
    const stores = new Map([[dirA, directory], [dirB, otherDirectory],
      [name, first], [owner, second]]);
    // Count actual peer methods even when a stub is reused or Worker metrics miss a send.
    const traffic = new Map<string, string[]>();
    const client = transport.worker(target => {
      const disk = stores.get(target);
      if (!disk) throw new Error("unexpected fixed tenant target");
      const peer = boot(localObject(target, disk), rangeNamespace);
      const calls = traffic.get(target) ?? [];
      traffic.set(target, calls);
      return {
        publishedMap(expected) {
          calls.push("map");
          return peer.publishedMap(expected);
        },
        publishedCall(call) {
          calls.push(call.kind);
          return peer.publishedCall(call);
        },
      };
    });
    const read = async (shard: string, n: number) => {
      const reply = await client.fetch(new Request("https://app.test/api/query", { method: "POST",
        headers: { authorization: "Bearer reader" }, body: JSON.stringify({ shard, fn: "roots:get", args: { id } }),
      }), {}, { waitUntil() { throw new Error("unexpected background work"); } });
      if (!reply.ok || (await reply.json()).value?.n !== n) throw new Error("wrong fixed tenant read");
    };
    await Promise.all([read(map.shard, 4), read(other.shard, 1)]);
    const request = { ...write, args, shard: other.shard, generation: other.generation };
    const patch = async (input: typeof request, expected: number) => {
      const reply = await client.mutation(input, identity);
      if (!reply.ok || reply.value !== String(expected)) throw new Error("wrong fixed tenant replay");
    };
    await patch(request, 2);
    if (!second.dirty) throw new Error("missing second tenant patch");
    second.flush();
    await patch({ ...write, args }, 4);
    await patch(request, 2);
    await Promise.all([read(other.shard, 2), read(map.shard, 4)]);
    const { query, mutation } = client.metrics();
    if (traffic.get(dirA)?.join() !== "map" || traffic.get(dirB)?.join() !== "map" ||
        traffic.get(name)?.join() !== "query,mutation,query" || traffic.get(owner)?.join() !== "query,mutation,mutation,query")
      throw new Error("wrong fixed tenant deliveries");
    if (query.loads !== 2 || query.ownerCalls !== 4 || query.hits !== 2 || mutation.ownerCalls !== 3 ||
        mutation.hits !== 3 || [...stores.values()].some(d => d.dirty) ||
        first.exec("SELECT n FROM roots WHERE _id = ?", id).one().n !== 4 ||
        second.exec("SELECT n FROM roots WHERE _id = ?", id).one().n !== 2)
      throw new Error("wrong fixed tenant effects or traffic");
    world.count("range fixed tenants");
  } finally { second.close(); otherDirectory.close(); }
}

async function checkFixedRpc(world: World, rt: RangeRuntime, disk: Disk,
  map: RangeMap, updated: RangeMap, current: RangeEntry, original: Invocation, value: () => unknown) {
  const directory = new Disk();
  const { shard, generation, fn, args, clientId, seed, time, identity } = original;
  const read = { shard, generation, fn: "roots:get", time, args };
  const write = { shard, generation, fn, args, time, clientId, seed, mid: "rpc:" + original.mid };
  const dir = rt.rangeDirectoryName(shard), name = rt.rangeOwnerName({ shard, generation, owner: current.owner });
  const clock = () => world.now;
  const worker = rt.fixedRpc(map, clock), peer = rt.fixedRpc(updated, clock);
  try {
    // Each delivery opens a new peer. A cold id need not carry its name.
    const boot = rt.rangeBoot(() => [peer]);
    function reopen(key: string, sql: Disk, actual?: string) {
      return boot(localObject(key, sql, actual), rangeNamespace);
    }
    directory.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
    const publish = (input: RangeMap, staticStamp = peer.stamp) => publishFixed(directory, input, staticStamp);
    let loads = 0, attempts = 0;
    let race: { old: number; fail: boolean; refusal: Promise<void>; map: Promise<void>; path: string[] } | undefined;
    // Expose the current epoch only after the old route is refused.
    const client = worker.worker(target => ({
      async publishedMap(expected) {
        if (target !== dir) throw new Error("wrong fixed directory");
        loads++;
        const snapshot = await reopen(dir, directory).publishedMap(expected);
        if (race) {
          race.path.push("map" + snapshot.version);
          if (snapshot.version === race.old + 1) await race.map;
          if (snapshot.version === race.old + 2 && race.fail) throw new Error("lost newer map");
        }
        return snapshot;
      },
      async publishedCall(delivery) {
        if (target !== name) throw new Error("wrong fixed RPC owner");
        const { route, credential } = delivery;
        if (race) race.path.push(credential + route.version);
        const reply = await reopen(name, disk).publishedCall(delivery);
        if (++attempts === 1) {
          if (reply.ok || disk.dirty) throw new Error("missing fixed RPC refusal");
          publish(updated);
        }
        if (race) {
          if (route.version !== route.epoch) throw new Error("wrong refresh epoch");
          if (route.version === race.old) {
            if (reply.ok || reply.code !== "WrongRange" || disk.dirty) throw new Error("wrong concurrent refusal");
            if (credential === "writer") await race.refusal;
          }
        }
        return reply;
      },
    }));
    const reject = async (message: string, symptom: string) => {
      try { await client.query(read, identity); } catch (error) {
        if ((error as Error).message === message) return;
        throw error;
      }
      throw new Error(symptom);
    };
    publish(map, "other");
    await reject("Wrong fixed directory installation", "read under wrong directory stamp");
    const other = map.entries.find(e => e.owner !== current.owner)!;
    publish({ ...map, entries: map.entries.map(e => e === other ? { ...e, owner: 999 } : e) });
    await reject("Changed fixed range directory", "cached other fixed owner");
    if (Number(attempts) || directory.dirty) throw new Error("bad fixed map sent a call");

    publish(map);
    const first = await client.query(read, identity);
    if (!first.ok || first.value !== JSON.stringify({ n: 3, time, subject: identity }) || disk.dirty)
      throw new Error("wrong fixed RPC read");
    const changed = await client.mutation(write, identity);
    disk.flush();
    const replay = await client.mutation(write, identity);
    const counts = client.metrics();
    if (!changed.ok || !replay.ok || changed.value !== "4" || replay.value !== "4" || value() !== 4 ||
        loads !== 4 || attempts !== 4 || counts.query.refreshes !== 1 || counts.query.ownerCalls !== 2 ||
        counts.mutation.hits !== 2 || counts.mutation.ownerCalls !== 2 || disk.dirty || directory.dirty)
      throw new Error("wrong fixed RPC replay");

    await checkFixedTenants(world, rt, updated, current, disk, directory, { ...write, identity });

    // Start on the warm map. The owner refuses both calls for the same
    // epoch. The writer learns of its refusal only after the reader's map
    // has been read. A new epoch is already serving by then.
    const renew = (version: number) => {
      const next = { ...current, epoch: version };
      disk.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = 'range:binding'",
        JSON.stringify({ shard, generation, ...next, state: "serving", staticStamp: peer.stamp }));
      disk.flush();
      publish({ ...updated, version, entries: updated.entries.map(e => e.owner === next.owner ? next : e) });
      return next;
    };
    let serving = current;
    for (const fail of [false, true]) {
      const old = serving.epoch, latest = old + 2;
      const refusal = gate(), held = gate(), path: string[] = [];
      const before = client.metrics();
      renew(old + 1);
      race = { old, fail, refusal: refusal.wait, map: held.wait, path };
      const patch = { ...write, mid: "overlap:" + old };
      const pending = Promise.allSettled([client.query(read, "reader"), client.mutation(patch, "writer")]);
      // Drain only runnable microtasks. Always release both gates, even
      // when a planted fault skips the second load or a caller fails.
      try {
        await settled();
        if (path.slice(0, 2).sort().join() !== `reader${old},writer${old}` || path.slice(2).join() !== "map" + (old + 1))
          throw new Error("missing concurrent map read");
        serving = renew(latest);
        refusal.release();
        await settled();
        if (path[3] !== "map" + latest) throw new Error("joined an already dispatched refresh");
        if (!fail) {
          if (path[4] !== "writer" + latest || !disk.dirty || value() !== 5)
            throw new Error("missing concurrent patch before late reply");
          disk.flush();
        }
      } finally {
        refusal.release();
        held.release();
        await settled();
        race = undefined;
        world.note("range refresh " + path.join(" "));
      }
      // The transport has no other events. A stranded waiter is a failure.
      const replies = await Promise.race([pending, Promise.resolve(null)]);
      if (!replies) throw new Error("stranded concurrent refresh");
      const [query, mutation] = replies;
      if (fail) {
        if (path.length !== 4) throw new Error("retried after the newer map failed");
        if (query.status !== "rejected" || query.reason?.message !== "Range map fill superseded" ||
            mutation.status !== "rejected" || mutation.reason?.message !== "lost newer map")
          throw new Error("wrong concurrent refresh failure");
      } else {
        if (path.slice(4).join() !== `writer${latest},reader${latest}`) throw new Error("retried on a superseded map");
        if (query.status !== "fulfilled" || !query.value.ok || query.value.value !== JSON.stringify({ n: 5, time, subject: "reader" }) ||
            mutation.status !== "fulfilled" || !mutation.value.ok || mutation.value.value !== "5")
          throw new Error("wrong concurrent refresh answers");
      }
      const after = client.metrics();
      for (const kind of ["query", "mutation"] as const) {
        const a = before[kind], b = after[kind];
        if (b.calls !== a.calls + 1 || b.loads !== a.loads || b.joins !== a.joins || b.hits !== a.hits ||
            b.refreshes !== a.refreshes + 1 || b.refreshLoads !== a.refreshLoads + 1 ||
            b.ownerCalls !== a.ownerCalls + (fail ? 1 : 2)) throw new Error("wrong concurrent refresh counters");
      }
      if (value() !== 5 || disk.dirty || directory.dirty) throw new Error("wrong concurrent refresh effects");
    }
    // A failed refresh must leave a cold cache. Refill before the warm stamp check.
    const priorLoads = loads, priorAttempts = attempts;
    const recovered = await client.query(read, identity);
    if (!recovered.ok || recovered.value !== JSON.stringify({ n: 5, time, subject: identity }) ||
        loads !== priorLoads + 1 || attempts !== priorAttempts + 1 || disk.dirty || directory.dirty)
      throw new Error("wrong recovery after failed refresh");
    world.count("range refresh race");
    disk.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = 'range:binding'",
      JSON.stringify({ shard, generation, ...serving, state: "serving", staticStamp: "other" }));
    disk.flush();
    await reject("Wrong fixed range installation", "queried under wrong fixed owner stamp");
    function rejectBoot(open: () => Peer, expected: string, fault: string) {
      try { open(); } catch (e) {
        if ((e as Error).message.startsWith(expected)) return;
        throw e;
      }
      throw new Error(fault);
    }
    rejectBoot(() => reopen(name, disk, dir), "Wrong range object identity", "accepted conflicting range name");
    rejectBoot(() => reopen("unknown", disk), "Unconfigured range object", "accepted unknown range object");
    // Save the interrupted turn marker without violating SQLite's deferred key.
    disk.exec("INSERT INTO _ember_never(id) VALUES (1)");
    disk.exec("UPDATE _ember_guard SET open = 1 WHERE one = 1");
    disk.flush();
    rejectBoot(() => reopen(name, disk), "A transaction of this shard was saved halfway", "ignored range boot guard");
    if (disk.dirty || disk.exec("SELECT open FROM _ember_guard WHERE one = 1").one().open !== 1)
      throw new Error("changed interrupted range guard");
    world.count("range fixed RPC");
  } finally { directory.close(); }
}

// One real root on a seeded interval. The host owns the map, disk decisions,
// expected token and patch count. Each delivery reopens the storage driver.
async function checkDispatch(world: World, rt: RangeRuntime, entries: RangeEntry[]) {
  const disk = new Disk();
  const driver = () => new rt.DoSqlDriver({ sql: disk, transactionSync: disk.transactionSync.bind(disk) });
  const id = makeIdMicros("root", world.now * 1000, world.random("routed patch").next);
  const token = stableHash(id) >>> 16;
  const entry = entries.find(e => e.lo <= token && token < e.hi)!;
  const head = { shard: "org:a", generation: 1, version: 1 };
  const name = rt.rangeOwnerName({ ...head, ...entry });
  const route = { ...head, ...entry, token };
  const original = { shard: head.shard, generation: 1, fn: "roots:increment", args: JSON.stringify({ id }),
    mid: String(world.seed), identity: "a", clientId: "tab", time: world.now, seed: world.seed };
  const deliver = (ask: RangeRoute, request: Invocation, local = true) => {
    const db = driver();
    return rt.patchDispatch.receive(db, name, ask, request, "fresh", {
      local: () => local,
      apply: (args, op) => rt.patchRoot(db, op.time, args, entry.lo, entry.hi),
    }, () => world.now);
  };
  try {
    const map = { ...head, entries };
    const staticStamp = rt.fixed(map, () => world.now).stamp;
    rt.writeRoot(driver(), world.now, id, 1, { ...entry, draws: 8 });
    disk.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
    disk.exec("INSERT INTO _ember_rt_meta VALUES ('range:binding', ?)", JSON.stringify({ ...head, ...entry, staticStamp, state: "serving" }));
    rt.stageRangeOutcomes(driver(), world.now);
    disk.flush();
    const generation = deliver(route, { ...original, generation: 2 });
    if (!generation.ok || generation.value !== null || disk.dirty) throw new Error("accepted wrong patch generation");
    if (entry.hi - entry.lo > 1) {
      const wrong = deliver({ ...route, token: token === entry.lo ? token + 1 : token - 1 }, original);
      if (!wrong.ok || wrong.value !== null || disk.dirty) throw new Error("accepted wrong patch token");
    }
    let maps = 0, calls = 0;
    const router = new rt.RangeRouter(async () => { maps++; return { ...head, entries }; }, () => world.now);
    const dispatch = (local: boolean) => {
      const input = { ...original };
      const result = rt.patchDispatch.dispatch(router, input, async (target, ask, request) => {
        calls++;
        if (target !== name || ask.token !== token || JSON.stringify(request) !== JSON.stringify(original))
          throw new Error("changed range invocation");
        return deliver(ask, request, local);
      });
      input.mid = "changed";
      return result;
    };
    const value = () => disk.exec("SELECT n FROM roots WHERE _id = ?", id).one().n;
    world.note(`range patch ${id} token=${token} owner=${entry.owner}`);
    const pending = await dispatch(true);
    if (!pending.ok || pending.value !== "2" || !disk.dirty) throw new Error("missing pending patch");
    disk.lose();
    if (value() !== 1) throw new Error("unflushed patch survived");
    const lost = await dispatch(true);
    disk.flush();
    if (!lost.ok || lost.value !== "2" || value() !== 2) throw new Error("missing committed patch");
    const replay = await dispatch(false);
    if (!replay.ok || replay.value !== lost.value || disk.dirty || value() !== 2 || maps !== 1 || calls !== 3)
      throw new Error("wrong routed patch replay");
    world.count("range patch replay");

    // The host supplies an independent history and an old activation's delayed
    // miss. No call on this path can change the already committed patch.
    const pin = { shard: head.shard, generation: 1, activation: "00000000-0000-4000-8000-000000000001",
      sealer: "00000000-0000-4000-8000-000000000003",
      epoch: "00000000-0000-4000-8000-000000000002", schema: "b".repeat(64), version: 8, dedup: 1, previous: false, ringRows: 1 };
    const marker = (id: string) => JSON.stringify(["freeze-v2", head.shard, 1, id, pin.sealer, pin.schema, pin.epoch, 8, 1, false, 1]);
    const worker = rt.patchActivation(pin), receiver = rt.patchActivation({ ...pin });
    const old = { ...original, mid: JSON.stringify("old:" + world.seed) };
    const bytes = JSON.stringify({ ok: true, value: world.seed, version: 7 });
    const hit = { marker: marker(pin.activation), key: JSON.stringify([head.shard, 1, "a", "tab", old.mid]), token, result: bytes };
    const foreign = { ...hit, marker: marker(pin.epoch), result: null };
    const unexpected = (): never => { throw new Error("unexpected upgrade effect"); };
    const receive = (ask: RangeRoute, request: Invocation, reply: FrozenReply | "fresh" | null, owner = receiver) =>
      owner.receive(driver(), name, ask, request, reply, { local: unexpected, apply: unexpected }, () => world.now);
    for (const reply of [foreign, null]) {
      const blocked = await worker.dispatch(router, old, async () => {
        throw new Error("forwarded foreign miss");
      }, async () => reply);
      if (!blocked.ok || blocked.value !== null) throw new Error("accepted foreign lookup");
    }
    for (const reply of [foreign, "fresh", null, { ...hit, token: token ^ 1 }] as const) {
      const answer = receive(route, old, reply);
      if (!answer.ok || answer.value !== null || disk.dirty) throw new Error("trusted unbound reply");
    }
    const current = { ...entry, epoch: entry.epoch + 1 };
    disk.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = 'range:binding'",
      JSON.stringify({ ...head, version: 2, ...current, staticStamp, state: "serving" }));
    disk.flush();
    // A refreshed route can also reach an owner with a different trusted pin.
    // Even an authentic miss from the first activation must stop there.
    const replacement = rt.patchActivation({ ...pin, activation: pin.epoch });
    for (const changed of [false, true]) {
      let lookups = 0, deliveries = 0, loads = 0;
      const stale = new rt.RangeRouter(async () => ({ ...head, version: ++loads,
        entries: loads === 1 ? entries : entries.map(e => e.owner === entry.owner ? current : e) }), () => world.now);
      const op = changed ? { ...old, mid: JSON.stringify("new:" + world.seed) } : old;
      const proof = changed ? { ...hit, key: JSON.stringify([head.shard, 1, "a", "tab", op.mid]), result: null } : hit;
      const answer = await worker.dispatch(stale, op, async (to, ask, request, reply) => {
        deliveries++;
        if (to !== name || reply === "fresh" || reply.marker !== proof.marker || reply.result !== proof.result)
          throw new Error("lost activation on refresh");
        const expected = deliveries === 1 ? entry : current;
        if (ask.shard !== head.shard || ask.generation !== head.generation || ask.version !== deliveries ||
            ask.owner !== expected.owner || ask.epoch !== expected.epoch || ask.lo !== expected.lo ||
            ask.hi !== expected.hi || ask.token !== token) throw new Error("wrong activation route");
        const result = receive(ask, request, reply, changed && deliveries === 2 ? replacement : receiver);
        // Check the first answer before the router can decide whether to refresh.
        if (deliveries === 1) {
          if (disk.dirty) throw new Error("stale activation wrote data");
          if (!changed && result.ok && result.value === bytes) throw new Error("stale range replayed a frozen hit");
          if (result.ok || result.code !== "WrongRange") throw new Error("missing stale activation refusal");
        }
        return result;
      }, async (source, home, request) => {
        lookups++;
        if (source.activation !== pin.activation || home !== token || request.mid !== op.mid) throw new Error("changed history lookup");
        return proof;
      });
      if (!answer.ok || answer.value !== (changed ? null : bytes) || lookups !== 1 || deliveries !== 2 || loads !== 2 ||
          disk.dirty || value() !== 2) throw new Error("wrong activated replay");
    }
    world.count("range activated replay");
    await checkInvalidReplay(world, rt, entries, pin, hit.marker, original);
    await checkRootQuery(world, rt, disk, driver, name, entries, current, token, original);
    await checkFixedWriter(world, rt, disk, driver, map, current, token, original, value);
  } finally {
    disk.close();
  }
}

// A valid id followed by an undeclared field cannot select a row. Deliver an
// old socket error to the identity's home, even when its cached epoch is stale.
async function checkInvalidReplay(world: World, rt: RangeRuntime, entries: RangeEntry[], pin: FrozenRange,
  marker: string, original: Invocation) {
  const mid = JSON.stringify("bad:" + world.seed);
  const op = { ...original, mid, args: JSON.stringify({ ...JSON.parse(original.args), extra: true }) };
  const token = stableHash(`5:org:a1:a3:tab${mid.length}:${mid}`) >>> 16;
  const entry = entries.find(e => e.lo <= token && token < e.hi)!;
  const current = { ...entry, epoch: entry.epoch + 1 };
  const route = { shard: op.shard, generation: 1, version: 2, ...current, token };
  const name = rt.rangeOwnerName(route);
  const result = JSON.stringify({ ok: false, error: { code: "ValidationError", message: "extra field " + world.seed } });
  const hit = { marker, key: JSON.stringify([op.shard, 1, "a", "tab", mid]), token, result };
  const miss = { ...hit, result: null };
  const worker = rt.patchActivation(pin), owner = rt.patchActivation({ ...pin });
  const disk = new Disk();
  try {
    const db = new rt.DoSqlDriver({ sql: disk, transactionSync: disk.transactionSync.bind(disk) });
    disk.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
    disk.exec("INSERT INTO _ember_rt_meta VALUES ('range:binding', ?)", JSON.stringify({ ...route, state: "serving" }));
    rt.stageRangeOutcomes(db, world.now);
    disk.flush();
    const unexpected = (): never => { throw new Error("invalid arguments reached placement or execution"); };
    const receive = (ask: RangeRoute, request: Invocation, prior: FrozenReply | "fresh" | null) =>
      owner.receive(db, name, ask, request, prior, { local: unexpected, apply: unexpected }, () => world.now);
    let loads = 0, sends = 0, lookups = 0;
    const router = new rt.RangeRouter(async () => ({ shard: op.shard, generation: 1, version: ++loads,
      entries: loads === 1 ? entries : entries.map(e => e === entry ? current : e) }), () => world.now);
    for (const prior of [miss, null, { ...hit, marker: marker + " " }, { ...hit, token: token ^ 1 }, { ...hit, key: hit.key + " " }]) {
      const blocked = await worker.dispatch(router, op, async () => {
        throw new Error("forwarded invalid invocation without a hit");
      }, async () => prior);
      if (!blocked.ok || blocked.value !== null || loads) throw new Error("routed unverified rejection");
      const direct = receive(route, op, prior);
      if (!direct.ok || direct.value !== null || disk.dirty) throw new Error("accepted unverified rejection");
    }
    const reply = await worker.dispatch(router, op, async (target, ask, request, proof) => {
      sends++;
      if (target !== name || ask.token !== token || request.args !== op.args || request.mid !== mid)
        throw new Error("changed invalid invocation");
      const response = receive(ask, request, proof);
      if (sends === 1 && (response.ok || response.code !== "WrongRange")) throw new Error("replayed stale rejection");
      return response;
    }, async (_source, home) => {
      lookups++;
      if (home !== token) throw new Error("wrong rejection home");
      return hit;
    });
    if (!reply.ok || reply.value !== result || loads !== 2 || sends !== 2 || lookups !== 1 || disk.dirty)
      throw new Error("lost frozen rejection");
    world.count("range invalid replay");
  } finally {
    disk.close();
  }
}
