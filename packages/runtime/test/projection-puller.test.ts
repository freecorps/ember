// What a start of `global:main` asks the index buckets without a notice, and what it writes for that (#711): the puller over the
// storage of a real Durable Object, with buckets that have nothing new. Which ones it asks is packages/server/test/projection-target.test.ts.
import { runInDurableObject } from "cloudflare:test";
import { defineProjection, DIR_PROTOCOL, ProjectionTarget, v } from "@freecorps/ember-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectionPuller, type ProjectionPullerHost } from "../src/projection-puller.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { shardStub } from "./helpers.ts";

const p = defineProjection("late", { from: ["orders" as never], shard: "org", version: 1, value: v.object({ sum: v.number() }), orderBy: ["sum"], to: "global:main", maxRows: 100, map: () => ({ sum: 1 }) });
const proj = p.manifest.id;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** `global:main`'s puller over `n` buckets that it has read to the end. */
const world = (n: number, body: (w: { start(o?: { later?: number; deploy?: string }): Promise<{ asked: number[]; written: number }>; down: Set<number>; status(): unknown; nextAt(): number | null }) => Promise<void>) =>
  runInDurableObject(shardStub(`puller:${crypto.randomUUID()}`), async (_i, state) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const driver = new DoSqlDriver(state.storage);
    driver.exec(`CREATE TABLE "projection:late" (shard TEXT)`);
    const down = new Set<number>();
    let deploy = "v1";
    let puller!: ProjectionPuller;
    const written = () => driver.rowsWritten + driver.guardRows.rowsWritten;
    const start = async (o: { later?: number; deploy?: string } = {}) => {
      vi.setSystemTime(Date.now() + (o.later ?? 0));
      deploy = o.deploy ?? deploy;
      const asked: number[] = [];
      const running: Promise<unknown>[] = [];
      const host: ProjectionPullerHost = {
        driver,
        projections: [p],
        epoch: () => "e1",
        deploy,
        free: () => true,
        layout: () => ({ p: DIR_PROTOCOL, n, incarnation: "inc" }) as never,
        ask: async (b) => {
          asked.push(b);
          if (down.has(b)) throw new Error("the network");
          return { ok: true, answer: {} } as never;
        },
        apply: async () => ({ stale: false, again: false, refused: { n: 0, shards: [] }, invalid: [] }),
        armedAt: () => null,
        arm: () => undefined,
        keepAlive: (x) => void running.push(x),
      };
      const before = written();
      puller = new ProjectionPuller(host);
      puller.turn();
      for (let i = 0; i < running.length; i++) await running[i];
      return { asked, written: written() - before };
    };
    await start();
    driver.exec("DELETE FROM _ember_proj_lanes");
    for (let b = 0; b < n; b++) driver.exec("INSERT INTO _ember_proj_lanes (proj, b, token, step, at, rows, short) VALUES (?, ?, 't', 'follow', '', 0, 0)", proj, b);
    await body({ start, down, status: () => puller.status(), nextAt: () => puller.nextAt(Date.now()) });
  });
const LATE = 5 * 60_000 + 1;
const range = (n: number) => Array.from({ length: n }, (_, b) => b);

describe("a start of global:main without news (#711)", () => {
  for (const n of [8, 64])
    it(`${n} buckets: two calls and one row, whatever their number; nothing within 5 minutes; all once after a deploy`, async () => {
      await world(n, async ({ start }) => {
        expect(await start({ later: 1_000 })).toEqual({ asked: [], written: 0 });
        expect(await start({ later: LATE })).toEqual({ asked: [0, 1], written: 1 });
        expect(await start({ later: 1_000 })).toEqual({ asked: [], written: 0 });
        expect(await start({ later: LATE })).toEqual({ asked: [2, 3], written: 1 });
        expect(await start({ later: LATE, deploy: "v2" })).toEqual({ asked: [...range(n).slice(4), ...range(4)], written: 1 });
        expect(await start({ later: LATE })).toEqual({ asked: [4, 5], written: 1 });
      });
    });

  it("a bucket that does not answer is on disk as failing and asked at every start; the turn goes on", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await world(8, async ({ start, down, status }) => {
      down.add(1);
      // (Its lane says it, once: a row of its own, in a guarded transaction.)
      expect((await start({ later: LATE })).asked).toEqual([0, 1]);
      expect(status()).toMatchObject([{ complete: false, failing: [{ b: 1, error: "the network" }] }]);
      expect(await start({ later: 1_000 })).toEqual({ asked: [1], written: 0 });
      expect(await start({ later: LATE })).toEqual({ asked: [2, 3, 1], written: 1 });
    });
  });

  it("the buckets of its check are asked first, however many others do not answer", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await world(16, async ({ start, down }) => {
      for (let b = 8; b < 16; b++) down.add(b);
      expect((await start({ later: LATE, deploy: "v2" })).asked).toHaveLength(16);
      for (const next of [[0, 1], [2, 3]]) expect((await start({ later: LATE })).asked).toEqual([...next, 8, 9, 10, 11, 12, 13, 14, 15]);
    });
  });

  it("a turn that cannot read its tables does not throw, and asks for the next one a little later each time", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await world(4, async ({ start, nextAt }) => {
      const open = vi.spyOn(ProjectionTarget.prototype, "open").mockImplementation(() => { throw new Error("no such table"); });
      expect((await start({ later: 1_000 })).asked).toEqual([]);
      const wait = nextAt()! - Date.now();
      expect(wait).toBeGreaterThanOrEqual(800);
      expect(wait).toBeLessThanOrEqual(1_000);
      open.mockRestore();
      expect((await start({ later: LATE })).asked).toEqual([0, 1]);
      expect(nextAt()).toBeNull();
    });
  });
});
