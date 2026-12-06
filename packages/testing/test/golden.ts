// The golden digest of the generator's output (#233): a fixed schema and config over most validator kinds, written
// through `emberExportZip`, and the CRC-32 of the ZIP's bytes. Node (test/synthetic.test.ts), workerd
// (test/workerd/golden.test.ts) and Bun (test/golden-bun.ts) must all give GOLDEN: the same seed gives the same bytes
// in every runtime. Pure: no Node or Cloudflare imports.

import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
import { emberExportZip, synthetic } from "../src/synthetic.ts";
import { crc32 } from "../src/synthetic-zip.ts";

/** Change it only with a deliberate change to the generated output (and say so in the PR). */
export const GOLDEN = { crc32: "2e6ba609", bytes: 194_720, rows: 788 };

const orgKey = () => v.string().regex(/^org-\d{2}$/);
const meta = () => v.object({ org: orgKey(), region: v.union(v.literal("eu"), v.literal("us")) });
const schema = defineSchema({
  shards: { org: defineShard({ key: orgKey() }) },
  tables: {
    accounts: defineTable({
      meta: meta(),
      email: v.string().email().max(24),
      site: v.optional(v.string().url()),
      uid: v.string().uuid(),
      plan: v.union(v.literal("free"), v.literal(2), v.literal(true), v.literal(7n), v.null()),
      score: v.number().int().min(-5).max(5),
      ratio: v.number(),
      big: v.int64(),
      flag: v.boolean(),
      raw: v.bytes(),
      extra: v.any(),
      tags: v.array(v.string().max(6)).max(3),
    }).shard("org", "meta.org"),
    events: defineTable({
      meta: meta(),
      accountId: v.id("accounts"),
      kind: v.union(
        v.object({ type: v.literal("click"), x: v.number(), y: v.optional(v.number()) }),
        v.object({ type: v.literal("view"), page: v.string(), refs: v.record(v.id("accounts")) }),
      ),
      at: v.number(),
      nested: v.array(v.object({ a: v.optional(v.string()), b: v.union(v.number(), v.null()) })),
    }).shard("org", "meta.org"),
    steps: defineTable({
      meta: meta(),
      eventId: v.id("events"),
      n: v.number().int().min(0).max(100),
    }).shard("org", "meta.org"),
  },
});

export function goldenDigest(): { crc32: string; bytes: number; rows: number } {
  const data = synthetic(schema, {
    seed: "golden-233",
    tenants: { count: 3, shard: "org", key: "org-{i:2}", sizes: { zipf: 1.2, scatter: true } },
    ids: { end: Date.UTC(2026, 5, 1), spanMs: 86_400_000 },
    tables: {
      accounts: { rows: 90, fields: { plan: { weights: [1, 1, 1, 1, 1] }, site: { presence: 0.5 }, big: { min: -(2n ** 62n), max: 2n ** 62n } } },
      events: {
        rows: 300,
        fields: { accountId: { ref: { zipf: 1.1, scatter: true } }, at: { time: true }, "kind.refs": { max: 2 }, nested: { max: 2 } },
      },
      steps: { children: { of: "events", field: "eventId", count: { values: [0, 1, 3], weights: [1, 2, 1] } }, overrides: { n: (ctx) => ctx.parent!.child * 10 } },
    },
  });
  let crc = 0;
  let bytes = 0;
  for (const chunk of emberExportZip(data.rows({ check: true }), { chunkBytes: 4096 })) {
    crc = crc32(crc, chunk);
    bytes += chunk.length;
  }
  return { crc32: crc.toString(16).padStart(8, "0"), bytes, rows: data.total() };
}
