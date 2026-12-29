// A shard with `.retain()` whose files are strings: what cold.test.ts and cold-read.test.ts share.
import { COLD_LIMITS } from "../src/cold.ts";
import { defineSchema, defineShard, defineTable, docDigest, fileText, readLine, retainRules, v, type ColdGroup, type RowChange, type SchemaDefinition } from "../src/index.ts";
import { fresh } from "./fixtures.ts";

export const DAY = 86_400_000;
export const NOW = 1_700_000_000_000;
export const shards = { org: defineShard({ key: v.string() }) };
export const shop = defineSchema({
  shards,
  tables: {
    orders: defineTable({ org: v.string(), status: v.string(), closedAt: v.optional(v.number()), n: v.optional(v.number()), scan: v.optional(v.file()), text: v.optional(v.string()) })
      .shard("org", "org").index("by_status_closed", ["status", "closedAt"]).index("by_n", ["n"])
      .retain({ hot: "30d", by: "closedAt", where: { status: "closed" } }),
    lines: defineTable({ org: v.string(), order: v.id("orders"), qty: v.any() }).shard("org", "org").within("orders", "order"),
    notes: defineTable({ org: v.string(), line: v.id("lines"), file: v.optional(v.file()) }).shard("org", "org").within("lines", "line"),
    carts: defineTable({ org: v.string(), order: v.optional(v.id("orders")) }).shard("org", "org"),
  },
});
export const at = (schema: SchemaDefinition<any, any> = shop, opts: object = {}) => {
  const clock = { now: NOW };
  const t = fresh({ schema, shardName: () => "org:a", now: () => clock.now, ...opts });
  const rule = retainRules(schema.manifest).get("orders")!;
  return Object.assign(t, { clock, rule, cold: t.engine.cold });
};
export type T = ReturnType<typeof at>;
export const FORMATS = [["classic", { tableStorage: "classic" }], ["compact 3", { compactFormat: 3 }], ["compact 4", {}]] as const;

export const groupsNow = (t: T, rows = COLD_LIMITS.rows): ColdGroup[] => t.cold.read(t.rule, t.clock.now, null, { rows, chars: Infinity }, () => {}).groups;
/** Moves what is old, `turn` groups at a time; `stop`: only so many turns, as if the shard had died. Gives the changes and the file's text. */
export function archive(t: T, o: { turn?: number; stop?: number; groups?: ColdGroup[] } = {}) {
  const groups = o.groups ?? groupsNow(t);
  const text = fileText(groups);
  const tx = <R>(f: () => R): R => t.driver.transaction(f);
  const file = tx(() => t.cold.claim(t.rule, "cold/x", t.clock.now));
  tx(() => t.cold.written(file, groups, { bytes: text.length, size: text.length }, t.clock.now));
  const changes: RowChange[] = [];
  let ended = false;
  for (let i = 0, n = 0; i < groups.length && !ended && n !== o.stop; n++) {
    const part = groups.slice(i, (i += o.turn ?? 100));
    const r = tx(() => t.cold.move(file, part, part.flatMap((g) => g.lines.map((l) => docDigest(readLine(l).doc))), t.clock.now));
    changes.push(...r.changes);
    ended = r.ended;
  }
  if (o.stop === undefined) tx(() => t.cold.end(file, t.clock.now));
  return { file: t.cold.files("writing", "moving", "done", "gone").find((f) => f.id === file.id)!, text, changes, ended };
}
export const error = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return { code: (e as { code?: string }).code, data: (e as { data?: unknown }).data };
  }
  return "written";
};
