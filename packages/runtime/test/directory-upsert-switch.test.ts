// The upsert switch and the derived revoke targets in the `buckets` layout (#218 slice 7a′2, docs/design/catalog.md
// §7.1, §7.2, K19, W22), under the test flag (the `catalog` project):
// - #218's criterion "D1 writes per hour ≤ N + kinds", measured at the database: triggers on the registry's `shards`
//   and `shard_buckets` tables count every row each statement writes, whoever runs it (shards, buckets, the root).
//   Shards are created, written, migrated and ticked hour by hour with time driven (`dirTest.now`, the shards'
//   maintenance called directly): 0 per-shard upserts, ≤ 1 aggregate per bucket per hour, ≤ 1 sentinel per kind. The
//   same flow in the `global` layout writes the shards' upserts (the counters see them; the switch is buckets-only).
// - "Sign out everywhere" reaches a shard created after the switch, which the registry (and so a dashboard's D1 pick)
//   never lists; a custom claim is reported `underived`; a derived shard that cannot be reached is reported `failed`;
//   one that does not exist is not created.
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bucketOf, type DirLayoutRecord } from "@freecorps/ember-server";
import { dirTest } from "../src/directory.ts";
import { SHARDS_TABLE_DDL } from "../src/metrics.ts";
import type { Shard } from "../src/shard.ts";
import { api, connect, hello, is, sleep, type Client } from "./helpers.ts";
import { config } from "./worker.ts";

const N = 16;
const REC: DirLayoutRecord = { layout: "buckets", n: N, incarnation: "inc-switch" };
const SECRET = `buckets:${N}:${REC.incarnation}`;
const HOUR = 3_600_000;

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const root = () => byName("_dir:root");
const bucket = (b: number) => byName(`_dir:${b}`);
type Inner = { getMeta(k: string): string | null; maintenance(): Promise<void>; setShardName(name: string): void };
const inner = (i: Shard) => i as unknown as Inner;
const meta = (name: string, ...ks: string[]) => runInDurableObject(byName(name), (i: Shard) => Object.fromEntries(ks.map((k) => [k, inner(i).getMeta(k)])));
const db = () => env.EMBER_REGISTRY;

let clock = Date.now() + 10 * 365 * 86_400_000;
let used = 0;
const freshKind = (p: string) => `${p}${(used++).toString(36)}${crypto.randomUUID().slice(0, 4).replace(/[^a-z]/g, "q")}`;

async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
  for (let k = 0; k < 300; k++) {
    const v = await f();
    if (ok(v)) return v;
    await sleep(10);
  }
  throw new Error(`never settled: ${what}`);
}
/** `name`'s registration settled (in its bucket in the `buckets` layout, in `global:main`'s table in `global`). */
const settled = (name: string) => until(() => meta(name, "dir_registered", "catalog_registered"), (m) => m.dir_registered !== null || m.catalog_registered !== null, `${name}'s registration`);
/** A mutation on `name` (its first one migrates the shard), and its registration settled. */
async function write(name: string): Promise<void> {
  expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body: "x" }, shard: name })).status).toBe(200);
  await settled(name);
}
/** The shard's hourly tick, as its alarm runs it (active: something committed since the last one). */
const tick = (name: string) => runInDurableObject(byName(name), (i: Shard) => inner(i).maintenance());

/** Counts every row the registry's catalog tables are written, by table and shard (or bucket). */
async function countWrites(): Promise<void> {
  await db().prepare(SHARDS_TABLE_DDL).run();
  await db().prepare("CREATE TABLE IF NOT EXISTS shard_buckets (project TEXT NOT NULL, env TEXT NOT NULL, incarnation TEXT NOT NULL, bucket INTEGER NOT NULL, stats TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (project, env, incarnation, bucket))").run();
  await db().prepare("CREATE TABLE IF NOT EXISTS t_writes (tbl TEXT NOT NULL, name TEXT NOT NULL)").run();
  for (const [t, col] of [["shards", "shard"], ["shard_buckets", "bucket"]] as const) {
    for (const op of ["INSERT", "UPDATE"]) {
      await db().prepare(`CREATE TRIGGER IF NOT EXISTS t_${t}_${op.toLowerCase()} AFTER ${op} ON ${t} BEGIN INSERT INTO t_writes (tbl, name) VALUES ('${t}', NEW.${col}); END`).run();
    }
  }
}
const writes = async () => (await db().prepare("SELECT tbl, name FROM t_writes").all<{ tbl: string; name: string }>()).results;
const resetWrites = () => db().prepare("DELETE FROM t_writes").run();

beforeAll(async () => {
  dirTest.now = () => clock;
  dirTest.random = () => 0;
  dirTest.layout = SECRET;
  expect(await root().adopt({ record: REC })).toMatchObject({ ok: true });
  await countWrites();
});
beforeEach(() => {
  clock += 10 * 60_000;
  dirTest.layout = SECRET;
});
afterEach(() => {
  delete (config.auth as { admin?: unknown }).admin;
});
afterAll(() => {
  for (const k of ["now", "random", "layout"] as const) delete dirTest[k];
});

describe("#218's criterion: D1 writes per hour ≤ N + kinds, 0 per-shard upserts (§7.1)", () => {
  it("shards created, migrated, written and ticked for 3 hours write no D1 row; buckets ≤ 1 aggregate per hour; ≤ 1 sentinel per kind", async () => {
    const kinds = [freshKind("swa"), freshKind("swb")];
    const names = kinds.flatMap((k) => Array.from({ length: 6 }, () => `${k}:${crypto.randomUUID().slice(0, 10)}`));
    const buckets = [...new Set(names.map((s) => bucketOf(s, N)))];
    await resetWrites();
    // Created after the switch: each one's first mutation migrates it (the force path of today's D1 report).
    for (const s of names) await write(s);
    const perHour: Array<{ shards: string[]; sentinels: number; aggregates: number }> = [];
    for (let h = 0; h < 3; h++) {
      await resetWrites();
      for (const s of names) await write(s);
      // global:main too (7a2-1): active every hour, its own D1 upsert would show here.
      expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body: "x" }, shard: "global:main" })).status).toBe(200);
      for (const s of [...names, "global:main"]) await tick(s);
      clock += HOUR;
      for (const b of buckets) await runDurableObjectAlarm(bucket(b));
      await runDurableObjectAlarm(root());
      const w = await writes();
      const shards = w.filter((x) => x.tbl === "shards");
      perHour.push({ shards: shards.filter((x) => !x.name.includes(" ")).map((x) => x.name), sentinels: shards.filter((x) => x.name.includes(" ")).length, aggregates: w.filter((x) => x.tbl === "shard_buckets").length });
    }
    // The mechanism ran: every bucket wrote its aggregate in the first hour (the counters see D1 writes).
    expect(perHour[0]!.aggregates).toBe(buckets.length);
    for (const hour of perHour) {
      expect(hour.shards).toEqual([]);
      expect(hour.aggregates).toBeLessThanOrEqual(buckets.length);
      expect(hour.aggregates + hour.sentinels).toBeLessThanOrEqual(N + kinds.length);
    }
    expect(perHour.reduce((a, h) => a + h.sentinels, 0)).toBeLessThanOrEqual(kinds.length);
    // No registry row for any of these shards, nor global:main; each one's last write stays in its meta, for its bucket report.
    const rows = await db().prepare("SELECT shard FROM shards WHERE project = 'test' AND env = 'test' AND (shard LIKE ? OR shard LIKE ? OR shard = 'global:main') AND shard NOT LIKE '% %'").bind(`${kinds[0]}:%`, `${kinds[1]}:%`).all();
    expect(rows.results).toEqual([]);
    expect((await meta(names[0]!, "last_write")).last_write).not.toBeNull();
    // Idle for two hours: no D1 write at all.
    await resetWrites();
    clock += 2 * HOUR;
    for (const b of buckets) await runDurableObjectAlarm(bucket(b));
    for (const s of [...names, "global:main"]) await tick(s);
    expect(await writes()).toEqual([]);
  });

  it("the switch is buckets-only: the same flow in the `global` layout upserts each shard's registry row", async () => {
    delete dirTest.layout;
    const kind = freshKind("swg");
    const names = Array.from({ length: 3 }, () => `${kind}:${crypto.randomUUID().slice(0, 10)}`);
    await resetWrites();
    for (const s of names) await write(s);
    // The migration's report runs in the background (`waitUntil`): it lands once per shard.
    // (`global:main`, which the writes reach for the legacy catalog, upserts its own row too in this layout.)
    const mine = (x: { tbl: string; name: string }[]) => x.filter((r) => r.tbl === "shards" && r.name.startsWith(`${kind}:`));
    const w = await until(writes, (x) => mine(x).length >= names.length, "the global upserts");
    expect(mine(w).map((r) => r.name).sort()).toEqual([...names].sort());
  });
});

describe("derived revoke targets in the `buckets` layout (§7.2, W22)", () => {
  /** A socket of `subject` on `shard`, subscribed, and the shard registered in its bucket. */
  async function socket(shard: string, subject: string): Promise<Client> {
    const c = await connect(shard);
    await hello(c, crypto.randomUUID(), `good:${subject}`);
    c.send({ t: "sub", qid: 1, fn: "messages:list", args: { channel: "c" } });
    await c.waitFor(is("snap"));
    await until(() => meta(shard, "dir_registered"), (m) => m.dir_registered !== null, `${shard}'s registration`);
    return c;
  }
  const revoke = async (body: unknown) =>
    (await (await SELF.fetch("http://ember/api/_ember/auth/revoke", { method: "POST", headers: { authorization: "Bearer admin-secret", "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as { value: Record<string, unknown> };

  it("reaches a shard created after the switch that no registry row lists; custom claims underived; failures reported; nothing created", async () => {
    const id = crypto.randomUUID().slice(0, 8);
    const ana = `ana-${id}`;
    const orgs = [`o1-${id}`, `o2-${id}`, `ahead-${id}`, `never-${id}`];
    (config.auth as { admin?: unknown }).admin = {
      users: async () => ({ users: [], total: 0, next: null }),
      sessions: async () => [],
      revoke: async (_env: unknown, o: { userId: string }) => ({ revoked: 1, ...(o.userId === ana ? { claims: { org: orgs, email: [`${ana}@x.test`], name: [] } } : {}) }),
    };
    const mine = await Promise.all([`org:o1-${id}`, `org:o2-${id}`, `inbox:${ana}@x.test`].map((s) => socket(s, ana)));
    const plan = await socket(`plan:gold-${id}`, ana);
    // A derived shard whose object refuses (a newer runtime's tables): reported, never dropped in silence.
    (await socket(`org:ahead-${id}`, ana)).close();
    await runInDurableObject(byName(`org:ahead-${id}`), (_i: Shard, state) => void state.storage.sql.exec("UPDATE _ember_rt_meta SET v = '999' WHERE k = 'rt_schema'"));
    await evictDurableObject(byName(`org:ahead-${id}`));
    // What a dashboard sends: the registry's rows by last write. None of these shards is there (the switch).
    const pick = (await db().prepare("SELECT shard FROM shards WHERE project = 'test' AND env = 'test' ORDER BY last_write DESC LIMIT 50").all<{ shard: string }>()).results.map((r) => r.shard);
    for (const s of [`org:o1-${id}`, `org:o2-${id}`, `inbox:${ana}@x.test`]) expect(pick).not.toContain(s);
    const r = await revoke({ userId: ana, shards: pick });
    const value = r.value;
    expect({ derived: value.derived, underived: value.underived, uncataloged: value.uncataloged, failed: value.failed, unresolved: value.unresolved, lossy: value.lossy }).toEqual({
      derived: { org: 3, inbox: 1, persona: 0 },
      underived: ["plan", "sess"],
      uncataloged: { org: 1 },
      failed: [`org:ahead-${id}`],
      unresolved: undefined,
      lossy: undefined,
    });
    expect(value.sockets).toBe(3);
    for (const c of mine) await c.waitFor(is("authExpired"));
    // A query round trip: frames on one socket are ordered, so a cut sent before its answer would be in by now.
    plan.send({ t: "q", qid: 999, fn: "messages:list", args: { channel: "c" } });
    await plan.waitFor((f) => f.t === "qres" && f.qid === 999);
    expect(plan.frames.some((f) => f.t === "authExpired")).toBe(false);
    // `org:never` does not exist: its bucket holds no row after the revocation either.
    const b = bucketOf(`org:never-${id}`, N);
    expect(await (bucket(b) as unknown as { dirGet(a: unknown): Promise<unknown> }).dirGet({ b, shard: `org:never-${id}` })).toEqual({ ok: true, row: null });
    for (const c of [...mine, plan]) c.close();
  });

  it("once the catalog moved (W5), global:main answers `moved` as data: a candidate no bucket holds is absent, never unresolved", async () => {
    const id = crypto.randomUUID().slice(0, 8);
    (config.auth as { admin?: unknown }).admin = {
      users: async () => ({ users: [], total: 0, next: null }),
      sessions: async () => [],
      revoke: async () => ({ revoked: 1, claims: { org: [`gone-${id}`] } }),
    };
    const gm = byName("global:main");
    await runInDurableObject(gm, (_i: Shard, state) => void state.storage.sql.exec("UPDATE _ember_rt_meta SET v = v || '+catalog' WHERE k = 'rt_schema' AND v NOT LIKE '%+catalog'"));
    await evictDurableObject(gm);
    expect(await (gm as unknown as { legacyHas(s: string[]): Promise<unknown> }).legacyHas([`org:gone-${id}`])).toEqual({ moved: true });
    const { value } = await revoke({ userId: `ana-${id}` });
    expect(value).toMatchObject({ shards: 0, derived: { org: 0 }, uncataloged: { org: 1 } });
    expect(value).not.toHaveProperty("unresolved");
  });
});
