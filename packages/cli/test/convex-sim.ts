// Runs a function of a Convex app as Convex does, and what `ember migrate convex` made of it as Ember does, over the same
// rows: the two must answer the same and leave the same rows (#238 item 6). The Convex side is the loop of its backend
// (crates/isolate/src/environment/udf/mod.rs): each `ctx.db` call queues a step at the call; the microtasks run until
// nothing moves, then the first step of the queue runs (with the reads right behind it), and so on until the queue is
// empty, after the handler has answered too. A rejection nobody handles ends the function.
import { createRequire } from "node:module";
import type tsTypes from "typescript";

const ts = createRequire(import.meta.url)("typescript") as typeof tsTypes;

export type Row = { _id: string; _creationTime: number; [k: string]: unknown };
export type Rows = Record<string, Row[]>;
type Outcome = { value?: unknown; error?: string; rows: Rows };

/** A database of rows by table; ids are `<table>:<n>`. */
class Db {
  readonly rows: Rows;
  private n = 0;
  constructor(rows: Rows) {
    this.rows = structuredClone(rows);
  }
  private at(id: string): [Row[], number] {
    const list = this.rows[String(id).split(":")[0]!] ?? [];
    return [list, list.findIndex((r) => r._id === id)];
  }
  get(id: string): Row | null {
    const [list, i] = this.at(id);
    return i < 0 ? null : structuredClone(list[i]!);
  }
  collect(table: string): Row[] {
    return structuredClone(this.rows[table] ?? []);
  }
  insert(table: string, doc: object): string {
    const _id = `${table}:new${++this.n}`;
    (this.rows[table] ??= []).push({ ...structuredClone(doc), _id, _creationTime: this.n });
    return _id;
  }
  patch(id: string, doc: object): null {
    const [list, i] = this.at(id);
    if (i < 0) throw new Error(`patch: no ${id}`);
    Object.assign(list[i]!, structuredClone(doc));
    return null;
  }
  delete(id: string): null {
    const [list, i] = this.at(id);
    if (i < 0) throw new Error(`delete: no ${id}`);
    list.splice(i, 1);
    return null;
  }
}
type Handler = (ctx: unknown, args: unknown) => unknown;

/** Loads the handler `name` of a module's source; `modules`: what it imports. */
export function load(source: string, name: string, modules: Record<string, unknown> = {}): Handler {
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: Record<string, { handler: Handler }> = {};
  const builder = (def: unknown) => def;
  const require = (id: string) => modules[id] ?? { query: builder, mutation: builder, internalMutation: builder, internalQuery: builder, action: builder };
  new Function("exports", "require", js)(exports, require);
  return exports[name]!.handler;
}

const query = (collect: (table: string) => unknown) => (table: string) => {
  const q = { withIndex: () => q, filter: () => q, order: () => q, collect: () => collect(table) };
  return q;
};
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The handler as Convex runs it. A mutation that fails leaves the rows as they were. */
export async function runConvex(handler: Handler, args: unknown, rows: Rows): Promise<Outcome> {
  const db = new Db(rows);
  const pending: Array<{ read: boolean; run: () => void }> = [];
  const step = (read: boolean, f: () => unknown) =>
    new Promise((resolve, reject) =>
      pending.push({
        read,
        run: () => {
          try {
            resolve(f());
          } catch (e) {
            reject(e);
          }
        },
      }),
    );
  const ctx = {
    db: {
      get: (id: string) => step(true, () => db.get(id)),
      query: query((t) => step(true, () => db.collect(t))),
      insert: (t: string, doc: object) => step(false, () => db.insert(t, doc)),
      patch: (id: string, doc: object) => step(false, () => db.patch(id, doc)),
      delete: (id: string) => step(false, () => db.delete(id)),
    },
  };
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  // (Vitest's own listeners would report it as an error of the test.)
  const others = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", onUnhandled);
  try {
    let out: Outcome | undefined;
    const answer = (async () => handler(ctx, args))();
    answer.then(
      (value) => (out = { value, rows: db.rows }),
      (e) => (out = { error: messageOf(e), rows }),
    );
    for (;;) {
      await new Promise((r) => setImmediate(r)); // (every microtask, and what Node says of unhandled rejections)
      if (unhandled.length) return { error: messageOf(unhandled[0]), rows };
      if (out?.error !== undefined) return out;
      const first = pending.shift();
      if (!first) break;
      const batch = [first];
      while (first.read && pending[0]?.read) batch.push(pending.shift()!);
      for (const s of batch) s.run();
    }
    return out ?? { error: "Returned promise will never resolve", rows };
  } finally {
    process.removeListener("unhandledRejection", onUnhandled);
    for (const l of others) process.on("unhandledRejection", l);
  }
}

/** The converted handler as Ember runs it. */
export function runEmber(handler: Handler, args: unknown, rows: Rows): Outcome {
  const db = new Db(rows);
  const ctx = { db: { get: (id: string) => db.get(id), query: query((t) => db.collect(t)), insert: (t: string, d: object) => db.insert(t, d), patch: (id: string, d: object) => db.patch(id, d), delete: (id: string) => db.delete(id) } };
  try {
    const value = handler(ctx, args);
    if (typeof (value as { then?: unknown } | null)?.then === "function") return { error: "AsyncHandler", rows };
    return { value, rows: db.rows };
  } catch (e) {
    return { error: messageOf(e), rows };
  }
}
