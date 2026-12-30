// Whole-catalog loads (#218 slice 3b, docs/design/catalog.md §6.2): `global:main` ∪ the registry's D1 rows (keyset
// pages on the primary key, sentinels dropped, `environments.instance_at` honoured) ∪ the runtime's `kinds=all`
// stream, in both layouts; against a runtime without `shards-kinds-all`, D1 alone. The registry is the fake account's
// real SQLite (the CLI's D1), the runtime a fake admin API answering as the runtime does.
import { describe, expect, it } from "vitest";
import { compareCodePoints, E2EE_PLANNER_VERSION } from "@freecorps/ember-server";
import { isShardName, registryShards, runtimeFeatures, wholeCatalog } from "../src/catalog.ts";
import { e2eeDeployGuard } from "../src/deploy/preflight.ts";
import { D1Registry } from "../src/registry.ts";
import { AdminApiError } from "../src/shards.ts";
import { fakeAccount } from "./fake-account.ts";

async function registry() {
  const cf = fakeAccount();
  const reg = await D1Registry.open(cf.client, "ember-registry");
  const queries: string[] = [];
  const exec = (sql: string, ...p: unknown[]) => {
    queries.push(sql);
    return reg.exec(sql, ...p);
  };
  const report = async (env: string, shard: string, reportedAt = 1_800_000_000_000) => {
    const colon = shard.indexOf(":");
    await reg.exec("INSERT INTO shards (project, env, shard, kind, key, reported_at) VALUES (?, ?, ?, ?, ?, ?)", "chat", env, shard, colon < 0 ? shard : shard.slice(0, colon), shard.slice(colon + 1), reportedAt);
  };
  return { reg, exec, queries, report };
}

/** A runtime's admin API: capabilities with `features`, and `GET /shards?kinds=all` paged `page` rows at a time. */
function runtime(o: { features: string[]; layout?: "global" | "buckets"; shards?: string[]; page?: number; down?: boolean }) {
  const seen: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    seen.push(`${url.pathname}${url.search}`);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/_ember/capabilities") return json({ ok: true, level: 23, features: o.features, directory: { layout: o.layout ?? "global" } });
    if (url.pathname === "/api/_ember/shards") {
      if (o.down) return json({ ok: false, error: { code: "directory_unavailable", message: "the shard catalog could not be read" } }, 503);
      if (url.searchParams.get("kinds") !== "all") return json({ ok: false, error: { code: "bad_request", message: "kind" } }, 400);
      const all = [...(o.shards ?? [])].sort(compareCodePoints);
      const cursor = url.searchParams.get("cursor");
      const rest = all.filter((s) => cursor === null || compareCodePoints(s, cursor) > 0);
      const page = rest.slice(0, o.page ?? 2);
      return json({ ok: true, shards: page.map((shard) => ({ shard, kind: shard.split(":")[0], key: shard.slice(shard.indexOf(":") + 1), registeredAt: 1 })), next: rest.length > page.length ? page.at(-1)! : null });
    }
    return json({ ok: false, error: { code: "not_found", message: "not found" } }, 404);
  }) as typeof fetch;
  return { target: { url: "https://app.example.workers.dev", adminToken: "tok", fetch: fetchImpl }, seen };
}

describe("the registry's rows (D1)", () => {
  it("keyset pages on the primary key, never one query; sentinels dropped; other environments left out", async () => {
    const { exec, queries, report } = await registry();
    const valid = ["org:a", "org:b", "org2:z", "org:\u{1F600}", "org:～", "room:1"];
    for (const s of [...valid, "nocolon", "bad name:x", "1digit:x"]) await report("prod", s);
    await report("staging", "org:staging-only");
    const got = await registryShards(exec, "chat", "prod", { pageSize: 2 });
    // The query's own order, unsorted: SQLite BINARY (UTF-8 bytes) is code-point order, so `org:～` (U+FF5E) comes
    // before `org:😀` (U+1F600) although JS `<` (UTF-16) puts it after; the keyset advances across both.
    expect(got).toEqual([...valid].sort(compareCodePoints));
    expect(got.indexOf("org:～")).toBeLessThan(got.indexOf("org:\u{1F600}"));
    expect("org:～" < "org:\u{1F600}").toBe(false);
    const pages = queries.filter((q) => q.startsWith("SELECT shard FROM shards"));
    // 9 rows at 2 per page: 5 pages, each keyset-bounded and limited.
    expect(pages).toHaveLength(5);
    for (const q of pages) expect(q).toMatch(/shard > \? .*ORDER BY shard LIMIT \?$/);
    // One row per page: every boundary, including the two whose orders disagree, is a keyset step.
    expect(await registryShards(exec, "chat", "prod", { pageSize: 1 })).toEqual(got);
    expect(isShardName("nocolon")).toBe(false);
    expect(isShardName("org:a")).toBe(true);
  });

  it("keeps only rows reported since the environment's Worker instance (`instance_at`); a registry without the column reads them all", async () => {
    const { reg, exec, report } = await registry();
    // A registry that predates the column: opening one adds it since slice 4b1a (§7.4's ALTER on open), so drop it.
    await reg.exec("ALTER TABLE environments DROP COLUMN instance_at");
    await reg.exec("INSERT INTO environments (project, env, worker, created_at, updated_at) VALUES ('chat', 'prod', 'chat-prod', 1, 1)");
    await report("prod", "org:old", 1_000);
    await report("prod", "org:new", 5_000);
    expect(await registryShards(exec, "chat", "prod")).toEqual(["org:new", "org:old"]);
    await reg.exec("ALTER TABLE environments ADD COLUMN instance_at INTEGER NOT NULL DEFAULT 0");
    expect(await registryShards(exec, "chat", "prod")).toEqual(["org:new", "org:old"]);
    await reg.exec("UPDATE environments SET instance_at = 4000 WHERE project = 'chat' AND env = 'prod'");
    expect(await registryShards(exec, "chat", "prod")).toEqual(["org:new"]);
  });
});

describe("wholeCatalog", () => {
  for (const layout of ["global", "buckets"] as const) {
    it(`${layout} layout: global:main first, then the union of D1 and kinds=all by full name, each shard once`, async () => {
      const { exec, report } = await registry();
      for (const s of ["org:a", "org:c", "bad name:x", "global:main"]) await report("prod", s);
      // The runtime holds a kind dropped from the schema (`legacykind`), a shard D1 never saw, a kind-prefix pair.
      const rt = runtime({ features: ["shards", "shards-kinds-all"], layout, shards: ["global:main", "org:a", "org:b", "org2:z", "legacykind:1"] });
      const got = await wholeCatalog({ exec, project: "chat", env: "prod", target: rt.target, pageSize: 2 });
      expect(got).toEqual(["global:main", "legacykind:1", "org2:z", "org:a", "org:b", "org:c"]);
      // The stream was walked by its cursor, with kinds=all on every page.
      expect(rt.seen.filter((p) => p.startsWith("/api/_ember/shards"))).toEqual(["/api/_ember/shards?kinds=all", "/api/_ember/shards?kinds=all&cursor=legacykind%3A1", "/api/_ember/shards?kinds=all&cursor=org%3Aa"]);
    });
  }

  it("a runtime without shards-kinds-all adds nothing: D1 alone, with global:main", async () => {
    const { exec, report } = await registry();
    await report("prod", "org:a");
    const rt = runtime({ features: ["shards"], shards: ["org:zzz"] });
    expect(await wholeCatalog({ exec, project: "chat", env: "prod", target: rt.target })).toEqual(["global:main", "org:a"]);
    expect(rt.seen.some((p) => p.startsWith("/api/_ember/shards"))).toBe(false);
    // A runtime that predates the capabilities endpoint: no features at all.
    const old = runtime({ features: [] });
    expect(await runtimeFeatures({ ...old.target, fetch: (async () => new Response("nope", { status: 404 })) as typeof fetch })).toEqual([]);
  });

  it("a listing that fails fails the load: an --all command never acts on a partial list", async () => {
    const { exec, report } = await registry();
    await report("prod", "org:a");
    const rt = runtime({ features: ["shards", "shards-kinds-all"], down: true });
    await expect(wholeCatalog({ exec, project: "chat", env: "prod", target: rt.target })).rejects.toThrow(/could not be read|503/);
    const caps = runtime({ features: [] });
    const broken = { ...caps.target, fetch: (async () => new Response("bad gateway", { status: 502 })) as typeof fetch };
    await expect(wholeCatalog({ exec, project: "chat", env: "prod", target: broken })).rejects.toThrow(/capabilities answered HTTP 502/);
  });

  it("recovery (`restore --all --discard-newer`): a runtime-ahead global:main that refuses the catalog read leaves the registry's list, with a warning (CodeRabbit r4834972394)", async () => {
    const { exec, report } = await registry();
    for (const s of ["org:a", "org:b"]) await report("prod", s);
    // global:main restarted on newer runtime tables refuses every catalog RPC: the admin read answers 503.
    const rt = runtime({ features: ["shards", "shards-kinds-all"], down: true });
    const warnings: string[] = [];
    expect(await wholeCatalog({ exec, project: "chat", env: "prod", target: rt.target, runtimeFallback: (w) => warnings.push(w) })).toEqual(["global:main", "org:a", "org:b"]);
    expect(warnings).toEqual([expect.stringMatching(/^the runtime's shard catalog could not be read \(.*\); only the registry's shards are listed$/)]);
    // The capabilities read failing is the same case; the registry failing is never excused.
    const broken = { ...rt.target, fetch: (async () => new Response("bad gateway", { status: 502 })) as typeof fetch };
    expect(await wholeCatalog({ exec, project: "chat", env: "prod", target: broken, runtimeFallback: (w) => warnings.push(w) })).toEqual(["global:main", "org:a", "org:b"]);
    const noRegistry = async () => {
      throw new Error("D1 is down");
    };
    await expect(wholeCatalog({ exec: noRegistry, project: "chat", env: "prod", target: rt.target, runtimeFallback: () => undefined })).rejects.toThrow(/D1 is down/);
  });
});

describe("the #203 guard's single rule (catalog §6.3), in both layouts", () => {
  const S1 = "1".repeat(64);
  const S2 = "2".repeat(64);
  type Status = { layout: "global" | "buckets"; root: "none" | "decided" | "unknown" | "pending"; mismatch?: string; rootLayout?: false };
  /** A runtime at level 23 with the directory endpoints; `extra` features (`shards-occupancy-cross-check`), `protocol` in capabilities. */
  function guarded(o: { status: Status | "down"; extra?: string[]; protocol?: number | null; kindsAll?: boolean; listDown?: boolean; lossy?: boolean; losses?: { since: number; acked: number; rows: unknown[]; pending?: string[] } | null; registry?: { since: number; acked: number; quarantined?: string[] }; occupancy?: { missing: unknown[]; errors: unknown[] } | "down" | { mismatch: string }; /** The cross-check's first answers, each instead of the one above. */ late?: Array<() => Response> }) {
    const seen: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      seen.push(`${url.pathname}${url.search}`);
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
      if (url.pathname === "/api/_ember/capabilities")
        return json({
          ok: true,
          level: 23,
          version: "v0",
          e2eePlannerVersion: E2EE_PLANNER_VERSION,
          features: ["preflight", "preflight/arm", "shards", "shards-migration", ...(o.kindsAll === false ? [] : ["shards-kinds-all"]), ...(o.extra ?? [])],
          directory: { layout: o.status === "down" ? "global" : o.status.layout, protocol: o.protocol === undefined ? 1 : o.protocol },
        });
      if (url.pathname === "/api/_ember/shards" && o.listDown) return json({ ok: false, error: { code: "directory_unavailable", message: "the shard catalog could not be read" } }, 503);
      // A lossy catalog (#218 slice 5a′): 503 `directory_lossy` unless `lossy=ok`, which marks the page.
      if (url.pathname === "/api/_ember/shards" && o.lossy && url.searchParams.get("lossy") !== "ok") return json({ ok: false, error: { code: "directory_lossy", message: "lossy" } }, 503);
      if (url.pathname === "/api/_ember/shards") return json({ ok: true, shards: [{ shard: "org:a", kind: "org", key: "a", registeredAt: 1 }], next: null, ...(o.lossy ? { lossy: true } : {}) });
      if (url.pathname === "/api/_ember/shards/migration") {
        if (o.status === "down") return json({ ok: false, error: { code: "unavailable", message: "global:main could not be read" } }, 503);
        return json({ ok: true, n: null, incarnation: null, dirDoId: null, maxRowid: 0, ...o.status, ...(o.losses !== undefined ? { losses: o.losses } : {}) });
      }
      // The occupancy cross-check (level 32, slice 6b′): one page of every bucket.
      if (url.pathname === "/api/_ember/shards/buckets" && url.searchParams.get("check") === "occupancy") {
        const late = o.late?.shift();
        if (late) return late();
        const c = o.occupancy ?? { missing: [], errors: [] };
        if (c !== "down" && "mismatch" in c) return json({ ok: false, error: { code: "directory_mismatch", message: c.mismatch } }, 409);
        return c === "down" ? json({ ok: false, error: { code: "directory_unavailable", message: "the root could not be read" } }, 503) : json({ ok: true, n: 32, check: "occupancy", ...c, next: null });
      }
      if (url.pathname === "/api/_ember/preflight") {
        const body = JSON.parse(String(init?.body)) as { shard: string; schema: { version: string } };
        return json({ ok: true, value: { shard: body.shard, schemaVersion: S1, refused: null, runtime: null, deployedVersion: S1, result: { status: "ok", fromVersion: S1, toVersion: body.schema.version, changed: true, steps: [], staged: [], conversions: [] } } });
      }
      return json({ ok: false, error: { code: "not_found", message: "not found" } }, 404);
    }) as typeof fetch;
    const lines: string[] = [];
    const run = () => e2eeDeployGuard({ url: "https://app.example.workers.dev", adminToken: "tok", schema: { version: S2 }, fetch: fetchImpl, log: (l) => lines.push(l), catalog: async () => ["org:a"], directory: true, sleep: async () => {}, ...(o.registry ? { registryLosses: async () => o.registry! } : {}) });
    return { run, seen, lines };
  }
  const BUCKETS_OK = { status: { layout: "buckets", root: "decided" } as Status, extra: ["shards-occupancy-cross-check"] };

  it("global layout: the root's fields are advisory (an unreachable root is a note); the stream is read with kinds=all", async () => {
    const g = guarded({ status: { layout: "global", root: "unknown" } });
    const r = await g.run();
    expect(r).toMatchObject({ unchecked: [], complete: true });
    expect(g.lines).toContain("  note: e2ee deploy guard: directory root unreachable: restore records not checked");
    expect(g.seen).toContain("/api/_ember/shards?kinds=all");
    const old = guarded({ status: { layout: "global", root: "none" }, kindsAll: false });
    expect((await old.run()).complete).toBe(true);
    expect(old.seen).toContain("/api/_ember/shards");
    expect(old.seen.some((p) => p.includes("kinds=all"))).toBe(false);
  });

  it("buckets layout: complete only with a decided root, the occupancy cross-check (slice 6b) and pinned bucket support", async () => {
    expect((await guarded(BUCKETS_OK).run())).toMatchObject({ unchecked: [], complete: true });
    const noCheck = await guarded({ ...BUCKETS_OK, extra: [] }).run();
    expect(noCheck.complete).toBe(false);
    expect(noCheck.unchecked).toEqual([{ shard: "*", error: expect.stringMatching(/shards-occupancy-cross-check/) }]);
    for (const root of ["unknown", "pending", "none"] as const) {
      const r = await guarded({ ...BUCKETS_OK, status: { ...BUCKETS_OK.status, root } }).run();
      expect(r.complete).toBe(false);
      expect(r.unchecked).toEqual([{ shard: "*", error: `the directory root answered "${root}", not decided` }]);
    }
    const noSupport = await guarded({ ...BUCKETS_OK, protocol: null }).run();
    expect(noSupport.unchecked).toEqual([{ shard: "*", error: expect.stringMatching(/reports no bucket support/) }]);
  });

  it("the occupancy cross-check (V1, slice 6b′): a finding, a bucket it could not read or a check that failed is a gap; a re-run after the repair is complete", async () => {
    const ok = guarded(BUCKETS_OK);
    expect(await ok.run()).toMatchObject({ unchecked: [], complete: true });
    expect(ok.seen).toContain("/api/_ember/shards/buckets?check=occupancy&from=0&limit=64");
    const found = await guarded({ ...BUCKETS_OK, occupancy: { missing: [["shards", "org", 3], ["auth", "u", 5]], errors: [] } }).run();
    expect(found).toMatchObject({ complete: false, unchecked: [{ shard: "*", error: "the occupancy cross-check found 2 group(s) the directory root did not list (org@3, auth:u@5): run again once repaired" }] });
    const unread = await guarded({ ...BUCKETS_OK, occupancy: { missing: [], errors: [{ b: 7, error: "unreachable" }] } }).run();
    expect(unread).toMatchObject({ complete: false, unchecked: [{ shard: "*", error: "the occupancy cross-check: bucket 7: unreachable" }] });
    const down = await guarded({ ...BUCKETS_OK, occupancy: "down" }).run();
    expect(down).toMatchObject({ complete: false, unchecked: [{ shard: "*", error: expect.stringMatching(/^the occupancy cross-check could not run \(/) }] });
    // A global environment never runs it.
    const g = guarded({ status: { layout: "global", root: "decided" }, extra: ["shards-occupancy-cross-check"], occupancy: "down" });
    expect(await g.run()).toMatchObject({ unchecked: [], complete: true });
    expect(g.seen.some((p) => p.includes("check=occupancy"))).toBe(false);
  });

  it("a root whose layouts disagree (§4.5, Gitar on #379) is a gap, in whatever layout it is reported", async () => {
    const m = "the directory root's storage was reset, and the layouts it could re-adopt disagree (…)";
    const bucketed = await guarded({ ...BUCKETS_OK, status: { layout: "buckets", root: "pending", mismatch: m } }).run();
    expect(bucketed).toMatchObject({ complete: false });
    expect(bucketed.unchecked).toEqual([
      { shard: "*", error: `the directory root refuses every call: ${m}` },
      { shard: "*", error: 'the directory root answered "pending", not decided' },
    ]);
    // A mismatch the cross-check meets after the status read (409 `directory_mismatch`, Mira on #379): the mismatch's
    // own message, not "could not run" (a transient failure to retry).
    const late = await guarded({ ...BUCKETS_OK, occupancy: { mismatch: m } }).run();
    expect(late).toMatchObject({ complete: false, unchecked: [{ shard: "*", error: `the directory root refuses every call: ${m}` }] });
    expect(JSON.stringify(late.unchecked)).not.toMatch(/retry|could not run/);
    // A runtime that reported such a root as `global` (#379's first head) still fails the guard.
    const global = await guarded({ status: { layout: "global", root: "decided", mismatch: m } }).run();
    expect(global).toMatchObject({ complete: false, unchecked: [{ shard: "*", error: `the directory root refuses every call: ${m}` }] });
  });

  it("the cross-check's feature is `shards-occupancy-cross-check` (Opus review A, M2): a runtime advertising only the name older guards read as checked is a gap, never assumed", async () => {
    const old = guarded({ ...BUCKETS_OK, extra: ["shards-occupancy-check"] });
    const r = await old.run();
    expect(r).toMatchObject({ complete: false, unchecked: [{ shard: "*", error: expect.stringMatching(/cannot cross-check .*shards-occupancy-cross-check/) }] });
    expect(old.seen.some((p) => p.includes("check=occupancy"))).toBe(false);
  });

  it("a cross-check that does not answer is asked again (the buckets of a new environment all start at the first one), one the runtime refuses is not", async () => {
    const asked = (g: ReturnType<typeof guarded>) => g.seen.filter((p) => p.includes("check=occupancy")).length;
    const timeout = () => {
      throw new AdminApiError("no answer within 60 s", "timeout", 0);
    };
    const slow = guarded({ ...BUCKETS_OK, late: [timeout, () => new Response("<html>", { status: 503 })] });
    expect(await slow.run()).toMatchObject({ unchecked: [], complete: true });
    expect(asked(slow)).toBe(3);
    const down = guarded({ ...BUCKETS_OK, occupancy: "down" });
    expect(await down.run()).toMatchObject({ complete: false, unchecked: [{ shard: "*", error: expect.stringMatching(/could not run .*directory_unavailable/) }] });
    expect(asked(down)).toBe(3);
    for (const refused of [guarded({ ...BUCKETS_OK, occupancy: { mismatch: "m" } }), guarded({ ...BUCKETS_OK, late: [() => Response.json({ ok: false, error: { code: "unauthorized", message: "no" } }, { status: 401 })] })]) {
      expect((await refused.run()).complete).toBe(false);
      expect(asked(refused)).toBe(1);
    }
  });

  it("a decided root that lost its layout in a bucketed environment (B1, `rootLayout: false`) is a gap", async () => {
    const r = await guarded({ ...BUCKETS_OK, status: { layout: "buckets", root: "decided", rootLayout: false }, occupancy: "down" }).run();
    expect(r.complete).toBe(false);
    expect(r.unchecked).toContainEqual({ shard: "*", error: "the directory root holds no layout (it lost it): the catalog may miss shards" });
  });

  it("a pending root-reset loss and a quarantined name (§6.3, slice 6b′) are gaps", async () => {
    const pending = await guarded({ ...BUCKETS_OK, losses: { since: 0, acked: 0, rows: [], pending: ["root-reset:r1"] } }).run();
    expect(pending).toMatchObject({ complete: false, unchecked: [{ shard: "*", error: "a root-reset loss is pending (root-reset:r1): the catalog may miss shards" }] });
    const q = await guarded({ ...BUCKETS_OK, registry: { since: 0, acked: 0, quarantined: ["bad name:x"] } }).run();
    expect(q).toMatchObject({ complete: false, unchecked: [{ shard: "bad name:x", error: "quarantined in the registry by `ember shards directory migrate`" }] });
  });

  it("a lossy catalog (#218 slice 5a′): read with lossy=ok when the runtime has shards-losses, never complete; the root's unacknowledged loss is a gap", async () => {
    const lossy = guarded({ ...BUCKETS_OK, extra: [...BUCKETS_OK.extra, "shards-losses"], lossy: true, losses: { since: 1, acked: 0, rows: [] } });
    const r = await lossy.run();
    expect(lossy.seen).toContain("/api/_ember/shards?kinds=all&lossy=ok");
    expect(r.complete).toBe(false);
    expect(r.unchecked).toEqual([
      { shard: "*", error: "the directory records loss 1, acknowledged up to 0: the catalog may miss shards" },
      { shard: "*", error: expect.stringMatching(/^the bucketed catalog is lossy/) },
    ]);
    // Acknowledged: complete again; a runtime without the feature is never sent lossy=ok (its 503 is an unread catalog).
    const acked = guarded({ ...BUCKETS_OK, extra: [...BUCKETS_OK.extra, "shards-losses"], losses: { since: 1, acked: 1, rows: [] } });
    expect(await acked.run()).toMatchObject({ unchecked: [], complete: true });
    // A loss the registry holds and the root was not sent yet still counts: readers take the maximum (review A on #365, m3).
    const behind = guarded({ ...BUCKETS_OK, extra: [...BUCKETS_OK.extra, "shards-losses"], losses: { since: 1, acked: 1, rows: [] }, registry: { since: 2, acked: 1 } });
    expect(await behind.run()).toMatchObject({ unchecked: [{ shard: "*", error: "the directory records loss 2, acknowledged up to 1: the catalog may miss shards" }], complete: false });
    const old = guarded({ ...BUCKETS_OK, lossy: true });
    expect((await old.run()).complete).toBe(false);
    expect(old.seen.some((p) => p.includes("lossy="))).toBe(false);
  });

  it("an unreadable /shards/migration is never complete", async () => {
    const down = await guarded({ status: "down" }).run();
    expect(down.complete).toBe(false);
    expect(down.unchecked).toEqual([{ shard: "*", error: expect.stringMatching(/shards\/migration could not be read/) }]);
  });

  it("a kinds=all listing that cannot be read is the guard's warning (never complete), not a failed deploy", async () => {
    const g = guarded({ ...BUCKETS_OK, status: { layout: "global", root: "decided" }, listDown: true });
    const r = await g.run();
    expect(r.complete).toBe(false);
    expect(g.lines.some((l) => l.includes("global:main's shard catalog could not be read") && l.includes("only the registry's shards are asked"))).toBe(true);
  });
});
