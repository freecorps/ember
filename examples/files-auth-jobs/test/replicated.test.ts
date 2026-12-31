// `.replicated()` tables and `ctx.shards` (PLAN §22 L5) on workerd with real shards: `fxRates` is written in global:main
// and copied to every org shard (ember/rates.ts). Each org shard registers in global:main's catalog when it first
// serves a request, gets a full copy, then deltas in order; a live query in an org shard gets the patches. All of it in both
// layouts (vitest.config.ts, #345): `global:main` sends each shard its rows, or publishes them in R2, where the shards look.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { selfFetch, testClient } from "@freecorps/ember-example-testing";
import { describe, expect, it } from "vitest";
import { api } from "../ember/_generated/api";
import { REPLICAS_TEST_FLAG as PULL, replicasTest } from "../../../packages/runtime/src/replicated-publish.ts";

// In the pull layout, every request to a shard first looks for a newer head, and waits for what it finds.
if (PULL) Object.assign(replicasTest, { debounceMs: 0, staleness: 0, headTtl: 0, waitMs: 10_000 });

type Target = { target: string; pending: number; snapshot: number; dead: number; last_seq: number };
type Published = { layout: string; seq: number | null; publishedAt: number | null; lastError: string | null };
type Status = { enabled: boolean; seq: number; targets: Target[]; next: number | null; publish?: Published };
const global = () => env.SHARD.get(env.SHARD.idFromName("global:main")) as unknown as { replicaStatus(shard?: string): Promise<Status>; replicaResync(shard: string | null): Promise<{ ok: boolean; targets?: number }> };
const orgShard = (org: string) => env.SHARD.get(env.SHARD.idFromName(`org:${org}`));
const BASE = "http://localhost:8787";

/** Runs global:main's alarm until it knows every org in `orgs` and each has what was written. */
async function settle(orgs: string[]): Promise<Status> {
  for (let i = 0; i < 300; i++) {
    await runDurableObjectAlarm(global() as never);
    const s = await global().replicaStatus();
    if (PULL) {
      // No target rows: the orgs of the catalog, everything published, and then a request to each, which has it look.
      const known = await runInDurableObject(global() as never, (_i, state) => new Set((state as DurableObjectState).storage.sql.exec(`SELECT "shard" FROM "_ember_shard_directory"`).toArray().map((r) => r.shard)));
      const p = s.publish;
      if (orgs.every((o) => known.has(`org:${o}`)) && p?.layout === "pull" && p.publishedAt !== null && p.seq === s.seq && p.lastError === null) {
        const client = testClient();
        for (const o of orgs) await rateIn(client, o);
        client.close();
        return s;
      }
    } else {
      const known = new Set(s.targets.map((t) => t.target));
      if (orgs.every((o) => known.has(`org:${o}`)) && s.targets.every((t) => t.pending === 0 && t.snapshot === 0 && t.dead === 0)) return s;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`replicated tables did not settle: ${JSON.stringify(await global().replicaStatus())}`);
}

let n = 0;
const uid = () => `r${Date.now().toString(36)}${n++}`;
const rateIn = (client: ReturnType<typeof testClient>, org: string, base = "USD", quote = "BRL") => client.query(api.rates.rate, { base, quote }, { shard: `org:${org}` });

describe(".replicated() tables", () => {
  it("a write in global:main reaches a live query in an org shard; the copy keeps the id; writes off-source are refused", async () => {
    const client = testClient();
    const org = uid();
    // First request to the org shard: it registers in the catalog and asks for a copy (empty here, so `pending`/`ready`).
    const first = await rateIn(client, org, "AAA", "BBB");
    expect(first.rate).toBeNull();
    await settle([org]);
    expect((await rateIn(client, org, "AAA", "BBB")).status.state).toBe("ready");

    const seen: Array<{ status: string; value: any }> = [];
    const stop = client.subscribe(api.rates.rate, { base: "USD", quote: "BRL" }, { shard: `org:${org}` }, (s) => seen.push(s));
    await expect.poll(() => seen.at(-1)?.status).toBe("success");

    const id = await client.mutation(api.rates.setRate, { base: "USD", quote: "BRL", rate: 5.1 });
    await settle([org]);
    await expect.poll(() => seen.at(-1)?.value?.rate?.rate).toBe(5.1);
    // Same `_id` as in global:main: a tenant row can hold it and `ctx.db.get` resolves it in the org shard.
    expect(seen.at(-1)!.value.rate._id).toBe(id);
    expect(seen.at(-1)!.value.status).toMatchObject({ state: "ready", seq: expect.any(Number), updatedAt: expect.any(Number) });
    const quote = await client.mutation(api.rates.convert, { org, rateId: id, amount: 10 });
    const stored = await runInDurableObject(orgShard(org), (_i, state) => state.storage.sql.exec(`SELECT "rateId", "converted" FROM "quotes" WHERE "_id" = ?`, quote).toArray());
    expect(stored).toEqual([{ rateId: id, converted: 51 }]);

    // Order: several updates in a row land as the last one.
    for (const r of [5.2, 5.3, 5.4]) await client.mutation(api.rates.setRate, { base: "USD", quote: "BRL", rate: r });
    await settle([org]);
    await expect.poll(() => seen.at(-1)?.value?.rate?.rate).toBe(5.4);
    const values = seen.map((s) => s.value?.rate?.rate).filter((x) => typeof x === "number");
    expect(values).toEqual([...values].sort((a, b) => a - b));

    await expect(client.mutation(api.rates.setRateHere, {}, { shard: `org:${org}` })).rejects.toMatchObject({ code: "ReadOnlyTable", message: expect.stringContaining("global:main") });
    stop();
    client.close();
  });

  it("a new shard bootstraps from a snapshot; a target that lost its copy is resynced (gap, admin endpoint)", async () => {
    const client = testClient();
    const id = await client.mutation(api.rates.setRate, { base: "EUR", quote: "BRL", rate: 6 });
    const org = uid();
    await rateIn(client, org, "EUR", "BRL");
    await settle([org]);
    expect((await rateIn(client, org, "EUR", "BRL")).rate).toMatchObject({ _id: id, rate: 6 });

    // The target loses its copy and its mark (what a restore to an older bookmark looks like from the source).
    await runInDurableObject(orgShard(org), (_i, state) => {
      state.storage.sql.exec(`DELETE FROM "fxRates"`);
      state.storage.sql.exec(`DELETE FROM "_ember_replicas"`);
    });
    // The next delta finds the gap: the source resyncs the whole table there.
    await client.mutation(api.rates.setRate, { base: "GBP", quote: "BRL", rate: 7 });
    await settle([org]);
    expect((await rateIn(client, org, "EUR", "BRL")).rate).toMatchObject({ _id: id, rate: 6 });
    expect((await rateIn(client, org, "GBP", "BRL")).rate).toMatchObject({ rate: 7 });

    // Admin: resync one shard by hand (source global:main), and the replicated tables are listed.
    await runInDurableObject(orgShard(org), (_i, state) => void state.storage.sql.exec(`DELETE FROM "fxRates"`));
    const admin = (path: string, body?: unknown) =>
      selfFetch(`${BASE}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: "Bearer admin-secret", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }).then((r) => r.json() as Promise<any>);
    const resync = (body: object) => admin("/api/_ember/replicas/resync", { ...body, source: "global:main" });
    if (PULL) {
      // The source keeps no list of targets: not one by itself, but all, each at its next look.
      expect(await resync({ shard: `org:${org}` })).toEqual({ ok: true, value: { "global:main": { ok: false, error: expect.stringContaining("NotSupported: in the pull layout") } } });
      expect(await resync({ all: true })).toEqual({ ok: true, value: { "global:main": { ok: true, targets: null } } });
    } else expect(await resync({ shard: `org:${org}` })).toEqual({ ok: true, value: { "global:main": { ok: true, targets: 1 } } });
    await settle([org]);
    // (Pulled: the resync is a publish of its own, which moves no seq that `settle` could wait for.)
    await expect.poll(async () => (await rateIn(client, org, "EUR", "BRL")).rate, { timeout: 10_000 }).toMatchObject({ rate: 6 });
    const listed = await admin(`/api/_ember/replicas?source=global:main&shard=org:${org}`);
    expect(listed.tables).toContainEqual({ name: "fxRates", source: "global:main" });
    expect(listed.sources["global:main"].targets).toEqual(PULL ? [] : [expect.objectContaining({ target: `org:${org}`, pending: 0, snapshot: 0 })]);
    // Admin API level 18 (the dashboard's Replication screen): the source's outbox and maxAttempts, the target's lag.
    expect(listed.sources["global:main"]).toMatchObject({ maxAttempts: 10, outbox: { seq: expect.any(Number), depth: expect.any(Number), parked: 0 } });
    if (!PULL) expect(listed.sources["global:main"].targets[0]).toMatchObject({ oldest_at: null, last_seq: expect.any(Number) });
    client.close();
  });

  it("a resync that starts and ends in one group commit re-runs a live replicaStatus, though no row changed", async () => {
    const client = testClient();
    const org = uid();
    await rateIn(client, org);
    await settle([org]);
    const seen: Array<{ value?: any }> = [];
    const stop = client.subscribe(api.rates.rate, { base: "USD", quote: "BRL" }, { shard: `org:${org}` }, (s) => seen.push(s));
    await expect.poll(() => seen.at(-1)?.value?.status.state).toBe("ready");
    const before = seen.at(-1)!.value.status.seq as number;
    // Every row as it is here, so the only thing that moves is how far the copy is.
    const rows = await runInDurableObject(orgShard(org), (_i, state) => state.storage.sql.exec(`SELECT "_id", "base", "quote", "rate" FROM "fxRates"`).toArray());
    const docs = rows.map(({ _id, ...doc }) => ({ table: "fxRates", id: _id, doc }));
    type Inst = { mutation(shard: string, fn: string, args: unknown, identity: null, internal: boolean): Promise<{ ok: boolean }>; inspect(): { stats: { batches: number } } | Promise<{ stats: { batches: number } }> };
    // Both called in one turn of the object, so that they share a commit.
    const [out, batches] = await runInDurableObject(orgShard(org), async (i) => {
      const inst = i as unknown as Inst;
      const page = (snapshot: unknown) => inst.mutation(`org:${org}`, "_ember:replicaApply", { source: "global:main", snapshot }, null, true);
      const was = (await inst.inspect()).stats.batches;
      const done = await Promise.all([page({ id: "again", first: true, rows: docs }), page({ id: "again", rows: [], end: { cut: before + 100 } })]);
      return [done, (await inst.inspect()).stats.batches - was] as const;
    });
    expect(out).toMatchObject([{ ok: true }, { ok: true }]);
    expect(batches).toBe(1);
    await expect.poll(() => seen.at(-1)?.value?.status).toMatchObject({ state: "ready", seq: before + 100 });
    stop();
    client.close();
  });
});

describe("ctx.shards", () => {
  it("lists the org shards of the catalog and fans a query out to each, with per-shard errors", async () => {
    const client = testClient();
    const orgs = [uid(), uid(), uid()];
    for (const o of orgs) await rateIn(client, o);
    const id = await client.mutation(api.rates.setRate, { base: "USD", quote: "EUR", rate: 0.9 });
    await settle(orgs);
    await client.mutation(api.rates.convert, { org: orgs[1]!, rateId: id, amount: 1 });

    const r = await client.action(api.rates.report, { failFor: orgs[1]!, concurrency: 2 });
    for (const o of orgs) expect(r.orgs).toContain(`org:${o}`);
    expect(r.results.map((x) => x.shard)).toEqual(r.orgs);
    const by = new Map(r.results.map((x) => [x.shard, x]));
    expect(by.get(`org:${orgs[0]}`)).toEqual({ shard: `org:${orgs[0]}`, ok: true, value: { quotes: 0, status: "ready" } });
    expect(by.get(`org:${orgs[1]}`)).toMatchObject({ ok: false, error: { message: expect.stringContaining("this org is broken") } });
    client.close();
  });
});
