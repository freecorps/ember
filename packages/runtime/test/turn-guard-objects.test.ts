// The objects that are no app shard have the transaction guard too (docs/design/partial-writes.md §3, #493): the shard
// catalog's buckets and root, System, and the Auth object's outbox and replication. Each kind of turn is stopped at every
// one of its writes, as a kill by the memory limit would, and the object starts again with all of a transaction or none of
// it. The same sweep without the guard must fail. (The Auth object itself: packages/auth/test/cut.)
import { env } from "cloudflare:test";
import { afterAll, describe, expect, it, vi } from "vitest";
import { bucketOf, DIR_PROTOCOL, type DirLayoutRecord } from "@freecorps/ember-server";
import { setEmberConfig, type CronDef } from "../src/config.ts";
import { DirBucket, DirRoot, openDirectory, type DirOccupied } from "../src/directory.ts";
import { drainReplication, enqueueReplica, ensureReplicationTables, requestSnapshot } from "../src/index.ts";
import { freshOf, sweepObject, type OwnTurn } from "./cut-objects.ts";
import { config, outbox, type OutboxBoxInstance } from "./worker.ts";

const REC: DirLayoutRecord = { layout: "buckets", n: 16, incarnation: "0123456789abcdef" };
const L = { p: DIR_PROTOCOL, n: REC.n, incarnation: REC.incarnation };
/** Two shards of bucket 3. */
const [A, B] = Array.from({ length: 200 }, (_, i) => `org:${i}`).filter((name) => bucketOf(name, REC.n) === 3) as [string, string];
const ROOT = "11111111-1111-4111-8111-111111111111";
const box = () => freshOf(env.NO_SYNC_BOX as never);

/** The bucket and the root over another object's storage: the root is one per environment, and a sweep needs a new one each time. */
const bucket = (s: DurableObjectState, persisted = true, adopted = true): DirBucket =>
  openDirectory(s.storage, { kind: "bucket", b: 3 }, persisted, async () => (adopted ? { ok: true, adopted: true, p: DIR_PROTOCOL, record: REC, dirDoId: ROOT, state: "open" } : { ok: true, adopted: false, p: DIR_PROTOCOL, dirDoId: ROOT }) as DirOccupied, undefined as never) as DirBucket;
const root = (s: DurableObjectState, persisted = true): DirRoot =>
  openDirectory(s.storage, { kind: "root" }, persisted, undefined as never, {
    layout: () => null,
    gen: () => 0,
    local: false,
    registry: undefined,
    project: "test",
    env: "test",
    evidence: async () => ({ rootDoId: null, traces: false }),
    kinds: async () => ({ ok: true, pairs: [["shards", "org"], ["shards", "user"]] }),
  }) as DirRoot;
const ok = <T extends { ok: boolean }>(a: T): T => (expect(a).toMatchObject({ ok: true }), a);
const report = { schemaVersion: "s1", dbSize: 4096, lastWrite: 1 };
/** What the root owes, its alarm does: one is never there without the other. */
const owedAndArmed = (d: string) => !/\["(?:id_owed|sentinels_owed|rebuild_owed)"/.test(d) || !d.endsWith("alarm null");

const user = { id: "u1", email: "a@b.c", org: "cut" };
const seedReplicas = (s: DurableObjectState) => {
  ensureReplicationTables(s.storage.sql);
  for (let i = 0; i < 3; i++) enqueueReplica(s.storage.sql, [{ target: "org:a", table: "auth:member", id: `m${i}`, op: "upsert", doc: { role: "x" } }]);
};
const drainTo = (s: DurableObjectState, deliver: () => Promise<unknown>, more: object = {}) => drainReplication(s.storage, env as never, { source: "auth", snapshot: () => [], deliver: deliver as never, ...more });
const applied = async () => ({ seq: 3, applied: 3, skipped: 0 });

const turns: Record<string, OwnTurn> = {
  "a bucket's first start": { stub: box, run: (_i, s) => void bucket(s, false) },
  "a registration with its report": {
    stub: box,
    setup: (_i, s) => void bucket(s, false),
    run: async (_i, s) => ok(await bucket(s).register({ ...L, b: 3, shard: A, report: { epoch: 1, seq: 1, ...report } } as never)),
  },
  "a report that moves a shard to another schema": {
    stub: box,
    setup: async (_i, s) => ok(await bucket(s, false).register({ ...L, b: 3, shard: A, report: { epoch: 1, seq: 1, ...report } } as never)),
    run: (_i, s) => ok(bucket(s).report({ ...L, b: 3, shard: A, epoch: 1, seq: 2, report: { ...report, schemaVersion: "s2", dbSize: 8192 } } as never)),
  },
  "a report fence": { stub: box, setup: (_i, s) => void bucket(s, false), run: async (_i, s) => ok(await bucket(s).fence({ ...L, b: 3, shard: A } as never)) },
  "the legacy rows' copy, and an aborted one dropped": {
    stub: box,
    setup: (_i, s) => void bucket(s, false),
    run: async (_i, s) => {
      ok(await bucket(s).import({ ...L, b: 3, rows: [{ shard: A, registeredAt: 1 }, { shard: B, registeredAt: 2 }] } as never));
      ok(await bucket(s, true, false).wipe());
    },
  },
  "the root adopts a layout": { stub: box, run: async (_i, s) => ok(await root(s, false).adopt({ record: REC })), pair: owedAndArmed },
  "a bucket's first contact with the root": {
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
    stub: box,
    run: async (_i, s) => {
      ok(await root(s, false).occupy({ p: DIR_PROTOCOL, b: 1, pairs: [["shards", "org"]], layout: L, rootDoId: "22222222-2222-4222-8222-222222222222" } as never));
      await root(s).duties();
    },
    pair: owedAndArmed,
  },
  "an aborted migration": {
    stub: box,
    setup: async (_i, s) => void ok(await root(s, false).adopt({ record: REC, closed: true })),
    run: async (_i, s) => ok(await root(s).abort({ incarnation: REC.incarnation })),
    pair: owedAndArmed,
  },
  "a cron tick": {
    stub: () => freshOf(env.SYSTEM as never),
    run: async (i: { tick(at: number): Promise<{ dispatched: unknown[] }> }) => expect((await i.tick(Date.now())).dispatched).toHaveLength(2),
  },
  "a user's profile row, its journal row and the alarm": {
    stub: () => freshOf(env.OUTBOX as never),
    setup: async (i: OutboxBoxInstance, s) => (await i.writeUser("create", user, false), await s.storage.deleteAlarm()),
    run: (i: OutboxBoxInstance) => i.change("create", user),
    pair: (d) => !d.includes("create:u1:") || !d.endsWith("alarm null"),
    armsAtStart: true,
  },
  "profile rows recovered from the journal": {
    stub: () => freshOf(env.OUTBOX as never),
    setup: async (i: OutboxBoxInstance, s) => {
      await i.writeUser("create", user, false);
      await i.writeUser("update", user, false);
      await s.storage.setAlarm(Date.now() + 9_000_000);
    },
    run: async (i: OutboxBoxInstance, s) => void (await outbox.drain(s.storage, { SHARD: { idFromName: () => ({}), get: () => ({ mutation: async () => ({ ok: true }) }) } }, (id) => i.userForSync(id))),
  },
  // The table an older runtime made, rebuilt once: rows kept.
  "the outbox rebuilt without its unique index": {
    stub: box,
    setup: (_i, s) => {
      s.storage.sql.exec("CREATE TABLE _ember_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL UNIQUE, fn TEXT NOT NULL, shard TEXT NOT NULL, event TEXT NOT NULL, args TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, dead INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at INTEGER NOT NULL)");
      s.storage.sql.exec("INSERT INTO _ember_outbox (key, fn, shard, event, args, next_at, created_at) VALUES ('k1', 'users:sync', 'org:a', 'create', '{}', ?, 1)", Date.now() + 9_000_000);
    },
    run: (_i, s) => outbox.drain(s.storage, {}),
  },
  "replicated rows delivered": { stub: box, setup: (_i, s) => seedReplicas(s), run: async (_i, s) => expect(await drainTo(s, applied)).toMatchObject({ delivered: 3 }) },
  "a snapshot delivered": {
    stub: box,
    setup: (_i, s) => (seedReplicas(s), requestSnapshot(s.storage.sql, "org:a")),
    run: async (_i, s) => expect(await drainTo(s, applied)).toMatchObject({ snapshots: 1 }),
  },
  "replicated rows parked": {
    stub: box,
    setup: (_i, s) => seedReplicas(s),
    run: async (_i, s) => expect(await drainTo(s, () => Promise.reject(new Error("no")), { maxAttempts: 1 })).toMatchObject({ failed: 1 }),
  },
};

describe("a turn of an object with its own storage, stopped at every one of its writes", () => {
  setEmberConfig({ ...config, crons: ["one", "two"].map((name) => ({ name, schedule: "* * * * *", shard: "org:cut-crons", fn: "jobs:record", args: { label: name } }) as CronDef) });
  const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
  afterAll(() => {
    quiet.mockRestore();
    setEmberConfig(config);
  });
  for (const [name, t] of Object.entries(turns)) {
    it(name, async () => {
      const guarded = await sweepObject(t);
      expect(guarded).toMatchObject({ torn: [], apart: [] });
      expect(guarded.inside, "it has a transaction of several writes").toBeGreaterThan(0);
      const without = await sweepObject(t, true);
      expect(without.torn.length, "the sweep sees a half-saved transaction").toBeGreaterThan(0);
    });
  }
});
