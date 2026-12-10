// #218's acceptance criterion 5 (#218 slice 8, docs/design/catalog.md §12): `ctx.shards.list` over 5,000 shards in a
// NEW environment in the `buckets` layout returns the same sequence as the `global` layout, page by page, at every
// limit and cursor; the admin `kinds=all` listing too. Under the `catalog` project (its test knobs). The same rows are
// written both ways: first into global:main's legacy table, read with the layout unset (the `global` path, today's
// reader), then into their buckets through `dirImport` under a born secret (the root decides `new` at its first
// deciding call and adopts the secret's record, K6), read through the merge. Keys cover ASCII, astral characters
// (UTF-16 surrogates, which order differently from code points), U+E000..U+FFFF (above the surrogates in UTF-16, below
// them in code points), and one key shared by two kinds, `rk` and `rk2` (`rk2:` < `rk:` by full name).
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterAll, describe, expect, it } from "vitest";
import { action, bucketOf, DIR_PROTOCOL, v, type ActionCtx } from "@freecorps/ember-server";
import { dirTest } from "../src/directory.ts";
import { ActionRunner, type EmberConfig, type Shard, type ShardApi } from "../src/index.ts";
import { BROADCAST_DDL } from "../src/replicated.ts";
import { shardStub as runtimeShardStub } from "../src/stubs.ts";
import { config } from "./worker.ts";

const N = 32;
const INC = "iacclist";
const SECRET = `buckets:${N}:${INC}:born`;
const KINDS = ["rk", "rk2"] as const;
const PER_KIND = 2_500;

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const gm = () => byName("global:main");
const bucket = (b: number) => byName(`_dir:${b}`);

type Row = { shard: string; registeredAt: number };
const key = (i: number) => {
  const n = String(i).padStart(4, "0");
  switch (i % 5) {
    case 0: return `a${n}`;
    case 1: return `\u{1F600}${n}`;
    case 2: return `${n}`;
    case 3: return `�${n}`;
    default: return `～${n}`;
  }
};
// `rk2` shares its first half of keys with `rk`, then has its own.
const rows: Row[] = [
  ...Array.from({ length: PER_KIND }, (_, i) => ({ shard: `rk:${key(i)}`, registeredAt: 1_000 + i })),
  ...Array.from({ length: PER_KIND }, (_, i) => ({ shard: `rk2:${key(i < PER_KIND / 2 ? i : PER_KIND + i)}`, registeredAt: 5_000 + i })),
];

const page = action({
  args: { kind: v.string(), cursor: v.optional(v.union(v.string(), v.null())), limit: v.number() },
  handler: async (ctx: ActionCtx, a: { kind: string; cursor?: string | null; limit: number }) => ctx.shards.list(a.kind, { cursor: a.cursor ?? null, limit: a.limit }),
});
const cfg: EmberConfig = { ...config, functions: { ...(config.functions as Record<string, unknown>), acc: { page } } };
/**
 * One action invocation per page (each its own Durable Object RPC budget, as a Worker invocation has). `paid`: the
 * Worker's `EMBER_WORKERS_PLAN = "paid"` (ember.json `directory.paidPlan`), without which a bucketed page holds at
 * most 200 rows (the Free CPU fallback, catalog §2 W18: the same rows and cursors, smaller pages).
 */
const invocation = (paid: boolean) => {
  const e = paid ? { ...env, EMBER_WORKERS_PLAN: "paid" } : env;
  return new ActionRunner(cfg, e as never, (s) => runtimeShardStub(e as never, cfg.schema.manifest, s) as unknown as ShardApi);
};

type Page = { shards: unknown[]; next: string | null };
/** Every page of `kind` at `limit` through `ctx.shards.list` (at most `max` pages), as the action returned them. */
async function listAll(kind: string, limit: number, max: number, paid: boolean): Promise<Page[]> {
  const out: Page[] = [];
  for (let cursor: string | null = null; out.length < max; ) {
    const r = (await invocation(paid).run("acc:page", { kind, limit, cursor }, "acc:x", null, { internal: true })) as { ok: boolean; value?: Page; error?: unknown };
    if (!r.ok) throw new Error(`ctx.shards.list(${kind}, ${limit}, ${String(cursor)}): ${JSON.stringify(r.error)}`);
    out.push(r.value!);
    if (r.value!.next === null) break;
    cursor = r.value!.next;
  }
  return out;
}
/** Every page of the admin `kinds=all` listing at `limit`. */
async function adminAll(limit: number): Promise<Page[]> {
  const out: Page[] = [];
  for (let cursor: string | null = null; ; ) {
    const res = await SELF.fetch(`http://ember/api/_ember/shards?kinds=all&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { headers: { authorization: "Bearer admin-secret" } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Page;
    out.push({ shards: body.shards, next: body.next });
    if (!body.next) return out;
    cursor = body.next;
  }
}

/**
 * Limits and page caps read in each layout: 1, 7, 100, 1000 (the maximum), every page; at limit 1 the second kind only
 * its first 300 pages (the first kind's 2,500 pages at limit 1 are read whole: review A on #390, N1).
 */
const PLAN: Array<[number, number]> = [[1, 300], [7, Infinity], [100, Infinity], [1000, Infinity]];
type Seen = { list: Record<string, Page[]>; admin: Record<number, Page[]> };
async function readEverything(paid = false): Promise<Seen> {
  const seen: Seen = { list: {}, admin: {} };
  for (const kind of KINDS) for (const [limit, max] of PLAN) seen.list[`${kind}/${limit}`] = await listAll(kind, limit, kind === KINDS[0] ? Infinity : max, paid);
  for (const limit of [97, 1000]) seen.admin[limit] = await adminAll(limit);
  return seen;
}

afterAll(() => {
  delete dirTest.layout;
});

describe("criterion 5: ctx.shards.list over 5,000 shards in a new bucketed environment returns the global layout's sequence", () => {
  it("every page at limits 1, 7, 100 and 1000, both kinds, and the admin kinds=all stream: identical in both layouts", { timeout: 600_000 }, async () => {
    // The `global` layout: the rows in global:main's legacy table, read with no layout secret.
    delete dirTest.layout;
    await runInDurableObject(gm(), (_i: Shard, state) => {
      for (const q of BROADCAST_DDL) state.storage.sql.exec(q);
      for (const r of rows) state.storage.sql.exec("INSERT INTO _ember_shard_directory (shard, kind, key, registered_at) VALUES (?, ?, ?, ?)", r.shard, r.shard.slice(0, r.shard.indexOf(":")), r.shard.slice(r.shard.indexOf(":") + 1), r.registeredAt);
    });
    const global = await readEverything();
    // Sanity: the streams hold every row once (5,000 shards), so equality below is over the whole catalog.
    for (const kind of KINDS) expect(global.list[`${kind}/1000`]!.flatMap((p) => p.shards).length).toBe(PER_KIND);
    expect(global.admin[1000]!.flatMap((p) => p.shards).length).toBe(rows.length);
    // At limit 1: every one of the first kind's 2,500 pages (the last one's `next` null), the second kind's first 300.
    expect(global.list["rk/1"]!.length).toBe(PER_KIND);
    expect(global.list["rk/1"]!.at(-1)!.next).toBeNull();
    expect(global.list["rk2/1"]!.length).toBe(300);

    // A new environment's `buckets` layout: the same rows in their buckets.
    dirTest.layout = SECRET;
    const by = new Map<number, Row[]>();
    for (const r of rows) by.set(bucketOf(r.shard, N), [...(by.get(bucketOf(r.shard, N)) ?? []), r]);
    expect(by.size).toBe(N);
    for (const [b, rs] of by) expect(await bucket(b).dirImport({ p: DIR_PROTOCOL, n: N, incarnation: INC, b, rows: rs })).toMatchObject({ ok: true });
    // The root decided `new` from `born` (no registry row): no reset, nothing lost.
    expect(await runInDurableObject(byName("_dir:root"), (i: Shard) => ["boot_check", "restores_lost"].map((k) => (i as unknown as { getMeta(k: string): string | null }).getMeta(k)))).toEqual(["done", null]);
    const buckets = await readEverything();
    const flat = (ps: Page[]) => ps.flatMap((p) => p.shards);
    // ctx.shards.list on a Free (or unknown) plan: the same pages, cursor by cursor, at every limit up to 200; at 1000
    // the same rows in the same order in pages of 200, each `next` its last key (catalog §2 W18).
    for (const k of Object.keys(global.list)) {
      if (!k.endsWith("/1000")) expect(buckets.list[k], k).toEqual(global.list[k]);
      else {
        expect(flat(buckets.list[k]!), k).toEqual(flat(global.list[k]!));
        for (const p of buckets.list[k]!) expect(p.next === null ? p.shards.length <= 200 : p.shards.length === 200 && p.next === (p.shards.at(-1) as { key: string }).key, k).toBe(true);
      }
    }
    // On a Paid plan (`directory.paidPlan`): the same pages at every limit, 1000 included.
    const paid = await readEverything(true);
    expect(paid.list).toEqual(global.list);
    // The admin `kinds=all` stream: the same rows in the same order; a bucketed page may hold fewer rows than the limit
    // (its sources are refilled within the page's RPC budget, §6.1), never more, and `next` is its last row.
    for (const limit of [97, 1000]) {
      expect(flat(buckets.admin[limit]!), `admin ${limit}`).toEqual(flat(global.admin[limit]!));
      for (const p of buckets.admin[limit]!) {
        expect(p.shards.length).toBeLessThanOrEqual(limit);
        expect(p.next === null || p.next === (p.shards.at(-1) as { shard: string }).shard).toBe(true);
      }
    }
  });
});
