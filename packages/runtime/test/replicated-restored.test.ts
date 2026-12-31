// `global:main` put back at an earlier time by Cloudflare's own point-in-time restore, in the push layout, with real shards (#853).
// `ember restore` asks for the resyncs itself. Each case of the numbers and marks: replicated.test.ts. The pull layout starts a new
// lineage at its boot check: replicated-publish.test.ts and replicated-pull.test.ts.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { defineSchema, defineShard, defineTable, mutation, v, type MutationCtx } from "@freecorps/ember-server";
import type { EmberConfig, Shard } from "../src/index.ts";
import { setEmberConfig } from "../src/config.ts";
import { byHand, runAlarm } from "./alarms.ts";
import { deploy } from "./cut-turns.ts";
import { evicted, shardStub } from "./helpers.ts";
import { config } from "./worker.ts";

type Db = { insert(table: string, doc: Record<string, unknown>): string; delete(id: string): void };
const { crons: _c, triggers: _t, app: _a, ...base } = config;
const app: EmberConfig = {
  ...base,
  schema: defineSchema({ shards: { team: defineShard({ key: v.string() }), crew: defineShard({ key: v.string() }) }, tables: { rates: defineTable({ base: v.string() }).replicated(), notes: defineTable({ n: v.number() }).replicated({ to: ["crew"] }) } }),
  functions: {
    r: {
      put: mutation({ args: { base: v.string() }, handler: (ctx: MutationCtx, a: { base: string }) => (ctx.db as unknown as Db).insert("rates", a) }),
      note: mutation({ args: { n: v.number() }, handler: (ctx: MutationCtx, a: { n: number }) => (ctx.db as unknown as Db).insert("notes", a) }),
      del: mutation({ args: { id: v.string() }, handler: (ctx: MutationCtx, a: { id: string }) => (ctx.db as unknown as Db).delete(a.id) }),
    },
  },
};
const main = shardStub("global:main");
const TEAMS = ["team:a", "team:b"];

beforeAll(async () => {
  deploy(app);
  for (const s of ["global:main", ...TEAMS]) await evicted(shardStub(s));
});
afterAll(() => {
  vi.restoreAllMocks();
  setEmberConfig(config);
});

const run = async (fn: string, args: unknown): Promise<string> => {
  const r = await (main as unknown as Shard).mutation("global:main", fn, args, null, true);
  if (!r.ok) throw new Error(r.error.message);
  return r.value as string;
};
const ratesIn = (shard: string) => runInDurableObject(shardStub(shard), (_i, s) => s.storage.sql.exec("SELECT base FROM rates ORDER BY base").toArray().map((r) => r.base));
const targets = () => runInDurableObject(main, (_i, s) => s.storage.sql.exec("SELECT * FROM _ember_bcast_targets ORDER BY target").toArray());
/** Until every target has all that `global:main` wrote. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await runAlarm(main);
    const { next } = (await (main as unknown as Shard).replicaStatus()) as { next: number | null };
    if (next === null) return;
  }
  throw new Error(`not settled: ${JSON.stringify(await targets())}`);
}
type Rows = Array<Record<string, SqlStorageValue>>;
const tablesOf = (sql: SqlStorage) => sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").toArray().map((r) => String(r.name));
const point = () => runInDurableObject(main, (_i, { storage: { sql } }): Map<string, Rows> => new Map([...tablesOf(sql), "sqlite_sequence"].map((n) => [n, sql.exec(`SELECT * FROM "${n}"`).toArray()])));
/** The local workerd has no restore: the storage as it was, and a new object. */
async function restore(to: Map<string, Rows>): Promise<void> {
  await runInDurableObject(main, (_i, { storage }) =>
    storage.transactionSync(() => {
      for (const n of [...tablesOf(storage.sql), "sqlite_sequence"]) storage.sql.exec(`DELETE FROM "${n}"`);
      for (const [n, rows] of to) for (const r of rows) storage.sql.exec(`INSERT INTO "${n}" (${Object.keys(r).map((c) => `"${c}"`).join()}) VALUES (${Object.keys(r).map(() => "?").join()})`, ...Object.values(r));
    }),
  );
  await evictDurableObject(main);
}

it("the shards end with global:main's rows once one of them changes, and a start without a restore copies nothing", async () => {
  await byHand(main, async () => {
    for (const t of TEAMS) await (main as unknown as Shard).registerShard(t);
    const gone = await run("r:put", { base: "gone" });
    await run("r:put", { base: "kept" });
    await settle();
    expect(await Promise.all(TEAMS.map(ratesIn))).toEqual([["gone", "kept"], ["gone", "kept"]]);

    // Not restored: the change goes out alone, also after others that a team does not receive, when it is asked for its mark.
    const copies = () => runInDurableObject(main, (_i, s) => s.storage.sql.exec("SELECT v FROM _ember_bcast_meta WHERE k = 'resync_at'").one().v);
    const copied = [await copies(), (await targets()).map((t) => Number(t.last_seq))] as const;
    await evictDurableObject(main);
    for (const n of [1, 2]) await run("r:note", { n });
    await run("r:put", { base: "more" });
    await settle();
    const p = await point();
    expect([await copies(), (await targets()).map((t) => Number(t.last_seq))]).toEqual([copied[0], copied[1].map((n) => n + 3)]);

    for (let i = 0; i < 5; i++) await run("r:put", { base: `undone ${i}` });
    await settle();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    await restore(p);
    await run("r:del", { id: gone });
    await settle();
    expect(await Promise.all(TEAMS.map(ratesIn))).toEqual([["kept", "more"], ["kept", "more"]]);
    expect(said.mock.calls.filter(([m]) => /resyncing every target/.test(String(m)))).toHaveLength(1);

    await run("r:put", { base: "next" });
    await settle();
    expect(await Promise.all(TEAMS.map(ratesIn))).toEqual([["kept", "more", "next"], ["kept", "more", "next"]]);

    // `ember restore`'s end asks for the copies and raises the numbers.
    const seq = async () => ((await (main as unknown as Shard).replicaStatus()) as { seq: number }).seq;
    const before = await seq();
    await runInDurableObject(main, (i: Shard) => (i as unknown as { replicatedAfterRestore(): void }).replicatedAfterRestore());
    expect([(await seq()) - before, (await targets()).map((t) => t.snapshot)]).toEqual([2 ** 32, [1, 1]]);
    await settle();
  });
});
