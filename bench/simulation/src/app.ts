// The app that runs in the simulation: transactions of small steps over lists and registers, whose answers tell a checker in what
// order they ran (checker.ts). A list is kept in one of two ways, so that both a document's own changes and an index range are read.
import { defineSchema, defineTable, mutationGeneric, queryGeneric, unsafeRef, v } from "@freecorps/ember-server";

/** `read` a key; `append` to a list; `write` a register and get what it held. Keys: `a…` an array, `r…` rows, `w…` a register. */
export type Step = { f: "read"; k: string } | { f: "append" | "write"; k: string; v: number };
/** Of a list its values, of a register its value (null: never written). An append gives null. */
export type Seen = number[] | number | null;

export const schema = defineSchema({
  tables: {
    // An ordinary app table. The last query can recover the read set of a job or a call whose reply was lost.
    scheduled: defineTable({ op: v.number() }),
    receipts: defineTable({ op: v.number(), seen: v.string() }),
    arrays: defineTable({ k: v.string(), items: v.array(v.number()) }).index("by_k", ["k"]),
    rows: defineTable({ k: v.string(), v: v.number() }).index("by_k", ["k"]),
    registers: defineTable({ k: v.string(), v: v.number() }).index("by_k", ["k"]),
  },
});

const step = v.object({ f: v.union(v.literal("read"), v.literal("append"), v.literal("write")), k: v.string(), v: v.optional(v.number()) });

/* eslint-disable @typescript-eslint/no-explicit-any */
type Db = { query(t: string): any; get(id: string): any; insert(t: string, d: object): string; patch(id: string, d: object): void };
const one = (db: Db, table: string, k: string): any => db.query(table).withIndex("by_k", (q: any) => q.eq("k", k)).unique();

function read(db: Db, k: string): Seen {
  if (k[0] === "a") return one(db, "arrays", k)?.items ?? [];
  if (k[0] === "r") return db.query("rows").withIndex("by_k", (q: any) => q.eq("k", k)).collect().map((d: { v: number }) => d.v);
  return one(db, "registers", k)?.v ?? null;
}

function run(db: Db, steps: Step[]): Seen[] {
  return steps.map((s) => {
    if (s.f === "read") return read(db, s.k);
    if (s.f === "write") {
      const had = one(db, "registers", s.k);
      if (had) db.patch(had._id, { v: s.v });
      else db.insert("registers", { k: s.k, v: s.v });
      return had?.v ?? null;
    }
    if (s.k[0] === "r") db.insert("rows", { k: s.k, v: s.v });
    else {
      const had = one(db, "arrays", s.k);
      if (had) db.patch(had._id, { items: [...had.items, s.v] });
      else db.insert("arrays", { k: s.k, items: [s.v] });
    }
    return null;
  });
}

export const functions = {
  app: {
    inspect: queryGeneric({
      args: { ks: v.array(v.string()) },
      handler: (ctx: any, a: any) => ({
        values: a.ks.map((k: string) => read(ctx.db, k)),
        scheduled: ctx.db.query("scheduled").collect().map(({ op }: { op: number }) => op),
        receipts: ctx.db.query("receipts").collect().map(({ op, seen }: { op: number; seen: string }) => ({ op, seen })),
      }),
    } as any),
    read: queryGeneric({ args: { ks: v.array(v.string()) }, handler: (ctx: any, a: any) => a.ks.map((k: string) => read(ctx.db, k)) } as any),
    /** `fail`: throws once its steps ran. None of them may be seen. `op` is the harness's: which call of the history it is. */
    txn: mutationGeneric({
      args: { steps: v.array(step), fail: v.optional(v.boolean()), op: v.number() },
      handler: (ctx: any, a: any) => {
        const seen = run(ctx.db, a.steps);
        if (a.fail) throw new Error("planned");
        ctx.db.insert("receipts", { op: a.op, seen: JSON.stringify(seen) });
        return seen;
      },
    } as any),
    /** Runs its steps in a job, `ms` from now, once. */
    later: mutationGeneric({
      args: { steps: v.array(step), ms: v.number(), op: v.number() },
      handler: (ctx: any, a: any) => {
        ctx.scheduler.runAfter(a.ms, unsafeRef("app:txn"), { steps: a.steps, op: a.op });
        ctx.db.insert("scheduled", { op: a.op });
      },
    } as any),
  },
};
