// The documents of this workspace (#233) as a Convex snapshot (#223): Convex ids, and each table in their order, as Convex exports them.
import { makeConvexId, parseId, seededRandom } from "@freecorps/ember-server";
import { ZipWriter } from "../../packages/cli/src/zip.ts";
import { FULL, LINES, megatenantData } from "./shape.ts";
import schema from "./ember/schema.ts";

const FULL_ROWS = Object.values(FULL).reduce((a, b) => a + b, 0) + (FULL.orders * (LINES.min + LINES.max)) / 2;

/**
 * `rows` documents written as they are made, for a snapshot that does not fit in memory: orders of `tenants` tenants, each with three lines,
 * which find their shard by their order.
 */
export async function largeSnapshot(path: string, rows: number, tenants: number, skewed = false): Promise<number> {
  const orders = Math.max(1, Math.round(rows / 4));
  const ids = (n: number, seed: number) => {
    const random = seededRandom(seed);
    return () => makeConvexId(n, random);
  };
  // (Skewed: the first of 2,000 tenants has 8% of the rows, and half of them have the last 21%.)
  const tenant = (i: number) => (skewed ? Math.floor(tenants * ((i * 0.6180339887498949) % 1) ** 3) : i % tenants);
  const org = (i: number) => `org${String(tenant(i)).padStart(9, "0")}`;
  const at = Date.UTC(2026, 0, 1);
  const status = ["open", "reserved", "invoiced", "shipped"] as const;
  const [customer, product] = [ids(10_001, 1)(), ids(10_002, 2)()];
  const w = new ZipWriter(path);
  await w.add("_tables/documents.jsonl", ["customers", "products", "orders", "orderLines"].map((name, i) => `${JSON.stringify({ name, id: 10_001 + i })}\n`).join(""));
  await w.add("orders/documents.jsonl", (function* () {
    const id = ids(10_003, 3);
    for (let i = 0; i < orders; i++) yield `{"_id":"${id()}","_creationTime":${at + i},"orgId":"${org(i)}","customerId":"${customer}","status":"${status[i % 4]}","board":"b${i % 9}","total":${i % 9973},"lineCount":3,"placedAt":${at + i}}\n`;
  })());
  await w.add("orderLines/documents.jsonl", (function* () {
    const [order, id] = [ids(10_003, 3), ids(10_004, 4)];
    for (let i = 0; i < orders; i++) {
      const parent = order();
      for (let k = 1; k <= 3; k++) yield `{"_id":"${id()}","_creationTime":${at + i + k / 8},"orgId":"${org(i)}","orderId":"${parent}","productId":"${product}","qty":${k},"unitPrice":${i % 97},"amount":${k * (i % 97)}}\n`;
    }
  })());
  await w.close();
  return 4 * orders;
}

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
