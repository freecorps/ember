// One batch of a migration: a page of a query, each document through `migrateOne`. What both entries' `define` run.
import { writeRetained, type AnyDataModel, type MutationCtx, type OrderedQuery, type PaginationResult } from "@freecorps/ember-server";
import { compareValues } from "@freecorps/ember-values";
import type { DryRunReport } from "./component.ts";

type Doc = Record<string, unknown> & { _id: string };
export type MigrateOne = (ctx: MutationCtx<AnyDataModel>, doc: Doc) => unknown;

const SAMPLES = 10;

const isPlain = (x: object) => {
  const p = Object.getPrototypeOf(x);
  return p === Object.prototype || p === null;
};

/** The same primitives in the same places. False for what it does not tell (bytes, -0 and 0, an absent and an undefined field). */
function identical(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => identical(x, b[i]));
  if (!isPlain(a) || !isPlain(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && identical((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/**
 * Equal as Ember values (index order: no serialization, key order and absent fields ignored). Most documents compared are the
 * same, which `identical` tells at about a tenth of the cost.
 */
const sameValue = (a: unknown, b: unknown) => {
  if (a === b || identical(a, b)) return true;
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
 * savepoint, so one that throws leaves nothing written (a `migrateOne` catching it keeps the fast path). `beforeWrite`
 * runs before each of them, one that fails included.
 */
function trackWrites(ctx: MutationCtx<AnyDataModel>): { ctx: MutationCtx<AnyDataModel>; writes: number; beforeWrite: () => void } {
  const t = { ctx, writes: 0, beforeWrite: () => {} };
  // `Object.create`: the engine's `db` keeps its own properties (getters included); only the writes are wrapped.
  const db = Object.create(ctx.db) as Record<string, unknown>;
  const real = ctx.db as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const k of WRITES) {
    if (typeof real[k] !== "function") continue;
    db[k] = (...args: unknown[]) => {
      t.beforeWrite();
      t.writes++;
      return real[k]!(...args);
    };
  }
  t.ctx = {
    ...ctx,
    db: db as unknown as MutationCtx<AnyDataModel>["db"],
    runMutation: ((...args: Parameters<MutationCtx["runMutation"]>) => {
      t.beforeWrite();
      const r = ctx.runMutation(...args);
      t.writes++;
      return r;
    }) as MutationCtx<AnyDataModel>["runMutation"],
  };
  return t;
}

/**
 * A page of `query`, each document through `migrateOne`; the patches it returns are applied. Rows that `.retain()` froze are
 * migrated too: a schema change that needs every row would have no way there otherwise.
 */
export function runBatch(...a: Parameters<typeof batch>): ReturnType<typeof batch> {
  return writeRetained(a[0], () => batch(...a));
}

function batch(ctx: MutationCtx<AnyDataModel>, query: { paginate: OrderedQuery<AnyDataModel[string]>["paginate"] }, a: { cursor: string | null; batchSize: number; dryRun?: boolean | undefined }, migrateOne: MigrateOne) {
  const page: PaginationResult<Doc> = query.paginate({ cursor: a.cursor, numItems: a.batchSize });
  let changed = 0;
  const samples: DryRunReport["samples"] = [];
  // Writes made in this batch so far (through `ctx.db`, `ctx.runMutation` or the patches applied here). While there are
  // none, a document whose `migrateOne` returned nothing is still the one the page read: no `db.get` and no deep compare.
  // After the first write any document may have changed (a trigger, a nested mutation or an earlier `migrateOne` can write
  // other documents), so each is read again.
  const tracked = trackWrites(ctx);
  for (const doc of page.page) {
    const get = () => ctx.db.get(doc._id as never) as Doc | null;
    // `migrateOne` may change `doc` in place, so what it did is told from the stored document, read before its first write.
    // `undefined`: not read yet, as long as nothing was written.
    let stored: Doc | null | undefined = tracked.writes ? get() : undefined;
    // An earlier document's writes changed this one since the page was read (compared while `doc` is still that).
    const moved = stored !== undefined && !sameValue(doc, stored);
    let before: Doc | null = moved && a.dryRun ? structuredClone(doc) : doc;
    tracked.beforeWrite = () => {
      if (stored === undefined) stored = get();
    };
    const writes = tracked.writes;
    const patch = migrateOne(tracked.ctx, doc);
    const wrote = tracked.writes !== writes;
    let didChange = moved;
    let after = stored;
    if (patch && typeof patch === "object" && Object.keys(patch).length) {
      // One read, for the write it saves.
      const now = wrote || stored === undefined ? get() : stored;
      stored ??= now;
      after = now;
      if (!now || differs(now, patch as Record<string, unknown>)) {
        tracked.writes++;
        ctx.db.patch(doc._id as never, patch as never);
        didChange = true;
        if (a.dryRun || wrote) after = get();
      }
    } else if (wrote) after = get();
    if (wrote) didChange = moved || !sameValue(stored, after);
    if (!moved && stored) before = stored;
    if (didChange) {
      changed++;
      if (a.dryRun && samples.length < SAMPLES) samples.push({ _id: doc._id, before, after: after ?? null });
    }
  }
  return { page, changed, samples };
}
