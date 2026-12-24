/**
 * `@freecorps/ember-migrations/convex`: the names, option shapes and types of `@convex-dev/migrations` 0.3.9 over this
 * package's table, batches and dashboard, so that a Convex app keeps its calls:
 *
 *   // ember/ember.config.ts
 *   import { migrations } from "@freecorps/ember-migrations/convex";
 *   export default defineApp().use(migrations);
 *
 *   // ember/migrations.ts
 *   import { Migrations } from "@freecorps/ember-migrations/convex";
 *   export const migrations = new Migrations(components.migrations, { internalMutation, schema });
 *   export const setPlan = migrations.define({
 *     table: "orgs",
 *     customRange: (q) => q.withIndex("by_plan", (q) => q.eq("plan", undefined)),
 *     migrateOne: () => ({ plan: "free" }),
 *   });
 *   export const runAll = migrations.runner([internal.migrations.setPlan, internal.migrations.setSeats]);
 *
 * In a query or a mutation the calls return their value (PLAN D6), in an action a Promise. What else is not as in
 * Convex: README.md, "Coming from Convex".
 */
import {
  AppError,
  createFunctionHandle,
  defineComponent,
  EmberError,
  getFunctionName,
  internalMutationGeneric,
  v,
  type AnyDataModel,
  type DataModelFromSchema,
  type FunctionHandle,
  type FunctionReference,
  type GenericDataModel,
  type Infer,
  type MutationBuilder,
  type MutationCtx,
  type OrderedQuery,
  type PatchValue,
  type QueryInitializer,
  type RegisteredMutation,
} from "@freecorps/ember-server";
import { runBatch, type MigrateOne } from "./batch.ts";
import { batch, begin, byName, checkBatchSize, checkHandle, codeOf, dashboard, DEFAULT_BATCH_SIZE, DRY_RUN, functions, isLive, jobOf, mutation, query, runStep, schema, type BatchResult, type Ctx, type DryRunReport, type ReadCtx, type Row } from "./component.ts";

export { DEFAULT_BATCH_SIZE } from "./component.ts";

// ---------------------------------------------------------------------------------------------------- shapes

const migrationArgs = {
  fn: v.optional(v.string()),
  cursor: v.optional(v.union(v.string(), v.null())),
  batchSize: v.optional(v.number()),
  dryRun: v.optional(v.boolean()),
  next: v.optional(v.array(v.string())),
  reset: v.optional(v.boolean()),
  oneBatchOnly: v.optional(v.boolean()),
};
/** The args of a migration and of a `runner`. */
export const vMigrationArgs = v.object(migrationArgs);
export type MigrationArgs = Infer<typeof vMigrationArgs>;
export type MigrationResult = { continueCursor: string; isDone: boolean; processed: number };

const migrationStatus = v.object({
  name: v.string(),
  cursor: v.optional(v.union(v.string(), v.null())),
  processed: v.number(),
  isDone: v.boolean(),
  error: v.optional(v.string()),
  state: v.union(v.literal("inProgress"), v.literal("success"), v.literal("failed"), v.literal("canceled"), v.literal("unknown")),
  latestStart: v.number(),
  latestEnd: v.optional(v.number()),
  batchSize: v.optional(v.number()),
  next: v.optional(v.array(v.string())),
});
/** `state` is `unknown` for a migration that never ran here, and between two runs of `oneBatchOnly`. */
export type MigrationStatus = Infer<typeof migrationStatus>;

/** A migration of `define` (`internal.migrations.setPlan`). */
export type MigrationFunctionReference = FunctionReference<"mutation", "internal", { [K in keyof MigrationArgs]: MigrationArgs[K] | undefined }>;

// ------------------------------------------------------------------------------------------------- component

/** As Convex: a migration whose job is over without a word is what became of the job. */
const JOB_STATES = { pending: "inProgress", inProgress: "inProgress", failed: "failed", canceled: "canceled", success: "unknown", gone: "unknown" } as const;

function stateOf(ctx: ReadCtx, r: Row): MigrationStatus["state"] {
  if (r.status === "running") return JOB_STATES[jobOf(ctx, r)];
  if (r.status === "canceled") return r.paused ? "unknown" : "canceled";
  return r.status === "done" ? "success" : "failed";
}

function statusOf(ctx: ReadCtx, name: string, r: Row | null): MigrationStatus {
  if (!r) return { name, processed: 0, cursor: null, latestStart: 0, isDone: false, state: "unknown" };
  const isDone = r.status === "done";
  const out: MigrationStatus = { name, cursor: isDone ? null : r.cursor, processed: r.processed, isDone, state: stateOf(ctx, r), latestStart: r.startedAt };
  if (isDone && r.finishedAt !== undefined) out.latestEnd = r.finishedAt;
  if (r.status === "failed" && r.lastError !== undefined) out.error = r.lastError;
  // From the args of its job, in Convex: it has none once a batch failed, or after `oneBatchOnly`.
  if (r.status === "running" || (r.status === "canceled" && !r.paused)) {
    if (r.batchSize !== null) out.batchSize = r.batchSize;
    if (r.next.length) out.next = r.next.map((n) => n.name);
  }
  return out;
}
const get = (ctx: ReadCtx, name: string) => statusOf(ctx, name, byName(ctx, name));

const DRY = "DRY RUN";
/** What a dry run ends with, as in Convex: `error.data` is `{ kind: "DRY RUN", status }`. */
const dryRunOver = (status: MigrationStatus) => new AppError(DRY_RUN, `dry run of ${status.name}: nothing was written`, { kind: DRY, status });

const CANCEL_ALL_RETURNS = 100;
/** Cancels `r` if it is in progress; the status it leaves. */
function cancelRow(ctx: Ctx, r: Row): MigrationStatus {
  const status = statusOf(ctx, r.name, r);
  if (status.state !== "inProgress") return status;
  functions.lib.cancel.handler(ctx, { name: r.name });
  return { ...status, state: "canceled" };
}

const convexFunctions = {
  lib: {
    /**
     * Starts or resumes a migration as Convex's `lib:migrate`: the first batch runs here, in the caller's transaction,
     * and the rest on the shard's scheduler. One that is running is left alone, a `reset` included.
     */
    migrate: mutation({
      args: {
        name: v.string(),
        fnHandle: v.string(),
        cursor: v.optional(v.union(v.string(), v.null())),
        batchSize: v.optional(v.number()),
        oneBatchOnly: v.optional(v.boolean()),
        next: v.optional(v.array(v.object({ name: v.string(), fnHandle: v.string() }))),
        dryRun: v.boolean(),
        reset: v.optional(v.boolean()),
      },
      returns: migrationStatus,
      handler: (ctx, a): MigrationStatus => {
        checkHandle("fnHandle", a.fnHandle);
        checkBatchSize(a.batchSize);
        const next = a.next ?? [];
        for (const n of next) checkHandle(`next ${n.name}`, n.fnHandle);
        // The last one of them that runs, as in Convex (its `anyInProgress`).
        for (const name of [a.name, ...(a.reset ? [] : next.map((n) => n.name))].reverse()) {
          const r = byName(ctx, name);
          if (isLive(ctx, r)) return statusOf(ctx, name, r);
        }
        // The stored cursor, given back, is a resume, as in Convex: the counters go on. `null` always starts over.
        const cursor = a.reset ? null : a.cursor && a.cursor === byName(ctx, a.name)?.cursor ? undefined : a.cursor;
        const batchSize = a.batchSize ?? null;
        if (a.dryRun) {
          const row = byName(ctx, a.name);
          if (row?.status === "done" && cursor === undefined) throw new EmberError("ValidationError", `migrations: ${a.name} is done, so there is nothing to try: a dry run of it needs \`reset: true\` or a cursor`);
          const status = statusOf(ctx, a.name, row);
          if (!row || cursor !== undefined) Object.assign(status, { processed: 0, latestStart: ctx.now, cursor: cursor ?? null });
          delete status.latestEnd;
          delete status.error;
          Object.assign(status, { isDone: false, state: "unknown", ...(a.batchSize !== undefined ? { batchSize: a.batchSize } : {}), ...(next.length ? { next: next.map((n) => n.name) } : {}) });
          try {
            batch(ctx, a.fnHandle, status.cursor ?? null, batchSize, true);
          } catch (e) {
            const code = codeOf(e);
            if (code === "FunctionNotFound") throw e;
            if (code === DRY_RUN) {
              const d = (e as EmberError).data as DryRunReport & { continueCursor: string };
              status.processed += d.processed;
              Object.assign(status, d.isDone ? { cursor: null, isDone: true, state: "success", latestEnd: ctx.now } : { cursor: d.continueCursor });
            } else Object.assign(status, { state: "failed", error: e instanceof Error ? e.message : String(e) });
          }
          throw dryRunOver(status);
        }
        const only = a.oneBatchOnly === true;
        const chain = only ? [] : next.map((n) => ({ name: n.name, fn: n.fnHandle }));
        const row = begin(ctx, { name: a.name, fn: a.fnHandle, batchSize, next: chain, ...(chain.length ? { chain: { batchSize, ...(a.reset ? { reset: true as const } : {}) } } : {}), ...(cursor !== undefined ? { cursor } : {}) }, false);
        if (row.status !== "done") {
          runStep(ctx, row._id, row.run, only ? "only" : "first");
          // Of the handle: in a component it has the install path, which the name does not.
          const missing = `FunctionNotFound: Function ${a.fnHandle.slice(1)} not found`;
          if (ctx.db.get(row._id)?.lastError === missing) throw new EmberError("FunctionNotFound", `Can't find function ${a.name}: the name should match the module and the export ("migrations:setPlan")`);
        }
        return get(ctx, a.name);
      },
    }),

    /** The migrations of `names`, last one first, as Convex answers them; without names the newest `limit` (100), oldest first. */
    getStatus: query({
      args: { names: v.optional(v.array(v.string())), limit: v.optional(v.number()) },
      returns: v.array(migrationStatus),
      handler: (ctx, { names, limit }): MigrationStatus[] =>
        (names ? names.map((n) => get(ctx, n)) : ctx.db.query("migrations").order("desc").take(limit ?? 100).map((r) => statusOf(ctx, r.name, r))).reverse(),
    }),

    /** Cancels a running migration; any other is left as it is. The status it leaves. */
    cancel: mutation({
      args: { name: v.string() },
      returns: migrationStatus,
      handler: (ctx, { name }): MigrationStatus => {
        const r = byName(ctx, name);
        if (!r) throw new EmberError("NotFound", `Migration ${name} not found`);
        return cancelRow(ctx, r);
      },
    }),

    /** Cancels every migration that runs. The status of up to 100 that are not done, the others as they were. */
    cancelAll: mutation({
      args: {},
      returns: v.array(migrationStatus),
      handler: (ctx): MigrationStatus[] => {
        const open = ctx.db.query("migrations").collect().filter((r) => r.status !== "done");
        return open.map((r) => cancelRow(ctx, r)).slice(0, CANCEL_ALL_RETURNS);
      },
    }),
  },
};
const lib = { ...functions.lib, ...convexFunctions.lib };

/** The migrations component with Convex's functions: the table, the jobs, the dashboard and `ember migrations` of the main entry's. */
export const migrations = defineComponent({ name: "migrations", schema, functions: { lib }, dashboard: dashboard(lib) });

type Fn<T extends "query" | "mutation", A, R> = FunctionReference<T, "public", A, R>;
type MigrateArgs = { name: string; fnHandle: string; cursor?: string | null; batchSize?: number; oneBatchOnly?: boolean; next?: Array<{ name: string; fnHandle: string }>; dryRun: boolean; reset?: boolean };
/** What `components.<name>` of this entry's component looks like. */
export type MigrationsComponent = {
  lib: {
    migrate: Fn<"mutation", MigrateArgs, MigrationStatus>;
    getStatus: Fn<"query", { names?: string[]; limit?: number }, MigrationStatus[]>;
    cancel: Fn<"mutation", { name: string }, MigrationStatus>;
    cancelAll: Fn<"mutation", Record<string, never>, MigrationStatus[]>;
  };
};

// ----------------------------------------------------------------------------------------------------- calls

type Run<T extends "query" | "mutation"> = (ref: FunctionReference<T, "public" | "internal", never, unknown>, args: never) => unknown;
type ReadsCtx = { runQuery: Run<"query"> };
type WritesCtx = ReadsCtx & { runMutation: Run<"mutation"> };
/** A value in a query or a mutation, a Promise in an action. */
type Out<Ctx, T> = Ctx extends { db: object } ? T : Promise<T>;

const isPromise = (x: unknown): x is Promise<unknown> => typeof (x as Promise<unknown> | null | undefined)?.then === "function";
const call = <Ctx extends WritesCtx, A, R>(ctx: Ctx, ref: Fn<"mutation", A, R>, args: A) => ctx.runMutation(ref as never, args as never) as Out<Ctx, R>;

/** `args` without its undefined fields (a function's validator refuses none of them, but the wire has no undefined). */
const defined = <T extends object>(args: T) => Object.fromEntries(Object.entries(args).filter(([, x]) => x !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };

const nameOf = (ref: MigrationFunctionReference | string) => {
  const name = getFunctionName(ref as MigrationFunctionReference);
  return name.startsWith("&") ? name.slice(1) : name;
};
/**
 * A migration's name and handle. In a component it is the component's own function, so the handle has its install path:
 * without it, it would name the app's function of that name.
 */
function target(ctx: object, ref: MigrationFunctionReference | string) {
  const own = (ctx as { component?: { name: string } }).component?.name;
  const raw = getFunctionName(ref as MigrationFunctionReference);
  const path = own && !raw.startsWith("&") ? own.split("/").map((p) => `@${p}/`).join("") : "";
  return { name: nameOf(ref), fnHandle: createFunctionHandle(`${path && "&"}${path}${raw}`) as string };
}

/** What a `runner` answers: Convex's report, with Ember's commands. */
function report(name: string, status: MigrationStatus, args: MigrationArgs, now: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const says = status.isDone
    ? (status.latestEnd ?? 0) < now
      ? "Migration already done."
      : status.latestStart === status.latestEnd
        ? "Migration was started and finished in one batch."
        : "Migration completed with this batch."
    : status.state === "failed"
      ? `Migration failed: ${status.error}`
      : status.state === "canceled"
        ? "Migration canceled."
        : status.latestStart >= now
          ? "Migration started."
          : "Migration running.";
  if (args.dryRun) out.DryRun = "No changes were committed.";
  out.Status = args.dryRun ? `${DRY}: ${says}` : says;
  out.Name = name;
  out.lastStarted = new Date(status.latestStart).toISOString();
  if (status.latestEnd) out.lastFinished = new Date(status.latestEnd).toISOString();
  out.processed = status.processed;
  if (status.next?.length) out.nextUp = status.next;
  if (args.dryRun) return out;
  if (status.state === "inProgress") {
    out.toCancel = `ember migrations cancel ${name}`;
    out.toMonitorStatus = `ember migrations status ${name}`;
  } else {
    const { cursor: _, ...again } = args;
    out.toStartOver = JSON.stringify({ ...again, reset: true });
  }
  return out;
}

export class Migrations<
  DM extends GenericDataModel = AnyDataModel,
  Schema extends { manifest: unknown } | void = void,
  DataModel extends GenericDataModel = Schema extends { manifest: unknown } ? DataModelFromSchema<Schema> : DM,
> {
  constructor(
    public component: MigrationsComponent,
    public options?: {
      /** The app's own `internalMutation`, e.g. one with triggers: every migration of `define` is made with it. */
      internalMutation?: MutationBuilder<DataModel, "internal">;
      /** Documents per batch where neither the migration nor the run says (100). */
      defaultBatchSize?: number;
      /** The module of the migrations (`"migrations:"`), for names given without one. */
      migrationsLocationPrefix?: string;
      /** The app's schema: types the tables. `customRange` works without it. */
      schema?: Schema;
    },
  ) {
    checkBatchSize(options?.defaultBatchSize);
  }

  /** `foo` with `migrationsLocationPrefix: "bar/baz:"` is `bar/baz:foo`. */
  private prefixed(name: string): string {
    return this.options?.migrationsLocationPrefix && !name.includes(":") ? `${this.options.migrationsLocationPrefix}${name}` : name;
  }

  /**
   * An internal mutation that starts (or resumes) one migration, a series in order, or, with no argument, the one its
   * `fn` names. Its args are Convex's (`MigrationArgs`), its result a report.
   */
  runner(specificMigrationOrSeries?: MigrationFunctionReference | MigrationFunctionReference[]): RegisteredMutation<"internal", MigrationArgs, Record<string, unknown>> {
    return internalMutationGeneric({
      args: migrationArgs,
      handler: (ctx: MutationCtx<AnyDataModel>, args: MigrationArgs) => {
        const [first, ...rest] = Array.isArray(specificMigrationOrSeries) ? specificMigrationOrSeries : specificMigrationOrSeries ? [specificMigrationOrSeries] : [];
        if (args.fn && first) throw new EmberError("ValidationError", "Specify only one of fn or specificMigration");
        const fn = args.fn ? this.prefixed(args.fn) : first;
        if (!fn) {
          throw new EmberError("ValidationError", `Specify the migration: {"fn": "migrations:foo"}, or make a runner of that migration: \`export const runFoo = migrations.runner(internal.migrations.foo)\``);
        }
        const next = [...rest, ...(args.next ?? []).map((n) => this.prefixed(n))].map((n) => target(ctx, n));
        const { name, fnHandle } = target(ctx, fn);
        const { cursor, batchSize, oneBatchOnly, reset } = args;
        let status: MigrationStatus;
        try {
          status = call(ctx, this.component.lib.migrate, defined({ name, fnHandle, cursor, batchSize, oneBatchOnly, reset, next, dryRun: args.dryRun ?? false }));
        } catch (e) {
          const data = args.dryRun ? ((e as { data?: { kind?: unknown; status?: MigrationStatus } }).data ?? {}) : {};
          if (data.kind !== DRY || !data.status) throw e;
          status = data.status;
        }
        return report(status.name, status, args, ctx.now);
      },
    }) as unknown as RegisteredMutation<"internal", MigrationArgs, Record<string, unknown>>;
  }

  /**
   * A migration over `table` (or its `customRange`): an internal mutation to export. Run it with a `runner`, `runOne`,
   * `runSerially` or `ember migrations run`; called directly it refuses, unless with `oneBatchOnly`.
   */
  define<TableName extends keyof DataModel & string>({
    table,
    migrateOne,
    customRange,
    batchSize: ownBatchSize,
  }: {
    table: TableName;
    /** For each document: a patch to apply, or nothing. Synchronous, as every mutation; it may write through `ctx.db`. */
    migrateOne: (ctx: MutationCtx<DataModel>, doc: DataModel[TableName]["document"]) => void | null | PatchValue<DataModel[TableName]["document"]>;
    /** Only these documents, in this order: `(q) => q.withIndex("by_plan", (q) => q.eq("plan", undefined))`. */
    customRange?: (q: QueryInitializer<DataModel[TableName]>) => OrderedQuery<DataModel[TableName]>;
    batchSize?: number;
    /** No effect: a mutation is synchronous, so its documents go one after the other. */
    parallelize?: boolean;
  }): RegisteredMutation<"internal", MigrationArgs, MigrationResult> {
    checkBatchSize(ownBatchSize);
    const each: MigrateOne = (ctx, doc) => {
      let patch: unknown;
      try {
        patch = migrateOne(ctx as unknown as MutationCtx<DataModel>, doc);
      } catch (e) {
        console.error(`Document failed: ${doc._id}`);
        throw e;
      }
      if (isPromise(patch)) {
        patch.catch(() => {});
        throw new EmberError("AsyncHandler", `the migrateOne of a migration of ${table} returned a Promise: a mutation is synchronous (remove async and await)`);
      }
      return patch;
    };
    const builder = (this.options?.internalMutation ?? internalMutationGeneric) as typeof internalMutationGeneric;
    return builder({
      // `batch`: the component's mark on its calls.
      args: { ...migrationArgs, batch: v.optional(v.literal(true)) },
      handler: (ctx: MutationCtx<AnyDataModel>, args: MigrationArgs & { batch?: true }): BatchResult => {
        if (!args.batch && !args.oneBatchOnly) {
          throw new EmberError("ValidationError", `a migration of ${table} was called directly: start it with \`ember migrations run <name>\`, with \`runOne\` or \`runSerially\` from a function, or through a \`runner\``);
        }
        let { cursor, dryRun } = args;
        if (cursor === undefined || cursor === "") {
          if (dryRun === false) throw new EmberError("ValidationError", "Cursor must be specified for a one-off execution: null to start from the beginning");
          if (dryRun === undefined) console.warn("No cursor or dryRun specified - doing a dry run on the next batch.");
          cursor = null;
          dryRun = true;
        }
        const batchSize = args.batchSize || (ownBatchSize ?? this.options?.defaultBatchSize ?? DEFAULT_BATCH_SIZE);
        const q = ctx.db.query(table) as unknown as QueryInitializer<DataModel[TableName]>;
        const { page, changed, samples } = runBatch(ctx, (customRange ? customRange(q) : q) as unknown as Parameters<typeof runBatch>[1], { cursor, batchSize, dryRun }, each);
        const result = { continueCursor: page.continueCursor, isDone: page.isDone, processed: page.page.length };
        if (dryRun) {
          for (const { before, after } of samples) console.debug(`${DRY}: Example change`, { before, after });
          if (!changed) console.debug(`${DRY}: No changes were found in the first page. Try {"dryRun": true, "cursor": ${JSON.stringify(result.continueCursor)}}`);
          throw new EmberError(DRY_RUN, `dry run of ${table}: ${changed} of ${result.processed} document(s) would change`, { ...result, changed, samples });
        }
        return { ...result, changed, batchSize };
      },
    }) as unknown as RegisteredMutation<"internal", MigrationArgs, MigrationResult>;
  }

  /**
   * Starts or resumes one migration; its first batch runs in this call. One that is running is left alone, one that is
   * done too, unless with `reset` or a `cursor` (null: the beginning). With `dryRun` it throws what it would have done.
   */
  runOne<Ctx extends WritesCtx>(ctx: Ctx, fnRef: MigrationFunctionReference, opts?: { cursor?: string | null; batchSize?: number; dryRun?: boolean; reset?: boolean }): Out<Ctx, MigrationStatus> {
    const { cursor, batchSize, dryRun = false, reset } = opts ?? {};
    return call(ctx, this.component.lib.migrate, defined({ ...target(ctx, fnRef), cursor, batchSize, reset, dryRun }));
  }

  /**
   * Runs migrations one after the other: a done one is skipped, one that fails or is canceled ends the series, and
   * nothing starts while one of them is running. Call it again to go on.
   */
  runSerially<Ctx extends WritesCtx>(ctx: Ctx, fnRefs: MigrationFunctionReference[]): Out<Ctx, MigrationStatus | undefined> {
    const [first, ...next] = fnRefs.map((r) => target(ctx, r));
    if (!first) return ("db" in ctx ? undefined : Promise.resolve(undefined)) as Out<Ctx, undefined>;
    return call(ctx, this.component.lib.migrate, { ...first, next, dryRun: false });
  }

  /** The status of `migrations`, last one first as in Convex; without them, of the newest `limit` (100), oldest first. */
  getStatus<Ctx extends ReadsCtx>(ctx: Ctx, { migrations, limit }: { migrations?: (string | MigrationFunctionReference)[]; limit?: number }): Out<Ctx, MigrationStatus[]> {
    const names = migrations?.map((m) => nameOf(typeof m === "string" ? this.prefixed(m) : m));
    return ctx.runQuery(this.component.lib.getStatus as never, defined({ names, limit }) as never) as Out<Ctx, MigrationStatus[]>;
  }

  /** Cancels a running migration (what it would run next does not run). An unknown name throws. */
  cancel<Ctx extends WritesCtx>(ctx: Ctx, migration: MigrationFunctionReference | string): Out<Ctx, MigrationStatus> {
    return call(ctx, this.component.lib.cancel, { name: nameOf(typeof migration === "string" ? this.prefixed(migration) : migration) });
  }

  cancelAll<Ctx extends WritesCtx>(ctx: Ctx): Out<Ctx, MigrationStatus[]> {
    return call(ctx, this.component.lib.cancelAll, {});
  }
}

/**
 * Runs a migration from an action until it is done, a transaction per batch, without the scheduler: if the action dies,
 * nothing goes on by itself. In a mutation all of it is one transaction. One that is running already is left alone.
 */
export function runToCompletion<Ctx extends WritesCtx>(
  ctx: Ctx,
  component: MigrationsComponent,
  fnRef: MigrationFunctionReference | FunctionHandle<"mutation", MigrationArgs, MigrationResult>,
  opts: { name?: string; cursor?: string | null; batchSize?: number; dryRun?: boolean } = {},
): Out<Ctx, MigrationStatus> {
  const { name = nameOf(fnRef as MigrationFunctionReference), batchSize, dryRun = false } = opts;
  const fnHandle = target(ctx, fnRef as MigrationFunctionReference).fnHandle;
  const step = (cursor: string | null | undefined) => call(ctx, component.lib.migrate, defined({ name, fnHandle, cursor, batchSize, dryRun, oneBatchOnly: true }));
  /** The status to end with, or null for another batch. */
  const over = (s: MigrationStatus) => {
    if (s.error) throw new Error(s.error);
    return s.isDone || s.state === "inProgress" ? s : null;
  };
  // From the second batch on it goes on from the stored cursor.
  const first = step(opts.cursor);
  if (!isPromise(first)) {
    let s = over(first as MigrationStatus);
    while (!s) s = over(step(undefined) as MigrationStatus);
    return s as Out<Ctx, MigrationStatus>;
  }
  return (async () => {
    let s = over((await first) as MigrationStatus);
    while (!s) s = over((await step(undefined)) as MigrationStatus);
    return s;
  })() as Out<Ctx, MigrationStatus>;
}
