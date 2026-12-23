// How much memory a group of mutations holds for each byte the engine counts (#493 slice 6, docs/design/partial-writes.md §6):
//
//   node --expose-gc --conditions=@freecorps/ember-source --experimental-transform-types --no-warnings scripts/bench-group-memory.ts
//
// One group (`commitMutationBatch`) per case, about 8 MiB counted (read + written). Before its commit, with the garbage
// collected: what is left of it on the heap, then with the change record encoded too, as `recordCommit` does.
// Node's V8 and node:sqlite, not workerd: SQLite's own memory is not in it.
import { stringify } from "../packages/runtime/src/wire.ts";
import { createEngine, defineSchema, defineTable, mutationGeneric, v } from "../packages/server/src/index.ts";
import { createNodeSqliteDriver } from "../packages/server/src/testing.ts";

const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error("run it with --expose-gc");
const MiB = 1024 * 1024;
const heap = () => {
  for (let i = 0; i < 3; i++) gc();
  const m = process.memoryUsage();
  return m.heapUsed + m.external;
};

let n = 0;
const text = (len: number, alphabet = "abcdefghijklmnopqrstuvwxyz ") => {
  let s = "";
  for (let x = ++n; s.length < len; x = (x * 1103515245 + 12345) % 2147483648) s += alphabet[x % alphabet.length];
  return Buffer.from(s, "utf8").toString("utf8"); // flat, as a value decoded from storage or a frame
};
const small = () => ({ a: text(12), b: text(12), c: text(20), d: n, e: n / 7, f: true, g: null, h: text(8) });
/** What one document holds in its `any` field. */
const SHAPES: Record<string, () => unknown> = {
  "8 short fields (~150 B)": small,
  "4 KB of text": () => text(4096),
  "1 MiB of text": () => text(MiB),
  "350 KB of Japanese text": () => text(350_000 / 3, "あいうえおかきくけこ漢字仮名"),
  "a list of 300 small objects": () => Array.from({ length: 300 }, small),
  "a list of 2,000 numbers": () => Array.from({ length: 2000 }, (_, i) => i * 1.5),
};

const schema = defineSchema({ tables: { docs: defineTable({ x: v.any(), n: v.number() }) } });
type Args = { make: string; ids: string[]; per: number };
const each = (f: (db: any, a: Args, i: number) => unknown) =>
  mutationGeneric({
    args: { make: v.string(), ids: v.array(v.string()), per: v.number() },
    handler: (ctx: { db: any }, a: Args) => Array.from({ length: a.per }, (_, i) => f(ctx.db, a, i) ?? null),
  } as never) as never;
const insert = each((db, a) => db.insert("docs", { x: SHAPES[a.make]!(), n: 0 }));
const patch = each((db, a, i) => db.patch(a.ids[i], { n: 1 }));
const drop = each((db, a, i) => void db.get(a.ids[i]));
const keep = each((db, a, i) => db.get(a.ids[i]));

const BUDGET = 8 * MiB;
const rows: string[][] = [["document", "each mutation", "documents", "counted MiB", "held", "with the record"]];
for (const make of Object.keys(SHAPES)) {
  // Small documents come many to a mutation: a group takes 500 mutations at most.
  const per = make.startsWith("8 short") ? 200 : 1;
  for (const [what, fn] of [["inserts", insert], ["patches", patch], ["reads", drop], ["returns", keep]] as const) {
    const engine = createEngine({ schema, driver: createNodeSqliteDriver() });
    engine.migrate();
    const add = () => engine.runMutation(insert, { make, ids: [], per });
    // Sized from one insert of the shape: what one mutation of this kind counts.
    const one = add().usage!.bytesWritten * (what === "patches" ? 2 : 1);
    const count = Math.max(2, Math.floor(BUDGET / one));
    const ids = what === "inserts" ? [] : Array.from({ length: count }, () => add().value as string[]);
    const items = Array.from({ length: count }, (_, i) => ({ name: fn, args: { make, ids: ids[i] ?? [], per }, ctx: { identity: null } }));
    const before = heap();
    const [counted, held, record] = engine.commitMutationBatch(items as never, (results) => {
      const now = heap() - before;
      const text = stringify(results.flatMap((r) => (r.ok ? r.changes : [])));
      const all = heap() - before;
      if (!results.every((r) => r.ok) || !text) throw new Error("a mutation failed");
      return [results.reduce((s, r) => s + (r.ok ? r.usage!.bytesRead + r.usage!.bytesWritten : 0), 0), now, all];
    });
    rows.push([make, what, String(count * per), (counted / MiB).toFixed(1), `${(held / counted).toFixed(1)}x`, `${(record / counted).toFixed(1)}x`]);
  }
}
const w = rows[0]!.map((_, c) => Math.max(...rows.map((r) => r[c]!.length)));
for (const r of rows) console.log(r.map((x, c) => (c < 2 ? x.padEnd(w[c]!) : x.padStart(w[c]!))).join("  "));
