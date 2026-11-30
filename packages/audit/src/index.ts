/**
 * `@freecorps/ember-audit`: a transactional audit log as an Ember component (PLAN §12).
 *
 *   // ember/ember.config.ts
 *   export default defineApp().use(audit, { config: { retainDays: 90 } });
 *
 *   // ember/triggers.ts: one audit row per write of these tables, in the same transaction
 *   export default defineTriggers({
 *     ...auditTriggers(components.audit, { tables: { users: { redact: ["passwordHash"], ignore: ["lastSeenAt"] }, invoices: true } }),
 *   });
 *
 *   // anywhere in a mutation (synchronous, same transaction) or an action
 *   const log = new Audit(components.audit);
 *   log.log(ctx, { action: "invoice.sent", target: invoiceId, data: { to } });
 *
 * Rows live in the shard of the mutation that wrote them. A daily cron moves rows older than `retainDays` to R2 as
 * gzip NDJSON, in idempotent batches.
 */
import type { FunctionReference, PaginationResult } from "@freecorps/ember-server";
import type { AuditEntry, AuditOp, PurgeMode, RedactTableResult, ScrubArchivesResult } from "./component.ts";
import { gunzipNdjson, type R2BucketLike } from "./archive.ts";
import { auditDiff, type DiffOptions } from "./diff.ts";
import { e2eeAuditRedactor } from "./e2ee.ts";

export {
  audit,
  functions as auditFunctions,
  dashboardFunctions as auditDashboardFunctions,
  installConfigValidator,
  DEFAULT_BATCH_SIZE,
  DEFAULT_BUCKET,
  DEFAULT_RETAIN_DAYS,
  MAX_BATCH_SIZE,
  SYSTEM_ACTOR,
  type ArchiveRunResult,
  type AuditEntry,
  type AuditInstallConfig,
  type AuditOp,
  type PurgeMode,
  type RedactTableResult,
  type ScrubArchivesResult,
} from "./component.ts";
export { auditDiff, capDiff, DEFAULT_MAX_DIFF_BYTES, MAX_DIFF_BYTES, REDACTED, TRUNCATED, type Diff, type DiffOptions, type DiffResult, type FieldChange } from "./diff.ts";
export { e2eeAuditRedactor, e2eeAuditSummary, isE2eeSystemField, summarizeEnvelopes, type E2eeAuditOptions, type E2eeAuditSummary } from "./e2ee.ts";
export { archiveKey, gunzipNdjson, gzipNdjson, ndjsonStream, type R2BucketLike } from "./archive.ts";

type RecordArgs = { table: string; docId: string; op: "insert" | "update" | "delete"; diff: unknown; truncated?: boolean; omitted?: number };
type LogArgs = { action: string; target?: string; data?: unknown; actor?: string };
export type ListOptions = { table?: string; docId?: string; actor?: string; op?: AuditOp; from?: number; to?: number; paginationOpts: { numItems: number; cursor: string | null } };
export type ArchiveObject = { key: string; size: number; uploaded: number; count: number; firstAt: number; lastAt: number };

/** What `components.<name>` of the audit component looks like (structural: any install name works). */
export interface AuditComponentApi {
  lib: {
    record: FunctionReference<"mutation", "public", RecordArgs, string>;
    log: FunctionReference<"mutation", "public", LogArgs, string>;
    list: FunctionReference<"query", "public", ListOptions, PaginationResult<AuditEntry>>;
    get: FunctionReference<"query", "public", { id: string }, AuditEntry | null>;
    archives: FunctionReference<"action", "public", { cursor?: string; limit?: number }, { objects: ArchiveObject[]; cursor: string | null }>;
    redactTable: FunctionReference<"mutation", "public", PurgeArgs & { limit?: number }, RedactTableResult>;
    scrubArchives: FunctionReference<"action", "public", PurgeArgs & { limit?: number }, ScrubArchivesResult>;
    settlePending: FunctionReference<"action", "public", Record<string, never>, { settled: boolean }>;
  };
}
type PurgeArgs = { table: string; mode: PurgeMode; fields?: string[]; cursor?: string | null };
/** What `Audit.purgeTable` did: the shard's rows, then (with `archives`) the R2 archives of the install. */
export type PurgeTableResult = { rows: { processed: number; redacted: number; deleted: number }; archives?: { scanned: number; rewritten: number; removed: number; rows: number; unreconciled: number } };

type MutationRef = FunctionReference<"mutation", "public">;
type QueryRef = FunctionReference<"query", "public">;
type ActionRef = FunctionReference<"action", "public">;
// Method syntax: any ctx's typed `runQuery`/`runMutation` fits (parameters are compared bivariantly).
/** A mutation's ctx (also a trigger's): calls run in its transaction and return values. */
export interface SyncWriteCtx {
  /** What tells it from an action's ctx (no `db`, and its `runMutation` returns a Promise, which `unknown` also takes). */
  db: object;
  runMutation(fn: MutationRef, args: Record<string, unknown>): unknown;
}
/** A query's (or mutation's) ctx. */
export interface SyncReadCtx {
  db: object;
  runQuery(fn: QueryRef, args: Record<string, unknown>): unknown;
}
/** An action's ctx: each call is its own transaction. */
export interface AsyncCtx {
  runQuery(fn: QueryRef, args: Record<string, unknown>): Promise<unknown>;
  runMutation(fn: MutationRef, args: Record<string, unknown>): Promise<unknown>;
  runAction(fn: ActionRef, args: Record<string, unknown>): Promise<unknown>;
}

/** How one table is audited (`true`: every field, every operation). */
export type TableAudit = true | (Omit<DiffOptions, "maxBytes"> & { ops?: ReadonlyArray<"insert" | "update" | "delete"> });

export interface AuditTriggersOptions<T extends string> {
  tables: Record<T, TableAudit>;
  /** Byte cap of each row's diff (default 4096, at most 64 KiB). */
  maxDiffBytes?: number;
}

/** The change a trigger gets (structural: `Change<Doc<"t">>` of `defineTriggers` fits). */
export type AuditChange =
  | { id: unknown; operation: "insert"; oldDoc: null; newDoc: object }
  | { id: unknown; operation: "update"; oldDoc: object; newDoc: object }
  | { id: unknown; operation: "delete"; oldDoc: object; newDoc: null };
export type AuditTrigger = (ctx: SyncWriteCtx, change: AuditChange) => void;

/** `TRIGGER_BIND` of `@freecorps/ember-server` (`Symbol.for`, so no runtime import): the engine passes the table's manifest. */
const TRIGGER_BIND = Symbol.for("ember.trigger.bind");

/**
 * Triggers for `defineTriggers` that write one audit row per write of each listed table, in the mutation's
 * transaction (a mutation that fails leaves none). Updates that change no audited field write nothing. To keep other
 * triggers on the same table, list both: `users: [auditTrigger, myTrigger]` (`auditTriggers(...).users`).
 *
 * An `.e2ee()` table gets `e2eeAuditRedactor` by itself (its encrypted fields from the schema's manifest, given by the
 * engine when it resolves the triggers): its encrypted fields are never recorded, not even from a plaintext document
 * of an "optional" table, and envelopes nested in any value become summaries. History written BEFORE a table was
 * declared `.e2ee()` (or before this version) stays in the audit rows and their R2 archives: see the README.
 */
export function auditTriggers<const T extends string>(component: AuditComponentApi, o: AuditTriggersOptions<T>): { [K in T]: AuditTrigger } {
  const out = {} as { [K in T]: AuditTrigger };
  for (const table of Object.keys(o.tables) as T[]) {
    const spec = o.tables[table];
    const opts: DiffOptions & { ops?: ReadonlyArray<string> } = spec === true ? {} : spec;
    const diffOpts: DiffOptions = { ...(opts.fields ? { fields: opts.fields } : {}), ...(opts.ignore ? { ignore: opts.ignore } : {}), ...(opts.redact ? { redact: opts.redact } : {}), ...(opts.envelopes ? { envelopes: true } : {}), ...(o.maxDiffBytes !== undefined ? { maxBytes: o.maxDiffBytes } : {}) };
    const make = (d0: DiffOptions): AuditTrigger => (ctx, change) => {
      if (opts.ops && !opts.ops.includes(change.operation)) return;
      const d = auditDiff(change.oldDoc as Record<string, unknown> | null, change.newDoc as Record<string, unknown> | null, d0);
      if (!d) return;
      const args: RecordArgs = { table, docId: String(change.id), op: change.operation, diff: d.diff, ...(d.truncated ? { truncated: true } : {}), ...(d.omitted ? { omitted: d.omitted } : {}) };
      ctx.runMutation(component.lib.record, args);
    };
    const trigger = make(diffOpts);
    // An `.e2ee()` table: its encrypted fields redacted and nested envelopes summarized, whatever the app listed.
    Object.defineProperty(trigger, TRIGGER_BIND, {
      value: (tm: { e2ee?: { fields?: readonly string[] } } | undefined): AuditTrigger => {
        const fields = tm?.e2ee?.fields;
        if (!Array.isArray(fields)) return trigger;
        const r = e2eeAuditRedactor({ fields, ...(diffOpts.redact ? { redact: diffOpts.redact } : {}) });
        return make({ ...diffOpts, redact: r.redact, envelopes: true });
      },
    });
    out[table] = trigger;
  }
  return out;
}

export type LogEntry = { action: string; target?: string; data?: unknown; actor?: string };

/** Pages in a row a purge accepts without its cursor moving, before it stops (`Audit.purgeTable`). */
const MAX_STALLED_PAGES = 5;

/** Typed helper over an installed audit component. */
export class Audit {
  constructor(readonly component: AuditComponentApi) {}

  /** `auditTriggers(this.component, o)`. */
  triggers<const T extends string>(o: AuditTriggersOptions<T>): { [K in T]: AuditTrigger } {
    return auditTriggers(this.component, o);
  }

  /** An app-level event. In a mutation: synchronous, in its transaction. In an action: its own transaction. */
  log(ctx: SyncWriteCtx, e: LogEntry): string;
  log(ctx: AsyncCtx, e: LogEntry): Promise<string>;
  log(ctx: SyncWriteCtx | AsyncCtx, e: LogEntry): string | Promise<string> {
    const args: LogArgs = { action: e.action, ...(e.target !== undefined ? { target: e.target } : {}), ...(e.data !== undefined ? { data: e.data } : {}), ...(e.actor !== undefined ? { actor: e.actor } : {}) };
    return ctx.runMutation(this.component.lib.log, args) as string | Promise<string>;
  }

  /** Rows of this shard, newest first (reactive inside queries). */
  list(ctx: SyncReadCtx, o: ListOptions): PaginationResult<AuditEntry>;
  list(ctx: AsyncCtx, o: ListOptions): Promise<PaginationResult<AuditEntry>>;
  list(ctx: SyncReadCtx | AsyncCtx, o: ListOptions): PaginationResult<AuditEntry> | Promise<PaginationResult<AuditEntry>> {
    return ctx.runQuery(this.component.lib.list, o) as PaginationResult<AuditEntry>;
  }

  /**
   * Purges `table`'s history in this shard (an action: batches of `redactTable` until done), then, with `archives`,
   * in the install's R2 archives (`scrubArchives` pages). `"redact"`: `fields` (the table's encrypted fields), every
   * blind index and envelope past values go (`"[redacted]"`, summaries); `"delete"`: its rows go. What a table that
   * was just encrypted (`ember e2ee migrate --direction encrypt --purge-audit`) leaves of its plaintext history.
   * Rows of other shards: run it there too (archives once, after every shard).
   */
  async purgeTable(ctx: AsyncCtx, o: { table: string; mode: PurgeMode; fields?: readonly string[]; archives?: boolean; batchSize?: number }): Promise<PurgeTableResult> {
    const base = { table: o.table, mode: o.mode, ...(o.fields ? { fields: [...o.fields] } : {}) };
    const rows = { processed: 0, redacted: 0, deleted: 0 };
    let cursor: string | null = null;
    // A page that is not done must move the cursor: a few that do not (an archive's scrub lease held by another purge)
    // are tried again, then the purge stops, naming where it would resume (#207).
    let stalled = 0;
    const progress = (what: string, sent: string | null, got: string | null) => {
      if (got !== sent) return (stalled = 0);
      if (++stalled > MAX_STALLED_PAGES) throw new Error(`audit: ${what} of ${o.table} did not advance past ${JSON.stringify(sent)} in ${MAX_STALLED_PAGES + 1} calls (another purge holds it?): the purge did not complete; run it again`);
      return stalled;
    };
    do {
      const r = (await ctx.runMutation(this.component.lib.redactTable, { ...base, cursor, ...(o.batchSize ? { limit: o.batchSize } : {}) })) as RedactTableResult;
      rows.processed += r.processed;
      rows.redacted += r.redacted;
      rows.deleted += r.deleted;
      if (!r.done && r.cursor === null) throw new Error(`audit: redactTable of ${o.table} is not done but returned no cursor: the purge did not complete`);
      if (!r.done) progress("redactTable", cursor, r.cursor);
      cursor = r.done ? null : r.cursor;
    } while (cursor !== null);
    // An archive run that read this shard's rows before the purge: its batch is written again from the purged rows
    // now, so it cannot publish them after the archives are scrubbed (#207).
    await ctx.runAction(this.component.lib.settlePending, {});
    if (!o.archives) return { rows };
    const archives = { scanned: 0, rewritten: 0, removed: 0, rows: 0, unreconciled: 0 };
    let next: string | null = null;
    stalled = 0;
    do {
      const r = (await ctx.runAction(this.component.lib.scrubArchives, { ...base, cursor: next })) as ScrubArchivesResult;
      archives.scanned += r.scanned;
      archives.rewritten += r.rewritten;
      archives.removed += r.removed;
      archives.rows += r.rows;
      archives.unreconciled += r.unreconciled ?? 0;
      if (!r.done && r.cursor === null) throw new Error(`audit: scrubArchives of ${o.table} is not done but returned no cursor: the purge did not complete`);
      if (!r.done) progress("scrubArchives", next, r.cursor);
      next = r.done ? null : r.cursor;
    } while (next !== null);
    return { rows, archives };
  }

  /** The archive objects in R2 (an action). */
  archives(ctx: AsyncCtx, o: { cursor?: string; limit?: number } = {}): Promise<{ objects: ArchiveObject[]; cursor: string | null }> {
    return ctx.runAction(this.component.lib.archives, o) as Promise<{ objects: ArchiveObject[]; cursor: string | null }>;
  }
}

/** Reads one archive object from the bucket (an app action that checks who may read it): its rows. */
export async function readArchive(bucket: Pick<R2BucketLike, "get">, key: string): Promise<AuditEntry[] | null> {
  const obj = await bucket.get(key);
  if (!obj) return null;
  return (await gunzipNdjson(await obj.arrayBuffer())) as AuditEntry[];
}
