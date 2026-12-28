// Runs a function of a Convex app as Convex does, and what `ember migrate convex` made of it as Ember does, over the same
// rows: the two must answer the same and leave the same rows (#238 item 6). The Convex side is the loop of its backend
// (crates/isolate/src/environment/udf/mod.rs): each `ctx.db` call queues a step at the call; the microtasks run until
// nothing moves, then the first step of the queue runs (with the reads right behind it), and so on until the queue is
// empty, after the handler has answered too. A rejection nobody handles ends the function.
import { createRequire } from "node:module";
import { AppError, deepFreeze, defineErrors, keep, notMigrated, runAll, syncRun, syncValue, syncValues, v } from "@freecorps/ember-server";
import type tsTypes from "typescript";
import { transpiled } from "./transpiled.ts";

const ts = createRequire(import.meta.url)("typescript") as typeof tsTypes;

export type Row = { _id: string; _creationTime: number; [k: string]: unknown };
export type Rows = Record<string, Row[]>;
export type Outcome = { value?: unknown; error?: string; rows: Rows };

/** A database of rows by table; ids are `<table>:<n>`. */
class Db {
  readonly rows: Rows;
  private n = 0;
  private asked = 0;
  /** `ctx.meta`: how many reads were done so far. */
  readonly meta = { getTransactionMetrics: () => ({ documentsRead: { used: this.asked } }) };
  constructor(rows: Rows) {
    this.rows = structuredClone(rows);
  }
  private at(id: string): [Row[], number] {
    const list = this.rows[String(id).split(":")[0]!] ?? [];
    return [list, list.findIndex((r) => r._id === id)];
  }
  get(id: string): Row | null {
    this.asked++;
    const [list, i] = this.at(id);
    return i < 0 ? null : structuredClone(list[i]!);
  }
  collect(table: string): Row[] {
    this.asked++;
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
  replace(id: string, doc: object): null {
    const [list, i] = this.at(id);
    if (i < 0) throw new Error(`replace: no ${id}`);
    const { _id, _creationTime } = list[i]!;
    list[i] = { ...structuredClone(doc), _id, _creationTime };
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
/** What `ctx.runQuery` is given here: the query itself. */
type Ref = (db: Db, args: unknown) => unknown;

/** Loads the handler `name` of a module's source; `modules`: what it imports. */
export function load(source: string, name: string, modules: Record<string, unknown> = {}): Handler {
  return (loadModule(source, modules)[name] as { handler: Handler }).handler;
}
/** All that a module exports: the `errors.ts` that the codemod writes. */
export function loadModule(source: string, modules: Record<string, unknown> = {}): Record<string, unknown> {
  const js = transpiled(source, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 });
  const exports: Record<string, unknown> = {};
  const builder = (def: unknown) => def;
  const require = (id: string) => modules[id] ?? (id === "@freecorps/ember-server" ? { AppError, deepFreeze, defineErrors, keep, notMigrated, runAll, syncValue, syncValues, v } : undefined) ?? { query: builder, mutation: builder, internalMutation: builder, internalQuery: builder, action: builder };
  new Function("exports", "require", js)(exports, require);
  return exports;
}

/**
 * The converted code without its `syncValue(…)` and `syncValues(…)`: these tests say what a pattern becomes, and
 * migrate-awaits.test.ts says which values are checked. What runs, here too, is the code with its checks.
 */
export function unchecked(code: string): string {
  const sf = ts.createSourceFile("a.ts", code, ts.ScriptTarget.ES2022, true);
  const cuts: Array<[number, number, string]> = [];
  const visit = (n: tsTypes.Node): void => {
    if (ts.isImportDeclaration(n) && (n.moduleSpecifier as tsTypes.StringLiteral).text === "@freecorps/ember-server") {
      const names = (n.importClause!.namedBindings as tsTypes.NamedImports).elements.map((x) => x.getText(sf)).filter((x) => !/^syncValues?$/.test(x));
      if (names.length) cuts.push([n.getStart(sf), n.end, `import { ${names.join(", ")} } from "@freecorps/ember-server";`]);
      else cuts.push([n.getStart(sf), n.end + 1, ""]);
      return;
    }
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && /^syncValues?$/.test(n.expression.text)) {
      const x = n.arguments[0]!;
      const p = n.parent;
      const inside = (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p) || ts.isBinaryExpression(p) || ts.isNonNullExpression(p) || ts.isPrefixUnaryExpression(p) || ts.isAsExpression(p)) && (ts.isBinaryExpression(x) || ts.isConditionalExpression(x) || ts.isAsExpression(x));
      cuts.push([n.getStart(sf), x.getStart(sf), inside ? "(" : ""], [x.end, n.end, inside ? ")" : ""]);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  let out = "";
  let at = 0;
  for (const [from, to, text] of cuts.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
    out += code.slice(at, from) + text;
    at = to;
  }
  return out + code.slice(at);
}

const query = (collect: (table: string) => unknown, next?: () => Promise<unknown>) => (table: string) => {
  const q = { withIndex: () => q, filter: () => q, order: () => q, collect: () => collect(table) };
  // (`for await`: each row is asked for.)
  const rows = async function* () {
    for (const row of (await collect(table)) as unknown[]) {
      await next!();
      yield row;
    }
  };
  return next ? Object.assign(q, { [Symbol.asyncIterator]: rows }) : q;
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
      query: query((t) => step(true, () => db.collect(t)), () => step(true, () => undefined)),
      insert: (t: string, doc: object) => step(false, () => db.insert(t, doc)),
      patch: (id: string, doc: object) => step(false, () => db.patch(id, doc)),
      replace: (id: string, doc: object) => step(false, () => db.replace(id, doc)),
      delete: (id: string) => step(false, () => db.delete(id)),
    },
    runQuery: (ref: Ref, args: unknown) => step(false, () => ref(db, args)),
    meta: { getTransactionMetrics: () => step(true, () => db.meta.getTransactionMetrics()) },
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
  const ctx = { db: { get: (id: string) => db.get(id), query: query((t) => db.collect(t)), insert: (t: string, d: object) => db.insert(t, d), patch: (id: string, d: object) => db.patch(id, d), replace: (id: string, d: object) => db.replace(id, d), delete: (id: string) => db.delete(id) }, runQuery: (ref: Ref, args: unknown) => ref(db, args), meta: db.meta };
  try {
    const value = syncRun("mutation", "f", () => handler(ctx, args)); // (which ends with a failure under `keep` that nothing read)
    if (typeof (value as { then?: unknown } | null)?.then === "function") return { error: "AsyncHandler", rows };
    return { value, rows: db.rows };
  } catch (e) {
    return { error: messageOf(e), rows };
  }
}
