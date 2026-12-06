// Smoke test of the megatenant harness at a tiny SCALE (~20k rows, both modes, a few seconds per phase): the app
// builds, the synthetic data loads through the loader mutation with its own ids, and every phase runs without
// errors. The baseline itself (SCALE 0.001) is `bun run bench` (docs/PERFORMANCE.md).

import { createWriteStream, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { emberExportZip, synthetic } from "@freecorps/ember-testing/synthetic";
import { ZipReader } from "../../../packages/cli/src/zip.ts";
import schema from "../ember/schema.ts";
import { BENCH_DIR, runHarness } from "../harness.ts";
import { megatenantShape } from "../shape.ts";

const SCALE = 0.00002;

describe("megatenant harness", () => {
  for (const mode of ["mega", "spread"] as const) {
    it(`${mode}: import, mix and step load run clean at SCALE ${SCALE}`, async () => {
      const r = await runHarness({ scale: SCALE, mode, tenants: 4, mixMs: 2_000, stepMs: 1_000, steps: [1, 8], subscribers: 8, log: () => {} });
      expect(r.tenants).toBe(mode === "mega" ? 1 : 4);
      expect(r.import.rows).toBe(r.plan.total);
      expect(r.import.rows).toBeGreaterThan(15_000);
      expect(r.import.verified).toBeGreaterThan(0);
      expect(r.import.doRowsWritten).toBeGreaterThanOrEqual(r.import.rows);
      for (const x of [r.mix.orderCreate, r.mix.invoicePost, r.mix.listPage, r.mix.dashboard]) {
        expect(x.errors, x.firstErrors.join("; ")).toBe(0);
        expect(x.ok).toBeGreaterThan(0);
      }
      expect(r.mix.subscribers.delivered).toBeGreaterThan(0);
      for (const s of r.steps) expect([s.errors, s.ok > 0]).toEqual([0, true]);
    });
  }

  it("the same data as an `ember export` ZIP reads back with the CLI's reader", async () => {
    const data = synthetic(schema, megatenantShape({ scale: SCALE / 10, mode: "spread", tenants: 2, idsEnd: Date.UTC(2026, 0, 1) }));
    const dir = join(BENCH_DIR, ".tmp");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "smoke-export.zip");
    const out = createWriteStream(file);
    for (const chunk of emberExportZip(data.rows())) if (!out.write(chunk)) await new Promise<void>((r) => out.once("drain", () => r()));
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
  });
});
