// `ctx.db.system` of `convexTest`'s `t.run` and inline functions (#242): Convex's two system tables, read from what Ember
// has for them (`ctx.scheduler`, `ctx.storage`). For the test's own code: an app's functions have no `ctx.db.system`.
import { evalExpr, filterBuilder, LIST_SCHEDULED_MAX, type FilterBuilder, type FilterExpr, type ScheduledFunction, type ScheduledFunctionState, type SqlDriver } from "@freecorps/ember-server";

/** A document of `_scheduled_functions`, as Convex has it (`args`: an array of one). */
export type ScheduledFunctionDoc = { _id: string; _creationTime: number; name: string; args: unknown[]; scheduledTime: number; completedTime?: number; state: ScheduledFunctionState };
/** A document of `_storage`. (`sha256` in hex, as everywhere in Ember; Convex's is base64.) */
export type StorageDoc = { _id: string; _creationTime: number; sha256: string; size: number; contentType?: string };
export type SystemDocs = { _scheduled_functions: ScheduledFunctionDoc; _storage: StorageDoc };
type SystemTable = keyof SystemDocs;

type Info<D> = { document: D; fieldPaths: string; indexes: Record<string, string[]>; ext: Record<string, never> };
export interface SystemQuery<D> extends Iterable<D> {
  /** By `_creationTime`. Default `"asc"`. */
  order(order: "asc" | "desc"): SystemQuery<D>;
  filter(predicate: (q: FilterBuilder<Info<D>>) => unknown): SystemQuery<D>;
  collect(): D[];
  take(n: number): D[];
  first(): D | null;
  unique(): D | null;
}
export interface SystemReader {
  get<T extends SystemTable>(table: T, id: string): SystemDocs[T] | null;
  get(id: string): ScheduledFunctionDoc | StorageDoc | null;
  query<T extends SystemTable>(table: T): SystemQuery<SystemDocs[T]>;
  /** The id if it is one of `table`, else null. */
  normalizeId(table: SystemTable, id: string): string | null;
}

const PREFIX: Record<SystemTable, string> = { _scheduled_functions: "job_", _storage: "_storage_" };
const tableOf = (id: unknown) => (Object.keys(PREFIX) as SystemTable[]).find((t) => typeof id === "string" && id.startsWith(PREFIX[t]));

const jobDoc = ({ id, _creationTime, name, args, scheduledTime, completedTime, state }: ScheduledFunction): ScheduledFunctionDoc => ({
  _id: id,
  _creationTime,
  name,
  args: [args],
  scheduledTime,
  ...(completedTime !== undefined && { completedTime }),
  state,
});
const fileDoc = (r: Record<string, unknown>) => ({ _id: r.id, _creationTime: r.created_at, sha256: r.sha256, size: r.size, ...(r.content_type !== null && { contentType: r.content_type }) }) as StorageDoc;
/** The files that Convex would have a row for: not one that is not uploaded yet, or that was deleted and waits for its GC turn. */
const FILES = `SELECT * FROM "_files" WHERE "state" = 'ready' AND "zero_since" IS NOT 0`;

export function systemReader(from: {
  scheduler: { get(id: string): ScheduledFunction | null; list(o: { limit: number }): ScheduledFunction[] };
  driver: SqlDriver;
}): SystemReader {
  const files = (where: string, ...params: string[]) => from.driver.exec(`${FILES} ${where}`, ...params).rows.map(fileDoc);
  const known = (table: unknown): SystemTable => {
    if (typeof table === "string" && Object.hasOwn(PREFIX, table)) return table as SystemTable;
    throw new Error(`ctx.db.system: ${JSON.stringify(table)} is no system table (_scheduled_functions, _storage)`);
  };
  const one = (table: SystemTable, id: string) => {
    if (table === "_storage") return files(`AND "id" = ?`, id)[0] ?? null;
    const job = from.scheduler.get(id);
    return job && jobDoc(job);
  };
  const all = (table: SystemTable): Array<ScheduledFunctionDoc | StorageDoc> => {
    if (table === "_storage") return files(`ORDER BY "created_at", "id"`);
    const jobs = from.scheduler.list({ limit: LIST_SCHEDULED_MAX });
    if (jobs.length === LIST_SCHEDULED_MAX) throw new Error(`ctx.db.system.query("_scheduled_functions"): the shard has ${LIST_SCHEDULED_MAX} jobs or more, and Ember lists no further`);
    return jobs.map(jobDoc);
  };
  const query = <D extends { _creationTime: number }>(table: SystemTable, desc: boolean, filters: FilterExpr[]): SystemQuery<D> => {
    const collect = () => {
      const docs = (all(table) as unknown as D[]).filter((d) => filters.every((f) => evalExpr(f, d) === true));
      return desc ? docs.reverse() : docs;
    };
    const q: SystemQuery<D> = {
      order: (order) => query(table, order === "desc", filters),
      filter: (predicate) => query(table, desc, [...filters, filterBuilder.and(predicate(filterBuilder as never))]),
      collect,
      take: (n) => collect().slice(0, n),
      first: () => collect()[0] ?? null,
      unique: () => {
        const docs = collect();
        if (docs.length > 1) throw new Error(`unique() query on ${table} returned more than one result`);
        return docs[0] ?? null;
      },
      [Symbol.iterator]: () => collect()[Symbol.iterator](),
    };
    return new Proxy(q, {
      get(target, key) {
        if (key in target || typeof key === "symbol" || key === "then" || key === "toJSON") return Reflect.get(target, key) as unknown;
        throw new Error(`ctx.db.system.query(${JSON.stringify(table)}).${key} is not supported by Ember's convexTest: use order, filter, collect, take, first or unique`);
      },
    });
  };
  return {
    get(a: string, b?: string) {
      const table = b === undefined ? tableOf(a) : known(a);
      const id = b ?? a;
      if (!table || tableOf(id) !== table) throw new Error(`ctx.db.system.get: ${JSON.stringify(id)} is no id of ${b === undefined ? "a system table (_scheduled_functions, _storage)" : a}`);
      return one(table, id) as never;
    },
    query: (table) => query(known(table), false, []),
    normalizeId: (table, id) => (tableOf(id) === known(table) ? id : null),
  };
}
