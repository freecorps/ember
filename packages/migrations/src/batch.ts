// One batch of a migration: a page of a query, each document through `migrateOne`. What both entries' `define` run.
import type { AnyDataModel, MutationCtx, OrderedQuery, PaginationResult } from "@freecorps/ember-server";
import { compareValues } from "@freecorps/ember-values";
import type { DryRunReport } from "./component.ts";

type Doc = Record<string, unknown> & { _id: string };
export type MigrateOne = (ctx: MutationCtx<AnyDataModel>, doc: Doc) => unknown;

const SAMPLES = 10;

/** Equal as Ember values (index order: no serialization, key order and absent fields ignored). */
const sameValue = (a: unknown, b: unknown) => {
  if (a === b) return true;
  try {
    return compareValues(a, b) === 0;
  } catch {
    return false;
  }
};

function differs(before: Record<string, unknown>, patch: Record<string, unknown>): boolean {
  return Object.entries(patch).some(([k, x]) => !sameValue(before[k], x));
}

const WRITES = ["insert", "patch", "replace", "delete", "increment"] as const;

/**
 * The ctx `migrateOne` sees: the same ctx, with `db` writes and `runMutation` counted in `writes`. Reads, `ctx.sql`
 * (the app's private tables, never documents) and the rest go straight through. A `db` write counts when called, also
 * if it throws (it may have written: aggregates, file refcounts and the like run after the row, and only a table with
 * triggers puts the write in a savepoint). A `runMutation` counts once it returns: a nested mutation runs in a
 * savepoint, so one that throws leaves nothing written (a `migrateOne` catching it keeps the fast path).
 */
function trackWrites(ctx: MutationCtx<AnyDataModel>): { ctx: MutationCtx<AnyDataModel>; writes: number } {
  const t = { ctx, writes: 0 };
  // `Object.create`: the engine's `db` keeps its own properties (getters included); only the writes are wrapped.
  const db = Object.create(ctx.db) as Record<string, unknown>;
  const real = ctx.db as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const k of WRITES) {
    if (typeof real[k] !== "function") continue;
    db[k] = (...args: unknown[]) => {
      t.writes++;
      return real[k]!(...args);
    };
  }
  t.ctx = {
    ...ctx,
    db: db as unknown as MutationCtx<AnyDataModel>["db"],
    runMutation: ((...args: Parameters<MutationCtx["runMutation"]>) => {
      const r = ctx.runMutation(...args);
      t.writes++;
      return r;
    }) as MutationCtx<AnyDataModel>["runMutation"],
  };
  return t;
}

/** A page of `query`, each document through `migrateOne`; the patches it returns are applied. */
export function runBatch(ctx: MutationCtx<AnyDataModel>, query: { paginate: OrderedQuery<AnyDataModel[string]>["paginate"] }, a: { cursor: string | null; batchSize: number; dryRun?: boolean | undefined }, migrateOne: MigrateOne) {
  const page: PaginationResult<Doc> = query.paginate({ cursor: a.cursor, numItems: a.batchSize });
  let changed = 0;
  const samples: DryRunReport["samples"] = [];
  // Writes made in this batch so far (through `ctx.db`, `ctx.runMutation` or the patches applied here). While
  // there are none, a document whose `migrateOne` returned nothing is still the one the page read: no `db.get`
  // and no deep compare. After the first write any document may have changed (a trigger, a nested mutation or
  // an earlier `migrateOne` can write other documents), so it is re-read and compared as before.
  const tracked = trackWrites(ctx);
  for (const doc of page.page) {
    const writes = tracked.writes;
    const patch = migrateOne(tracked.ctx, doc);
    const wrote = tracked.writes !== writes;
    let before: unknown = doc;
    let after: unknown;
    let didChange: boolean;
    if (patch && typeof patch === "object" && Object.keys(patch).length) {
      // Against the stored document, never `doc`: `migrateOne` may have built its patch by changing `doc` in place, and
      // an earlier document's writes may have changed this one since the page was read. One read, for the write it saves.
      const stored = ctx.db.get(doc._id as never) as Doc | null;
      const patched = !stored || differs(stored, patch as Record<string, unknown>);
      if (patched) {
        tracked.writes++;
        ctx.db.patch(doc._id as never, patch as never);
      }
      if (!wrote) before = stored;
      after = wrote || (a.dryRun && patched) ? ctx.db.get(doc._id as never) : stored;
      didChange = wrote ? !sameValue(doc, after) : patched;
    } else if (tracked.writes === 0) {
      after = doc;
      didChange = false;
    } else {
      // Nothing returned: it may have written through ctx.db (an unwritten document is read from the cache).
      after = ctx.db.get(doc._id as never);
      didChange = !sameValue(doc, after);
    }
    if (didChange) {
      changed++;
      if (a.dryRun && samples.length < SAMPLES) samples.push({ _id: doc._id, before, after: after ?? null });
    }
  }
  return { page, changed, samples };
}
