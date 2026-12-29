// #207 (CodeRabbit): the `.e2ee()` catalog barrier (#203) holds for scheduled mutations too. A job enqueued by RPC
// (`enqueueJob`: another shard's scheduler, a cron, a workflow) reaches a new shard without any client mutation, so
// the alarm that runs it must not commit before the shard is in `global:main`'s catalog: a registration that fails
// leaves the job pending (no attempt counted, nothing written) and the alarm tries again; once registered, it runs.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Shard } from "../src/index.ts";
import { api, shardStub } from "./helpers.ts";

/** The private parts of a Shard this test drives. */
type Inner = {
  hasE2eeTablesMemo: boolean | undefined;
  registerInCatalog: (resync: boolean) => Promise<void>;
  getMeta: (k: string) => string | null;
};

describe("#207: the catalog barrier holds for scheduled mutations", () => {
  it("a scheduled mutation on a new .e2ee() shard does not commit while registration fails, and runs once it succeeds", async () => {
    const shard = `gate:${crypto.randomUUID()}`;
    await runInDurableObject(shardStub(shard), async (inst: Shard, state) => {
      const inner = inst as unknown as Inner;
      // The test app has no `.e2ee()` table: this instance takes its schema as one that does.
      inner.hasE2eeTablesMemo = true;
      // `global:main` cannot be reached: every attempt fails (the real method logs and leaves the meta unset).
      let attempts = 0;
      inner.registerInCatalog = async () => {
        attempts++;
      };
      // A minute ahead, so the platform's own alarm does not run it in the middle of the test.
      const { id } = await inst.enqueueJob(shard, { fn: "jobs:record", args: { label: "scheduled-on-e2ee" }, runAt: Date.now() + 60_000 });
      const job = () => state.storage.sql.exec("SELECT state, attempts, run_at FROM _jobs WHERE job_id = ?", id).one() as { state: string; attempts: number; run_at: number };
      const runs = () => state.storage.sql.exec(`SELECT count(*) AS n FROM "runs" WHERE "label" = 'scheduled-on-e2ee'`).one().n as number;
      const due = () => state.storage.sql.exec("UPDATE _jobs SET run_at = ? WHERE job_id = ?", Date.now() - 1, id);

      due();
      await inst.alarm();
      expect(attempts).toBeGreaterThan(0);
      expect(inner.getMeta("catalog_registered")).toBeNull();
      // Nothing written, the job still pending with no attempt counted, and later (not a hot loop).
      expect(runs()).toBe(0);
      const held = job();
      expect([held.state, held.attempts]).toEqual(["pending", 0]);
      expect(held.run_at).toBeGreaterThan(Date.now());

      // Again: still held.
      due();
      await inst.alarm();
      expect(runs()).toBe(0);
      expect(job().state).toBe("pending");

      // `global:main` answers again (the real registration): the next turn registers, then runs the job.
      delete (inner as Partial<Inner>).registerInCatalog;
      due();
      await inst.alarm();
      expect(inner.getMeta("catalog_registered")).not.toBeNull();
      expect(runs()).toBe(1);
      expect(job()).toMatchObject({ state: "success", attempts: 1 });
    });
  });

  it("no .e2ee() table: a scheduled mutation runs without waiting for the catalog", async () => {
    const shard = `gate-plain:${crypto.randomUUID()}`;
    await runInDurableObject(shardStub(shard), async (inst: Shard, state) => {
      const inner = inst as unknown as Inner;
      inner.registerInCatalog = async () => {};
      const { id } = await inst.enqueueJob(shard, { fn: "jobs:record", args: { label: "scheduled-plain" }, runAt: Date.now() + 60_000 });
      state.storage.sql.exec("UPDATE _jobs SET run_at = ? WHERE job_id = ?", Date.now() - 1, id);
      await inst.alarm();
      expect(state.storage.sql.exec(`SELECT count(*) AS n FROM "runs" WHERE "label" = 'scheduled-plain'`).one().n).toBe(1);
    });
  });

  it("openCatalogGate fails closed with Unavailable when registerInCatalog rejects (never hangs waiting callers)", async () => {
    const shard = `gate-reject:${crypto.randomUUID()}`;
    await runInDurableObject(shardStub(shard), async (inst: Shard, state) => {
      const inner = inst as unknown as Inner;
      inner.hasE2eeTablesMemo = true;
      inner.registerInCatalog = async () => {
        throw new Error("rpc exploded");
      };
      const outcome = await inst.mutation(shard, "jobs:record", { label: "should-fail-closed" }, null, true);
      expect(outcome).toMatchObject({ ok: false, error: { code: "Unavailable" } });
      expect(state.storage.sql.exec(`SELECT count(*) AS n FROM "runs" WHERE "label" = 'should-fail-closed'`).one().n).toBe(0);
      // Gate was cleared: once registration succeeds, the next mutation commits normally.
      delete (inner as Partial<Inner>).registerInCatalog;
      const retry = await inst.mutation(shard, "jobs:record", { label: "after-recovery" }, null, true);
      expect(retry.ok).toBe(true);
      expect(state.storage.sql.exec(`SELECT count(*) AS n FROM "runs" WHERE "label" = 'after-recovery'`).one().n).toBe(1);
    });
  });

  it("the global layout keeps today's answer over HTTP: a gate failure is 400 Unavailable, never 503 + Retry-After (slice 4a1, K2)", async () => {
    // Slice 4a1's Worker answers 503 only to a mutation the `buckets` gate refused (its internal `gate` field); this
    // build has no layout, so the `.e2ee()` gate's failure keeps its final 400.
    const shard = `gate_http:${crypto.randomUUID()}`;
    await runInDurableObject(shardStub(shard), async (inst: Shard) => {
      const inner = inst as unknown as Inner;
      inner.hasE2eeTablesMemo = true;
      inner.registerInCatalog = async () => {
        throw new Error("rpc exploded");
      };
    });
    const r = await api("mutation", { fn: "messages:send", args: { channel: "c", body: "http-global" }, shard });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ ok: false, error: { code: "Unavailable" } });
    expect(r.body.error.data).toBeUndefined();
  });

  it("a job canceled while catalog registration is in flight does not run when registration finishes", async () => {
    const shard = `gate-cancel:${crypto.randomUUID()}`;
    await runInDurableObject(shardStub(shard), async (inst: Shard, state) => {
      const inner = inst as unknown as Inner;
      inner.hasE2eeTablesMemo = true;
      const { id } = await inst.enqueueJob(shard, { fn: "jobs:record", args: { label: "canceled-in-flight" }, runAt: Date.now() + 60_000 });
      expect(id).not.toBeNull();
      state.storage.sql.exec("UPDATE _jobs SET run_at = ? WHERE job_id = ?", Date.now() - 1, id);
      const protoReg = Object.getPrototypeOf(inst).registerInCatalog as (resync: boolean) => Promise<void>;
      let canceled = false;
      inner.registerInCatalog = async (resync: boolean) => {
        // Cancel the due job while catalog registration is still in flight, then complete registration.
        if (!canceled) {
          canceled = true;
          expect(await inst.cancelJob(shard, id!)).toBe(true);
        }
        await protoReg.call(inst, resync);
      };
      await inst.alarm();
      expect(canceled).toBe(true);
      expect(inner.getMeta("catalog_registered")).not.toBeNull();
      expect(state.storage.sql.exec(`SELECT count(*) AS n FROM "runs" WHERE "label" = 'canceled-in-flight'`).one().n).toBe(0);
      const row = state.storage.sql.exec("SELECT state FROM _jobs WHERE job_id = ?", id).one() as { state: string };
      expect(row.state).toBe("canceled");
    });
  });

  it("a slow failed registration defers due mutation jobs by CATALOG_JOB_RETRY_MS from completion time", async () => {
    const shard = `gate-slow:${crypto.randomUUID()}`;
    await runInDurableObject(shardStub(shard), async (inst: Shard, state) => {
      const inner = inst as unknown as Inner;
      inner.hasE2eeTablesMemo = true;
      let finishedAt = 0;
      inner.registerInCatalog = async () => {
        await new Promise((r) => setTimeout(r, 80));
        finishedAt = Date.now();
      };
      const { id } = await inst.enqueueJob(shard, { fn: "jobs:record", args: { label: "slow-defer" }, runAt: Date.now() + 60_000 });
      state.storage.sql.exec("UPDATE _jobs SET run_at = ? WHERE job_id = ?", Date.now() - 1, id);
      await inst.alarm();
      const row = state.storage.sql.exec("SELECT state, run_at FROM _jobs WHERE job_id = ?", id).one() as { state: string; run_at: number };
      expect(row.state).toBe("pending");
      // Must be deferred by the full CATALOG_JOB_RETRY_MS (30_000 ms) from completion time, not pre-await `now`.
      expect(row.run_at).toBeGreaterThanOrEqual(finishedAt + 30_000);
    });
  });

  it("an import's writes wait for the catalog registration too: refused (Unavailable, nothing imported) while it fails", async () => {
    const shard = `gate-import:${crypto.randomUUID()}`;
    await runInDurableObject(shardStub(shard), async (inst: Shard, state) => {
      const inner = inst as unknown as Inner;
      inner.hasE2eeTablesMemo = true;
      inner.registerInCatalog = async () => {};
      const doc = { _id: "runs_import_1", _creationTime: 1, label: "imported" };
      for (const r of [await inst.importBegin(shard, { tables: ["runs"] }), await inst.importBatch(shard, { table: "runs", docs: [doc] }), await inst.importFiles(shard, []), await inst.importLoad(shard, { plan: "p", number: 1, tables: [{ table: "runs", docs: [doc] }], blobs: true })]) {
        expect(r).toMatchObject({ ok: false, code: "Unavailable" });
      }
      expect(state.storage.sql.exec(`SELECT count(*) AS n FROM "runs"`).one().n).toBe(0);
      // Registered: the import goes on.
      delete (inner as Partial<Inner>).registerInCatalog;
      expect(await inst.importBegin(shard, { tables: ["runs"] })).toMatchObject({ ok: true });
      expect(inner.getMeta("catalog_registered")).not.toBeNull();
    });
  });
});
