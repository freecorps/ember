// bench/megatenant's documents (#233) as a Convex snapshot: Convex ids, and each table in their order.
import { makeConvexId, parseId, seededRandom } from "../../../packages/server/src/index.ts";
import { ZipWriter } from "../../../packages/cli/src/zip.ts";
import { FULL, LINES, megatenantData } from "../../../bench/megatenant/shape.ts";
import schema from "../../../bench/megatenant/ember/schema.ts";

const FULL_ROWS = Object.values(FULL).reduce((a, b) => a + b, 0) + (FULL.orders * (LINES.min + LINES.max)) / 2;

/** The rows of `tenants` tenants in a snapshot's ZIP; the ids are Convex's, and so is their order. */
export async function snapshot(path: string, rows: number, tenants: number): Promise<number> {
  const { data } = megatenantData({ scale: rows / FULL_ROWS, mode: "spread", tenants, idsEnd: Date.UTC(2026, 11, 1) });
  const names = Object.keys(schema.manifest.tables).filter((t) => !t.includes("$"));
  const number = (t: string) => 10_001 + names.indexOf(t);
  const prefixes = new Map(names.map((t) => [schema.manifest.tables[t]!.idPrefix, t]));
  const random = seededRandom(223);
  const ids = new Map<string, string>();
  const convex = (x: unknown) => {
    const t = typeof x === "string" ? prefixes.get(parseId(x)?.prefix ?? "") : undefined;
    if (!t) return x;
    return ids.get(x as string) ?? ids.set(x as string, makeConvexId(number(t), random)).get(x as string)!;
  };
  const tables = new Map<string, Array<[string, string]>>(names.map((t) => [t, []]));
  let n = 0;
  for (const { table, doc } of data.rows()) {
    const out = Object.fromEntries(Object.entries(doc).map(([k, x]) => [k, convex(x)]));
    tables.get(table)!.push([out._id as string, JSON.stringify(out)]);
    n++;
  }
  const w = new ZipWriter(path);
  await w.add("_tables/documents.jsonl", names.map((name) => JSON.stringify({ name, id: number(name) })).join("\n") + "\n");
  for (const [t, docs] of tables) {
    docs.sort((a, b) => (a[0] < b[0] ? -1 : 1));
    await w.add(`${t}/documents.jsonl`, (function* () { for (const [, line] of docs) yield `${line}\n`; })());
  }
  await w.close();
  return n;
}
