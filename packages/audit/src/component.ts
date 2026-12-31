// The audit component (contracts.md "Audit"). Rows are written by app triggers (`auditTriggers`) inside the mutation
// that changed the document, so an audit row exists exactly when the write committed: one row per audited write.
// Old rows leave the shard through a daily cron: batches of `batchSize` are claimed in a mutation, written to R2 as
// gzip NDJSON by an action, and deleted by a mutation once the object is there. A batch is named before it is
// written, so a crash between the R2 write and the delete re-runs the same batch: the object is found and only the
// delete is done. Nothing is lost (rows are deleted only after their object exists) or duplicated (a batch's rows go
// to one key, written at most once).

import {
  componentBuilders,
  cronJobs,
  defineComponent,
  defineSchema,
  defineTable,
  EmberError,
  paginationOptsValidator,
  unsafeRef,
  v,
  type ComponentCtx,
  type GenericId,
  type PaginationResult,
} from "@freecorps/ember-server";
import { encodeJson } from "@freecorps/ember-values";
import { archiveKey, gunzipNdjson, gzipNdjson, type R2BucketLike } from "./archive.ts";
import { REDACTED } from "./diff.ts";
import { isE2eeSystemField, summarizeEnvelopes } from "./e2ee.ts";
import { heldBack, marksEtag, marksKey, readMarks, scrubbedOf, writeMark, type ScrubMarks } from "./marks.ts";
import { afterBudgetFailure, afterSuccess, FANOUT_MAX_PAGE, FANOUT_NO_BAD, FANOUT_PROBE_MS, FANOUT_WATCHDOG_MS, isBudgetError, probed, type PageSize } from "./fanout.ts";

export const DEFAULT_RETAIN_DAYS = 30;
export const DEFAULT_BATCH_SIZE = 1000;
/** Most rows one batch moves (its delete stays well under the shard's write limit, indexes included). */
export const MAX_BATCH_SIZE = 1500;
export const DEFAULT_BUCKET = "EMBER_FILES";
export const SYSTEM_ACTOR = "system";
const DAY = 86_400_000;

const vOp = v.union(v.literal("insert"), v.literal("update"), v.literal("delete"), v.literal("log"));
export type AuditOp = "insert" | "update" | "delete" | "log";

const schema = defineSchema({
  tables: {
    /**
     * One row per audited write (`op` insert/update/delete: `table` and `docId` of the document, `diff` of its audited
     * fields) or app event (`op` "log": `action`, `docId` = the target, `data`). `actor`: the identity subject of the
     * mutation, or "system" (jobs, crons, the dashboard). `operator`: what let them in when they were no member here
     * (`ctx.auth.operator`), as `<claim>=<value>`.
     */
    entries: defineTable({
      table: v.string(),
      docId: v.string(),
      op: vOp,
      actor: v.string(),
      operator: v.optional(v.string()),
      at: v.number(),
      diff: v.optional(v.any()),
      action: v.optional(v.string()),
      data: v.optional(v.any()),
      truncated: v.optional(v.boolean()),
      omitted: v.optional(v.number()),
    })
      .index("by_at", ["at"])
      .index("by_table_doc", ["table", "docId", "at"])
      .index("by_actor", ["actor", "at"]),
    /**
     * Archive batches: `pending` from the claim until its rows are deleted (`ids` are the rows, `key` the R2 object),
     * then `archived` (the archives list of the dashboard; `ids` dropped).
     */
    batches: defineTable({
      key: v.string(),
      state: v.union(v.literal("pending"), v.literal("archived")),
      ids: v.optional(v.array(v.string())),
      count: v.number(),
      firstAt: v.number(),
      lastAt: v.number(),
      cutoff: v.number(),
      at: v.number(),
      bytes: v.optional(v.number()),
      archivedAt: v.optional(v.number()),
    })
      .index("by_state", ["state", "at"])
      .index("by_at", ["at"]),
    /**
     * One row: this shard's purge generation (#207). `redactTable` moves it whenever it changes a row; an archive
     * snapshot read under an older generation is never committed (`commit` refuses it: the rows are read again).
     */
    purges: defineTable({ gen: v.number() }),
    /**
     * `scrubArchives`' lease per archive key (#207): two purges of different tables over one mixed archive take turns,
     * so the second reads what the first wrote (with the conditional `put`, which also covers scrubs from other shards).
     */
    scrubLocks: defineTable({ key: v.string(), owner: v.string(), until: v.number() }).index("by_key", ["key"]),
    /**
     * One row while rows are held back (#261): old rows still with what a scrub took out of the archives, which are not
     * written to R2 until this shard is purged. `at` and `created` (its `_creationTime`) are the place in `by_at` that the
     * archive goes on after: each row up to it is held, or in the pending batch. A purge removes it when it
     * changes a row, and when it ends: every old row is looked at again.
     */
    held: defineTable({ at: v.number(), created: v.number() }),
    /**
     * One row in the cron's shard: the archive fan-out's position and page size (#218, fanout.ts). `kind`/`cursor`:
     * the next page (`cursor` null: the kind's start); `running`: a continuation (or its watchdog) is scheduled;
     * `trying`/`attempt`: the page in flight, recorded before it (DD3); `lap` 2: a run that resumed mid-catalog goes
     * round once more, so every shard is archived by it.
     */
    fanout: defineTable({
      kind: v.string(),
      cursor: v.union(v.string(), v.null()),
      page: v.number(),
      good: v.number(),
      bad: v.number(),
      attempt: v.number(),
      trying: v.boolean(),
      watchdog: v.union(v.string(), v.null()),
      running: v.boolean(),
      lap: v.number(),
      probedAt: v.number(),
      at: v.number(),
    }),
  },
});

export const installConfigValidator = v.object({
  /** Rows older than this many days leave the shard (default 30). */
  retainDays: v.optional(v.number()),
  /** Rows per archive job (default 1000, at most 1500). */
  batchSize: v.optional(v.number()),
  /** Write old rows to R2 before deleting them (default true; false: they are only deleted). */
  archive: v.optional(v.boolean()),
  /** The R2 bucket binding (default the files bucket `EMBER_FILES`). */
  bucket: v.optional(v.string()),
  /** Key prefix (default `audit/<install>`). */
  prefix: v.optional(v.string()),
  /** The cron's shard (default `global:main`). */
  shard: v.optional(v.string()),
  /** Shard kinds whose shards the cron also archives (audit rows live in the shard of each mutation). */
  shardKinds: v.optional(v.array(v.string())),
  /** UTC hour of the daily cron (default 3). */
  hour: v.optional(v.number()),
});

export type AuditInstallConfig = {
  retainDays?: number;
  batchSize?: number;
  archive?: boolean;
  bucket?: string;
  prefix?: string;
  shard?: string;
  shardKinds?: string[];
  hour?: number;
};

type Config = AuditInstallConfig | undefined;
const { query, mutation, action, internalQuery, internalMutation, internalAction } = componentBuilders<typeof schema, Config>();
type ActCtx = ComponentCtx<typeof schema, Config>["action"];
type QCtx = ComponentCtx<typeof schema, Config>["query"];
type MCtx = ComponentCtx<typeof schema, Config>["mutation"];

const actorOf = (ctx: QCtx | MCtx) => ctx.auth.getUserIdentity()?.subject ?? SYSTEM_ACTOR;
const operatorOf = (ctx: MCtx) => {
  const o = ctx.auth.operator;
  return o ? { operator: `${o.claim}=${o.value}` } : {};
};
const prefixOf = (ctx: { component: { name: string; config: Config } }) => (ctx.component.config?.prefix ?? `audit/${ctx.component.name}`).replace(/\/+$/, "");
const retainDaysOf = (c: Config) => Math.max(0, c?.retainDays ?? DEFAULT_RETAIN_DAYS);
const batchSizeOf = (c: Config) => Math.max(1, Math.min(MAX_BATCH_SIZE, Math.floor(c?.batchSize ?? DEFAULT_BATCH_SIZE)));

function bucketOf(ctx: ActCtx): R2BucketLike {
  const name = ctx.component.config?.bucket ?? DEFAULT_BUCKET;
  const b = ctx.env[name] as R2BucketLike | undefined;
  if (!b || typeof b.put !== "function" || typeof b.head !== "function") {
    throw new EmberError("StorageError", `audit: no R2 bucket ${name} (enable files in ember.json, or set config.bucket; archive: false only deletes)`);
  }
  return b;
}

export type AuditEntry = {
  _id: string;
  _creationTime: number;
  table: string;
  docId: string;
  op: AuditOp;
  actor: string;
  operator?: string;
  at: number;
  diff?: Record<string, { from?: unknown; to?: unknown }>;
  action?: string;
  data?: unknown;
  truncated?: boolean;
  omitted?: number;
};

const listArgs = {
  /** Rows of this table (with `docId`: of this document). */
  table: v.optional(v.string()),
  docId: v.optional(v.string()),
  actor: v.optional(v.string()),
  op: v.optional(vOp),
  /** `at` ≥ from (ms). */
  from: v.optional(v.number()),
  /** `at` < to (ms). */
  to: v.optional(v.number()),
  paginationOpts: paginationOptsValidator,
};
type ListArgs = { table?: string; docId?: string; actor?: string; op?: AuditOp; from?: number; to?: number; paginationOpts: { numItems: number; cursor: string | null } };

type Range = { gte(f: "at", v: number): Range; lt(f: "at", v: number): Range };
/** `at` bounds on an index whose last field is `at` (after its equalities). */
function atRange<Q extends object>(q: Q, a: ListArgs): Q {
  let r = q as unknown as Range;
  if (a.from !== undefined) r = r.gte("at", a.from);
  if (a.to !== undefined) r = r.lt("at", a.to);
  return r as unknown as Q;
}

/**
 * Newest first, through one index range: (table, docId) → `by_table_doc`; actor → `by_actor`; table alone →
 * `by_table_doc` (grouped by document, newest first within each); otherwise `by_at`. The other filters run on the rows
 * of that range.
 */
function list(ctx: QCtx, a: ListArgs) {
  const t = ctx.db.query("entries");
  let q;
  let used: "doc" | "actor" | "table" | "at";
  if (a.table !== undefined && a.docId !== undefined) {
    used = "doc";
    q = t.withIndex("by_table_doc", (r) => atRange(r.eq("table", a.table!).eq("docId", a.docId!), a));
  } else if (a.actor !== undefined) {
    used = "actor";
    q = t.withIndex("by_actor", (r) => atRange(r.eq("actor", a.actor!), a));
  } else if (a.table !== undefined) {
    used = "table";
    q = t.withIndex("by_table_doc", (r) => r.eq("table", a.table!));
  } else {
    used = "at";
    q = t.withIndex("by_at", (r) => atRange(r, a));
  }
  let o = q.order("desc");
  // Every filter the index range did not take (each `true` when absent): a filter given is always applied.
  const op = a.op;
  const table = used === "actor" ? a.table : undefined;
  const docId = used !== "doc" ? a.docId : undefined;
  const actor = used !== "actor" ? a.actor : undefined;
  const from = used === "table" ? a.from : undefined;
  const to = used === "table" ? a.to : undefined;
  if (op !== undefined || table !== undefined || docId !== undefined || actor !== undefined || from !== undefined || to !== undefined) {
    o = o.filter((f) =>
      f.and(
        op !== undefined ? f.eq(f.field("op"), op) : true,
        table !== undefined ? f.eq(f.field("table"), table) : true,
        docId !== undefined ? f.eq(f.field("docId"), docId) : true,
        actor !== undefined ? f.eq(f.field("actor"), actor) : true,
        from !== undefined ? f.gte(f.field("at"), from) : true,
        to !== undefined ? f.lt(f.field("at"), to) : true,
      ),
    );
  }
  return o.paginate(a.paginationOpts);
}

const archiveRef = "lib:archive";
/** `config.shardKinds` in order, each once: the fan-out walks kinds by position, so a repeated kind would never end. */
const fanKinds = (ctx: { component: { config: Config } }): string[] => [...new Set(ctx.component.config?.shardKinds ?? [])];
const fanBeginRef = unsafeRef<"mutation">("lib:fanBegin");
const fanStartRef = unsafeRef<"mutation">("lib:fanStart");
const fanEndRef = unsafeRef<"mutation">("lib:fanEnd");
/** A running fan-out writes its row at least every {@link FANOUT_WATCHDOG_MS}; one silent this long has no live continuation. */
const FANOUT_STALE_MS = 60 * 60_000;
const claimRef = unsafeRef<"mutation">("lib:claim");
const rowsRef = unsafeRef<"query">("lib:batchRows");
const holdRef = unsafeRef<"mutation">("lib:hold");
const commitRef = unsafeRef<"mutation">("lib:commit");
const scrubLockRef = unsafeRef<"mutation">("lib:scrubLock");
const scrubUnlockRef = unsafeRef<"mutation">("lib:scrubUnlock");
const pendingRef = unsafeRef<"query">("lib:hasPending");
const hasBatchRef = unsafeRef<"query">("lib:hasBatch");
const batchInfoRef = unsafeRef<"query">("lib:batchInfo");

/** `fresh`: this run named it, so nobody wrote its key yet. */
type Batch = { _id: string; key: string; count: number; firstAt: number; lastAt: number; gen: number; fresh?: boolean };
/** `held`: rows this run left in the shard, since they have what a scrub took out of the archives (#261). */
export type ArchiveRunResult = { batch: string | null; key: string | null; archived: number; deleted: number; more: boolean; skippedPut: boolean; held?: number };
/** Times one run writes a batch again because a purge moved the generation meanwhile, before it gives up for now. */
const ARCHIVE_SNAPSHOT_TRIES = 5;
/** The archive's metadata naming the purge generation its rows were read under. */
const GEN_META = "purgeGen";
/** The etag of the scrub marks its rows were compared with (#261); absent: there were none. */
const MARKS_META = "marks";

/** This shard's purge generation (0 before any purge). */
const purgeGenOf = (ctx: QCtx | MCtx): number => ctx.db.query("purges").first()?.gen ?? 0;

/** The oldest `n` rows before `cutoff`, after those held back (#261). `archive: false` writes none to R2, so none is held. */
function backlog(ctx: QCtx | MCtx, cutoff: number, n: number) {
  const old = () => ctx.db.query("entries");
  const h = ctx.component.config?.archive === false ? null : ctx.db.query("held").first();
  if (!h) return old().withIndex("by_at", (q) => q.lt("at", cutoff)).take(n);
  if (h.at >= cutoff) return [];
  const same = old().withIndex("by_at", (q) => q.eq("at", h.at).gt("_creationTime", h.created)).take(n);
  return same.length < n ? [...same, ...old().withIndex("by_at", (q) => q.gt("at", h.at).lt("at", cutoff)).take(n - same.length)] : same;
}

/**
 * One fan-out page (catalog §9.6): the write-ahead mutation, the listing with the learned size, one scheduling call per
 * listed shard, then the end mutation with the outcome. A failure the end cannot record (the platform's budget ran out
 * for good) is left to the watchdog. Returns the shards scheduled, and the failure it recorded.
 */
async function fanPage(ctx: ActCtx, after: number | undefined): Promise<{ shards: number; failed?: string }> {
  const w = (await ctx.runMutation(fanStartRef, after === undefined ? {} : { after })) as { attempt: number; kind: string; cursor: string | null; page: number } | null;
  if (!w) return { shards: 0 };
  let scheduled = 0;
  let next: string | null;
  let full: boolean;
  try {
    const page: { shards: Array<{ shard: string }>; next: string | null } = await ctx.shards.list(w.kind, { cursor: w.cursor, limit: w.page });
    full = page.shards.length >= w.page;
    for (const s of page.shards) {
      if (s.shard === ctx.shard) continue;
      await ctx.onShard(s.shard).scheduler.runAfter(0, archiveRef, {});
      scheduled++;
    }
    next = page.next;
  } catch (e) {
    // Recorded, the failure is handled (the next page, or the next daily run); unrecorded (the platform's budget ran
    // out for good), it is rethrown and the watchdog finds the attempt open (§9.6 step 1).
    try {
      await ctx.runMutation(fanEndRef, { attempt: w.attempt, outcome: isBudgetError(e) ? "budget" : "other" });
    } catch {
      throw e;
    }
    return { shards: scheduled, failed: String((e as Error)?.message ?? e).slice(0, 300) };
  }
  await ctx.runMutation(fanEndRef, { attempt: w.attempt, outcome: "ok", next, full });
  return { shards: scheduled };
}

/**
 * One batch: claim (or resume) → write the object unless it is already there → delete its rows.
 *
 * #207: a purge (`redactTable`, then `scrubArchives`) can run between the read of the rows and the `put`: the purge's
 * scrub finds no object yet, and the `put` would then publish the rows as they were before it. So the object names
 * the purge generation its rows were read under, and `commit` deletes the rows only under that same generation;
 * otherwise the rows (redacted now) are read again and written over the same key. An object found by a resumed run is
 * kept only when it names the current generation.
 *
 * #261: rows that still have what a scrub took out of the archives (marks.ts) are held back: they leave the batch and
 * stay in the shard. The marks are read before the rows are written, and their etag again after. A scrub writes its mark
 * before it lists the archives, so of a mark that this run did not see, either the scrub finds this object or the second
 * read finds the mark, and the object is written again without those rows before anything is deleted.
 */
async function archiveOnce(ctx: ActCtx): Promise<ArchiveRunResult> {
  const cfg = ctx.component.config;
  const cutoff = ctx.now - retainDaysOf(cfg) * DAY;
  const batch = (await ctx.runMutation(claimRef, { cutoff, limit: batchSizeOf(cfg) })) as Batch | null;
  if (!batch) return { batch: null, key: null, archived: 0, deleted: 0, more: false, skippedPut: false };
  if (cfg?.archive === false) {
    const r = (await ctx.runMutation(commitRef, { id: batch._id, bytes: 0 })) as { deleted: number; more: boolean };
    return { batch: batch._id, key: null, archived: 0, deleted: r.deleted, more: r.more, skippedPut: false };
  }
  const bucket = bucketOf(ctx);
  const marksAt = marksKey(prefixOf(ctx));
  let marks: ScrubMarks = await readMarks(bucket, marksAt);
  let prev = batch.fresh ? null : await bucket.head(batch.key);
  if (prev && prev.customMetadata?.[GEN_META] === String(batch.gen) && (prev.customMetadata[MARKS_META] ?? null) === marks.etag) {
    // A run before this one wrote the object (under the current purge generation) and stopped before the delete:
    // only the delete is left.
    const count = prev.customMetadata?.count !== undefined ? Number(prev.customMetadata.count) : batch.count;
    const r = (await ctx.runMutation(commitRef, { id: batch._id, bytes: prev.size, count, gen: batch.gen })) as { deleted: number; more: boolean; stale?: boolean };
    if (!r.stale) return { batch: batch._id, key: batch.key, archived: count, deleted: r.deleted, more: r.more, skippedPut: true };
  }
  let writtenEtag: string | undefined;
  /**
   * Never an unguarded `delete` (another action may have committed this key meanwhile): if the batch is still pending and
   * we wrote a snapshot that may not stay, atomically wipe ONLY our own etag to an empty placeholder (`purgeGen: -1`), so
   * no pre-purge plaintext stays in R2 while any concurrent commit is preserved.
   */
  const wipe = async () => {
    if (writtenEtag === undefined || (await ctx.runQuery(rowsRef, { id: batch._id })) === null) return;
    await bucket
      .put(batch.key, await gzipNdjson([]), {
        httpMetadata: { contentType: "application/x-ndjson", contentEncoding: "gzip" },
        customMetadata: { count: "0", firstAt: String(batch.firstAt), lastAt: String(batch.lastAt), batch: batch._id, shard: ctx.shard, [GEN_META]: "-1" },
        onlyIf: { etagMatches: writtenEtag },
      })
      .catch(() => {});
  };
  let held = 0;
  const started = Date.now();
  for (let attempt = 0; attempt < ARCHIVE_SNAPSHOT_TRIES; attempt++) {
    if (attempt > 0) {
      marks = await readMarks(bucket, marksAt);
      prev = await bucket.head(batch.key);
    }
    const read = (await ctx.runQuery(rowsRef, { id: batch._id })) as { rows: AuditEntry[]; gen: number; ids: number } | null;
    if (read === null) {
      // Another run (the cron's job and the dashboard's "archive now", or a job recovered while the first one was
      // still alive) archived this batch between our `head` and now: its object is written and its rows are gone.
      // Writing now would replace that object with an empty one.
      return { batch: batch._id, key: batch.key, archived: 0, deleted: 0, more: false, skippedPut: true };
    }
    const { gen } = read;
    const back = read.rows.filter((r) => heldBack(r, marks, redactDiff));
    if (back.length) {
      // A purge since the read (they may be clean now), or another run of this batch: read again.
      if (!(await ctx.runMutation(holdRef, { id: batch._id, ids: back.map((r) => r._id), gen }))) continue;
      held += back.length;
      for (const t of new Set(back.map((r) => r.table)))
        console.warn(`audit: ${ctx.shard} holds back ${back.filter((r) => r.table === t).length} old row(s) of ${t} (${scrubbedOf(marks, t)}): the archives were scrubbed of that. They stay in its log until this shard gets the same purge of ${t} (mode and fields), also if it was purged before`);
    }
    const rows = back.length ? read.rows.filter((r) => !back.includes(r)) : read.rows;
    /** The batch's rows left; with none (all held back) a tombstone takes the key, so no slower run can write them there. */
    const ids = read.ids - back.length;
    const prevGen = prev?.customMetadata?.[GEN_META] !== undefined ? Number(prev.customMetadata[GEN_META]) : undefined;
    if (prev && prevGen !== undefined && prevGen > gen) continue;
    const body = await gzipNdjson(rows);
    // A run past its publication window publishes nothing (#207): a removed archive's tombstone outlives that window
    // (`TOMBSTONE_MS`), so no run that read its rows before the removal can create the key again once it is gone.
    if (Date.now() - started > ARCHIVE_PUBLISH_MS) throw new EmberError("StorageError", "audit: this archive run took too long to write its batch; it stays pending and the next run archives it");
    // Fence against a concurrent action committing a newer snapshot between our `head` and `put` (CWE-362): only
    // overwrite the exact object we observed, or create when absent.
    const put = (await bucket.put(batch.key, body, {
      httpMetadata: { contentType: "application/x-ndjson", contentEncoding: "gzip" },
      customMetadata: { count: String(rows.length), firstAt: String(batch.firstAt), lastAt: String(batch.lastAt), batch: batch._id, shard: ctx.shard, [GEN_META]: String(gen), ...(marks.etag !== null ? { [MARKS_META]: marks.etag } : {}), ...(ids ? {} : { [REMOVING_META]: "1", [REMOVED_AT_META]: String(ctx.now) }) },
      onlyIf: prev?.etag !== undefined ? { etagMatches: prev.etag } : { etagDoesNotMatch: "*" },
    })) as { etag?: string } | null;
    // Another writer created or updated the object since our `head`: re-check before writing.
    if (put === null) continue;
    writtenEtag = put?.etag;
    // `put` resolved: the object is written (R2 writes are atomic and strongly consistent). A scrub that began since the
    // marks were read may have gone by before it was: compare with its mark, and write again (#261).
    let unread: unknown;
    const now = await marksEtag(bucket, marksAt).catch((e: unknown) => void (unread = e));
    const r = (await ctx.runMutation(commitRef, { id: batch._id, bytes: body.byteLength, count: rows.length, gen, ids: now === marks.etag ? ids : -1 })) as { deleted: number; more: boolean; stale?: boolean; gone?: boolean };
    if (r.gone) {
      // The batch no longer exists (archived by another run, then its archive removed by a delete purge) and yet our
      // `put` landed: a removal leaves a tombstone, so this needs the key gone for good meanwhile (#207). What we wrote
      // is turned into a tombstone again, only if it is still ours; a failure is this run's error, never a success.
      await dropOwnWrite(bucket, batch, ctx.shard, writtenEtag, ctx.now);
      return { batch: batch._id, key: batch.key, archived: 0, deleted: 0, more: false, skippedPut: true };
    }
    if (r.stale && unread) {
      await wipe();
      throw unread;
    }
    // A purge ran since the read, or a scrub: what was just written may hold rows as they were before it. Read them again.
    if (r.stale) continue;
    return { batch: batch._id, key: ids ? batch.key : null, archived: rows.length, deleted: r.deleted, more: r.more, skippedPut: false, ...(held ? { held } : {}) };
  }
  // Purges kept moving the generation: the batch stays pending (the next run writes it again before any delete).
  await wipe();
  throw new EmberError("StorageError", "audit: purges kept running while this batch was archived; it stays pending and the next run archives it");
}

/**
 * Turns what this run wrote under a batch's key whose batch is gone into a tombstone: rewritten empty only over our
 * own etag (the fence: never another writer's object). A write that lost (someone changed the key since) leaves it
 * to them; a failure throws (the caller never reports success over it).
 */
async function dropOwnWrite(bucket: R2BucketLike, batch: Batch, shard: string, etag: string | undefined, now: number): Promise<void> {
  if (etag === undefined) throw new EmberError("StorageError", `audit: the archive ${batch.key} of a removed batch was written without an etag; run the purge again`);
  await bucket.put(batch.key, await gzipNdjson([]), {
    httpMetadata: { contentType: "application/x-ndjson", contentEncoding: "gzip" },
    customMetadata: { count: "0", firstAt: String(batch.firstAt), lastAt: String(batch.lastAt), batch: batch._id, shard, [GEN_META]: "-1", [REMOVING_META]: "1", [REMOVED_AT_META]: String(now) },
    onlyIf: { etagMatches: etag },
  });
}

/**
 * The shard holding batch `batch` (an archive written before #207 does not name it): this one, the cron's
 * (`config.shard`), then every shard of `config.shardKinds`, the shards the cron archives. Undefined when none has it.
 */
async function findOrigin(ctx: ActCtx, batch: string): Promise<string | undefined> {
  const has = async (shard: string) => (await (shard === ctx.shard ? ctx : ctx.onShard(shard)).runQuery(hasBatchRef, { batch })) as boolean;
  const tried = new Set<string>();
  for (const shard of [ctx.shard, ctx.component.config?.shard ?? "global:main"]) {
    if (tried.has(shard)) continue;
    tried.add(shard);
    if (await has(shard)) return shard;
  }
  for (const kind of ctx.component.config?.shardKinds ?? []) {
    let cursor: string | null = null;
    do {
      const page: { shards: Array<{ shard: string }>; next: string | null } = await ctx.shards.list(kind, { cursor, limit: 1000 });
      for (const s of page.shards) {
        if (tried.has(s.shard)) continue;
        tried.add(s.shard);
        if (await has(s.shard)) return s.shard;
      }
      cursor = page.next;
    } while (cursor);
  }
  return undefined;
}

/** How `redactTable` / `scrubArchives` purge a table's history: redact its fields in place, or delete its rows. */
export type PurgeMode = "redact" | "delete";
const vPurgeMode = v.union(v.literal("redact"), v.literal("delete"));
export type RedactTableResult = { processed: number; redacted: number; deleted: number; cursor: string | null; done: boolean };
/**
 * `unreconciled`: archives this page changed whose batch row it could not update (an archive written before #207 that
 * names no shard, its batch in none of the cron's shards, `config.shardKinds`): their dashboard rows stay stale.
 * `marked`: this page (a scrub's first) marked the table (#261); a release before the marks never says it.
 */
export type ScrubArchivesResult = { scanned: number; rewritten: number; removed: number; rows: number; unreconciled: number; cursor: string | null; done: boolean; marked?: true };

/**
 * A row's `diff` with `fields`, every blind index (`_bi_*`) and `_e2ee` past values gone: `fields` and `_bi_*` become
 * `"[redacted]"` (their `from` / `to` kept as keys), every envelope (an `_e2ee`, or nested in a value) its summary.
 * Null when nothing changed.
 */
function redactDiff(diff: unknown, fields: ReadonlySet<string>): Record<string, unknown> | null {
  if (typeof diff !== "object" || diff === null || Array.isArray(diff)) return null;
  const out: Record<string, unknown> = {};
  let changed = false;
  for (const [k, change] of Object.entries(diff as Record<string, unknown>)) {
    let next: unknown = change;
    if ((fields.has(k) || (isE2eeSystemField(k) && k !== "_e2ee")) && typeof change === "object" && change !== null) {
      const c = change as { from?: unknown; to?: unknown };
      next = { ...(Object.hasOwn(c, "from") ? { from: REDACTED } : {}), ...(Object.hasOwn(c, "to") ? { to: REDACTED } : {}) };
    } else next = summarizeEnvelopes(change);
    if (encodeJson(next) !== encodeJson(change)) changed = true;
    out[k] = next;
  }
  return changed ? out : null;
}

/** What an archived row becomes under a purge of `table`: the same row, a redacted one, or null (deleted). */
function purgeRow(row: AuditEntry, table: string, mode: PurgeMode, fields: ReadonlySet<string>): { row: AuditEntry | null; changed: boolean } {
  if (row.table !== table) return { row, changed: false };
  if (mode === "delete") return { row: null, changed: true };
  const diff = redactDiff(row.diff, fields);
  return diff ? { row: { ...row, diff: diff as NonNullable<AuditEntry["diff"]> }, changed: true } : { row, changed: false };
}

const archiveScrubbedRef = unsafeRef<"mutation">("lib:archiveScrubbed");
/** `scrubArchives`' cursor: the last key it listed (`startAfter`). */
const AFTER = "after:";
/** An archive's scrub lease: how long it holds, how often and how many times a scrub asks again while it is taken. */
const SCRUB_LEASE_MS = 60_000;
const SCRUB_LEASE_WAIT_MS = 50;
const SCRUB_LEASE_TRIES = 40;
/** Times a scrub reads an archive again after its conditional `put` lost to another writer. */
const SCRUB_PUT_TRIES = 5;
/**
 * A removed archive is a tombstone (#207): emptied (no row left) and marked (`removing`, `removedAt`), never deleted
 * at once. A run that read its rows before the removal (and was about to publish them) then finds the key taken (its
 * create-only or etag-matched `put` loses), also when it stops right after: nothing to recover. A later scrub deletes
 * a tombstone older than `TOMBSTONE_MS`, far past any run's publication window (`ARCHIVE_PUBLISH_MS`).
 */
const REMOVING_META = "removing";
/** An archive whose batch row a scrub could not find (it names no shard, and none of the cron's holds its batch). */
const UNRECONCILED_META = "unreconciled";
const REMOVED_AT_META = "removedAt";
const TOMBSTONE_MS = DAY;
/** How long after it starts an archive run may still write its batch's object (it fails after: the next run does). */
const ARCHIVE_PUBLISH_MS = 10 * 60_000;
/** Whether an archive object is a removed archive's tombstone. */
export const isArchiveTombstone = (meta: Record<string, string> | undefined): boolean => meta?.[REMOVING_META] === "1";
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type ScrubOne = { changed: number; rewritten: boolean; removed: boolean; unreconciled?: boolean };

/**
 * One archive under its lease: read, purge `table`'s rows, write back only over the version read (`etagMatches`). A
 * write that loses (another scrub from another shard, a re-archived batch) reads again.
 *
 * The batch row (in the shard that archived it) never ends behind its object for good (CodeRabbit, #207): a rewrite
 * updates it BEFORE the R2 write (a failed update leaves the object as it was, so the next purge lists it again and
 * repairs both; a row ahead of its object is caught up the same way). A removal first empties the archive with the
 * fence (marked `removing`), then removes the row, then the object: a fence that loses removes nothing (the archive
 * that won keeps its row), and a removal stopped after the fence is finished by the next purge (the marked empty
 * archive is listed again).
 */
async function scrubOne(ctx: ActCtx, bucket: R2BucketLike, key: string, table: string, mode: PurgeMode, fields: ReadonlySet<string>): Promise<ScrubOne> {
  let synced = false;
  let unreconciled = false;
  for (let attempt = 0; attempt < SCRUB_PUT_TRIES; attempt++) {
    const obj = await bucket.get(key);
    if (!obj) return { changed: 0, rewritten: false, removed: false };
    const meta = obj.customMetadata ?? (await bucket.head(key))?.customMetadata ?? {};
    const raw = await obj.arrayBuffer();
    const before = (await gunzipNdjson(raw)) as AuditEntry[];
    // The shard that archived it (its batch row): named in the metadata since #207; an archive written before has
    // only its batch id, found among the install's shards (CodeRabbit, #207) and written into what we write back.
    let origin: Promise<string | undefined> | undefined;
    const originOf = () => (origin ??= meta.shard ? Promise.resolve(meta.shard) : meta.batch ? findOrigin(ctx, meta.batch) : Promise.resolve(undefined));
    // What we write back names the shard found; one not found leaves the archive marked `unreconciled` (CodeRabbit,
    // #207), so every later scrub tries its batch row again (and reports it) until one finds it.
    const withOrigin = async (m: Record<string, string>): Promise<Record<string, string>> => {
      const o = await originOf();
      const { [UNRECONCILED_META]: _mark, ...rest } = m;
      if (o) return rest.shard ? rest : { ...rest, shard: o };
      return meta.batch ? { ...rest, [UNRECONCILED_META]: "1" } : rest;
    };
    /** The batch row updated in its shard; false when no shard holds its batch (reported, never taken as this one's). */
    const sync = async (count: number, bytes: number, removed: boolean): Promise<boolean> => {
      if (!meta.batch) return true;
      const o = await originOf();
      if (!o) {
        unreconciled = true;
        return false;
      }
      await (o === ctx.shard ? ctx : ctx.onShard(o)).runMutation(archiveScrubbedRef, { batch: meta.batch, count, bytes, removed });
      synced = true;
      return true;
    };
    /**
     * The one rule every path that leaves an archive ends on (#207, the scrubs' races on its batch row): the row brought
     * to the archive's CURRENT version. Head it, write the row from that version (its `count`, its size; a tombstone:
     * removed), head it again, and repeat while another writer moved it in between (bounded). Each writer settles after
     * its own write, so whoever wrote the archive last settles last: the row ends describing the live object, whatever
     * the interleaving. False when no shard holds the batch (reported).
     */
    const settle = async (): Promise<boolean> => {
      if (!meta.batch) return true;
      for (let i = 0; i < SCRUB_PUT_TRIES; i++) {
        const h = await bucket.head(key);
        if (!h) return true;
        const m = h.customMetadata ?? {};
        if (!(isArchiveTombstone(m) ? await sync(0, 0, true) : await sync(Number(m.count ?? 0), h.size, false))) return false;
        if ((await bucket.head(key))?.etag === h.etag) return true;
      }
      throw new EmberError("StorageError", `audit: archive ${key} kept changing while its batch row was updated; run the purge again`);
    };
    /** The archive's metadata rewritten over the version read (its bytes unchanged): the marker cleared, the shard named. */
    /** Null when the archive changed since the read (the conditional write lost): the caller reads it again. */
    const clearMark = () => withOrigin(meta).then((m) => bucket.put(key, new Uint8Array(raw), { httpMetadata: { contentType: "application/x-ndjson", contentEncoding: "gzip" }, customMetadata: m, ...(obj.etag !== undefined ? { onlyIf: { etagMatches: obj.etag } } : {}) }));
    const marked = meta[UNRECONCILED_META] === "1";
    let changed = 0;
    const after: AuditEntry[] = [];
    for (const r of before) {
      const x = purgeRow(r, table, mode, fields);
      if (x.changed) changed++;
      if (x.row) after.push(x.row);
    }
    // A tombstone (an archive a removal emptied and marked, #207): its batch row removed again (idempotent: the removal
    // may have stopped before it), and, once older than `TOMBSTONE_MS`, the object deleted. The marker is only on the
    // empty object a removal wrote: any later write (an archive run's snapshot) has its own metadata.
    const tombstone = !before.length && isArchiveTombstone(meta);
    // An archive that names no shard, about to have its batch row touched (it changes, or it is marked or a tombstone):
    // its shard is found and written on it FIRST (its bytes unchanged, over the version read), and the archive read
    // again (CodeRabbit, #207). Whatever stops this scrub after that, the archive names its shard, so every later visit
    // compares its batch row with it and settles it (below); the row of a removed archive could not be found again.
    if (!meta.shard && meta.batch && (changed || marked || tombstone) && (await originOf())) {
      await bucket.put(key, new Uint8Array(raw), { httpMetadata: { contentType: "application/x-ndjson", contentEncoding: "gzip" }, customMetadata: await withOrigin(meta), ...(obj.etag !== undefined ? { onlyIf: { etagMatches: obj.etag } } : {}) });
      continue;
    }
    if (tombstone) {
      // A tombstone whose shard could not be found: kept and reported until a scrub finds it.
      if (!meta.shard && meta.batch) {
        unreconciled = true;
        return { changed: 0, rewritten: false, removed: false, unreconciled: true };
      }
      // Never deleted before its batch row is: an unreconciled tombstone stays (and is reported) until a scrub finds it.
      if (!(await sync(0, 0, true))) return { changed: 0, rewritten: false, removed: false, unreconciled: true };
      const at = Number(meta[REMOVED_AT_META]);
      if (bucket.delete && Number.isFinite(at) && ctx.now - at > TOMBSTONE_MS) await bucket.delete(key);
      return { changed: 0, rewritten: false, removed: false };
    }
    if (!changed) {
      // A write of ours lost and the winner left nothing to purge: the row follows the object as it is now.
      if (synced) await settle();
      // An archive whose batch row an earlier scrub could not find (`unreconciled`): tried again, reported until found.
      else if (marked) {
        if (!(await settle())) return { changed: 0, rewritten: false, removed: false, unreconciled: true };
        // The mark cleared only over the version read; another scrub changed it meanwhile: read it again.
        if ((await clearMark()) === null) continue;
      }
      // Any other archive this scrub visits: its batch row is compared with the object (one read in the shard that
      // archived it) and settled when they differ (CodeRabbit, #207). A scrub that stopped between its R2 write and
      // its settle, or a settle another scrub overwrote meanwhile, is repaired by the next pass, no marker needed.
      // Best effort (CodeRabbit, #207): this archive needs no purge, so its shard being out of reach never stops the scrub
      // of the next ones; the check is reported (`unreconciled`) and done again by the next scrub.
      else if (meta.batch && meta.shard) {
        try {
          const row = (await (meta.shard === ctx.shard ? ctx : ctx.onShard(meta.shard)).runQuery(batchInfoRef, { batch: meta.batch })) as { count: number; bytes?: number } | null;
          if (row && (row.count !== before.length || row.bytes !== raw.byteLength)) await settle();
        } catch (e) {
          console.error(`audit: the batch row of archive ${key} (shard ${meta.shard}) could not be checked; the next scrub checks it again`, e);
          return { changed: 0, rewritten: false, removed: false, unreconciled: true };
        }
      }
      return { changed: 0, rewritten: false, removed: false };
    }
    const removed = !after.length && !!bucket.delete;
    if (removed) {
      // The tombstone, written only over the version read (`etagMatches`): a concurrent rewrite that wins keeps its
      // archive, and its batch row with it (the row is removed only once the tombstone holds, CodeRabbit #207). It is
      // never deleted now: see `REMOVING_META` (a run about to publish the rows it read before cannot recreate the key).
      const tomb = await bucket.put(key, await gzipNdjson([]), {
        httpMetadata: { contentType: "application/x-ndjson", contentEncoding: "gzip" },
        customMetadata: await withOrigin({ ...meta, count: "0", [REMOVING_META]: "1", [REMOVED_AT_META]: String(ctx.now) }),
        ...(obj.etag !== undefined ? { onlyIf: { etagMatches: obj.etag } } : {}),
      });
      if (tomb === null) continue;
      // Emptied (no plaintext left) and marked: if this update fails, the next purge lists the tombstone and does it.
      await settle();
    } else {
      const body = await gzipNdjson(after);
      await sync(after.length, body.byteLength, false);
      const put = await bucket.put(key, body, {
        httpMetadata: { contentType: "application/x-ndjson", contentEncoding: "gzip" },
        customMetadata: await withOrigin({ ...meta, count: String(after.length) }),
        ...(obj.etag !== undefined ? { onlyIf: { etagMatches: obj.etag } } : {}),
      });
      // R2 resolves a conditional put that lost to `null`: someone wrote this archive since the read. Read it again.
      if (put === null) continue;
      // The row was written before the archive (a failure between them leaves the archive to the next run); it is
      // settled now against what the archive is after our write and whatever wrote it since.
      await settle();
    }
    return { changed, rewritten: !removed, removed, ...(unreconciled ? { unreconciled } : {}) };
  }
  throw new EmberError("StorageError", `audit: archive ${key} kept changing while it was scrubbed; run the purge again`);
}

export const functions = {
  lib: {
    /** One audited write (what `auditTriggers` calls, in the caller's transaction). The actor is the caller's identity. */
    record: mutation({
      args: { table: v.string(), docId: v.string(), op: v.union(v.literal("insert"), v.literal("update"), v.literal("delete")), diff: v.any(), truncated: v.optional(v.boolean()), omitted: v.optional(v.number()) },
      handler: (ctx, a): string =>
        ctx.db.insert("entries", {
          table: a.table,
          docId: a.docId,
          op: a.op,
          actor: actorOf(ctx),
          ...operatorOf(ctx),
          at: ctx.now,
          diff: a.diff,
          ...(a.truncated ? { truncated: true } : {}),
          ...(a.omitted ? { omitted: a.omitted } : {}),
        }),
    }),
    /** An app-level event (`audit.log(ctx, { action, target, data })`). `actor` defaults to the caller's identity. */
    log: mutation({
      args: { action: v.string(), target: v.optional(v.string()), data: v.optional(v.any()), actor: v.optional(v.string()) },
      handler: (ctx, a): string =>
        ctx.db.insert("entries", {
          table: "",
          docId: a.target ?? "",
          op: "log",
          actor: a.actor ?? actorOf(ctx),
          ...operatorOf(ctx),
          at: ctx.now,
          action: a.action,
          ...(a.data !== undefined ? { data: a.data } : {}),
        }),
    }),
    /** Rows in this shard, newest first, paginated; filters by table/document, actor, op and time. */
    list: query({ args: listArgs, handler: (ctx, a): PaginationResult<AuditEntry> => list(ctx, a as ListArgs) as unknown as PaginationResult<AuditEntry> }),
    /** One row (the dashboard's detail). */
    get: query({
      args: { id: v.string() },
      handler: (ctx, a): AuditEntry | null => {
        const id = ctx.db.normalizeId("entries", a.id);
        return id ? (ctx.db.get(id) as AuditEntry | null) : null;
      },
    }),
    /** The archive objects in R2 (this install's prefix), a page at a time. */
    archives: action({
      args: { cursor: v.optional(v.string()), limit: v.optional(v.number()) },
      handler: async (ctx, a) => {
        const page = await bucketOf(ctx).list({ prefix: `${prefixOf(ctx)}/`, limit: Math.max(1, Math.min(1000, Math.floor(a.limit ?? 100))), include: ["customMetadata"], ...(a.cursor ? { cursor: a.cursor } : {}) });
        return {
          // A removed archive's tombstone (#207) is no archive: left out.
          objects: page.objects.filter((o) => !isArchiveTombstone(o.customMetadata)).map((o) => ({ key: o.key, size: o.size, uploaded: o.uploaded.getTime(), count: Number(o.customMetadata?.count ?? 0), firstAt: Number(o.customMetadata?.firstAt ?? 0), lastAt: Number(o.customMetadata?.lastAt ?? 0) })),
          cursor: page.truncated ? (page.cursor ?? null) : null,
        };
      },
    }),
    /**
     * The cron, its continuations and the fan-out's pages. `{}`: archives one batch of rows older than `retainDays` in
     * this shard; the delete schedules the next batch while old rows remain. `fanOut` (the cron's own run): this shard
     * first, then starts (or resumes) the fan-out over `config.shardKinds`. `page`: one fan-out page (catalog §9.6):
     * recorded before it is listed, its shards' archives scheduled, its outcome recorded after (fanout.ts). `after`: the
     * attempt the continuation follows, so a continuation that runs again (an unsettled job's lease) starts no page.
     */
    archive: internalAction({
      args: { fanOut: v.optional(v.boolean()), page: v.optional(v.boolean()), after: v.optional(v.number()) },
      handler: async (ctx, a): Promise<(ArchiveRunResult & { shards: number }) | { shards: number; failed?: string }> => {
        if (a.page) return fanPage(ctx, a.after);
        const own = await archiveOnce(ctx);
        if (a.fanOut && ctx.component.config?.shardKinds?.length) await ctx.runMutation(fanBeginRef, {});
        return { ...own, shards: 0 };
      },
    }),
    /** The daily run's start of the fan-out: resumes an interrupted one (going round once more), else from the start. */
    fanBegin: internalMutation({
      args: {},
      handler: (ctx) => {
        const kinds = fanKinds(ctx);
        if (!kinds.length) return null;
        const row = ctx.db.query("fanout").first();
        if (!row) {
          ctx.db.insert("fanout", { kind: kinds[0]!, cursor: null, page: FANOUT_MAX_PAGE, good: 0, bad: FANOUT_NO_BAD, attempt: 0, trying: false, watchdog: null, running: true, lap: 1, probedAt: ctx.now, at: ctx.now });
          ctx.scheduler.runAfter(0, archiveRef, { page: true, after: 0 });
          return "started";
        }
        // A live run (its continuation or watchdog is scheduled) is left alone: one chain per install.
        if (row.running && ctx.now - row.at < FANOUT_STALE_MS) return "running";
        const known = kinds.includes(row.kind);
        const atStart = known && row.kind === kinds[0] && row.cursor === null;
        // The weekly probe (EE16): `probedAt` moves only on the run that doubles `bad`.
        const probe = ctx.now - row.probedAt >= FANOUT_PROBE_MS;
        const size: PageSize = probe ? probed(row) : row;
        ctx.db.patch(row._id, {
          ...(known ? {} : { kind: kinds[0]!, cursor: null }),
          page: size.page,
          good: size.good,
          bad: size.bad,
          ...(probe ? { probedAt: ctx.now } : {}),
          running: true,
          lap: known && !atStart ? 2 : 1,
          at: ctx.now,
        });
        ctx.scheduler.runAfter(0, archiveRef, { page: true, after: row.attempt });
        return known && !atStart ? "resumed" : "started";
      },
    }),
    /** The fan-out's row (tests, operators): position, page size and the attempt in flight; null before the first run. */
    fanState: internalQuery({
      args: {},
      handler: (ctx) => {
        const row = ctx.db.query("fanout").first();
        if (!row) return null;
        const { _id, _creationTime, watchdog, ...rest } = row;
        void _id;
        void _creationTime;
        return { ...rest, watchdog: watchdog !== null };
      },
    }),
    /**
     * A page's write-ahead (§9.6 step 1): an attempt found open counts as a budget failure, then this attempt is
     * recorded and its watchdog continuation scheduled, so nothing after needs an RPC for the run to go on. `after`
     * (absent on a continuation scheduled before it existed): the attempt the continuation follows; once another attempt
     * started, the continuation is stale and starts nothing. A job whose page ended but whose settle the platform's cap
     * refused runs again when its lease ends (R18): it must neither take the page in flight for a failure nor start a
     * second chain.
     */
    fanStart: internalMutation({
      args: { after: v.optional(v.number()) },
      handler: (ctx, a) => {
        const row = ctx.db.query("fanout").first();
        if (!row?.running) return null;
        if (a.after !== undefined && a.after !== row.attempt) return null;
        if (row.watchdog) ctx.scheduler.cancel(row.watchdog);
        // A page of 1 that ran out is a real outage (§9.6): the kind waits for the next daily run.
        if (row.trying && row.page <= 1) {
          ctx.db.patch(row._id, { ...afterBudgetFailure(row), trying: false, watchdog: null, running: false, at: ctx.now });
          return null;
        }
        const size: PageSize = row.trying ? afterBudgetFailure(row) : row;
        const attempt = row.attempt + 1;
        const watchdog = ctx.scheduler.runAfter(FANOUT_WATCHDOG_MS, archiveRef, { page: true, after: attempt });
        ctx.db.patch(row._id, { page: size.page, good: size.good, bad: size.bad, trying: true, attempt, watchdog, at: ctx.now });
        return { attempt, kind: row.kind, cursor: row.cursor, page: size.page };
      },
    }),
    /**
     * A page's end (§9.6 steps 2-4), a no-op unless `attempt` is still the row's (a watchdog that took over makes a late
     * end change nothing). `ok`: the cursor advances (the next kind, or the run ends) and the next page may grow;
     * `budget`: the page shrinks and the next one runs at once; `other`: cursor and size kept, the kind waits for the
     * next daily run.
     */
    fanEnd: internalMutation({
      args: { attempt: v.number(), outcome: v.union(v.literal("ok"), v.literal("budget"), v.literal("other")), next: v.optional(v.union(v.string(), v.null())), full: v.optional(v.boolean()) },
      handler: (ctx, a) => {
        const row = ctx.db.query("fanout").first();
        if (!row || row.attempt !== a.attempt || !row.trying) return false;
        if (row.watchdog) ctx.scheduler.cancel(row.watchdog);
        const base = { trying: false, watchdog: null, at: ctx.now };
        if (a.outcome === "other") {
          ctx.db.patch(row._id, { ...base, running: false });
          return true;
        }
        // Only a full page proves its size fits: a kind's short last page keeps the size (else it would grow on no evidence).
        const size: PageSize = a.outcome === "budget" ? afterBudgetFailure(row) : a.full ? afterSuccess(row) : row;
        let pos: { kind: string; cursor: string | null; lap: number } = { kind: row.kind, cursor: row.cursor, lap: row.lap };
        if (a.outcome === "ok") {
          const kinds = fanKinds(ctx);
          const i = kinds.indexOf(row.kind);
          // A kind the config no longer lists (a deploy mid-run): this run starts over from the first kind, once round.
          if (i < 0) pos = { kind: kinds[0] ?? row.kind, cursor: null, lap: 1 };
          else if (a.next) pos = { ...pos, cursor: a.next };
          else if (i >= 0 && i + 1 < kinds.length) pos = { ...pos, kind: kinds[i + 1]!, cursor: null };
          else pos = { kind: kinds[0] ?? row.kind, cursor: null, lap: row.lap - 1 };
        }
        // A page of 1 that ran out waits for the next daily run (§9.6), as an outage does.
        const running = pos.lap > 0 && !(a.outcome === "budget" && row.page <= 1);
        ctx.db.patch(row._id, { ...base, page: size.page, good: size.good, bad: size.bad, kind: pos.kind, cursor: pos.cursor, lap: Math.max(1, pos.lap), running });
        if (running) ctx.scheduler.runAfter(0, archiveRef, { page: true, after: row.attempt });
        return true;
      },
    }),
    /** Names the next batch (or returns the pending one: a run that stopped resumes it). */
    claim: internalMutation({
      args: { cutoff: v.number(), limit: v.number() },
      handler: (ctx, a) => {
        const gen = purgeGenOf(ctx);
        const pending = ctx.db.query("batches").withIndex("by_state", (q) => q.eq("state", "pending")).first();
        if (pending) return { _id: pending._id, key: pending.key, count: pending.count, firstAt: pending.firstAt, lastAt: pending.lastAt, gen };
        const rows = backlog(ctx, a.cutoff, a.limit);
        if (!rows.length) return null;
        const first = rows[0]!;
        const last = rows[rows.length - 1]!;
        const name = `${first.at}-${Math.floor(ctx.random() * 0xffffffff).toString(16).padStart(8, "0")}`;
        const key = archiveKey(prefixOf(ctx), first.at, name);
        const id = ctx.db.insert("batches", { key, state: "pending", ids: rows.map((r) => r._id), count: rows.length, firstAt: first.at, lastAt: last.at, cutoff: a.cutoff, at: ctx.now });
        return { _id: id, key, count: rows.length, firstAt: first.at, lastAt: last.at, gen, fresh: true };
      },
    }),
    /**
     * Takes rows out of a pending batch and leaves them in the shard (#261), and moves the archive's position past them,
     * so that they stop no later row. False when they were read under another purge generation, or the batch is done.
     */
    hold: internalMutation({
      args: { id: v.id("batches"), ids: v.array(v.string()), gen: v.number() },
      handler: (ctx, a): boolean => {
        const b = ctx.db.get(a.id);
        if (!b || b.state !== "pending" || a.gen !== purgeGenOf(ctx)) return false;
        const own = new Set(b.ids);
        // Only over rows of this batch (held, or deleted when it commits). After a purge others may stand before them: then
        // the position stays, and these are claimed and held again behind those.
        const rows = backlog(ctx, b.cutoff, own.size);
        const other = rows.findIndex((r) => !own.has(r._id));
        const last = rows[(other < 0 ? rows.length : other) - 1];
        if (last) {
          const to = { at: last.at, created: last._creationTime };
          const h = ctx.db.query("held").first();
          if (h) ctx.db.patch(h._id, to);
          else ctx.db.insert("held", to);
        }
        const back = new Set(a.ids);
        ctx.db.patch(a.id, { ids: [...own].filter((id) => !back.has(id)) });
        return true;
      },
    }),
    /**
     * The rows of a pending batch, oldest first, and the purge generation they were read under; null once it is
     * archived (or gone): there is nothing to write.
     */
    batchRows: internalQuery({
      args: { id: v.id("batches") },
      handler: (ctx, a) => {
        const b = ctx.db.get(a.id);
        if (!b || b.state !== "pending") return null;
        return { rows: (b.ids ?? []).map((id) => ctx.db.get(id as GenericId<"entries">)).filter((r) => r !== null), gen: purgeGenOf(ctx), ids: b.ids?.length ?? 0 };
      },
    }),
    /**
     * Deletes a batch's rows once its object exists; idempotent (a batch already archived does nothing). `gen`: the
     * purge generation the object's rows were read under; another one now (a purge ran since) deletes nothing and
     * answers `stale` (#207). A batch that no longer exists answers `gone` (#207): what the caller just wrote under its
     * key archives nothing (the batch's archive was removed by a purge) and is removed again. `ids`: how many rows the batch
     * had when they were read; another number now (another run held some back since, #261), or -1 (the marks changed), is
     * `stale` too. A batch left with none
     * archived nothing: its row goes.
     */
    commit: internalMutation({
      args: { id: v.id("batches"), bytes: v.number(), count: v.optional(v.number()), gen: v.optional(v.number()), ids: v.optional(v.number()) },
      handler: (ctx, a) => {
        const b = ctx.db.get(a.id);
        // Gone: archived by another run, then removed with its object by a delete purge (`archiveScrubbed`).
        if (!b) return { deleted: 0, more: false, gone: true };
        if (b.state !== "pending") return { deleted: 0, more: false };
        if ((a.gen !== undefined && a.gen !== purgeGenOf(ctx)) || (a.ids !== undefined && a.ids !== (b.ids?.length ?? 0))) return { deleted: 0, more: false, stale: true };
        let deleted = 0;
        for (const id of b.ids ?? []) {
          const eid = id as GenericId<"entries">;
          if (!ctx.db.get(eid)) continue;
          ctx.db.delete(eid);
          deleted++;
        }
        if (!b.ids?.length) ctx.db.delete(a.id);
        else ctx.db.patch(a.id, { state: "archived", ids: undefined, archivedAt: ctx.now, bytes: a.bytes, ...(a.count !== undefined ? { count: a.count } : {}) });
        const more = backlog(ctx, b.cutoff, 1).length > 0;
        if (more) ctx.scheduler.runAfter(0, archiveRef, {});
        return { deleted, more };
      },
    }),
    /**
     * Purges one batch of this shard's history of `table` (#203: what `ember e2ee migrate --purge-audit` runs once a
     * table is encrypted, so its plaintext from before is not kept here): rows read through `by_table_doc` from
     * `cursor`, at most `limit` (default and maximum `MAX_BATCH_SIZE`). `"redact"`: each row's `diff` loses `fields`
     * and every `_bi_*` (`"[redacted]"`) and keeps envelopes only as their summary (`_e2ee` included); `"delete"`: the
     * rows go. Call again with `cursor` until `done`. Archives in R2 are `scrubArchives`'.
     */
    redactTable: mutation({
      args: { table: v.string(), mode: vPurgeMode, fields: v.optional(v.array(v.string())), cursor: v.optional(v.union(v.string(), v.null())), limit: v.optional(v.number()) },
      handler: (ctx, a): RedactTableResult => {
        if (!a.table) throw new EmberError("ValidationError", "audit: redactTable needs a table (app events have none)");
        const numItems = Math.max(1, Math.min(MAX_BATCH_SIZE, Math.floor(a.limit ?? MAX_BATCH_SIZE)));
        const fields = new Set(a.fields ?? []);
        const page = ctx.db
          .query("entries")
          .withIndex("by_table_doc", (q) => q.eq("table", a.table))
          .paginate({ numItems, cursor: a.cursor ?? null });
        let redacted = 0;
        let deleted = 0;
        for (const row of page.page) {
          if (a.mode === "delete") {
            ctx.db.delete(row._id);
            deleted++;
            continue;
          }
          const diff = redactDiff(row.diff, fields);
          if (!diff) continue;
          ctx.db.patch(row._id, { diff });
          redacted++;
        }
        // A row changed: an archive snapshot read before this commit is stale (`commit` refuses it, #207).
        if (redacted + deleted) {
          const p = ctx.db.query("purges").first();
          if (p) ctx.db.patch(p._id, { gen: p.gen + 1 });
          else ctx.db.insert("purges", { gen: 1 });
        }
        // Rows held back may be clean now, also when this purge found nothing to change (a release that knows no `held` ran
        // one before): the archive looks at every old row again (#261).
        if (redacted + deleted || page.isDone) {
          const h = ctx.db.query("held").first();
          if (h) ctx.db.delete(h._id);
        }
        return { processed: page.page.length, redacted, deleted, cursor: page.isDone ? null : page.continueCursor, done: page.isDone };
      },
    }),
    /**
     * The R2 side of `redactTable`: one page (`limit` objects, default 20, at most 100) of this install's archives
     * from `cursor`. An archive holding rows of `table` is rewritten with them redacted (or without them, `"delete"`;
     * an archive left with no row is removed when the bucket can, else rewritten empty), its metadata (`count`) and
     * its batch's (`count`, `bytes`, in the shard that archived it) updated. Run `redactTable` on every shard first,
     * so the cron never archives an unpurged row after this pass. The first page marks the table as scrubbed before it
     * reads an archive (marks.ts, #261): a shard that was not purged holds its rows back. Call again with `cursor` until `done`.
     */
    scrubArchives: action({
      args: { table: v.string(), mode: vPurgeMode, fields: v.optional(v.array(v.string())), cursor: v.optional(v.union(v.string(), v.null())), limit: v.optional(v.number()) },
      handler: async (ctx, a): Promise<ScrubArchivesResult> => {
        if (!a.table) throw new EmberError("ValidationError", "audit: scrubArchives needs a table (app events have none)");
        const bucket = bucketOf(ctx);
        const fields = new Set(a.fields ?? []);
        if (!a.cursor) await writeMark(bucket, marksKey(prefixOf(ctx)), a.table, a.mode, fields, ctx.now);
        const marked = a.cursor ? {} : { marked: true as const };
        // Paged by key (`after:<last key>` → `startAfter`), never by R2's own cursor: removing an emptied archive below
        // must not shift a later one out of the next page (an archive skipped would keep its plaintext). `after:`
        // alone: from the first key.
        const after = a.cursor?.startsWith(AFTER) ? a.cursor.slice(AFTER.length) : undefined;
        const page = await bucket.list({ prefix: `${prefixOf(ctx)}/`, limit: Math.max(1, Math.min(100, Math.floor(a.limit ?? 20))), include: ["customMetadata", "httpMetadata"], ...(after ? { startAfter: after } : after === undefined && a.cursor ? { cursor: a.cursor } : {}) });
        let rewritten = 0;
        let removed = 0;
        let rows = 0;
        let unreconciled = 0;
        let scanned = 0;
        /** The last key this call went through (its resume point when it stops early). */
        let last: string | undefined = after || undefined;
        const owner = crypto.randomUUID();
        for (const o of page.objects) {
          // #207: one scrub at a time per archive (two purges of different tables over one mixed archive would each
          // write back their own redaction over the original, and the last one would bring the other's plaintext back).
          let held = false;
          for (let i = 0; i < SCRUB_LEASE_TRIES && !held; i++) {
            held = (await ctx.runMutation(scrubLockRef, { key: o.key, owner, ttlMs: SCRUB_LEASE_MS })) as boolean;
            if (!held) await sleep(SCRUB_LEASE_WAIT_MS);
          }
          // Still taken: stop before it (not done); the caller calls again from here.
          if (!held) return { scanned, rewritten, removed, rows, unreconciled, cursor: `${AFTER}${last ?? ""}`, done: false, ...marked };
          try {
            const r = await scrubOne(ctx, bucket, o.key, a.table, a.mode, fields);
            rows += r.changed;
            if (r.unreconciled) unreconciled++;
            if (r.removed) removed++;
            else if (r.rewritten) rewritten++;
          } finally {
            await ctx.runMutation(scrubUnlockRef, { key: o.key, owner });
          }
          scanned++;
          last = o.key;
        }
        const end = page.objects.at(-1)?.key;
        // A truncated page without a key (R2 may return none with `include`): its own cursor, nothing was removed.
        const cursor = !page.truncated ? null : end !== undefined ? `${AFTER}${end}` : (page.cursor ?? null);
        return { scanned, rewritten, removed, rows, unreconciled, cursor, done: !page.truncated, ...marked };
      },
    }),
    /**
     * Archives this shard's pending batch again under its current purge generation (CodeRabbit, #207): what a purge
     * runs once the shard's rows are purged (`redactTable` done) and before `scrubArchives`. An archive run that read
     * the batch's rows before the purge may still hold them (in clear) and publish them after the scrub went by; once
     * the batch's object is written from the purged rows and the batch committed, that run's conditional `put`
     * (create-only, or over the version it saw) can no longer land, and its stale `commit` deletes nothing. No pending
     * batch (or `archive: false`): nothing to do.
     */
    settlePending: action({
      args: {},
      handler: async (ctx): Promise<{ settled: boolean }> => {
        if (ctx.component.config?.archive === false) return { settled: false };
        if (!(await ctx.runQuery(pendingRef, {}))) return { settled: false };
        await archiveOnce(ctx);
        return { settled: true };
      },
    }),
    /** An archived batch's `count` and `bytes` (`scrubArchives` comparing it with its archive), or null. */
    batchInfo: internalQuery({
      args: { batch: v.string() },
      handler: (ctx, a): { count: number; bytes?: number } | null => {
        const id = ctx.db.normalizeId("batches", a.batch);
        const b = id ? ctx.db.get(id) : null;
        return b && b.state === "archived" ? { count: b.count, ...(b.bytes !== undefined ? { bytes: b.bytes } : {}) } : null;
      },
    }),
    /** Whether this shard holds batch row `batch` (`scrubArchives` finding the shard of an archive that names none). */
    hasBatch: internalQuery({
      args: { batch: v.string() },
      handler: (ctx, a): boolean => {
        const id = ctx.db.normalizeId("batches", a.batch);
        return id !== null && ctx.db.get(id) !== null;
      },
    }),
    /** Whether this shard has a pending archive batch. */
    hasPending: internalQuery({
      args: {},
      handler: (ctx): boolean => ctx.db.query("batches").withIndex("by_state", (q) => q.eq("state", "pending")).first() !== null,
    }),
    /** Takes (or renews) `scrubArchives`' lease on one archive for `owner`; false while another scrub holds it. */
    scrubLock: internalMutation({
      args: { key: v.string(), owner: v.string(), ttlMs: v.number() },
      handler: (ctx, a): boolean => {
        const l = ctx.db.query("scrubLocks").withIndex("by_key", (q) => q.eq("key", a.key)).first();
        if (l && l.owner !== a.owner && l.until > ctx.now) return false;
        if (l) ctx.db.patch(l._id, { owner: a.owner, until: ctx.now + a.ttlMs });
        else ctx.db.insert("scrubLocks", { key: a.key, owner: a.owner, until: ctx.now + a.ttlMs });
        return true;
      },
    }),
    /** Releases `owner`'s lease on one archive (another owner's is left alone). */
    scrubUnlock: internalMutation({
      args: { key: v.string(), owner: v.string() },
      handler: (ctx, a): null => {
        const l = ctx.db.query("scrubLocks").withIndex("by_key", (q) => q.eq("key", a.key)).first();
        if (l && l.owner === a.owner) ctx.db.delete(l._id);
        return null;
      },
    }),
    /**
     * An archive `scrubArchives` is about to rewrite (or remove): its batch row, when this shard archived it. Called
     * before the R2 change and again after a write that lost, so it is idempotent (#207).
     */
    archiveScrubbed: internalMutation({
      args: { batch: v.string(), count: v.number(), bytes: v.number(), removed: v.boolean() },
      handler: (ctx, a) => {
        const id = ctx.db.normalizeId("batches", a.batch);
        const b = id ? ctx.db.get(id) : null;
        if (!b || b.state !== "archived") return false;
        if (a.removed) ctx.db.delete(b._id);
        else ctx.db.patch(b._id, { count: a.count, bytes: a.bytes });
        return true;
      },
    }),
    /** One archive's rows (`offset`/`limit`, at most 500): for the dashboard and admin tooling only. */
    readArchive: internalAction({
      args: { key: v.string(), offset: v.optional(v.number()), limit: v.optional(v.number()) },
      handler: async (ctx, a) => {
        if (!a.key.startsWith(`${prefixOf(ctx)}/`) || a.key.includes("..")) throw new EmberError("ValidationError", `audit: ${a.key} is not an archive of this install`);
        const obj = await bucketOf(ctx).get(a.key);
        if (!obj) throw new EmberError("NotFound", `audit: no archive ${a.key}`);
        const rows = await gunzipNdjson(await obj.arrayBuffer());
        const offset = Math.max(0, Math.floor(a.offset ?? 0));
        const limit = Math.max(1, Math.min(500, Math.floor(a.limit ?? 100)));
        return { key: a.key, total: rows.length, offset, entries: rows.slice(offset, offset + limit), next: offset + limit < rows.length ? offset + limit : null };
      },
    }),
  },
};

/** The rows held back (#261; up to 10 000), and their tables: what stands before the archive's position and is not in its pending batch. */
function heldRows(ctx: QCtx, pending: ReadonlySet<string>): { held: number | string; heldTables: string | null } {
  const h = ctx.db.query("held").first();
  const rows = h ? ctx.db.query("entries").withIndex("by_at", (q) => q.lte("at", h.at)).take(10_001).filter((r) => (r.at < h.at || r._creationTime <= h.created) && !pending.has(r._id)) : [];
  return { held: rows.length > 10_000 ? "10000+" : rows.length, heldTables: [...new Set(rows.map((r) => r.table))].sort().join(", ") || null };
}

/** What only the dashboard reads and runs (`@<install>/dashboard:*`, internal). */
export const dashboardFunctions = {
  /** Archive batches, newest first (what moved to R2 from this shard, and a pending one). */
  batches: internalQuery({
    args: { paginationOpts: paginationOptsValidator },
    handler: (ctx, a) => {
      const page = ctx.db.query("batches").withIndex("by_at").order("desc").paginate(a.paginationOpts);
      return { ...page, page: page.page.map(({ ids: _ids, ...b }) => b) };
    },
  }),
  /** Counts for the header: rows here (up to 10 000) and the oldest one. */
  stats: internalQuery({
    args: {},
    handler: (ctx) => {
      const n = ctx.db.query("entries").withIndex("by_at").take(10_001).length;
      const oldest = ctx.db.query("entries").withIndex("by_at").first();
      const pending = ctx.db.query("batches").withIndex("by_state", (q) => q.eq("state", "pending")).first();
      return { rows: n > 10_000 ? "10000+" : n, oldest: oldest?.at ?? null, retainDays: retainDaysOf(ctx.component.config), pending: pending ? pending.key : null, ...heldRows(ctx, new Set(pending?.ids)) };
    },
  }),
  archiveNow: internalAction({ args: {}, handler: (ctx) => archiveOnce(ctx) }),
};

export const audit = defineComponent({
  name: "audit",
  schema,
  functions: { ...functions, dashboard: dashboardFunctions },
  config: v.optional(installConfigValidator),
  crons: (config) => cronJobs({ shard: config?.shard ?? "global:main" }).daily("archive", { hour: Math.max(0, Math.min(23, Math.floor(config?.hour ?? 3))) }, archiveRef, { fanOut: true }),
  dashboard: {
    label: "Audit log",
    icon: "shield",
    description: "Who changed what in this shard: one row per audited write, written in the same transaction. Rows older than the retention move to R2 as gzip NDJSON.",
    tabs: [
      {
        id: "entries",
        label: "Entries",
        blocks: [
          {
            kind: "stats",
            id: "stats",
            query: dashboardFunctions.stats,
            items: [
              { label: "Rows here", path: "rows", format: "number" },
              { label: "Oldest", path: "oldest", format: "ago" },
              { label: "Retention (days)", path: "retainDays", format: "number" },
              { label: "Pending batch", path: "pending", format: "code" },
              { label: "Held back until purged", path: "held", format: "number" },
              { label: "Held back: tables", path: "heldTables", format: "code" },
            ],
          },
          {
            kind: "table",
            id: "entries",
            query: functions.lib.list,
            filters: ["table", "actor", "op", "docId"],
            columns: [
              { label: "When", path: "at", format: "date" },
              { label: "Table", path: "table", format: "code" },
              { label: "Document", path: "docId", format: "code" },
              { label: "Op", path: "op", format: "badge" },
              { label: "Actor", path: "actor", format: "code" },
              { label: "Action", path: "action" },
            ],
            detail: {
              query: functions.lib.get,
              fromRow: { id: "_id" },
              sections: [
                { kind: "kv", items: [{ label: "Table", path: "table", format: "code" }, { label: "Document", path: "docId", format: "code" }, { label: "Op", path: "op", format: "badge" }, { label: "Actor", path: "actor", format: "code" }, { label: "At", path: "at", format: "date" }, { label: "Truncated", path: "truncated", format: "boolean" }] },
                { kind: "json", path: "diff" },
                { kind: "json", path: "data" },
              ],
            },
          },
        ],
      },
      {
        id: "archives",
        label: "Archives",
        blocks: [
          {
            kind: "table",
            id: "batches",
            query: dashboardFunctions.batches,
            columns: [
              { label: "Key", path: "key", format: "code" },
              { label: "State", path: "state", format: "badge" },
              { label: "Rows", path: "count", format: "number" },
              { label: "From", path: "firstAt", format: "date" },
              { label: "To", path: "lastAt", format: "date" },
              { label: "Size", path: "bytes", format: "bytes" },
              { label: "Archived", path: "archivedAt", format: "ago" },
            ],
            rowActions: [{ id: "read", label: "Read", fn: functions.lib.readArchive, fromRow: { key: "key" }, description: "The first rows of the archive." }],
          },
          {
            kind: "actions",
            id: "run",
            actions: [{ id: "archiveNow", label: "Archive one batch now", fn: dashboardFunctions.archiveNow, description: "Moves the oldest rows past the retention to R2 (one batch; more follow through the scheduler)." }],
          },
        ],
      },
    ],
  },
});
