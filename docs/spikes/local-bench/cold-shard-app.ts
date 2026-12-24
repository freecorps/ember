// A synthetic app of any size for cold-shard.ts (#243): `tables` tables and `functions` functions, drawn from a seed. No
// app's schema or data is in it. What it assumes of a large app is here: 6 to 18 fields per table (ids, unions of literals,
// nested objects, arrays, optional ones), 1 to 6 indexes of 1 to 3 fields, 8 to 16 functions per module, 2 to 7
// arguments each, a third of them with `returns`, and `body` statements per handler.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface AppSize {
  tables: number;
  functions: number;
  /** Statements per handler (how much code a function carries). */
  body?: number;
  /** A next deploy: this many tables get one index more. */
  newIndexes?: number;
  seed?: number;
}

/** mulberry32. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const tableName = (i: number): string => `t${String(i).padStart(3, "0")}`;

type Field = { name: string; type: string; scalar: boolean; value: string };

export function appFiles(size: AppSize): Record<string, string> {
  const r = rng(size.seed ?? 243);
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
  const fieldsOf = (t: number): Field[] => {
    const out: Field[] = [{ name: "orgId", type: "v.string()", scalar: true, value: '"o"' }, { name: "at", type: "v.number()", scalar: true, value: "i" }];
    for (let f = 0, n = int(4, 16); f < n; f++) {
      const k = r();
      const name = `f${f}`;
      if (k < 0.3) out.push({ name, type: "v.string()", scalar: true, value: `"value " + (i % 97)` });
      else if (k < 0.5) out.push({ name, type: "v.number()", scalar: true, value: "i % 1000" });
      else if (k < 0.58) out.push({ name, type: "v.boolean()", scalar: true, value: "i % 2 === 0" });
      else if (k < 0.7) out.push({ name, type: `v.union(${["draft", "open", "closed", "archived"].map((x) => `v.literal("${x}")`).join(", ")})`, scalar: true, value: '"open"' });
      else if (k < 0.82 && t > 0) out.push({ name, type: `v.optional(v.id("${tableName(int(0, t - 1))}"))`, scalar: true, value: "undefined" });
      else if (k < 0.92) out.push({ name, type: "v.object({ city: v.string(), zip: v.optional(v.string()), geo: v.optional(v.object({ lat: v.number(), lng: v.number() })) })", scalar: false, value: '{ city: "c" }' });
      else out.push({ name, type: "v.optional(v.array(v.object({ key: v.string(), n: v.number() })))", scalar: false, value: 'i % 3 ? undefined : [{ key: "k", n: 1 }]' });
    }
    return out;
  };
  const tables = Array.from({ length: size.tables }, (_, i) => {
    const fields = fieldsOf(i);
    const scalars = fields.filter((f) => f.scalar && f.name !== "orgId").map((f) => f.name);
    const indexes: string[][] = [["at"]];
    for (let n = int(0, 5); n > 0; n--) {
      const cols = Array.from({ length: int(1, 3) }, () => scalars[int(0, scalars.length - 1)]!);
      const uniq = [...new Set(cols)];
      if (!indexes.some((x) => x.join() === uniq.join())) indexes.push(uniq);
    }
    return { name: tableName(i), fields, indexes };
  });
  const indexCount = tables.reduce((a, t) => a + t.indexes.length, 0);
  const schema = `// ${size.tables} tables, ${indexCount} indexes
import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
${tables
  .map(
    (t, i) => `    ${t.name}: defineTable({
${t.fields.map((f) => `      ${f.name}: ${f.type},`).join("\n")}
    }).shard("org", "orgId")${t.indexes.map((x) => `.index("by_${x.join("_")}", [${x.map((c) => `"${c}"`).join(", ")}])`).join("")}${i < (size.newIndexes ?? 0) ? '.index("by_next", ["orgId", "at"])' : ""},`,
  )
  .join("\n")}
  },
});
`;
  const files: Record<string, string> = { "ember/schema.ts": schema };
  const args = () =>
    Array.from({ length: int(1, 6) }, (_, i) => {
      const k = r();
      const type =
        k < 0.35 ? "v.string()" : k < 0.55 ? "v.optional(v.number())" : k < 0.75 ? `v.optional(v.id("${tableName(int(0, size.tables - 1))}"))` : k < 0.87 ? 'v.optional(v.union(v.literal("asc"), v.literal("desc")))' : "v.optional(v.object({ from: v.number(), to: v.number(), tags: v.array(v.string()) }))";
      return `a${i}: ${type}`;
    }).join(", ");
  let left = size.functions;
  for (let m = 0; left > 0; m++) {
    const lines = ['import { v } from "@freecorps/ember-server";', 'import { internalMutation, mutation, query } from "./_generated/server";'];
    for (let f = Math.min(left, int(8, 16)); f > 0; f--, left--) {
      const t = tables[int(0, tables.length - 1)]!;
      const isQuery = r() < 0.55;
      const kind = isQuery ? "query" : r() < 0.7 ? "mutation" : "internalMutation";
      const work = Array.from({ length: size.body ?? 10 }, (_, s) => {
        const field = t.fields[int(0, t.fields.length - 1)]!.name;
        return s % 3 === 0
          ? `    const s${s} = rows.filter((row) => row.${field} !== undefined && row.at > ${int(1, 1000)}).map((row) => ({ id: row._id, value: row.${field}, label: "${field} of ${t.name} ${int(0, 9999)}" }));`
          : `    if (rows.length > ${int(100, 9999)}) throw new Error("too many rows of ${t.name} for step ${s} (${int(0, 9999)}): " + rows.length);`;
      });
      const returns = r() < 0.33 ? "\n  returns: v.object({ n: v.number(), first: v.optional(v.string()) })," : "";
      lines.push(`export const f${left} = ${kind}({
  shard: "org",
  args: { ${args()} },${returns}
  handler: (ctx, args) => {
    const rows = ctx.db.query("${t.name}").withIndex("by_at", (q) => q.gte("at", 0)).take(20);
${work.join("\n")}
    ${isQuery ? "" : `if (rows[0]) ctx.db.patch(rows[0]._id, { at: rows[0].at + Object.keys(args).length });\n    `}return { n: rows.length, first: rows[0]?._id };
  },
});`);
    }
    files[`ember/m${String(m).padStart(3, "0")}.ts`] = `${lines.join("\n")}\n`;
  }
  // What the bench calls: rows in \`tables\` tables, a list as an app's first screen, and one over the next deploy's index.
  const seeded = tables.slice(0, Math.min(40, tables.length));
  files["ember/bench.ts"] = `import { v } from "@freecorps/ember-server";
import { mutation, query } from "./_generated/server";
export const seed = mutation({ shard: "org", args: { tables: v.number(), rows: v.number() }, handler: (ctx, a) => {
  const make = [
${seeded.map((t) => `    (i: number) => ctx.db.insert("${t.name}", { ${t.fields.map((f) => `${f.name}: ${f.value}`).join(", ")} }),`).join("\n")}
  ];
  for (const f of make.slice(0, a.tables)) for (let i = 0; i < a.rows; i++) f(i);
  return null;
} });
export const first = query({ shard: "org", args: {}, handler: (ctx) => ctx.db.query("t000").withIndex("by_at", (q) => q.gte("at", 0)).order("desc").take(20) });
export const other = query({ shard: "org", args: {}, handler: (ctx) => ctx.db.query("t001").withIndex("by_at", (q) => q.gte("at", 0)).order("desc").take(20) });
${size.newIndexes ? 'export const next = query({ shard: "org", args: {}, handler: (ctx) => ctx.db.query("t000").withIndex("by_next", (q) => q.eq("orgId", "o")).take(20) });' : ""}
`;
  return files;
}

export function writeApp(root: string, size: AppSize): void {
  mkdirSync(join(root, "ember"), { recursive: true });
  for (const [path, text] of Object.entries(appFiles(size))) writeFileSync(join(root, path), text);
  writeFileSync(join(root, "ember.json"), `${JSON.stringify({ project: "ember-bench-cold", compatibilityDate: "2026-10-01", environments: { dev: {} } }, null, 2)}\n`);
}
