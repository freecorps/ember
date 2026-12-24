// The harness's global indexes (docs/design/routing.md §3.11): the shards' and the buckets' own code (`GidxSource`,
// `GidxBucket`) over SQLite in memory, without what only the runtime needs: alarms, limits, builds and lost calls.

import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { GIDX_BUCKET_DDL, GidxBucket, gidxBucketOf, gidxDigests, GidxSource, globalIndexesOf, type GidxIndex, type GlobalIndexPage, type RowChange, type SchemaManifest, type SqlDriver } from "@freecorps/ember-server";

/** Enough that two keys are usually apart, and few enough to open in no time. */
const BUCKETS = 4;
const BUILD = 1;
const EPOCH = "harness";

export class HarnessDirectory {
  private readonly indexes: readonly GidxIndex[];
  private readonly digests = gidxDigests("ember-testing-directory-secret");
  private readonly shards = new Map<string, { source: GidxSource; version: number }>();
  private readonly buckets = new Map<number, { bucket: GidxBucket; driver: ReturnType<typeof createNodeSqliteDriver> }>();
  private delivering: Promise<void> = Promise.resolve();
  /** `t.directory.hold()`: changes wait in their shards until `deliver()`. */
  held = false;

  constructor(
    private readonly manifest: SchemaManifest,
    private readonly now: () => number,
  ) {
    this.indexes = globalIndexesOf(manifest);
  }

  /** A new shard, still empty. */
  opened(shard: string, driver: SqlDriver): void {
    if (!this.indexes.length) return;
    const source = new GidxSource(driver, { manifest: this.manifest, buckets: BUCKETS });
    source.migrated([], EPOCH);
    this.shards.set(shard, { source, version: 0 });
  }

  onChanges(shard: string, changes: readonly RowChange[]): void {
    const s = this.shards.get(shard);
    if (s) s.source.enqueue(changes, ++s.version, this.now());
  }

  /** Every bucket has every index and is ready for it, as after a deploy. */
  private async bucket(b: number): Promise<GidxBucket> {
    const { check } = await this.digests;
    let x = this.buckets.get(b);
    if (!x) {
      const driver = createNodeSqliteDriver();
      for (const s of GIDX_BUCKET_DDL) driver.exec(s);
      x = { driver, bucket: new GidxBucket(driver, undefined, undefined, this.now) };
      for (const i of this.indexes) x.bucket.ready(i.id, BUILD, x.bucket.announce(i.id, BUILD, check).inc, check);
      this.buckets.set(b, x);
    }
    return x.bucket;
  }

  /** Everything that waits, in every shard. One delivery at a time: a second one waits for the calls of the first. */
  deliver(): Promise<void> {
    const run = async () => {
      const { of, check } = await this.digests;
      for (const [shard, s] of this.shards) {
        for (let work = s.source.work(); work.length; work = s.source.work()) {
          for (const { index, b } of work) {
            const call = s.source.call(index, b, s.version);
            if (!call) continue;
            const { b: _b, pairs, ...rest } = call;
            const message = { ...rest, shard, check, pairs: await Promise.all(pairs.map(async (p) => ({ dk: await of(index, p.key), id: p.id, present: p.present }))) };
            const reply = (await this.bucket(b)).receive(message as Parameters<GidxBucket["receive"]>[0]);
            if (!reply.ok && (reply.why === "old" || reply.why === "secret")) throw new Error("emberTest: an index bucket refused a delivery");
            s.source.answer(call, reply, EPOCH);
          }
        }
      }
    };
    return (this.delivering = this.delivering.then(run, run));
  }

  async digest(index: GidxIndex, key: Uint8Array): Promise<Uint8Array> {
    return (await this.digests).of(index.id, key);
  }

  async ask(index: GidxIndex, key: Uint8Array, dk: Uint8Array, cursor: string | null): Promise<GlobalIndexPage> {
    if (!this.held) await this.deliver();
    const { check } = await this.digests;
    const { work: _work, ...page } = (await this.bucket(gidxBucketOf(index.id, key, BUCKETS))).lookup({ index: index.id, dk, build: BUILD, check, cursor });
    return page;
  }

  close(): void {
    for (const { driver } of this.buckets.values()) driver.close();
    this.buckets.clear();
    this.shards.clear();
  }
}
