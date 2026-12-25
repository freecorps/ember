// The copy of `v.blob()` bodies to R2 and their collection (#244, src/blobs.ts, docs/design/blob-fields.md §5) in random orders: the
// real mover, engine and SQLite, with a clock, a bucket and kills that the test decides. Every put and delete ends when the
// test says, in every way: done, refused, done but answered with an error, or long after its timeout, also after the shard died.
// After each step every body that a document holds, or held within the grace, is there with its content.
import { runInDurableObject } from "cloudflare:test";
import { BlobBodies, createEngine, defineSchema, defineTable, mutationGeneric as mutation, seededRandom, v, type BlobBacklog, type Engine } from "@freecorps/ember-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlobMover } from "../src/blobs.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { shardStub } from "./helpers.ts";

const GRACE = 10 * 60_000;
const schema = defineSchema({ unfinishedBlobs: true, tables: { notes: defineTable({ body: v.optional(v.blob()), more: v.optional(v.blob()) }) } });
const m = (handler: (ctx: any, a: any) => unknown) => mutation({ args: { id: v.optional(v.string()), doc: v.optional(v.unsafeAny()) }, handler: handler as never });
const functions = {
  t: {
    insert: m((ctx, { doc }) => ctx.db.insert("notes", doc)),
    patch: m((ctx, { id, doc }) => ctx.db.patch(id, doc)),
    copy: m((ctx, { id }) => ctx.db.insert("notes", { body: ctx.db.get(id).body })),
    remove: m((ctx, { id }) => ctx.db.delete(id)),
    undone: m((ctx, { doc }) => {
      ctx.db.insert("notes", doc);
      throw new Error("undone");
    }),
  },
};

type Op = { kind: "put" | "delete"; keys: string[]; /** Of a shard that has died since. */ orphan: () => boolean; bytes?: Uint8Array; end: (apply: boolean, ok: boolean) => void };
type How = "done" | "refused" | "done, answered with an error";

class World {
  readonly objects = new Map<string, Uint8Array>();
  readonly ops: Op[] = [];
  /** What each body holds, by its id. */
  readonly written = new Map<string, string>();
  readonly docs: string[] = [];
  /** Objects that a put of a shard that died wrote when their body was already gone: nobody could wait for it. */
  readonly late = new Set<string>();
  readonly driver: DoSqlDriver;
  engine!: Engine;
  mover!: BlobMover;
  stats = { blobsCopied: 0, blobsCollected: 0 };
  alarmAt: number | null = null;
  private turn: symbol | null = null;
  /** R2 owes an answer, an alarm is set, or its turn goes on. */
  get busy(): boolean {
    return this.ops.length > 0 || this.alarmAt !== null || this.turn !== null;
  }
  private life = 0;
  /** The deploy that runs refuses this shard's migration. */
  refused = false;
  private n = 0;

  constructor(state: DurableObjectState, readonly random: () => number) {
    this.driver = new DoSqlDriver(state.storage);
    this.boot();
  }

  boot(): void {
    const life = ++this.life;
    const alive = () => this.life === life;
    const blobBacklog: BlobBacklog = { bytes: undefined };
    const options = { shard: () => "org:a", signer: null, blobGraceMs: GRACE, blobBacklog, onWrite: () => mover.changed() };
    const mover = new BlobMover({
      bodies: BlobBodies.ofDriver(this.driver, options),
      backlog: blobBacklog,
      bucket: () => (alive() ? { put: (key, bytes) => this.op("put", [key], bytes.slice()), delete: (keys) => this.op("delete", [...keys]) } : null),
      mayWrite: () => !this.refused,
      transaction: (fn) => {
        if (!alive()) throw new Error("dead");
        return this.driver.transaction(fn);
      },
      arm: () => alive() && this.arm(),
      background: () => undefined,
      stats: this.stats,
    });
    this.mover = mover;
    this.engine = createEngine({ schema, functions, driver: this.driver, now: () => Date.now(), random: this.random, storage: options });
    this.engine.migrate();
  }

  /**
   * The shard dies: what is in memory is gone, the platform runs an alarm that did not end again, and what R2 was asked for goes on.
   * The next start sets no alarm: the one that is set has to do.
   */
  kill(refused = this.refused): void {
    this.refused = refused;
    if (this.turn) this.alarmAt = Date.now() + 2000;
    this.turn = null;
    this.boot();
  }

  arm(): void {
    const at = this.mover.nextAt(Date.now());
    // (A refused shard's floor: shard.ts, REFUSED_ALARM_MS.)
    this.alarmAt = at.length ? Math.max(Math.min(...at), Date.now() + (this.refused ? 300_000 : 1)) : null;
  }

  async alarm(): Promise<void> {
    if (this.turn || this.alarmAt === null || this.alarmAt > Date.now()) return;
    const life = this.life;
    const turn = (this.turn = Symbol());
    this.alarmAt = null;
    this.mover.beginTurn(Date.now());
    if (this.refused) {
      this.turn = null;
      return this.arm();
    }
    const ended = this.mover.collect().then(() => {
      if (this.life !== life || this.turn !== turn) return;
      this.turn = null;
      this.arm();
    });
    void ended;
    await this.settle();
  }

  private op(kind: Op["kind"], keys: string[], bytes?: Uint8Array): Promise<void> {
    const { life } = this;
    return new Promise((resolve, reject) => {
      this.ops.push({
        kind, keys, orphan: () => life !== this.life,
        ...(bytes ? { bytes } : {}),
        end: (apply, ok) => {
          for (const key of apply ? keys : []) {
            if (kind === "delete") this.objects.delete(key);
            else {
              this.objects.set(key, bytes!);
              if (life !== this.life && !this.rows().some((r) => r.key === key)) this.late.add(key);
            }
          }
          if (ok) resolve();
          else reject(new Error("R2 failed (test)"));
        },
      });
    });
  }

  async end(i: number, how: How): Promise<void> {
    const [op] = this.ops.splice(i, 1);
    op?.end(how !== "refused", how === "done");
    await this.settle();
  }

  /** Everything that needs no clock and no answer. */
  async settle(): Promise<void> {
    for (let i = 0; i < 25; i++) await Promise.resolve();
  }
  async pass(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    await this.settle();
  }

  run(fn: string, args: object): string {
    const { value } = this.engine.runMutation(`t:${fn}`, args);
    this.arm();
    return value as string;
  }
  content(large: boolean): string {
    return `${++this.n} `.padEnd(large ? 17_000 + Math.floor(this.random() * 5) : 10, "x");
  }
  /** Notes what the bodies of `id` hold. */
  wrote(id: string, doc: Record<string, string>): void {
    const row = JSON.parse(JSON.stringify(this.read(id))) as Record<string, { id: string }>;
    for (const [f, text] of Object.entries(doc)) this.written.set(row[f]!.id, text);
  }
  private inside<T>(f: (ctx: any) => T): T {
    let out: T;
    this.engine.runMutation(mutation({ handler: ((ctx: any) => void (out = f(ctx))) as never }) as never, {});
    return out!;
  }
  read(id: string): Record<string, { id: string }> {
    return this.inside((ctx) => ctx.db.get(id));
  }
  /** The bodies that the documents name. */
  all(): string[] {
    return this.inside((ctx) => ctx.db.query("notes").collect().flatMap((d: any) => [d.body, d.more].flatMap((x) => (x ? [x.id] : []))));
  }
  bodies(): BlobBodies {
    return BlobBodies.ofDriver(this.driver, { shard: () => "org:a" });
  }

  rows(): Array<{ id: string; key: string; state: string; size: number; refcount: number; zero_since: number | null }> {
    return this.driver.exec(`SELECT "id", "key", "state", "size", "refcount", "zero_since" FROM "_files"`).rows as never;
  }

  check(where: string): void {
    const rows = this.rows();
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const x of this.all()) if (!byId.has(x)) expect.fail(`${where}: the body ${x} of a document has no row`);
    let left = false;
    for (const r of rows) {
      const old = r.refcount === 0 && r.zero_since !== null && r.zero_since + GRACE <= Date.now();
      left ||= old || (r.state === "local" && r.size > 16_384);
      if (old) continue;
      const bytes = this.bodies().read(r.id)?.bytes ?? this.objects.get(r.key);
      if (!bytes || new TextDecoder().decode(bytes) !== this.written.get(r.id)) expect.fail(`${where}: the body ${r.id} is ${bytes ? "another one" : "gone"} (${r.state}, ${r.refcount} references)`);
    }
    if (left) expect(this.alarmAt !== null || this.turn !== null, `${where}: work is left, so an alarm is set`).toBe(true);
  }
}

const HOW: How[] = ["done", "done", "done", "refused", "done, answered with an error"];

async function play(state: DurableObjectState, seed: number, steps: number) {
  const random = seededRandom(seed);
  const pick = (n: number) => Math.floor(random() * n);
  const w = new World(state, random);
  let kills = 0;
  for (let i = 0; i < steps; i++) {
    const x = random();
    const doc = () => w.docs[pick(w.docs.length)]!;
    let did: string;
    if (w.refused && x < 0.44) {
      w.kill(false);
      did = "a good deploy";
    } else if (x < 0.02) {
      w.kill(true);
      kills++;
      did = "a deploy that refuses the migration";
    } else if (x < 0.2 || !w.docs.length) {
      const d: Record<string, string> = { body: w.content(random() < 0.8), ...(random() < 0.3 ? { more: w.content(true) } : {}) };
      const id = w.run("insert", { doc: d });
      w.docs.push(id);
      w.wrote(id, d);
      did = "insert";
    } else if (x < 0.27) {
      const id = doc();
      const d = { body: w.content(random() < 0.8) };
      w.run("patch", { id, doc: d });
      w.wrote(id, d);
      did = "replace";
    } else if (x < 0.32) {
      w.docs.push(w.run("copy", { id: doc() }));
      did = "copy";
    } else if (x < 0.42) {
      const [id] = w.docs.splice(pick(w.docs.length), 1);
      w.run("remove", { id });
      did = "remove";
    } else if (x < 0.44) {
      expect(() => w.run("undone", { doc: { body: w.content(true) } })).toThrow("undone");
      w.arm();
      did = "undone";
    } else if (x < 0.72 && w.ops.length) {
      const how = HOW[pick(HOW.length)]!;
      const at = pick(w.ops.length);
      did = `${w.ops[at]!.kind} ${how}`;
      // What a shard asked for before it died takes long to end, or it would never be late.
      if (w.ops[at]!.orphan() && random() < 0.8) did = "nothing";
      else await w.end(at, how);
    } else if (x < 0.78) {
      w.kill();
      kills++;
      did = "kill";
    } else {
      const ms = [100, 1500, 31_000, 70_000, GRACE / 2, GRACE][pick(6)]!;
      await w.pass(ms);
      await w.alarm();
      did = `${ms} ms`;
    }
    await w.settle();
    w.check(`seed ${seed}, step ${i} (${did})`);
  }
  // R2 works from now on, and nobody writes: everything ends.
  w.kill(false);
  let turns = 0;
  for (; turns < 60 && w.busy; turns++) {
    while (w.ops.length) await w.end(0, "done");
    await w.pass(Math.max(1000, (w.alarmAt ?? 0) - Date.now()));
    await w.alarm();
    w.check(`seed ${seed}, the end ${turns}`);
  }
  expect(turns, `seed ${seed}: the alarm comes to rest`).toBeLessThan(20);
  const rows = w.rows();
  expect(rows.filter((r) => r.refcount === 0 || (r.state === "local" && r.size > 16_384)), `seed ${seed}: nothing is left`).toEqual([]);
  expect(w.driver.exec(`SELECT count(*) AS n FROM "_ember_blobs_new"`).rows[0]!.n).toBe(0);
  const inR2 = new Set(rows.filter((r) => r.state === "stored").map((r) => r.key));
  expect([...w.objects.keys()].filter((k) => !inR2.has(k) && !w.late.has(k)), `seed ${seed}: an object is left only by a put that landed after its body was gone`).toEqual([]);
  return { ...w.stats, kills, late: w.late.size };
}

describe("a body is never lost", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    vi.spyOn(crypto.subtle, "digest").mockImplementation(async () => new ArrayBuffer(32));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const world = (f: (w: World) => Promise<void>) => runInDurableObject(shardStub(`blob-world-${crypto.randomUUID()}`), (_i, state) => f(new World(state, seededRandom(1))));
  const large = (w: World) => {
    const d = { body: w.content(true) };
    const id = w.run("insert", { doc: d });
    w.wrote(id, d);
    w.docs.push(id);
    return id;
  };

  it("a body whose put hangs does not hold back the others, and is not collected before that put has ended", () => world(async (w) => {
    const id = large(w);
    await w.settle();
    expect(w.ops.map((o) => o.kind)).toEqual(["put"]);
    // Past its 30 s: the next round puts it no second time (R2 has 4 of its connections at most), and others go on.
    await w.pass(32_000);
    large(w);
    await w.pass(2000);
    expect(w.ops.map((o) => o.keys[0])).toHaveLength(2);
    await w.end(1, "done");
    expect(w.rows().map((r) => r.state).sort()).toEqual(["local", "stored"]);
    w.run("remove", { id });
    w.docs.shift();
    for (let i = 0; i < 40; i++) {
      await w.pass(GRACE / 10);
      await w.alarm();
    }
    expect(w.rows(), "it waits for the put").toHaveLength(2);
    await w.end(0, "done");
    for (let i = 0; i < 400 && w.busy; i++) {
      await w.pass(60_000);
      await w.alarm();
      while (w.ops.length) await w.end(0, "done");
    }
    expect([w.rows().length, w.objects.size]).toEqual([1, 1]);
    w.check("the end");
  }));

  it("four puts that hang hold back the rest until one ends, and no fifth is made", () => world(async (w) => {
    for (let i = 0; i < 6; i++) large(w);
    await w.settle();
    for (let i = 0; i < 30; i++) {
      await w.pass(60_000);
      await w.alarm();
    }
    expect(w.ops).toHaveLength(4);
    await w.end(0, "done");
    expect(w.ops, "there is room again").toHaveLength(4);
    for (let i = 0; i < 100 && w.busy; i++) {
      while (w.ops.length) await w.end(0, "done");
      await w.pass(60_000);
      await w.alarm();
    }
    expect([w.rows().map((r) => r.state), w.objects.size]).toEqual([Array(6).fill("stored"), 6]);
  }));

  it("one body that R2 refuses does not hold back the others, and R2 is asked ever less often", () => world(async (w) => {
    const bad = w.read(large(w)).body!.id;
    for (let i = 0; i < 9; i++) large(w);
    let puts = 0;
    const answer = async () => {
      while (w.ops.length) {
        const isBad = w.ops[0]!.keys[0]!.endsWith(bad);
        if (isBad) puts++;
        await w.end(0, isBad ? "refused" : "done");
      }
    };
    await w.settle();
    await answer();
    for (let i = 0; i < 10; i++) {
      await w.pass(1000);
      await answer();
    }
    expect(w.rows().filter((r) => r.state === "local").map((r) => r.id)).toEqual([bad]);
    puts = 0;
    let turns = 0;
    for (let i = 0; i < 360; i++) {
      await w.pass(10_000);
      if (w.alarmAt !== null && w.alarmAt <= Date.now()) turns++;
      await w.alarm();
      await answer();
    }
    // An hour: every 4 to 5 minutes, after the first ones.
    expect(puts).toBeGreaterThan(10);
    expect(puts).toBeLessThan(22);
    expect(turns).toBeLessThan(22);
  }));

  it("one body that R2 refuses is put ever less often also while others go through all the time", () => world(async (w) => {
    const bad = w.read(large(w)).body!.id;
    let puts = 0;
    let good = 0;
    for (let i = 0; i < 600; i++) {
      large(w);
      await w.settle();
      while (w.ops.length) {
        const isBad = w.ops[0]!.keys[0]!.endsWith(bad);
        if (isBad) puts++;
        else good++;
        await w.end(0, isBad ? "refused" : "done");
      }
      await w.pass(1000);
      await w.alarm();
    }
    // Ten minutes, a body each second.
    expect(puts).toBeGreaterThan(5);
    expect(puts).toBeLessThan(15);
    expect(good).toBeGreaterThan(595);
  }));

  it("a put that hangs alone wakes the shard every five minutes, no more", () => world(async (w) => {
    large(w);
    await w.settle();
    let turns = 0;
    for (let i = 0; i < 360; i++) {
      await w.pass(10_000);
      if (w.alarmAt !== null && w.alarmAt <= Date.now()) turns++;
      await w.alarm();
    }
    expect(w.ops).toHaveLength(1);
    expect(turns).toBeGreaterThan(5);
    expect(turns).toBeLessThan(15);
    await w.end(0, "done");
    for (let i = 0; i < 40 && w.busy; i++) {
      while (w.ops.length) await w.end(0, "done");
      await w.pass(10_000);
      await w.alarm();
    }
    expect([w.rows().map((r) => r.state), w.busy]).toEqual([["stored"], false]);
  }));

  it("a put that hangs does not slow the collection of the others", () => world(async (w) => {
    large(w);
    await w.settle();
    for (let i = 0; i < 300; i++) w.docs.push(w.run("insert", { doc: { body: `${i}` } }));
    for (const id of w.docs) w.run("remove", { id });
    expect(w.rows()).toHaveLength(301);
    await w.pass(GRACE + 1000);
    const from = Date.now();
    for (let i = 0; i < 20 && w.rows().length > 1; i++) {
      await w.alarm();
      await w.pass(100);
    }
    expect(w.rows()).toHaveLength(1);
    expect(Date.now() - from, "one turn after the other").toBeLessThan(5000);
    // And the one that is left waits, without a turn each moment.
    let turns = 0;
    for (let i = 0; i < 600; i++) {
      if (w.alarmAt !== null && w.alarmAt <= Date.now()) turns++;
      await w.alarm();
      await w.pass(1000);
    }
    expect(turns).toBeLessThan(10);
  }));

  it("a delete that fails or hangs is tried again later, and the alarm waits for it", () => world(async (w) => {
    large(w);
    await w.settle();
    await w.end(0, "done");
    w.run("remove", { id: w.docs.pop() });
    await w.pass(GRACE + 60_000);
    let turns = 0;
    const deletes: string[] = [];
    for (let i = 0; i < 90; i++) {
      if (w.alarmAt !== null && w.alarmAt <= Date.now()) turns++;
      await w.alarm();
      for (const o of w.ops) deletes.push(o.kind);
      // Every other one hangs, for longer than it may.
      if (w.ops.length && deletes.length % 2) await w.end(0, "refused");
      else {
        await w.pass(31_000);
        if (w.ops.length) await w.end(0, "refused");
      }
      await w.pass(60_000);
    }
    expect(new Set(deletes)).toEqual(new Set(["delete"]));
    expect(turns, "in an hour and a half").toBeLessThan(10);
    expect([w.rows().length, w.objects.size]).toEqual([1, 1]);
    for (let i = 0; i < 5; i++) {
      await w.pass(3_600_000);
      await w.alarm();
      while (w.ops.length) await w.end(0, "done");
    }
    expect([w.rows().length, w.objects.size, w.alarmAt]).toEqual([0, 0, null]);
  }));

  it("in random histories of writes, answers of R2, kills and waits", async () => {
    const sum = { blobsCopied: 0, blobsCollected: 0, kills: 0, late: 0 };
    for (let seed = 1; seed <= 60; seed++) {
      await runInDurableObject(shardStub(`blob-model-${seed}-${crypto.randomUUID()}`), async (_i, state) => {
        const r = await play(state, seed, 80);
        for (const k of Object.keys(sum) as Array<keyof typeof sum>) sum[k] += r[k];
      });
    }
    // It went everywhere.
    expect(sum.blobsCopied).toBeGreaterThan(400);
    expect(sum.blobsCollected).toBeGreaterThan(100);
    expect(sum.kills).toBeGreaterThan(100);
    expect(sum.late, JSON.stringify(sum)).toBeGreaterThan(0);
  }, 60_000);
});
