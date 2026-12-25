// The harness's global indexes (docs/design/routing.md §3.11) and projections (docs/design/projections.md): the shards' and the
// buckets' own code (`GidxSource` and `GidxBucket`, `ProjectionSource` and `ProjectionBucket`) over SQLite in memory, without
// what only the runtime needs: alarms, limits, builds and lost calls.

import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { askProjectionBucket, GIDX_BUCKET_DDL, GidxBucket, gidxBucketOf, gidxDigests, GidxSource, globalIndexesOf, partitionOf, PROJECTION_BUCKET_DDL, ProjectionBucket, projectionApplyFunction, ProjectionSource, ProjectionTarget, REPLICATED_SOURCE, shardKindOf, targetsOf, type Engine, type GidxIndex, type GlobalIndexPage, type ProjectionApplied, type ProjectionDefinition, type ProjectionPage, type ProjectionQuery, type RowChange, type SchemaManifest, type SqlDriver } from "@freecorps/ember-server";

/** Enough that two keys are usually apart, and few enough to open in no time. */
const BUCKETS = 4;
const BUILD = 1;
const EPOCH = "harness";

type Bucket = { bucket: GidxBucket; projections: ProjectionBucket; driver: ReturnType<typeof createNodeSqliteDriver> };

export class HarnessDirectory {
  private readonly indexes: readonly GidxIndex[];
  private readonly digests = gidxDigests("ember-testing-directory-secret");
  private readonly shards = new Map<string, { source: GidxSource; version: number }>();
  private readonly rows = new Map<string, { source: ProjectionSource; version: number; engine: Engine; of: Map<string, ProjectionDefinition> }>();
  private readonly buckets = new Map<number, Bucket>();
  private delivering: Promise<void> = Promise.resolve();
  /** `global:main`'s tables of projections with a named target. */
  private main: { target: ProjectionTarget; engine: Engine } | null = null;
  /** `t.directory.hold()`: changes wait in their shards until `deliver()`. */
  held = false;

  constructor(
    private readonly manifest: SchemaManifest,
    private readonly now: () => number,
    private readonly projections: readonly ProjectionDefinition[] = [],
    /** Before each delivery: what was written and is not in `onChanges` yet. */
    private readonly before: () => void = () => {},
  ) {
    this.indexes = globalIndexesOf(manifest);
  }

  /** A new shard, still empty. */
  opened(shard: string, driver: SqlDriver, engine: Engine): void {
    const of = new Map(this.projections.filter((p) => p.manifest.shard === shardKindOf(shard)).map((p) => [p.manifest.id, p]));
    if (of.size) {
      const source = new ProjectionSource(driver, { projections: [...of.values()].map((p) => p.manifest), buildOf: () => BUILD, backoffMs: () => 0, empty: (t) => !driver.exec(`SELECT 1 AS x FROM "${t}" LIMIT 1`).rows.length });
      source.open(EPOCH, this.now());
      this.rows.set(shard, { source, version: 0, engine, of });
    }
    if (shard === REPLICATED_SOURCE && targetsOf(this.projections).length) {
      const target = new ProjectionTarget(driver, this.projections, { n: BUCKETS, incarnation: EPOCH });
      target.open(EPOCH);
      this.main = { target, engine };
    }
    if (!this.indexes.length) return;
    const source = new GidxSource(driver, { manifest: this.manifest, buckets: BUCKETS });
    source.migrated([], EPOCH);
    this.shards.set(shard, { source, version: 0 });
  }

  onChanges(shard: string, changes: readonly RowChange[]): void {
    const s = this.shards.get(shard);
    if (s) s.source.enqueue(changes, ++s.version, this.now());
    const r = this.rows.get(shard);
    if (!r) return;
    r.version++;
    r.source.touched(new Set(changes.map((c) => c.table)), this.now());
  }

  /** Every bucket has every index and is ready for it, as after a deploy. */
  private async bucket(b: number): Promise<Bucket> {
    const { check } = await this.digests;
    let x = this.buckets.get(b);
    if (!x) {
      const driver = createNodeSqliteDriver();
      for (const s of [...GIDX_BUCKET_DDL, ...PROJECTION_BUCKET_DDL]) driver.exec(s);
      const bucket = new GidxBucket(driver, undefined, undefined, this.now);
      x = { driver, bucket, projections: new ProjectionBucket(driver, bucket) };
      for (const i of this.indexes) bucket.ready(i.id, BUILD, bucket.announce(i.id, BUILD, check).inc, check);
      for (const { manifest: p } of this.projections) bucket.ready(p.id, BUILD, bucket.announce(p.id, BUILD, "").inc, "");
      this.buckets.set(b, x);
    }
    return x;
  }

  /** Everything that waits, in every shard. One delivery at a time: a second one waits for the calls of the first. */
  deliver(): Promise<void> {
    this.before();
    const run = async () => {
      const { of, check } = await this.digests;
      for (const [shard, s] of this.shards) {
        for (let work = s.source.work(); work.length; work = s.source.work()) {
          for (const { index, b } of work) {
            const call = s.source.call(index, b, s.version);
            if (!call) continue;
            const { b: _b, pairs, ...rest } = call;
            const message = { ...rest, shard, check, pairs: await Promise.all(pairs.map(async (p) => ({ dk: await of(index, p.key), id: p.id, present: p.present }))) };
            const reply = (await this.bucket(b)).bucket.receive(message as Parameters<GidxBucket["receive"]>[0]);
            if (!reply.ok && (reply.why === "old" || reply.why === "secret")) throw new Error("emberTest: an index bucket refused a delivery");
            s.source.answer(call, reply, EPOCH);
          }
        }
      }
      for (const [shard, r] of this.rows) await this.deliverRows(shard, r);
      if (this.main) await this.fill(this.main);
    };
    return (this.delivering = this.delivering.then(run, run));
  }

  /**
   * Its rows that are due, whatever is left of their windows. A `map` that throws is tried until its bucket was told, as it is
   * after some minutes in the runtime: the row stays, and `failing` counts the shard.
   */
  private async deliverRows(shard: string, r: { source: ProjectionSource; version: number; engine: Engine; of: Map<string, ProjectionDefinition> }): Promise<void> {
    const { projections } = await this.bucket(partitionOf(shard, BUCKETS));
    for (const [id, p] of r.of) {
      let error: unknown;
      while (r.source.lag(id).due !== null) {
        r.source.begin(Infinity);
        const map = () => {
          try {
            return r.engine.runProjection(p);
          } catch (e) {
            error = e;
            throw e;
          }
        };
        error = undefined;
        for (let call = r.source.call(id, r.version, this.now(), map); call; ) call = r.source.answer(call, projections.receive({ ...call, shard }, this.now()), this.now());
        if (error !== undefined && r.source.lag(id).failing) break;
      }
      if (error !== undefined) console.error(`emberTest: projection ${p.name}: map failed in ${shard}:`, error);
    }
  }

  /** The tables of `global:main` read every bucket to its end, one that was full too. */
  private async fill({ target, engine }: NonNullable<HarnessDirectory["main"]>): Promise<void> {
    for (const [proj, p] of target.byId) {
      target.refill(Infinity);
      for (let b = 0; b < BUCKETS; b++) {
        const { projections } = await this.bucket(b);
        for (let more = true; more; ) {
          const ask = target.ask(proj, b);
          const answer = projections.hop({ proj, version: p.manifest.version, ask }, this.now());
          const done = engine.runMutation(this.apply as never, { proj, b, epoch: EPOCH, ask, answer, aside: false }).value as ProjectionApplied;
          if (done.stale) throw new Error(`emberTest: ${p.name}'s table refused an answer`);
          more = done.again;
          if (done.invalid.length) console.error(`emberTest: projection:${p.name} cannot take the row of ${done.invalid.join(", ")}`);
          if (done.refused.n) console.warn(`emberTest: projection:${p.name} is full: ${done.refused.shards.join(", ")} left out`);
        }
      }
    }
  }
  private readonly apply = projectionApplyFunction(() => this.projections);

  /** What runs in `shard` next reads its projections' tables: everything committed before is in them, unless it is held. */
  fills(shard: string): boolean {
    return shard === REPLICATED_SOURCE && !this.held && targetsOf(this.projections).length > 0;
  }

  async readRows(b: number, q: ProjectionQuery): Promise<ProjectionPage> {
    if (!this.held) await this.deliver();
    return askProjectionBucket((await this.bucket(b)).projections, q, this.now());
  }

  /** What the reader of `ctx.directory.projection` asks. */
  readonly reads = { buckets: () => BUCKETS, buildOf: () => BUILD };

  async digest(index: GidxIndex, key: Uint8Array): Promise<Uint8Array> {
    return (await this.digests).of(index.id, key);
  }

  async ask(index: GidxIndex, key: Uint8Array, dk: Uint8Array, cursor: string | null): Promise<GlobalIndexPage> {
    if (!this.held) await this.deliver();
    const { check } = await this.digests;
    const { work: _work, ...page } = (await this.bucket(gidxBucketOf(index.id, key, BUCKETS))).bucket.lookup({ index: index.id, dk, build: BUILD, check, cursor });
    return page;
  }

  close(): void {
    for (const { driver } of this.buckets.values()) driver.close();
    this.buckets.clear();
    this.shards.clear();
    this.rows.clear();
    this.main = null;
  }
}
