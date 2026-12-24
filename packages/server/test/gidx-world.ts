// Several shards and index buckets over node:sqlite with the real engine and the real `gidx.ts`, and a network between
// them that a test drives call by call: a call can be lost, answered into the void, or arrive again much later.
import {
  createEngine,
  defineSchema,
  defineTable,
  GIDX_BUCKET_DDL,
  GidxBucket,
  gidxKey,
  GidxSource,
  globalIndexesOf,
  mutationGeneric,
  v,
  type Doc,
  type GidxCall,
  type GidxMessage,
  type GidxReply,
} from "../src/index.ts";
import { createNodeSqliteDriver, type NodeSqliteDriver } from "../src/testing.ts";

const rows = () => defineTable({ k: v.optional(v.string()), n: v.nullable(v.number()), note: v.optional(v.string()) });
export const schema = defineSchema({ tables: { rows: rows().index("by_k", ["k"], { global: true }).index("by_n_k", ["n", "k"], { global: true }) } });
export const [BY_K, BY_N_K] = globalIndexesOf(schema.manifest).map((i) => i.id) as [string, string];
export const INDEXES = globalIndexesOf(schema.manifest);

type Db = { insert(t: string, d: unknown): string; patch(id: string, f: unknown): void; delete(id: string): void };
const functions = {
  t: {
    put: mutationGeneric({ args: { docs: v.array(v.any()) }, handler: (ctx, a) => a.docs.map((d: unknown) => (ctx.db as unknown as Db).insert("rows", d)) }),
    patch: mutationGeneric({ args: { id: v.string(), f: v.any() }, handler: (ctx, a) => void (ctx.db as unknown as Db).patch(a.id, a.f) }),
    del: mutationGeneric({ args: { id: v.string() }, handler: (ctx, a) => void (ctx.db as unknown as Db).delete(a.id) }),
  },
};

const hex = (x: Uint8Array) => [...x].map((y) => y.toString(16).padStart(2, "0")).join("");
/** The digest's stand-in: 16 bytes that only the key and the index give. */
export const digest = (index: string, key: Uint8Array): Uint8Array => {
  let a = 2166136261;
  let b = 5381;
  for (const x of [new TextEncoder().encode(index), key])
    for (let i = 0; i < x.length; i++) {
      a = Math.imul(a ^ x[i]!, 16777619);
      b = Math.imul(b, 33) ^ x[i]!;
    }
  return new Uint8Array(new Uint32Array([a, b, key.length, a ^ b]).buffer);
};
export const message = (shard: string, c: GidxCall): GidxMessage => {
  const { b: _b, pairs, ...rest } = c;
  return { ...rest, shard, check: "secret", pairs: pairs.map((p) => ({ dk: digest(c.index, p.key), id: p.id, present: p.present })) } as GidxMessage;
};

export type Snapshot = { tables: Array<{ name: string; sql: string; rows: Array<Record<string, never>> }>; version: number };

export class Shard {
  readonly driver: NodeSqliteDriver = createNodeSqliteDriver();
  source!: GidxSource;
  version = 0;
  epoch = "e0";
  /** How often this shard's history broke. */
  breaks = 0;
  private epochs = 0;
  private engine;
  constructor(
    readonly name: string,
    readonly world: World,
  ) {
    this.engine = createEngine({ schema, functions, driver: this.driver, compactFormat: 3 });
    this.engine.migrate();
    this.boot();
    this.driver.transaction(() => this.source.migrated([], this.epoch));
  }
  /** The isolate starts again: what `GidxSource` had in memory is gone. */
  boot(): void {
    this.source = new GidxSource(this.driver, { manifest: schema.manifest, buckets: this.world.n, buildOf: (i) => this.world.builds.get(i)!, nonce: () => `n${this.world.nonces++}` });
    const { broken } = this.source;
    this.source.broken = (epoch) => {
      this.breaks++;
      broken.call(this.source, epoch);
    };
    this.driver.transaction(() => this.source.checkEpoch(this.epoch));
  }
  /** A mutation: its rows and its pairs are one transaction. */
  run(fn: "put" | "patch" | "del", args: unknown): unknown {
    return this.driver.transaction(() => {
      const r = this.engine.runMutation(`t:${fn}`, args);
      if (r.changes.length) this.source.enqueue(r.changes, ++this.version, 0);
      return r.value;
    });
  }
  insert(...docs: unknown[]): string[] {
    return this.run("put", { docs }) as string[];
  }
  docs(): Doc[] {
    return this.driver.exec("SELECT * FROM rows").rows.map((r) => ({ _id: r._id, _creationTime: r._creationTime, ...(r.k === null ? {} : { k: r.k }), n: r.n }) as unknown as Doc);
  }
  snapshot(): Snapshot {
    const tables = this.driver.exec("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND (name = 'rows' OR name LIKE '\\_ember\\_gidx\\_%' ESCAPE '\\')").rows;
    return { version: this.version, tables: tables.map((t) => ({ name: t.name as string, sql: t.sql as string, rows: this.driver.exec(`SELECT * FROM "${t.name as string}"`).rows as Array<Record<string, never>> })) };
  }
  /** `ember restore`. `seen`: false for an older runtime, which knows nothing of global indexes. */
  restore(s: Snapshot, { seen = true, epoch = `e${++this.epochs}-${this.name}` } = {}): void {
    this.driver.transaction(() => {
      for (const t of this.driver.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '\\_ember\\_gidx\\_%' ESCAPE '\\'").rows) this.driver.exec(`DROP TABLE "${t.name as string}"`);
      this.driver.exec("DELETE FROM rows");
      for (const t of s.tables) {
        if (t.name !== "rows") this.driver.exec(t.sql);
        for (const r of t.rows) this.driver.exec(`INSERT INTO "${t.name}" (${Object.keys(r).map((c) => `"${c}"`).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`, ...Object.values(r));
      }
      this.version = s.version;
      this.epoch = epoch;
      this.source.reset();
      if (seen) this.source.broken(epoch);
    });
    this.boot();
  }
}

/** A call under way: the bucket may get it, and the shard its answer, or not. */
export type Sent = { shard: Shard; call: GidxCall; msg: GidxMessage; breaks: number };

export class World {
  nonces = 0;
  /** The buckets' clock. */
  now = 0;
  /** The build of each index in the env, and the number of its last removal, as the registry has them. */
  readonly builds = new Map<string, number>(INDEXES.map((i) => [i.id, 1]));
  readonly removed = new Map<string, number>();
  readonly buckets: Array<{ driver: NodeSqliteDriver; bucket: GidxBucket }> = [];
  readonly shards: Shard[];
  constructor(
    readonly n = 2,
    shards = 2,
  ) {
    for (let b = 0; b < n; b++) this.empty(b);
    this.shards = Array.from({ length: shards }, (_, i) => new Shard(`t:${i}`, this));
  }
  close(): void {
    for (const x of [...this.buckets, ...this.shards]) x.driver.close();
  }
  /** Bucket `b` starts with nothing: a new one, or one that lost its data. */
  empty(b: number): void {
    this.buckets[b]?.driver.close();
    const driver = createNodeSqliteDriver();
    for (const s of GIDX_BUCKET_DDL) driver.exec(s);
    this.buckets[b] = { driver, bucket: new GidxBucket(driver, () => `i${this.nonces++}`, undefined, () => this.now) };
  }
  /** Runs `step` until it says false. */
  static until(step: () => unknown, most = 100): number {
    for (let n = 0; n < most; n++) if (!step()) return n;
    throw new Error(`still not over after ${most} steps`);
  }
  /** All that bucket `b` owes, also what waits, `limit` rows a turn. Returns the turns. */
  sweep(b: number, limit: number): number {
    return World.until(() => {
      const at = this.bucket(b).nextAt();
      if (at === null) return false;
      this.now = Math.max(this.now, at);
      this.bucket(b).work(limit);
      return true;
    });
  }
  bucket(b: number): GidxBucket {
    return this.buckets[b]!.bucket;
  }
  send(shard: Shard, index: string, b: number): Sent | null {
    const call = shard.source.call(index, b, shard.version);
    return call && { shard, call, msg: message(shard.name, call), breaks: shard.breaks };
  }
  receive(s: Sent): GidxReply {
    const { driver, bucket } = this.buckets[s.call.b]!;
    return driver.transaction(() => bucket.receive(s.msg));
  }
  answer(s: Sent, reply: GidxReply): void {
    if (!reply.ok && (reply.why === "old" || reply.why === "secret")) s.shard.source.failed(s.call, reply.why, () => 0);
    else s.shard.driver.transaction(() => s.shard.source.answer(s.call, reply, s.shard.epoch));
  }
  /** Everything there is to send arrives, in every shard, until nothing is left. Returns the calls. */
  drain(shards = this.shards): GidxCall[] {
    const calls: GidxCall[] = [];
    for (const shard of shards) {
      for (let turn = 0; ; turn++) {
        if (turn > 2000) throw new Error(`${shard.name} never ends: ${JSON.stringify([shard.source.work(), shard.source.toReopen()])}`);
        for (const b of shard.source.toReopen()) shard.driver.transaction(() => shard.source.reopen(b));
        const more = shard.driver.transaction(() => shard.source.resend());
        const work = shard.source.work();
        for (const w of work) {
          const s = this.send(shard, w.index, w.b);
          if (!s) continue;
          calls.push(s.call);
          this.answer(s, this.receive(s));
        }
        if (!more && !work.length) break;
      }
    }
    return calls;
  }
  /** The next build of an index: announced to the buckets, then deployed. */
  start(id: string): { id: string; build: number; incs: string[] } {
    const build = Math.max(this.builds.get(id)!, this.removed.get(id) ?? 0) + 1;
    this.builds.set(id, build);
    const incs = this.buckets.map((x) => x.bucket.announce(id, build, "secret", (this.removed.get(id) ?? -1) + 1).inc);
    for (const s of this.shards) s.boot();
    return { id, build, incs };
  }
  /** A build of every index, walked to its end. */
  build(): void {
    const incs = INDEXES.map((i) => this.start(i.id));
    this.drain();
    for (const { id, build, incs: of } of incs) of.forEach((inc, b) => this.bucket(b).ready(id, build, inc, "secret"));
  }
  /** The valid entries of an index in every bucket, as `"<shard> <digest> <id>"`. */
  valid(index: string): string[] {
    return this.buckets
      .flatMap((x) =>
        x.driver.exec(
          `SELECT s.shard, e.dk, e.id FROM _ember_gidx e JOIN _ember_gidx_sources s ON s.src = e.src JOIN _ember_gidx_indexes i ON i.ix = e.ix
             WHERE i.index_id = ? AND e.ep >= s.floor AND s.build >= i.ready`,
          index,
        ).rows,
      )
      .map((r) => `${r.shard as string} ${hex(r.dk as Uint8Array)} ${r.id as string}`)
      .sort();
  }
  /** What they should be: the keys of the rows. */
  truth(index: string, shards = this.shards): string[] {
    const { fields } = INDEXES.find((i) => i.id === index)!;
    return shards
      .flatMap((s) => s.docs().flatMap((d) => {
        const key = gidxKey(fields, d);
        return key ? [`${s.name} ${hex(digest(index, key))} ${d._id as string}`] : [];
      }))
      .sort();
  }
}
