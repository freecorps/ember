// The objects that are no app shard have the transaction guard too (docs/design/partial-writes.md §3, #493): the shard
// catalog's buckets and root, System, and the Auth object's outbox and replication. Each kind of turn is stopped at every
// one of its writes, as a kill by the memory limit would, and the object starts again with all of a transaction or none of
// it. The same sweep without the guard must fail. (The Auth object itself: packages/auth/test/cut.)
import { env, runInDurableObject } from "cloudflare:test";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { bucketOf, createEngine, defineSchema, defineTable, DIR_PROTOCOL, GIDX_SWEEP_MS, globalIndexesOf, mutation, v, type CatalogScope, type CreationKey, type DirLayoutRecord } from "@freecorps/ember-server";
import { alarmTime } from "../src/alarm-time.ts";
import { setEmberConfig, type CronDef } from "../src/config.ts";
import { DirBucket, DirRoot, openDirectory, type DirOccupied, type RootHost } from "../src/directory.ts";
import { IndexBucket } from "../src/index-bucket.ts";
import { INDEX_SENDER, IndexSender } from "../src/index-sender.ts";
import { Shard } from "../src/shard.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { drainReplication, enqueueReplica, ensureReplicationTables, requestSnapshot } from "../src/index.ts";
import { catalogPermit, enableCatalog, prepareCatalog, readCatalogPreparation } from "../src/range-enrollment.ts";
import { fixedMutationTurn, publishedTurn, sealTurn, stageOutcomeTurn, rotateOutcomeTurn, retryTurn, ordinaryCatalogTurn, createCatalogTurn, createEnrollmentTurns, createOwnerTurns, createDirectoryTurns, createRootTurn, groupTurn } from "./cut-turns.ts";
import { freshOf, rowsWrittenBy, sweepObject, type OwnTurn } from "./cut-objects.ts";
import { config, outbox, type OutboxBoxInstance, type SyncAuthBoxInstance } from "./worker.ts";

const REC: DirLayoutRecord = { layout: "buckets", n: 16, incarnation: "0123456789abcdef" };
const L = { p: DIR_PROTOCOL, n: REC.n, incarnation: REC.incarnation };
/** Two shards of bucket 3. */
const [A, B] = Array.from({ length: 200 }, (_, i) => `org:${i}`).filter((name) => bucketOf(name, REC.n) === 3) as [string, string];
const ROOT = "11111111-1111-4111-8111-111111111111";
const box = () => freshOf(env.NO_SYNC_BOX as never);

/** The bucket and the root over another object's storage: the root is one per environment, and a sweep needs a new one each time. */
const bucket = (s: DurableObjectState, persisted = true, adopted = true): DirBucket =>
  openDirectory(s.storage, { kind: "bucket", b: 3 }, persisted, async () => (adopted ? { ok: true, adopted: true, p: DIR_PROTOCOL, record: REC, dirDoId: ROOT, state: "open" } : { ok: true, adopted: false, p: DIR_PROTOCOL, dirDoId: ROOT }) as DirOccupied, undefined as never) as DirBucket;
const root = (s: DurableObjectState, persisted = true, host: Partial<RootHost> = {}): DirRoot =>
  openDirectory(s.storage, { kind: "root" }, persisted, undefined as never, {
    layout: () => null,
    gen: () => 0,
    local: false,
    registry: undefined,
    project: "test",
    env: "test",
    evidence: async () => ({ rootDoId: null, traces: false }),
    kinds: async () => ({ ok: true, pairs: [["shards", "org"], ["shards", "user"]] }),
    ...host,
  }) as DirRoot;
const indexBucket = (s: DurableObjectState, persisted = true) => new IndexBucket(s.storage, { kind: "gidx", b: 3 }, persisted);
const IX = ["00000000000000a1", "00000000000000b2"] as const;
/** A shard's request to an index bucket: the first call of two indexes. */
const openings = (nonce: string, was: string | null, more: boolean) => ({ ...L, b: 3, calls: IX.map((index) => ({ kind: "open" as const, check: "s", shard: "org:a", index, build: 1, was, nonce, v: 1, more, pairs: ["d1", "d2"].map((id) => ({ dk: new Uint8Array(16), id, present: true })) })) });
/** Entries to delete, and an alarm to do it. */
const sweepArmed = (d: string) => !/rows _ember_gidx_sweep \[\[/.test(d) || !d.endsWith("alarm null");
const ok = <T extends { ok: boolean }>(a: T): T => (expect(a).toMatchObject({ ok: true }), a);
/** A shard's side of two global indexes, over a table with two rows (docs/design/routing.md §3.6). `open`: it knows an open layout. */
const boxes = defineSchema({ tables: { boxes: defineTable({ a: v.string(), b: v.string() }).index("by_a", ["a"], { global: true }).index("by_b", ["b"], { global: true }) } });
const put = mutation({ args: { a: v.string(), b: v.string() }, handler: (ctx, x) => void (ctx as unknown as { db: { insert(t: string, d: unknown): void } }).db.insert("boxes", x) });
const sender = (s: DurableObjectState, o: { open?: boolean; epoch?: string } = {}) => {
  const driver = new DoSqlDriver(s.storage);
  return new IndexSender({
    driver,
    manifest: boxes.manifest,
    env: { EMBER_GIDX: JSON.stringify(Object.fromEntries(globalIndexesOf(boxes.manifest).map((i) => [i.id, 1]))), EMBER_DIRECTORY_SECRET: "directory-secret-of-the-tests" },
    sendsAs: () => "org:a",
    version: () => 2,
    epoch: () => o.epoch ?? "e1",
    layout: () => (o.open === false ? null : { ...REC, n: 1 }),
    getMeta: (k) => (driver.exec("SELECT v FROM sender_meta WHERE k = ?", k).rows[0]?.v as string | undefined) ?? null,
    setMeta: (k, value) => void driver.exec("INSERT OR REPLACE INTO sender_meta (k, v) VALUES (?, ?)", k, value),
    deleteMeta: (k) => void driver.exec("DELETE FROM sender_meta WHERE k = ?", k),
    armedAt: () => 0,
    arm: () => undefined,
    send: async (_b, a) => ({ ok: true, replies: a.calls.map(() => ({ ok: true, ep: 1 })) }) as never,
    keepAlive: () => undefined,
  });
};
const withRows = (s: DurableObjectState) => {
  s.storage.sql.exec("CREATE TABLE IF NOT EXISTS sender_meta (k TEXT PRIMARY KEY, v TEXT)");
  const engine = createEngine({ schema: boxes, functions: { t: { put } }, driver: new DoSqlDriver(s.storage), compactFormat: 3 });
  engine.migrate();
  for (const n of ["1", "2"]) engine.runMutation("t:put", { a: `a${n}`, b: `b${n}` }, {} as never);
};
const report = { schemaVersion: "s1", dbSize: 4096, lastWrite: 1 };
/** What the root owes, its alarm does: one is never there without the other. */
const owedAndArmed = (d: string) => !/\["(?:id_owed|sentinels_owed|rebuild_owed)"/.test(d) || !d.endsWith("alarm null");

const user = { id: "u1", email: "a@b.c", org: "cut" };
const syncUsers = async (i: SyncAuthBoxInstance) => {
  for (const id of ["u1", "u2"]) await i.writeUser("create", { ...user, id, org: "a" });
};
const seedReplicas = (s: DurableObjectState) => {
  ensureReplicationTables(s.storage.sql);
  for (let i = 0; i < 3; i++) enqueueReplica(s.storage.sql, [{ target: "org:a", table: "auth:member", id: `m${i}`, op: "upsert", doc: { role: "x" } }]);
};
const drainTo = (s: DurableObjectState, deliver: () => Promise<unknown>, more: object = {}) => drainReplication(s.storage, env as never, { source: "auth", snapshot: () => [], deliver: deliver as never, ...more });
const applied = async () => ({ seq: 3, applied: 3, skipped: 0 });

const deployment = { ...REC, bucket: 3, environment: "test", kind: "org", schema: "a".repeat(64) };
const rangeBucket = (s: DurableObjectState, occupy: ConstructorParameters<typeof DirBucket>[3] = async () =>
  ({ ok: true, adopted: true, p: DIR_PROTOCOL, record: REC, dirDoId: ROOT, state: "open" })) =>
  new DirBucket(s.storage, { kind: "bucket", b: 3 }, true, occupy, [deployment]);
const names = (kind: string) => Array.from({ length: 512 }, (_, i) => kind + ":extra" + i)
  .filter(name => bucketOf(name, REC.n) === 3);
const [C, D] = names("org") as [string, string];
const adoptBucket = async (s: DurableObjectState) => ok(await bucket(s, false).register({ ...L, b: 3, shard: A } as never));

// Adopt the layout through an unrelated kind so org still needs occupancy.
const adoptOther = async (s: DurableObjectState) => ok(await bucket(s, false).register({ ...L, b: 3, shard: names("team")[0]! }));
const attempt = (b: DirBucket, scope: CatalogScope, shard = B, id = "00000000-0000-4000-8000-000000000001") => {
  const key = { plan: "single-v1", shard, schema: scope.schema, id } as const;
  return () => b.claimRange(2, { ...key, phase: "claim", copy: null }, { ...key, scope, pristine: true });
};

const turns: Record<string, OwnTurn> = {
  "an adopted bucket prepares a range kind before enabling it": {
    units: ["_ember_rt_meta schema", "_ember_rt_meta"], stub: box, setup: (_i, s) => adoptBucket(s),
    run: (_i, s) => createEnrollmentTurns(bucket(s), deployment),
  },
  "a held range claim writes its registration, counters and both identities": {
    units: ["_ember_dir_gen_counts _ember_dir_origin_counts _ember_dir_shards _ember_dir_stats _ember_range_claims _ember_range_reservations _ember_rt_meta"],
    stub: box, setup: async (_i, s) => {
      await adoptBucket(s);
      const b = bucket(s);
      createEnrollmentTurns(b, deployment);
      b.db.transaction(() => b.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k IN ('agg_due', 'agg_dirty')"));
    },
    run: (_i, s) => createCatalogTurn(rangeBucket(s), deployment, B),
  },
  "first occupancy and the split registration commit together": {
    units: ["_ember_dir_gen_counts _ember_dir_kinds _ember_dir_origin_counts _ember_dir_shards _ember_dir_stats _ember_range_claims _ember_range_reservations"],
    stub: box, setup: async (_i, s) => {
      await adoptOther(s);
      createEnrollmentTurns(bucket(s), deployment);
    },
    run: (_i, s) => createCatalogTurn(rangeBucket(s), deployment, B),
  },
  "a catalog import protects each distinct name of the enrolled kind": {
    units: ["_ember_dir_gen_counts _ember_dir_origin_counts _ember_dir_shards _ember_dir_stats _ember_range_claims _ember_range_reservations"],
    stub: box, setup: async (_i, s) => {
      await adoptBucket(s);
      createEnrollmentTurns(bucket(s), deployment);
    },
    run: (_i, s) => ordinaryCatalogTurn(rangeBucket(s), deployment, [B, C, B]),
  },
  "a range owner stages its schema and binding before activation": {
    units: ["_ember_meta _ember_rt_meta schema", "_ember_rt_meta"], stub: box, run: createOwnerTurns,
  },
  "a range directory journals first creation and publishes its whole map": {
    units: ["_ember_rt_meta schema", "_ember_rt_meta", "_ember_rt_meta", "_ember_rt_meta"], stub: box, run: createDirectoryTurns,
  },
  "a published owner commits its root insert and encoded answer together": {
    units: ["_ember_range_results_2 notes"], stub: box, setup: publishedTurn(true), run: publishedTurn(false),
  },
  "a published owner commits a child, its forward and the answer with its parent": {
    units: ["_ember_range_forwards _ember_range_results_2 notes replies"], stub: box,
    setup: publishedTurn(true, true), run: publishedTurn(false, true),
  },
  "a fixed interval commits a generated root and its retained answer together": {
    units: ["_ember_range_results_2 notes"], stub: box, setup: fixedMutationTurn(true), run: fixedMutationTurn(false),
  },
  "a static owner stages both outcome generations": {
    units: ["schema"], stub: box, run: stageOutcomeTurn,
  },
  "an outcome rolls over one generation with the effect": {
    units: ["_ember_range_results_2 effects schema"], stub: box, setup: rotateOutcomeTurn("setup"), run: rotateOutcomeTurn("next"),
  },
  "an idle owner replaces both expired outcome generations with the effect": {
    units: ["_ember_range_results_1 _ember_range_results_3 effects schema"], stub: box, setup: rotateOutcomeTurn("setup"), run: rotateOutcomeTurn("idle"),
  },
  "a range seal preserves both resident answers and both markers together": {
    units: ["_ember_dedup_1 _ember_rt_meta"], stub: box, setup: sealTurn(true), run: sealTurn(false),
  },
  "a range mutation and its stored answer commit together": {
    units: ["effects outcomes"], stub: box, setup: retryTurn(true), run: retryTurn(false),
  },
  "a range group reattaches with its descendants": {
    units: ["_ember_range_forwards items parts"], stub: box, setup: groupTurn("create"), run: groupTurn("open"),
  },
  "a root range's initial schema and token index": { units: ["_ember_meta schema"], stub: box, run: createRootTurn },
  "a bucket's first start": { units: ["_ember_rt_meta schema", "schema"], stub: box, run: (_i, s) => void bucket(s, false) },
  "a registration with its report": {
    units: ["_ember_dir_gen_counts _ember_dir_kinds _ember_dir_origin_counts _ember_dir_schema_counts _ember_dir_schemas _ember_dir_shards _ember_dir_stats _ember_rt_meta"],
    stub: box,
    setup: (_i, s) => void bucket(s, false),
    run: async (_i, s) => ok(await bucket(s).register({ ...L, b: 3, shard: A, report: { epoch: 1, seq: 1, ...report } } as never)),
  },
  "a report that moves a shard to another schema": {
    units: ["_ember_dir_schema_counts _ember_dir_schemas _ember_dir_shards _ember_dir_stats"],
    stub: box,
    setup: async (_i, s) => ok(await bucket(s, false).register({ ...L, b: 3, shard: A, report: { epoch: 1, seq: 1, ...report } } as never)),
    run: (_i, s) => ok(bucket(s).report({ ...L, b: 3, shard: A, epoch: 1, seq: 2, report: { ...report, schemaVersion: "s2", dbSize: 8192 } } as never)),
  },
  "a report fence": { units: ["_ember_dir_gen_counts _ember_dir_kinds _ember_dir_origin_counts _ember_dir_shards _ember_dir_stats _ember_rt_meta"], stub: box, setup: (_i, s) => void bucket(s, false), run: async (_i, s) => ok(await bucket(s).fence({ ...L, b: 3, shard: A } as never)) },
  "the legacy rows' copy, and an aborted one dropped": {
    units: ["_ember_dir_gen_counts _ember_dir_kinds _ember_dir_origin_counts _ember_dir_shards _ember_dir_stats _ember_rt_meta", "_ember_dir_gen_counts _ember_dir_kinds _ember_dir_origin_counts _ember_dir_shards _ember_dir_stats _ember_rt_meta"],
    stub: box,
    setup: (_i, s) => void bucket(s, false),
    run: async (_i, s) => {
      ok(await bucket(s).import({ ...L, b: 3, rows: [{ shard: A, registeredAt: 1 }, { shard: B, registeredAt: 2 }] } as never));
      ok(await bucket(s, true, false).wipe());
    },
  },
  "the root adopts a layout": { units: ["_ember_rt_meta schema", "_ember_rt_meta", "_ember_rt_meta alarm"], stub: box, run: async (_i, s) => ok(await root(s, false).adopt({ record: REC })), pair: owedAndArmed },
  "a bucket's first contact with the root": {
    units: ["_ember_dir_occupancy _ember_dir_sentinels _ember_rt_meta alarm schema"],
    stub: box,
    setup: async (_i, s) => {
      ok(await root(s, false).adopt({ record: REC }));
      s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'id_owed'");
      await s.storage.deleteAlarm();
    },
    run: async (_i, s) => ok(await root(s).occupy({ p: DIR_PROTOCOL, b: 1, pairs: [["shards", "org"], ["shards", "user"]], layout: L } as never)),
    pair: owedAndArmed,
  },
  // Its storage was lost: the decision, the loss it records itself (no registry), the rebuild, and what the alarm does next.
  "a root that was reset": {
    units: [
      // The call: its tables, the decision, the loss, the older identity it names (known by then: only the alarm again), the pair.
      "_ember_rt_meta schema", "_ember_rt_meta alarm", "_ember_dir_losses _ember_dir_rebuilds _ember_rt_meta alarm schema", "alarm", "_ember_dir_occupancy _ember_dir_sentinels _ember_rt_meta alarm schema",
      // The alarm: the rebuild, a bucket at a time (the first brings another kind), its end, the identity.
      "_ember_dir_occupancy _ember_dir_rebuilds _ember_dir_sentinels alarm", ...Array.from({ length: REC.n - 1 }, () => "_ember_dir_occupancy _ember_dir_rebuilds"), "_ember_rt_meta", "_ember_rt_meta",
    ],
    stub: box,
    run: async (_i, s) => {
      const layout = () => REC as never; // the root's own secret
      ok(await root(s, false, { layout }).occupy({ p: DIR_PROTOCOL, b: 1, pairs: [["shards", "org"]], layout: L, rootDoId: "22222222-2222-4222-8222-222222222222" } as never));
      await root(s, true, { layout }).duties();
    },
    pair: owedAndArmed,
  },
  "an aborted migration": {
    units: ["_ember_rt_meta schema"],
    stub: box,
    setup: async (_i, s) => void ok(await root(s, false).adopt({ record: REC, closed: true })),
    run: async (_i, s) => ok(await root(s).abort({ incarnation: REC.incarnation })),
    pair: owedAndArmed,
  },
  "an index bucket's first start": { units: ["_ember_rt_meta schema"], stub: box, run: (_i, s) => void indexBucket(s, false) },
  "an index bucket from before the projections, started by a version with them": {
    units: ["schema"],
    stub: box,
    setup: (_i, s) => {
      indexBucket(s, false);
      for (const t of ["_ember_proj", "_ember_proj_ord"]) s.storage.sql.exec(`DROP TABLE ${t}`);
    },
    run: (_i, s) => void indexBucket(s),
  },
  "a shard's first calls to an index bucket": { units: ["_ember_gidx _ember_gidx_indexes _ember_gidx_sources _ember_rt_meta sqlite_sequence"], stub: box, setup: (_i, s) => void indexBucket(s, false), run: (_i, s) => ok(indexBucket(s).receive(openings("n1", null, false))) },
  "an epoch that ends in an index bucket, and the sweep of what it left": {
    units: ["_ember_gidx _ember_gidx_sources _ember_gidx_sweep alarm", "_ember_gidx _ember_gidx_sweep"],
    stub: box,
    setup: (_i, s) => {
      const b = indexBucket(s, false);
      ok(b.receive(openings("n1", null, false)));
      s.storage.sql.exec("INSERT INTO _ember_gidx SELECT ix, dk, src, 'undone', ep FROM _ember_gidx WHERE id = 'd1'");
    },
    run: (_i, s) => {
      ok(indexBucket(s).receive(openings("n2", "n1", false)));
      // The pass waits until then.
      const late = vi.spyOn(Date, "now").mockReturnValue(Date.now() + GIDX_SWEEP_MS);
      try {
        indexBucket(s).work();
      } finally {
        late.mockRestore();
      }
    },
    pair: sweepArmed,
  },
  "an index removed from an index bucket": {
    units: ["_ember_gidx_indexes alarm sqlite_sequence", "_ember_gidx alarm"],
    stub: box,
    setup: (_i, s) => void ok(indexBucket(s, false).receive(openings("n1", null, false))),
    run: (_i, s) => {
      ok(indexBucket(s).manage({ ...L, b: 3, ops: [{ op: "remove", index: IX[0], upTo: 1 }] }));
      indexBucket(s).work();
    },
    pair: (d) => !/rows _ember_gidx_indexes [^\n]*\[\d+,null,/.test(d) || !d.endsWith("alarm null"),
  },
  "a shard's first start with global indexes": { units: ["_ember_gidx_state schema"], stub: box, setup: (_i, s) => withRows(s), run: (_i, s) => sender(s).boot(true) },
  "its history broke while it knew of no open layout": {
    units: ["_ember_gidx_job _ember_gidx_state schema sender_meta"],
    stub: box,
    setup: (_i, s) => {
      withRows(s);
      sender(s, { open: false }).restored("e2");
    },
    run: (_i, s) => sender(s, { epoch: "e2" }).boot(false),
    // The flag, or what it asked for.
    pair: (d) => d.includes("gidx_broken") !== /rows _ember_gidx_job \[\[/.test(d),
  },
  "a resend, from the openings to the last answer": {
    // The opening of both; then for each index: the resend starts, its page is read and sent, its state takes the build, `more` ends.
    units: [
      "_ember_gidx_job _ember_gidx_lanes", "_ember_gidx_job", "_ember_gidx_lanes", "_ember_gidx_job _ember_gidx_state",
      "_ember_gidx_job", "_ember_gidx_lanes", "_ember_gidx_job _ember_gidx_state", "_ember_gidx_lanes",
    ],
    stub: box,
    setup: (_i, s) => {
      withRows(s);
      const x = sender(s);
      x.boot(true);
      x.restored("e1");
    },
    run: async (_i, s) => {
      const x = sender(s);
      // Its run, one step after the other: a reset while the real one waits would leave it waiting for good.
      const { next, deliver } = x as unknown as { next(): { groups: Array<{ b: number }>; step: boolean }; deliver(b: number, group: unknown): Promise<void> };
      for (;;) {
        const { groups, step } = next.call(x);
        for (const g of groups) await deliver.call(x, g.b, g);
        if (!groups.length && !step) break;
      }
      expect(Object.values(x.done())).toEqual([1, 1]);
    },
  },
  "a cron tick": {
    units: ["_ember_cron_tick _ember_crons"],
    stub: () => freshOf(env.SYSTEM as never),
    run: async (i: { tick(at: number): Promise<{ dispatched: unknown[] }> }) => expect((await i.tick(Date.now())).dispatched).toHaveLength(2),
  },
  "a cron tick whose dispatches fail, and the alarm that retries them": {
    units: ["_ember_cron_tick _ember_crons alarm"],
    stub: () => freshOf(env.SYSTEM as never),
    run: async (i: { tick(at: number): Promise<{ errors: unknown[] }>; env: Record<string, unknown> }) => {
      const { SHARD } = i.env;
      i.env.SHARD = { idFromName: (n: string) => n, get: () => ({ enqueueJob: () => Promise.reject(new Error("the shard is down")) }) };
      try {
        expect((await i.tick(Date.now())).errors).toHaveLength(2);
      } finally {
        i.env.SHARD = SHARD;
      }
    },
    pair: (d) => !d.includes("the shard is down") || !d.endsWith("alarm null"),
  },
  "a user's profile row, its journal row and the alarm": {
    units: ["_ember_outbox _ember_user_journal alarm sqlite_sequence"],
    stub: () => freshOf(env.OUTBOX as never),
    setup: async (i: OutboxBoxInstance, s) => (await i.writeUser("create", user, false), await s.storage.deleteAlarm()),
    run: (i: OutboxBoxInstance) => i.change("create", user),
    pair: (d) => !d.includes("create:u1:") || !d.endsWith("alarm null"),
    armsAtStart: true,
  },
  "profile rows recovered from the journal": {
    units: ["_ember_outbox _ember_user_journal sqlite_sequence", "_ember_outbox _ember_user_journal sqlite_sequence", "_ember_outbox", "_ember_outbox"],
    stub: () => freshOf(env.OUTBOX as never),
    setup: async (i: OutboxBoxInstance, s) => {
      await i.writeUser("create", user, false);
      await i.writeUser("update", user, false);
      await s.storage.setAlarm(Date.now() + 9_000_000);
    },
    run: async (i: OutboxBoxInstance, s) => void (await outbox.drain(s.storage, { SHARD: { idFromName: () => ({}), get: () => ({ mutation: async () => ({ ok: true }) }) } }, (id) => i.userForSync(id))),
  },
  // A restore of an app shard: every user sent to it after its mark gets a row again.
  "an audit's rows and their alarm": {
    units: ["_ember_auth_user_sev _ember_outbox alarm sqlite_sequence"],
    stub: () => freshOf(env.SYNC_AUTH as never),
    setup: async (i: SyncAuthBoxInstance, s) => (await syncUsers(i), await s.storage.deleteAlarm()),
    run: async (i: SyncAuthBoxInstance) => expect(await i.appSyncAudit("org:a", 0)).toMatchObject({ sent: 2 }),
    pair: (d) => !d.includes("audit:") || !d.endsWith("alarm null"),
  },
  // It minted a lineage, which every app shard is owed, and has no row of its own to send.
  "a new lineage and its announcement, minted by an audit that sends nothing": {
    // (The table is there: the end of the calls in `setup` read the lineage, for the alarm of #1011.)
    units: ["_ember_replication_meta alarm"],
    stub: () => freshOf(env.SYNC_AUTH as never),
    setup: async (i: SyncAuthBoxInstance, s) => (await syncUsers(i), await s.storage.deleteAlarm()),
    run: async (i: SyncAuthBoxInstance) => expect(await i.appSyncAudit("org:none", 0, undefined, "0".repeat(32))).toMatchObject({ sent: 0 }),
    pair: (d) => !d.includes("outbox_announce") || !d.endsWith("alarm null"),
  },
  // The table an older runtime made, rebuilt once: rows kept.
  "the outbox rebuilt without its unique index": {
    units: ["_ember_replication_meta schema", "alarm"],
    stub: box,
    setup: (_i, s) => {
      s.storage.sql.exec("CREATE TABLE _ember_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, fn TEXT NOT NULL, shard TEXT NOT NULL, event TEXT NOT NULL, args TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, dead INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at INTEGER NOT NULL)");
      s.storage.sql.exec("INSERT INTO _ember_outbox (key, fn, shard, event, args, next_at, created_at) VALUES ('k1', 'users:sync', 'org:a', 'create', '{}', ?, 1)", Date.now() + 9_000_000);
    },
    run: (_i, s) => outbox.drain(s.storage, {}),
  },
  "replicated rows delivered": { units: ["_ember_replication _ember_replication_targets"], stub: box, setup: (_i, s) => seedReplicas(s), run: async (_i, s) => expect(await drainTo(s, applied)).toMatchObject({ delivered: 3 }) },
  // Its number first, saved before it is sent (#597).
  "a snapshot delivered": {
    units: ["_ember_replication_meta", "_ember_replication _ember_replication_targets"],
    stub: box,
    setup: (_i, s) => (seedReplicas(s), requestSnapshot(s.storage.sql, "org:a")),
    run: async (_i, s) => expect(await drainTo(s, applied)).toMatchObject({ snapshots: 1 }),
  },
  "replicated rows parked": {
    units: ["_ember_replication _ember_replication_targets"],
    stub: box,
    setup: (_i, s) => seedReplicas(s),
    run: async (_i, s) => expect(await drainTo(s, () => Promise.reject(new Error("no")), { maxAttempts: 1 })).toMatchObject({ failed: 1 }),
  },
};

describe("a turn of an object with its own storage, stopped at every one of its writes", () => {
  setEmberConfig({ ...config, crons: ["one", "two"].map((name) => ({ name, schedule: "* * * * *", shard: "org:cut-crons", fn: "jobs:record", args: { label: name } }) as CronDef) });
  const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const { paceMs } = INDEX_SENDER;
  INDEX_SENDER.paceMs = 0;
  afterAll(() => {
    INDEX_SENDER.paceMs = paceMs;
    quiet.mockRestore();
    setEmberConfig(config);
  });
  for (const [name, t] of Object.entries(turns)) {
    it(name, async () => {
      const guarded = await sweepObject(t);
      expect(guarded).toMatchObject({ torn: [], apart: [] });
      expect(guarded.units, "what it saves one after the other").toEqual(t.units);
      expect(guarded.inside, "it has a transaction of several writes").toBeGreaterThan(0);
      const without = await sweepObject(t, true);
      expect(without.torn.length, "the sweep sees a half-saved transaction").toBeGreaterThan(0);
    });
  }
});

describe("a turn that changes little or nothing pays for no guard", () => {
  afterAll(() => setEmberConfig(config));
  it("a minute with no cron due: the tick mark alone; one that dispatches: its rows and the guard's two", async () => {
    // Due at minute 0 of each hour.
    setEmberConfig({ ...config, crons: [{ name: "hourly", schedule: "0 * * * *", shard: "org:cut-crons", fn: "jobs:record", args: { label: "hourly" } } as CronDef] });
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 48 * 3_600_000;
    await runInDurableObject(freshOf(env.SYSTEM as never)(), async (i, s) => {
      const tick = (at: number) => rowsWrittenBy(s.storage, () => (i as unknown as { tick(at: number): Promise<unknown> }).tick(at));
      await tick(hour);
      expect(await tick(hour + 60_000)).toBe(1);
      expect(await tick(hour + 120_000)).toBe(1);
      expect(await tick(hour + 120_000)).toBe(0);
      expect(await tick(hour + 3_600_000)).toBe(4);
    });
  });
  it("an index bucket started again: nothing", async () => {
    await runInDurableObject(box()(), async (_i, s) => {
      indexBucket(s, false);
      expect(await rowsWrittenBy(s.storage, async () => void indexBucket(s))).toBe(0);
    });
  });
  it("a registration again, and a bucket's pairs told to the root again: nothing", async () => {
    await runInDurableObject(box()(), async (_i, s) => {
      const args = { ...L, b: 3, shard: A };
      ok(await bucket(s, false).register(args as never));
      const again = bucket(s);
      expect(await rowsWrittenBy(s.storage, async () => ok(await again.register(args as never)))).toBe(0);
    });
    await runInDurableObject(box()(), async (_i, s) => {
      const r = root(s, false);
      ok(await r.adopt({ record: REC }));
      const occupy = async () => ok(await r.occupy({ p: DIR_PROTOCOL, b: 1, pairs: [["shards", "org"], ["shards", "user"]], layout: L } as never));
      expect(await rowsWrittenBy(s.storage, occupy)).toBeGreaterThan(0);
      expect(await rowsWrittenBy(s.storage, occupy)).toBe(0);
    });
  });
  it("a bucket's watch, every minute while one runs: its row", async () => {
    await runInDurableObject(box()(), async (_i, s) => {
      const b = bucket(s, false);
      b.bootWatch(1, Date.now());
      expect(await rowsWrittenBy(s.storage, () => b.fireWatch(Date.now() + 60_000, 3_600_000))).toBe(1);
    });
  });
});

describe("range enrollment in an adopted bucket", () => {
  it("shares a cold occupancy call, grants one creator and replays with no further root call", async () => {
    await runInDurableObject(box()(), async (_i, s) => {
      await adoptOther(s);
      const calls: unknown[] = [];
      const b = rangeBucket(s, async a => {
        calls.push(a);
        return { ok: true, adopted: true, p: DIR_PROTOCOL, record: REC, dirDoId: ROOT, state: "open" };
      });
      const scope = prepareCatalog(b, deployment);
      const one = attempt(b, scope), two = attempt(b, scope, B, "00000000-0000-4000-8000-000000000002");
      expect(await one()).toMatchObject({ ok: false });
      expect(calls).toHaveLength(0);
      expect(enableCatalog(b, deployment, scope)).toBe(true);
      const answers = await Promise.all([one(), two(), one()]);
      expect(answers[0]).toEqual(answers[2]);
      expect(answers[0]!.ok).not.toBe(answers[1]!.ok);
      expect(b.stats().shards).toBe(2);
      const winner = answers[0]!.ok ? one : two;
      expect(await rowsWrittenBy(s.storage, async () => ok(await winner()))).toBe(0);
      expect(calls).toEqual([{ p: DIR_PROTOCOL, b: 3, rootDoId: ROOT, layout: { n: REC.n, incarnation: REC.incarnation }, pairs: [["shards", "org"]] }]);
    });
  });

  it.each(["ordinary", "disable", "replacement", "closed", "wrong-layout", "lost-reply"])(
    "rechecks a cold claim after occupancy (%s)", async event => {
      await runInDurableObject(box()(), async (_i, s) => {
        await adoptOther(s);
        const concurrent = rangeBucket(s);
        let calls = 0;
        const b = rangeBucket(s, async () => {
          calls++;
          if (event === "ordinary") ok(await concurrent.register({ ...L, b: 3, shard: B }));
          if (event === "disable") concurrent.db.transaction(() =>
            concurrent.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k GLOB 'range:*:org'"));
          if (event === "lost-reply" && calls === 1) throw new Error("lost root reply");
          return { ok: true, adopted: true, p: DIR_PROTOCOL, record: event === "wrong-layout" ? { ...REC, n: 32 } : REC,
            dirDoId: event === "replacement" ? "other" : ROOT, state: event === "closed" ? "closed" : "open" };
        });
        const scope = prepareCatalog(b, deployment);
        expect(enableCatalog(b, deployment, scope)).toBe(true);
        const claim = attempt(b, scope);
        if (event === "lost-reply") await expect(claim()).rejects.toThrow("lost root reply");
        else expect(await claim()).toMatchObject({ ok: false, code: event === "closed" ? "DirectoryClosed" : "DirectoryMismatch" });
        expect(calls).toBe(1);
        expect(b.db.sql.exec("SELECT hex(identity) AS v FROM _ember_range_claims").toArray())
          .toEqual(event === "ordinary" ? [{ v: "00" }] : []);
        expect(b.kinds()).toMatchObject({ rootDoId: ROOT });
        expect(b.db.sql.exec("SELECT grp FROM _ember_dir_kinds WHERE grp = 'org'").toArray())
          .toHaveLength(event === "ordinary" ? 1 : 0);
        if (event === "lost-reply") {
          ok(await claim());
          expect(calls).toBe(2);
        }
      });
    });

  it("charges the shared admission window and sheds an existing name before a new one", async () => {
    await runInDurableObject(box()(), async (_i, s) => {
      await adoptBucket(s);
      const b = rangeBucket(s);
      const scope = prepareCatalog(b, deployment);
      expect(enableCatalog(b, deployment, scope)).toBe(true);
      const old = attempt(b, scope), fresh = attempt(b, scope, C), last = attempt(b, scope, D);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      try {
        ok(await old());
        for (let i = 1; i < 800; i++) b.get({ b: 3, shard: B });
        expect(await old()).toMatchObject({ ok: false, code: "DirectoryBusy", retryAfterMs: expect.any(Number) });
        ok(await fresh());
        for (let i = 801; i < 950; i++) b.get({ b: 3, shard: B });
        expect(await last()).toMatchObject({ ok: false, code: "DirectoryBusy", retryAfterMs: expect.any(Number) });
        expect(b.stats().shards).toBe(3);
      } finally { clock.mockRestore(); }
    });
  });

  it("commits one held claim, refuses conflicting or damaged records and replays without writes", async () => {
    await runInDurableObject(box()(), async (_i, s) => {
      await adoptBucket(s);
      const b = rangeBucket(s);
      const scope = prepareCatalog(b, deployment);
      const shard = Array.from({ length: 512 }, (_, i) => "org:x:\0" + i).find(name => bucketOf(name, REC.n) === b.b)!;
      const key = { plan: "single-v1", shard, schema: deployment.schema, id: "00000000-0000-4000-8000-000000000001" } as const;
      const rival = { ...key, id: "00000000-0000-4000-8000-000000000002" };
      const existing = { ...key, shard: A };
      // Claim precedes owner selection. Only the creation id exists at this point.
      const request = (creator: CreationKey) => ({ ...creator, phase: "claim", copy: null } as const);
      const probe = (creator: CreationKey) => ({ ...creator, scope, pristine: true } as const);
      const claim = (target = b) => target.claimRange(2, request(key), probe(key));
      expect(await claim()).toMatchObject({ ok: false, reason: "range-identity" });
      expect(enableCatalog(b, deployment, scope)).toBe(true);
      expect(await b.claimRange(2, request(existing), probe(existing))).toMatchObject({ ok: false, reason: "range-identity" });
      // The name is still free. A different creator's probe cannot authorize a first insert.
      expect(await b.claimRange(2, request(key), probe(rival))).toMatchObject({ ok: false, reason: "range-identity" });
      expect(await claim()).toEqual({ ...key, ok: true, kind: "claimed" });
      expect(b.stats().shards).toBe(2);
      for (const table of ["_ember_range_claims", "_ember_range_reservations"])
        expect(s.storage.sql.exec(`SELECT hex(identity) AS v FROM ${table} WHERE kind = 'org' AND key = ?`, shard.slice(4)).one().v)
          .toBe(("01" + key.id.replaceAll("-", "") + key.schema).toUpperCase());
      expect(await rowsWrittenBy(s.storage, async () => {
        const reopened = rangeBucket(s);
        expect(await claim(reopened)).toEqual({ ...key, ok: true, kind: "claimed" });
        // With the stored identity fixed, vary only the probe. Then use a valid
        // request/probe pair for the same name and vary only the creation id.
        expect(await reopened.claimRange(2, request(key), probe(rival))).toMatchObject({ ok: false, reason: "range-identity" });
        expect(await reopened.claimRange(2, request(rival), probe(rival))).toMatchObject({ ok: false, reason: "range-identity" });
      })).toBe(0);
      // A different free name in this bucket is a first insert, not a replay.
      const independent = { ...rival, shard: B };
      expect(await b.claimRange(2, request(independent), probe(independent)))
        .toEqual({ ...independent, ok: true, kind: "claimed" });
      expect(b.stats().shards).toBe(3);
    });
  });

  it.each(["DELETE FROM _ember_dir_kinds", "DELETE FROM _ember_dir_shards",
    "UPDATE _ember_dir_shards SET malformed = 1", "DELETE FROM _ember_range_claims", "DELETE FROM _ember_range_reservations",
    "UPDATE _ember_range_claims SET identity = x'00'", "UPDATE _ember_range_reservations SET identity = x'ff'"])(
    "cannot replay after %s", async sql => {
      await runInDurableObject(box()(), async (_i, s) => {
        await adoptBucket(s);
        const b = rangeBucket(s);
        const scope = prepareCatalog(b, deployment);
        expect(enableCatalog(b, deployment, scope)).toBe(true);
        const claim = attempt(b, scope);
        ok(await claim());
        b.db.transaction(() => b.db.sql.exec(sql));
        expect(await claim()).toMatchObject({ ok: false, reason: "range-identity" });
      });
    });

  it.each(["_ember_dir_shards", "_ember_range_claims", "_ember_range_reservations"])("protects a split name before and after losing its row in %s", async table => {
    await runInDurableObject(box()(), async (_i, s) => {
      await adoptBucket(s);
      const b = rangeBucket(s);
      createEnrollmentTurns(b, deployment);
      await createCatalogTurn(b, deployment, B);
      const args = { ...L, b: 3, shard: B };
      const denied = { ok: false, code: "DirectoryMismatch", reason: "range-identity" };
      const again = rangeBucket(s);
      expect(await again.register({ ...args, rereg: true, gen: 3 })).toMatchObject(denied);
      expect(s.storage.sql.exec("SELECT gen FROM _ember_dir_shards WHERE kind = 'org' AND key = ?", B.slice(4)).one().gen).toBe(2);
      const old = { ...report, epoch: 9, seq: 10 };
      expect(await rowsWrittenBy(s.storage, async () => {
        expect(await b.register({ ...args, report: old })).toMatchObject(denied);
        expect(await b.fence(args)).toMatchObject(denied);
        expect(b.report({ ...args, report, epoch: 9, seq: 10 })).toMatchObject(denied);
        expect(await b.import({ ...args, rows: [C, D, B].map(shard => ({ shard, registeredAt: 1 })) })).toMatchObject(denied);
        expect(await b.wipe()).toMatchObject(denied);
      })).toBe(0);
      expect(b.stats()).toMatchObject({ shards: 2, bytes: 0 });
      await createCatalogTurn(b, deployment, B);
      b.db.transaction(() => b.db.sql.exec(`DELETE FROM ${table} WHERE kind = 'org' AND key = ?`, B.slice(4)));
      expect(await b.register(args)).toMatchObject(denied);
      expect(await b.fence(args)).toMatchObject(denied);
      expect(b.report({ ...args, report, epoch: 9, seq: 10 })).toMatchObject(denied);
      expect(await b.import({ ...args, rows: [{ shard: B, registeredAt: 1 }] })).toMatchObject(denied);
    });
  });

  it("reserves an ordinary winner once, preserves report ordering and rejects partial evidence", async () => {
    await runInDurableObject(box()(), async (_i, s) => {
      await adoptBucket(s);
      const b = rangeBucket(s);
      const pin = prepareCatalog(b, deployment);
      const args = { ...L, b: 3, shard: B };
      const denied = { ok: false, reason: "range-identity" };
      expect(await b.register(args)).toMatchObject(denied);
      expect(enableCatalog(b, deployment, pin)).toBe(true);
      expect(b.report({ ...args, report, epoch: 1, seq: 1 })).toMatchObject(denied);
      const carried = { ...report, epoch: 1, seq: 1 };
      ok(await b.register({ ...args, report: carried }));
      expect(b.report({ ...args, report, epoch: 1, seq: 1 })).toMatchObject({ ok: true, applied: false });
      expect(b.report({ ...args, report, epoch: 1, seq: 2 })).toMatchObject({ ok: true, applied: true });
      expect(await b.fence(args)).toMatchObject({ ok: true, epoch: 2 });
      const creator = { plan: "single-v1", shard: B, schema: pin.schema, id: "00000000-0000-4000-8000-000000000001" } as const;
      expect(await b.claimRange(2, { ...creator, phase: "claim", copy: null }, { ...creator, scope: pin, pristine: true })).toMatchObject({ ok: false, reason: "range-identity" });
      const other = names("team")[0]!;
      ok(await b.fence({ ...args, shard: C }));
      await ordinaryCatalogTurn(b, deployment, [D, other, D]);
      expect(await rowsWrittenBy(s.storage, async () => {
        ok(await b.register(args));
        expect(await b.import({ ...args, rows: [{ shard: D, registeredAt: 100 }] })).toMatchObject({ ok: true, inserted: 0 });
      })).toBe(0);
      for (const table of ["_ember_range_claims", "_ember_range_reservations"])
        expect(b.db.sql.exec(`SELECT kind, key, hex(identity) AS v FROM ${table} ORDER BY key`).toArray())
          .toEqual([B, C, D].sort().map(shard => ({ kind: "org", key: shard.slice(4), v: "00" })));
      b.db.transaction(() => b.db.sql.exec("DELETE FROM _ember_range_reservations WHERE key = ?", B.slice(4)));
      expect(b.report({ ...args, report, epoch: 3, seq: 1 })).toMatchObject(denied);
      expect(await b.register(args)).toMatchObject(denied);
      expect(await b.fence(args)).toMatchObject(denied);
    });
  });

  it("reopens a configured bucket only on confirmation from its original root", async () => {
    await runInDurableObject(box()(), async (_i, s) => {
      await adoptBucket(s);
      const b = rangeBucket(s);
      createEnrollmentTurns(b, deployment);
      b.db.transaction(() => b.db.sql.exec("INSERT INTO _ember_rt_meta VALUES ('dir_state', 'closed')"));
      const args = { ...L, b: 3, shard: B };
      const rechecks: string[] = [];
      const reopen = (dirDoId: string) => rangeBucket(s, async a => {
        if (!a.pairs.length) rechecks.push(dirDoId);
        return { ok: true, adopted: true, p: DIR_PROTOCOL, record: REC, dirDoId, state: "open" };
      });
      const other = "22222222-2222-4222-8222-222222222222";
      expect(await reopen(other).fence(args)).toMatchObject({ ok: false, code: "DirectoryClosed" });
      expect(await reopen(other).register(args)).toMatchObject({ ok: false, code: "DirectoryClosed" });
      expect(b.sum()).toMatchObject({ state: "closed", count: 1 });
      ok(await reopen(ROOT).register(args));
      expect(rechecks).toEqual([other, other, ROOT]);
      expect(b.sum()).toMatchObject({ state: "open", count: 2 });
    });
  });

  it("checks ownership after occupancy and rejects a different root in the same batch", async () => {
    await runInDurableObject(box()(), async (_i, s) => {
      await adoptBucket(s);
      const b = rangeBucket(s);
      createEnrollmentTurns(b, deployment);
      const rows = [names("team")[0]!, B].map(shard => ({ shard, registeredAt: 1 }));
      const late = rangeBucket(s, async () => {
        await createCatalogTurn(b, deployment, B);
        return { ok: true, adopted: true, p: DIR_PROTOCOL, record: REC, dirDoId: ROOT, state: "open" };
      });
      expect(await late.import({ ...L, b: 3, rows })).toMatchObject({ ok: false, reason: "range-identity" });
      expect(b.stats().shards).toBe(2);
      const replaced = rangeBucket(s, async () =>
        ({ ok: true, adopted: true, p: DIR_PROTOCOL, record: REC, dirDoId: "other", state: "open" }));
      expect(await replaced.import({ ...L, b: 3, rows: [rows[0]!, { shard: C, registeredAt: 1 }] }))
        .toMatchObject({ ok: false, reason: "range-identity" });
      await createCatalogTurn(b, deployment, B);
      expect(b.stats().shards).toBe(2);
    });
  });

  it("never recreates or adopts a leftover, missing or changed table", async () => {
    await runInDurableObject(box()(), async (_i, s) => {
      await adoptBucket(s);
      const b = bucket(s);
      expect(() => s.storage.transactionSync(() => {
        s.storage.sql.exec("CREATE TABLE _ember_range_reservations (v INTEGER)");
        expect(() => prepareCatalog(b, deployment)).toThrow();
        expect(s.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = '_ember_range_claims'").toArray()).toEqual([]);
        throw new Error("rollback fixture");
      })).toThrow("rollback fixture");
      const pin = prepareCatalog(b, deployment);
      for (const change of ["DROP TABLE _ember_range_claims", "ALTER TABLE _ember_range_reservations ADD COLUMN v INTEGER"]) {
        expect(() => s.storage.transactionSync(() => {
          s.storage.sql.exec(change);
          expect(() => prepareCatalog(b, deployment)).toThrow(/catalog tables/);
          expect(() => enableCatalog(b, deployment, pin)).toThrow(/catalog tables/);
          expect(() => catalogPermit(b, deployment)).toThrow(/catalog tables/);
          throw new Error("rollback fixture");
        })).toThrow("rollback fixture");
      }
    });
  });

  it("shares a storage lifetime across kinds but never their permissions", async () => {
    await runInDurableObject(box()(), async (_i, s) => {
      await adoptBucket(s);
      const b = bucket(s);
      expect(() => catalogPermit(b, deployment)).toThrow(/Missing/);
      expect(() => readCatalogPreparation(b, deployment)).toThrow(/Missing/);
      const pin = prepareCatalog(b, deployment);
      expect(catalogPermit(b, deployment)).toBeNull();
      expect(enableCatalog(b, deployment, { ...pin, environment: "other" })).toBe(false);
      expect(catalogPermit(b, deployment)).toBeNull();
      expect(enableCatalog(b, deployment, pin)).toBe(true);
      const other = { ...deployment, kind: "team" };
      expect(await rowsWrittenBy(s.storage, async () => {
        expect(readCatalogPreparation(b, deployment)).toEqual(pin);
        expect(readCatalogPreparation(b, other)).toBeNull();
      })).toBe(0);
      expect(enableCatalog(b, other, { ...pin, kind: other.kind })).toBe(false);
      const noDraw = (): never => { throw new Error("redrew storage UUID"); };
      const team = prepareCatalog(b, other, noDraw);
      expect(team).toEqual({ ...pin, kind: other.kind });
      expect(enableCatalog(b, other, pin)).toBe(false);
      expect(catalogPermit(b, other)).toBeNull();

      expect(await rowsWrittenBy(s.storage, async () => {
        const again = bucket(s);
        ok(await again.register({ ...L, b: 3, shard: A } as never));
        expect(prepareCatalog(again, deployment, noDraw)).toEqual(pin);
        expect(enableCatalog(again, deployment, pin)).toBe(true);
        expect(again.db.transaction(() => catalogPermit(again, deployment))).toEqual(pin);
        expect(catalogPermit(again, other)).toBeNull();
      })).toBe(0);
    });
  });

  it("refuses a delayed activation even after the same layout is adopted again", async () => {
    const old = await runInDurableObject(box()(), async (_i, s) => {
      await adoptBucket(s);
      return prepareCatalog(bucket(s), deployment);
    });
    await runInDurableObject(box()(), async (_i, s) => {
      await adoptBucket(s);
      const b = bucket(s);
      expect(() => enableCatalog(b, deployment, old)).toThrow(/Missing/);
      const current = prepareCatalog(b, deployment);
      expect(current.storage).not.toBe(old.storage);
      expect(enableCatalog(b, deployment, old)).toBe(false);
      expect(catalogPermit(b, deployment)).toBeNull();
    });
  });

  it("checks the durable guard even if the boot report missed the history", async () => {
    await runInDurableObject(box()(), async (_i, s) => {
      await adoptBucket(s);
      const b = bucket(s);
      const pin = prepareCatalog(b, deployment);
      expect(enableCatalog(b, deployment, pin)).toBe(true);
      expect(b.db.savedHalfway).toBeNull();
      for (const change of ["INSERT INTO _ember_guard (one, open) VALUES (2, NULL)", "DELETE FROM _ember_guard"]) {
        expect(() => s.storage.transactionSync(() => {
          s.storage.sql.exec(change);
          expect(() => catalogPermit(b, deployment)).toThrow(/guard/);
          expect(() => prepareCatalog(b, deployment)).toThrow(/guard/);
          expect(() => enableCatalog(b, deployment, pin)).toThrow(/guard/);
          throw new Error("rollback fixture");
        })).toThrow("rollback fixture");
      }
      expect(catalogPermit(b, deployment)).toEqual(pin);
    });
  });

  it("stops on a missing adoption, changed deployment or damaged metadata", async () => {
    await runInDurableObject(box()(), async (_i, s) => {
      const b = bucket(s, false);
      expect(() => prepareCatalog(b, deployment)).toThrow(/adopted/);
      ok(await b.register({ ...L, b: 3, shard: A } as never));
      const pin = prepareCatalog(b, deployment);
      expect(enableCatalog(b, deployment, pin)).toBe(true);
      for (const patch of [{ bucket: 2 }, { n: 32 }, { incarnation: "new" }, { kind: "bad-kind" },
        { environment: "other" }, { schema: "b".repeat(64) }]) {
        expect(() => prepareCatalog(b, { ...deployment, ...patch })).toThrow();
        expect(() => catalogPermit(b, { ...deployment, ...patch })).toThrow();
      }
      const stopped = { b: b.b, db: { ...b.db, savedHalfway: { first: 1, last: 1, times: 1 } } };
      expect(() => catalogPermit(stopped, deployment)).toThrow(/Invalid/);
      for (const [key, value] of [["dir_state", "closed"], ["dir_role", "bucket:4"], ["rt_schema", "1"],
        ["root_do_id", pin.storage], ["range:enrollment:org", "enabled"], ["range:storage", "{}"]] as const) {
        expect(() => s.storage.transactionSync(() => {
          s.storage.sql.exec("INSERT OR REPLACE INTO _ember_rt_meta VALUES (?, ?)", key, value);
          expect(() => catalogPermit(b, deployment)).toThrow();
          expect(() => enableCatalog(b, deployment, pin)).toThrow();
          throw new Error("rollback fixture");
        })).toThrow("rollback fixture");
      }
      expect(catalogPermit(b, deployment)).toEqual(pin);
      for (const key of ["range:prepared:org", "range:enrollment:org"]) {
        expect(() => s.storage.transactionSync(() => {
          s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = ?", key);
          expect(() => prepareCatalog(b, deployment)).toThrow(/enrollment/);
          expect(() => enableCatalog(b, deployment, pin)).toThrow(/enrollment/);
          expect(() => catalogPermit(b, deployment)).toThrow(/enrollment/);
          throw new Error("rollback fixture");
        })).toThrow("rollback fixture");
      }
      b.db.transaction(() => b.db.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'range:storage'"));
      expect(() => prepareCatalog(b, { ...deployment, kind: "team" })).toThrow(/Missing/);
    });
  });
});

describe("the directory root's alarm", () => {
  const now = Date.now;
  afterEach(() => void (Date.now = now));
  // An alarm armed "now" must not run before it is read.
  const later = () => void (Date.now = () => now() + 3_600_000);

  it("is not postponed by its own turn when a call armed it meanwhile (older than #493's guard)", async () => {
    later();
    await runInDurableObject(box()(), async (_i, s) => {
      ok(await root(s, false).adopt({ record: REC }));
      let called = 0;
      // The rebuild a loss owes asks bucket 0, which does not answer: due again in a minute. A kind's first contact comes
      // in meanwhile, and its sentinel is the alarm's work.
      const r: DirRoot = root(s, true, {
        kinds: async () => {
          if (!called++) ok(await r.occupy({ p: DIR_PROTOCOL, b: 1, pairs: [["shards", "team"]], layout: L } as never));
          throw new Error("no answer");
        },
      });
      ok(r.losses({ record: { cause: "bump:b1", kind: "bump", scope: "all", gen: 1 } } as never, false));
      const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const alarm = () => (Shard.prototype as unknown as { rootAlarm(this: object, r: DirRoot): Promise<void> }).rootAlarm.call({ ctx: s, env: {} }, r);
      await alarm();
      expect(called).toBe(1);
      expect(await s.storage.getAlarm()).toBeLessThanOrEqual(alarmTime(Date.now()));
      await alarm(); // nothing came in: a minute on
      expect(await s.storage.getAlarm()).toBeGreaterThan(Date.now() + 30_000);
      quiet.mockRestore();
    });
  });

  it("is armed by the smallest decision too, whatever is stored about the losses", async () => {
    later();
    await runInDurableObject(box()(), async (_i, s) => {
      ok(await root(s, false).adopt({ record: REC }));
      s.storage.sql.exec("UPDATE _ember_rt_meta SET v = 'pending' WHERE k = 'boot_check'");
      s.storage.sql.exec("INSERT INTO _ember_rt_meta (k, v) VALUES ('evidence_loss', '{')");
      await s.storage.deleteAlarm();
      const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
      await root(s).occupy({ p: DIR_PROTOCOL, b: 1, pairs: [], layout: L } as never);
      expect(quiet.mock.calls.map((c) => String(c[0])).join()).toContain("could not commit its decision");
      quiet.mockRestore();
      expect(s.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'boot_check'").one().v).toBe("done");
      expect(await s.storage.getAlarm()).not.toBeNull();
    });
  });
});
