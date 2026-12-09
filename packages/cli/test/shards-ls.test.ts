// `ember shards ls` over the live catalog (#218 slice 7a′2, docs/design/catalog.md §7.2, §15 row 9): a bucketed
// environment with the admin token lists the union of the runtime's `kinds=all&fields=report` stream and the registry's
// rows, approximate columns marked; without the token, with an older runtime or one that cannot be read, the registry's
// rows under a "registry snapshot" label; a `global` environment with the token is today's listing.
import { describe, expect, it } from "vitest";
import type { CatalogShard } from "../src/shards.ts";
import { formatShardList } from "../src/shards.ts";
import { formatShardListing, shardListing, type ShardListing } from "../src/shards-ls.ts";

const V = "b".repeat(64);
const row = (shard: string, o: Partial<CatalogShard> = {}): CatalogShard => ({ shard, kind: shard.slice(0, shard.indexOf(":")), key: shard.slice(shard.indexOf(":") + 1), schemaVersion: V, dbSize: 4096, lastWrite: 1_790_000_000_000, reportedAt: 1_790_000_100_000, ...o });
// The registry: frozen at the switch (no `org:new`), a sentinel, `global:main`.
const REGISTRY = [row("global:main"), row("org:a"), row("org:old", { dbSize: 10 }), row("org:_ember catalog moved, upgrade the ember CLI", { dbSize: 0, reportedAt: 0 })];
type Live = { shard: string; schemaVersion: string | null; dbSize: number | null; lastWrite: number | null; reportedAt: number | null };
const LIVE: Live[] = [
  { shard: "org:a", schemaVersion: V, dbSize: 8192, lastWrite: 1_790_000_500_000, reportedAt: 1_790_000_600_000 },
  { shard: "org:new", schemaVersion: V, dbSize: 2048, lastWrite: 1_790_000_700_000, reportedAt: 1_790_000_800_000 },
  // Registered, never reported: the registry has nothing either.
  { shard: "room:r1", schemaVersion: null, dbSize: null, lastWrite: null, reportedAt: null },
];

/** The Worker's admin endpoints: capabilities (a layout, features) and `GET /shards` pages of `page` rows. */
function worker(o: { layout?: "buckets" | "global"; features?: string[]; caps?: number; shards?: number; lossy?: boolean; page?: number; stray?: Live } = {}) {
  const seen: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    seen.push(`${url.pathname}${url.search}`);
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer adm");
    expect((init?.headers as Record<string, string>)["x-ember-env"]).toBe("prod");
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (url.pathname === "/api/_ember/capabilities") {
      if (o.caps) return json({ ok: false }, o.caps);
      return json({ ok: true, level: 34, features: o.features ?? ["shards-kinds-all", "shards-report"], ...(o.layout ? { directory: { layout: o.layout, n: 16 } } : {}) });
    }
    if (url.pathname === "/api/_ember/shards") {
      if (o.shards) return json({ ok: false, error: { code: "directory_unavailable", message: "busy" } }, o.shards);
      expect([url.searchParams.get("kinds"), url.searchParams.get("fields"), url.searchParams.get("lossy")]).toEqual(["all", "report", "ok"]);
      const after = url.searchParams.get("cursor") ?? "";
      const rest = LIVE.filter((r) => r.shard > after);
      const n = o.page ?? 1000;
      // `stray`: a row of a kind sorting before the cursor at the head of the page (a runtime answering more than asked).
      const rows = [...(o.stray ? [o.stray] : []), ...rest.slice(0, n)].map((r) => ({ ...r, kind: r.shard.split(":")[0], key: r.shard.split(":")[1], registeredAt: 1 }));
      return json({ ok: true, shards: rows, next: rest.length > n ? rows.at(-1)!.shard : null, ...(o.lossy ? { lossy: true } : {}) });
    }
    return json({ ok: false, error: { code: "not_found", message: "not found" } }, 404);
  }) as typeof fetch;
  return { seen, admin: () => ({ url: "https://app.example.test", adminToken: "adm", headers: { "x-ember-env": "prod" }, fetch: fetchImpl }) };
}
const list = (admin: ReturnType<typeof worker>["admin"] | null, kind?: string, registry = REGISTRY) => shardListing({ registry: async () => registry.filter((r) => !kind || r.kind === kind), admin, ...(kind ? { kind } : {}) });

describe("ember shards ls (slice 7a′2)", () => {
  it("bucketed, with the token: the union in shard order, reports first, `~` on approximate values, `source` on registry-only rows", async () => {
    const w = worker({ layout: "buckets", page: 1 });
    const l = await list(w.admin);
    expect(l).toEqual({
      live: true,
      shards: [
        { ...row("global:main"), approx: ["dbSize", "lastWrite", "reportedAt"], source: "registry" },
        { shard: "org:a", kind: "org", key: "a", schemaVersion: V, dbSize: 8192, lastWrite: 1_790_000_500_000, reportedAt: 1_790_000_600_000, approx: ["dbSize", "lastWrite", "reportedAt"] },
        { shard: "org:new", kind: "org", key: "new", schemaVersion: V, dbSize: 2048, lastWrite: 1_790_000_700_000, reportedAt: 1_790_000_800_000, approx: ["dbSize", "lastWrite", "reportedAt"] },
        { ...row("org:old", { dbSize: 10 }), approx: ["dbSize", "lastWrite", "reportedAt"], source: "registry" },
        { shard: "room:r1", kind: "room", key: "r1", schemaVersion: null, dbSize: null, lastWrite: null, reportedAt: null },
      ],
    } satisfies ShardListing);
    // Every page read (one row a page here).
    expect(w.seen.filter((p) => p.startsWith("/api/_ember/shards")).length).toBe(3);
    const text = formatShardListing(l);
    expect(text).not.toMatch(/registry snapshot/);
    expect(text).toMatch(/org:new\s+org\s+2\.0 KiB~\s+bbbbbbbbbbbb\s+2026-\S+ \S+~\s+2026-\S+ \S+~/);
    expect(text).toMatch(/room:r1\s+room\s+-\s+-\s+-\s+-$/m);
    expect(text).toMatch(/5 shards, .*~$/);
  });

  it("--kind reads that kind's rows only, from just before its first name; never another kind's row, live or registry", async () => {
    const w = worker({ layout: "buckets", stray: { shard: "inbox:x", schemaVersion: null, dbSize: null, lastWrite: null, reportedAt: null } });
    // The registry read unfiltered: shardListing itself keeps the kind (Mira, #386).
    const l = await shardListing({ registry: async () => [...REGISTRY, row("room:r2")], admin: w.admin, kind: "org" });
    expect(l.shards.map((s) => s.shard)).toEqual(["org:a", "org:new", "org:old"]);
    expect(w.seen.find((p) => p.startsWith("/api/_ember/shards"))).toContain(`cursor=${encodeURIComponent("org:")}`);
    for (const admin of [null, worker({ layout: "global" }).admin]) expect((await shardListing({ registry: async () => [...REGISTRY, row("room:r2")], admin, kind: "room" })).shards.map((s) => s.shard)).toEqual(["room:r2"]);
  });

  it("lossy: the rows and a note that the listing may miss shards", async () => {
    const l = await list(worker({ layout: "buckets", lossy: true }).admin);
    expect(l.lossy).toBe(true);
    expect(formatShardListing(l)).toMatch(/^the shard catalog has an unacknowledged loss/);
  });

  it("without the token: the registry's rows (sentinels dropped) under the snapshot label, never the runtime", async () => {
    const l = await list(null);
    expect(l.snapshot).toMatch(/no admin token/);
    expect(l.shards.map((s) => [s.shard, s.source, s.approx])).toEqual([["global:main", "registry", undefined], ["org:a", "registry", undefined], ["org:old", "registry", undefined]]);
    expect(formatShardListing(l)).toMatch(/^registry snapshot \(no admin token: .*\); shards it cannot show: unknown\n\nSHARD/);
  });

  it("an older runtime, or one that cannot be read: the snapshot, labeled with why (fails closed, never the stale rows as the catalog)", async () => {
    expect((await list(worker({ layout: "buckets", features: ["shards-kinds-all"] }).admin)).snapshot).toMatch(/predates shards-report/);
    expect((await list(worker({ caps: 500 }).admin)).snapshot).toMatch(/runtime could not be read: .*HTTP 500/);
    expect((await list(worker({ layout: "buckets", shards: 503 }).admin)).snapshot).toMatch(/live catalog could not be read: .*directory_unavailable/);
    expect((await list(() => { throw new Error("no URL recorded for prod"); })).snapshot).toMatch(/no URL recorded/);
  });

  it("a `global` environment with the token (or a runtime before the catalog): today's listing, unlabeled, no runtime catalog read", async () => {
    const plain = REGISTRY.filter((r) => !r.shard.includes(" "));
    for (const w of [worker({ layout: "global" }), worker({ features: [] })]) {
      const l = await list(w.admin);
      expect(l).toEqual({ shards: plain });
      expect(formatShardListing(l)).toBe(formatShardList(plain));
      expect(w.seen).toEqual(["/api/_ember/capabilities"]);
    }
    expect(formatShardListing({ shards: [] })).toBe(formatShardList([]));
  });

  it("the registry records `buckets` but the runtime says `global` or has no capabilities: the labeled snapshot, never the frozen rows unlabeled (review A, A-m5)", async () => {
    for (const w of [worker({ layout: "global" }), worker({ features: [] })]) {
      const l = await shardListing({ registry: async () => REGISTRY, registryLayout: async () => "buckets", admin: w.admin });
      expect(l.snapshot).toMatch(/registry records the buckets layout but the runtime reports none/);
      expect(l.shards.every((s) => s.source === "registry")).toBe(true);
    }
    // A registry that records `global` (or cannot say): today's listing.
    for (const registryLayout of [async () => "global" as const, async () => Promise.reject(new Error("D1 down"))]) {
      expect((await shardListing({ registry: async () => REGISTRY, registryLayout, admin: worker({ layout: "global" }).admin })).snapshot).toBeUndefined();
    }
  });
});
