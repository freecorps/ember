// #207 (CodeRabbit): the `.e2ee()` catalog barrier (#203) holds for scheduled mutations too. A job enqueued by RPC
// (`enqueueJob`: another shard's scheduler, a cron, a workflow) reaches a new shard without any client mutation, so
// the alarm that runs it must not commit before the shard is in `global:main`'s catalog: a registration that fails
// leaves the job pending (no attempt counted, nothing written) and the alarm tries again; once registered, it runs.
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Shard } from "../src/index.ts";
import { shardStub } from "./helpers.ts";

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
});
