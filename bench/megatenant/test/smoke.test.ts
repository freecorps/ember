// Smoke test of the megatenant harness at a tiny SCALE (~20k rows, both modes, a few seconds per phase): the app
// builds, the synthetic data loads through the loader mutation with its own ids and reads back equal to the
// generator's (spot checks + every dashboard), and every phase runs valid: no error, every patch delivered, no WebSocket
// opened inside a measured window (spread: every client is connected to every shard first), no shard restart. A
// subscriber setup that times out fails the run. The baseline itself (SCALE 0.001) is `bun run bench`
// (docs/PERFORMANCE.md).

import { createWriteStream, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { emberExportZip } from "@freecorps/ember-testing/synthetic";
import { ZipReader } from "../../../packages/cli/src/zip.ts";
import { HarnessRunError, runHarness } from "../harness.ts";
import { megatenantData } from "../shape.ts";

const SCALE = 0.00002;

describe("megatenant harness", () => {
  for (const mode of ["mega", "spread"] as const) {
    it(`${mode}: import, mix and step load run valid at SCALE ${SCALE}`, async () => {
      const r = await runHarness({
        scale: SCALE,
        mode,
        tenants: 4,
        mixMs: 2_000,
        mixRates: { create: 20, post: 10, list: 10, dashboard: 5 },
        stepRates: [10, 40],
        stepMs: 1_000,
        subscribers: 8,
        watchersPerBoard: 2,
        spotChecks: 5,
        log: () => {},
      });
      expect(r.invalid).toEqual([]);
      expect(r.valid).toBe(true);
      expect(r.tenants).toBe(mode === "mega" ? 1 : 4);
      expect(r.import.rows).toBe(r.plan.total);
      expect(r.import.rows).toBeGreaterThan(15_000);
      expect(r.import.verified.orders).toBeGreaterThan(0);
      expect(r.import.verified.lines).toBeGreaterThan(0);
      expect(r.import.verified.dashboards).toBe(r.tenants);
      expect(r.import.counters!.rowsWritten).toBeGreaterThanOrEqual(r.import.rows);
      expect(r.import.counters!.sql.insert[0]).toBeGreaterThan(0);
      // Unknown CPU is null, never 0.
      if (r.import.processCpuUsPerRow !== null) expect(r.import.processCpuUsPerRow).toBeGreaterThan(0);
      // Sockets were opened (the counter works), none inside a measured window.
      expect(r.socketsOpened).toBeGreaterThan(0);
      expect(Object.keys(r.socketOpens)).toEqual(["import", "mix", "idle", ...r.steps.map((s) => `step ${s.targetPerSecond}/s`)]);
      expect(Object.values(r.socketOpens).every((n) => n === 0)).toBe(true);
      expect(r.idle.seconds).toBeGreaterThan(0.9);
      for (const x of [r.mix.orderCreate, r.mix.invoicePost, r.mix.listPage, r.mix.dashboard]) {
        expect(x.errors, x.firstErrors.join("; ")).toBe(0);
        expect(x.ok).toBeGreaterThan(0);
        expect(x.method).toBe("open loop");
      }
      expect(r.mix.invoicePost.posted + r.mix.invoicePost.skipped).toBe(r.mix.invoicePost.ok);
      const subs = r.mix.subscribers;
      expect(subs.errors, subs.firstErrors.join("; ")).toBe(0);
      expect(subs.expected).toBeGreaterThan(0);
      expect(subs.delivered).toBe(subs.expected);
      expect(subs.boards * subs.watchersPerBoard).toBe(subs.count);
      for (const s of r.steps) expect([s.errors, s.ok > 0]).toEqual([0, true]);
      expect(r.steps[0]!.marginalCpuUsPerOp).toBeNull();
    });
  }

  it("a subscriber setup that times out fails the run with a clear error, keeping what it had measured", async () => {
    const run = runHarness({ scale: SCALE / 4, mode: "mega", mixMs: 500, mixRates: { create: 5, post: 2, list: 2, dashboard: 1 }, stepRates: [5], stepMs: 300, subscribers: 4, watchersPerBoard: 2, spotChecks: 1, subscribeTimeoutMs: 1, log: () => {} });
    await expect(run).rejects.toThrow(/mix: subscriber setup timed out after 0\.001 s \(\d+ of 4 had their first result\)/);
    const e = await run.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(HarnessRunError);
    const { partial } = e as HarnessRunError;
    // The import finished (and was checked) before the mix threw: it is kept; the phases after it are not there.
    expect(partial.import!.rows).toBe(partial.plan!.total);
    expect(partial.import!.verified.dashboards).toBe(1);
    expect(partial.invalid).toEqual([]);
    expect([partial.mix, partial.idle, partial.steps]).toEqual([undefined, undefined, undefined]);
  });

  it("the same data as an `ember export` ZIP reads back with the CLI's reader", async () => {
    const { data } = megatenantData({ scale: SCALE / 10, mode: "spread", tenants: 2, idsEnd: Date.UTC(2026, 0, 1) });
    const dir = mkdtempSync(join(tmpdir(), "megatenant-zip-"));
    try {
      const file = join(dir, "export.zip");
      const out = createWriteStream(file);
      for (const chunk of emberExportZip(data.rows({ check: true }))) if (!out.write(chunk)) await new Promise<void>((r) => out.once("drain", () => r()));
      await new Promise<void>((r, j) => out.end((e?: Error | null) => (e ? j(e) : r())));
      const zip = await ZipReader.open(file);
      try {
        const manifest = JSON.parse((await zip.bytes(zip.entry("ember-export.json")!)).toString("utf8")) as { shards: Array<{ name: string; tables: Record<string, number> }> };
        expect(manifest.shards.map((s) => s.name)).toEqual(["org:t00", "org:t01"]);
        let total = 0;
        for (const s of manifest.shards) {
          for (const [table, count] of Object.entries(s.tables)) {
            let n = 0;
            for await (const _ of zip.lines(zip.entry(`shards/${Buffer.from(s.name).toString("base64url")}/${table}/documents.jsonl`)!)) n++;
            expect(n).toBe(count);
            total += n;
          }
        }
        expect(total).toBe(data.total());
      } finally {
        await zip.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
