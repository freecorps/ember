// The app of the tests with an engine: an action that stores a file, and one that imports it as the README does.
import { actionGeneric, defineSchema, defineTable, internalMutationGeneric, queryGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { readXlsx, xlsxRow } from "../src/index.ts";
import { book, zip, changed, type Book } from "./make.ts";

export const schema = defineSchema({ customers: defineTable({ row: v.number(), name: v.string(), since: v.string() }).index("by_row", ["row"]) });

const lines = (n: number) => Array.from({ length: n }, (_, i) => `<row><c t="s"><v>${i % 100}</v></c><c s="0"><v>${46_000 + (i % 300)}</v></c></row>`).join("");
const customers = (n: number): Book => ({ sheets: [{ name: "Notes", rows: "" }, { name: "Customers", rows: lines(n) }], strings: Array.from({ length: 100 }, (_, i) => `<t>Synthetic ${i}</t>`), formats: [14] });
const FILES = {
  good: () => book(customers(1_200)),
  /** 1 GiB that says it is, in 1 MiB. */
  bomb: () => zip(changed(customers(1), { "xl/worksheets/sheet2.xml": { says: { size: 1 << 30 } } })),
  /** 64 MiB that says it is 100 bytes. */
  liar: () => zip(changed(customers(1), { "xl/worksheets/sheet2.xml": { data: `<worksheet>${" ".repeat(64 << 20)}</worksheet>`, says: { size: 100 } } })),
};

export const functions = {
  files: {
    put: actionGeneric({
      args: { kind: v.string() },
      handler: async (ctx: any, { kind }: any) => ctx.storage.store(FILES[kind as keyof typeof FILES]()),
    }),
  },
  imports: {
    apply: internalMutationGeneric({
      args: { rows: v.array(xlsxRow) },
      handler: (ctx: any, { rows }: any) => {
        for (const { row, cells } of rows) ctx.db.insert("customers", { row, name: cells[0], since: cells[1] });
      },
    }),
    run: actionGeneric({
      args: { file: v.string(), limits: v.optional(v.any()) },
      handler: async (ctx: any, { file, limits }: any) => {
        const source = await ctx.storage.open(file);
        if (!source) return null;
        let batches = 0;
        for await (const sheet of readXlsx(source, { ...(limits ? { limits } : {}), sheets: (s) => s.name === "Customers" })) {
          for await (const rows of sheet.batches(500)) {
            await ctx.runMutation(unsafeRef<"mutation">("imports:apply"), { rows });
            batches++;
          }
        }
        return batches;
      },
    }),
    count: queryGeneric({ args: {}, handler: (ctx: any) => {
      const all = ctx.db.query("customers").withIndex("by_row").collect();
      return { count: all.length, first: all[0] && [all[0].row, all[0].name, all[0].since], last: all.at(-1)?.row };
    } }),
  },
};
