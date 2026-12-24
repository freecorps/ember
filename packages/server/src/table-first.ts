// `ctx.db.get(table, id)`, `patch(table, id, value)`, `replace(table, id, value)` and `delete(table, id)` (#662): Convex's
// longer form, beside `get(id)`. The two are told apart as Convex does: it is the longer one when its last argument is
// not `undefined`, so a helper may forward an argument that it was not given (`get(id, undefined)`). One rule for the
// engine and for the local runs.
import { EmberError } from "./errors.ts";

/**
 * Whether a call names its table first. `most`: the arguments the longer form takes. `get("loans", undefined)` does: no id
 * is the name of a table, and Convex refuses it as one. (More arguments than it takes are refused by `idOfTable`.)
 */
export function isTableFirst(args: IArguments, most: 2 | 3, isTable: (name: string) => boolean): boolean {
  if (args.length < most) return false;
  return args.length > most || args[most - 1] !== undefined || (typeof args[0] === "string" && isTable(args[0]));
}
/**
 * The id of a call that names its table first, refused unless it is one of that table (as Convex's server does).
 * `most`: the arguments the longer form takes. `known` throws for a table that is not there.
 */
export function idOfTable(op: string, args: IArguments, most: 2 | 3, known: (table: string) => unknown, isOf: (id: string, table: string) => boolean): string {
  const [table, id] = args as unknown as [string, unknown];
  if (args.length > most) throw new EmberError("ValidationError", `db.${op}() takes ${most - 1} or ${most} arguments, not ${args.length}`);
  known(table);
  if (typeof id !== "string") throw new EmberError("ValidationError", `db.${op}(${JSON.stringify(table)}, id) needs an id string`);
  if (!isOf(id, table)) throw new EmberError("ValidationError", `db.${op}(): ${JSON.stringify(id)} is not an id of ${table}`);
  return id;
}
